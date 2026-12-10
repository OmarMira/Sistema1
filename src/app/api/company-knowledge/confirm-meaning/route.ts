import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { db } from '@/lib/db';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { transactionIntentSchema } from '@/lib/constants/transaction-intent';
import { validateDirectionProfile } from '@/lib/services/direction-validation';
import { readIdentityMeaningEnvelope } from '@/lib/services/entity-classifier';
import { safeAuditLog } from '@/lib/services/audit-service';
import { logger } from '@/lib/logger';
import {
  recordEntityBehaviorMeaning,
  type BehaviorCriterion,
} from '@/memory/classification-knowledge';
import type { TransactionRunner } from '@/memory/prisma-types';

const descriptionCriterionSchema = z
  .object({
    field: z.literal('description'),
    operator: z.enum(['contains', 'starts_with', 'equals']),
    value: z.string().trim().min(1).max(200),
  })
  .strict();

const referenceCriterionSchema = z
  .object({
    field: z.literal('reference'),
    operator: z.enum(['contains', 'equals']),
    value: z.string().trim().min(1).max(200),
  })
  .strict();

const amountCriterionSchema = z
  .object({
    field: z.literal('amount'),
    operator: z.enum(['equals', 'greater_than', 'less_than']),
    value: z.number().finite().nonnegative(),
  })
  .strict();

const amountRangeCriterionSchema = z
  .object({
    field: z.literal('amount_range'),
    operator: z.literal('between'),
    min: z.number().finite().nonnegative(),
    max: z.number().finite().nonnegative(),
  })
  .strict()
  .refine((v) => v.max >= v.min, { message: 'amount_range max must be >= min' });

const criterionSchema = z.discriminatedUnion('field', [
  descriptionCriterionSchema,
  referenceCriterionSchema,
  amountCriterionSchema,
  amountRangeCriterionSchema,
]);

const companyScopeSchema = z
  .object({
    level: z.literal('company'),
    bankAccountId: z.null(),
  })
  .strict();

const bankAccountScopeSchema = z
  .object({
    level: z.literal('bank_account'),
    bankAccountId: z.string().trim().min(1).max(200),
  })
  .strict();

const evidenceSchema = z
  .object({
    transactionIds: z.array(z.string().trim().min(1).max(200)).default([]),
    observedDescriptions: z.array(z.string().trim().min(1).max(500)).default([]),
    movementGroupId: z.string().trim().min(1).max(200).nullable().optional(),
  })
  .strict()
  .refine(
    (e) => e.transactionIds.length > 0 || e.observedDescriptions.length > 0,
    { message: 'Evidence must include at least one transactionId or observedDescription' },
  );

// Strict root schema rejects actor, confirmedBy, userId, companyId, supersedesItemId,
// source, confirmedEntity, confirmTreatmentForEntity, or any unapproved body override.
const confirmMeaningSchema = z
  .object({
    entityId: z.string().trim().min(1).max(200),
    direction: z.enum(['debit', 'credit']),
    intent: transactionIntentSchema,
    scope: z.discriminatedUnion('level', [companyScopeSchema, bankAccountScopeSchema]),
    criteria: z.array(criterionSchema).min(1).max(25),
    glAccountId: z.string().trim().min(1).max(200),
    evidence: evidenceSchema,
  })
  .strict();

/**
 * Explicitly confirm and remember a human-accredited behavior meaning for a
 * confirmed entity. Remembered meaning only — never creates/activates BankRules,
 * modifies BankTransactions, posts JournalEntries, or alters fiscal/reconciliation state.
 */
export const POST = apiHandler(async (request: NextRequest, _context: RouteContext) => {
  const { userId, companyId } = requireCompanyContext();
  if (!userId || userId === 'anonymous') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  await requireCompanyRole(companyId, ['company_admin']);
  await requireModuleEntitlement('banking');

  const rawBody = await request.json().catch(() => null);
  const parsed = confirmMeaningSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: parsed.error.issues.map((i) => i.message).join('; ') || 'Invalid confirmation payload',
      },
      { status: 400 },
    );
  }

  const { entityId, direction, intent, scope, criteria, glAccountId, evidence } = parsed.data;

  // 1. Verify entity exists inside this tenant and has human-confirmed identity.
  const entityRecord = await db.companyKnowledge.findFirst({
    where: { id: entityId, companyId },
    select: { id: true, status: true, mergedIntoId: true },
  });
  if (!entityRecord) {
    return NextResponse.json({ error: 'Entity not found in this company' }, { status: 404 });
  }
  if (entityRecord.status !== 'active' || entityRecord.mergedIntoId !== null) {
    return NextResponse.json({ error: 'Entity is inactive or merged' }, { status: 409 });
  }

  const envelope = await readIdentityMeaningEnvelope(companyId, { entityId });
  if (envelope.identity.status !== 'CONFIRMED') {
    return NextResponse.json(
      { error: 'Entity identity must be confirmed before confirming behavior meaning' },
      { status: 409 },
    );
  }

  // 2. Verify bankAccount scope ownership when scoped to a bank account.
  if (scope.level === 'bank_account') {
    const bankAccount = await db.bankAccount.findFirst({
      where: { id: scope.bankAccountId, companyId, isActive: true },
      select: { id: true },
    });
    if (!bankAccount) {
      return NextResponse.json(
        { error: 'Scoped bank account not found, inactive, or does not belong to this company' },
        { status: 404 },
      );
    }
  }

  // 3. Verify target GL account exists, is active, belongs to companyId, and matches direction profile.
  const glAccount = await db.glAccount.findFirst({
    where: { id: glAccountId, companyId, isActive: true },
    select: { id: true },
  });
  if (!glAccount) {
    return NextResponse.json(
      { error: 'GL account not found, inactive, or does not belong to this company' },
      { status: 404 },
    );
  }

  try {
    await validateDirectionProfile(
      companyId,
      direction === 'debit' ? glAccountId : null,
      direction === 'credit' ? glAccountId : null,
    );
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Direction profile validation failed' },
      { status: 400 },
    );
  }

  // 4. Verify evidence transactionIds belong to companyId and match scope & direction.
  const uniqueTxIds = [...new Set(evidence.transactionIds)];
  if (uniqueTxIds.length > 0) {
    const txRows = await db.bankTransaction.findMany({
      where: {
        id: { in: uniqueTxIds },
        statement: { bankAccount: { companyId } },
      },
      select: {
        id: true,
        amount: true,
        statement: { select: { bankAccountId: true } },
      },
    });
    if (txRows.length !== uniqueTxIds.length) {
      return NextResponse.json(
        { error: 'One or more evidence transactions were not found in this company' },
        { status: 404 },
      );
    }
    for (const txRow of txRows) {
      if (scope.level === 'bank_account' && txRow.statement.bankAccountId !== scope.bankAccountId) {
        return NextResponse.json(
          { error: 'Evidence transaction does not belong to the scoped bank account' },
          { status: 400 },
        );
      }
      const amt = Number(txRow.amount);
      if (!Number.isFinite(amt) || amt === 0 || (direction === 'debit' && amt > 0) || (direction === 'credit' && amt < 0)) {
        return NextResponse.json(
          { error: 'Evidence transaction direction does not match behavior direction' },
          { status: 400 },
        );
      }
    }
  }

  // 5. Persist via BR-04 Phase 1 domain writer (session authority + PG advisory lock).
  const runTx: TransactionRunner = ((fn: Parameters<typeof db.$transaction>[0]) =>
    db.$transaction(fn as never)) as unknown as TransactionRunner;

  const result = await recordEntityBehaviorMeaning(runTx, {
    companyId,
    entityId,
    direction,
    intent,
    scope,
    criteria: criteria as BehaviorCriterion[],
    glAccountId,
    evidence,
  });

  if (result.status === 'CREATED') {
    try {
      await safeAuditLog({
        companyId,
        userId,
        action: 'BEHAVIOR_MEANING_CONFIRMED',
        entity: 'MemoryItem',
        details: {
          itemId: result.itemId,
          behaviorId: result.behaviorId,
          entityId,
          direction,
          intent,
          scopeLevel: scope.level,
          bankAccountId: scope.bankAccountId,
          glAccountId,
        },
      });
    } catch (auditErr) {
      logger.warn('[CONFIRM_MEANING_AUDIT_FAILED]', {
        companyId,
        entityId,
        behaviorId: result.behaviorId,
        error: auditErr instanceof Error ? auditErr.message : String(auditErr),
      });
    }

    return NextResponse.json(
      {
        status: 'CREATED',
        data: {
          itemId: result.itemId,
          behaviorId: result.behaviorId,
          entityId,
          direction,
          intent,
          scope,
          glAccountId,
        },
      },
      { status: 201 },
    );
  }

  if (result.status === 'UNCHANGED') {
    return NextResponse.json(
      {
        status: 'UNCHANGED',
        data: {
          itemId: result.itemId,
          behaviorId: result.behaviorId,
          entityId,
          direction,
          intent,
          scope,
          glAccountId,
        },
      },
      { status: 200 },
    );
  }

  if (result.status === 'CONFLICT') {
    return NextResponse.json(
      {
        status: 'CONFLICT',
        error: result.reason,
        behaviorId: result.behaviorId,
        conflictingItemIds: result.conflictingItemIds,
      },
      { status: 409 },
    );
  }

  if (result.status === 'UNAUTHORIZED') {
    return NextResponse.json({ error: result.reason }, { status: 403 });
  }

  return NextResponse.json({ error: result.reason }, { status: 400 });
});
