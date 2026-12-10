import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { logger } from '@/lib/logger';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { createAuditLogWithRetry } from '@/lib/audit';
import { assertActiveFiscalPeriod } from '@/lib/fiscal-period-guard';
import { validateDirectionProfile } from '@/lib/services/direction-validation';
import { validateActiveRuleAccountingIntegrity } from '@/lib/services/active-rule-integrity';
import { serverT } from '@/lib/server-i18n';
import { transactionIntentSchema } from '@/lib/constants/transaction-intent';
import { hasBankAccountScope } from '@/lib/rule-engine/bank-account-scope';
import { wildcardExclusionError } from '@/lib/rule-engine/wildcard';
import { eligibleForClassificationWhere } from '@/lib/services/transaction-invariants';
import { executeSingleRuleClassificationApply, excludePendingHumanDecisions } from '@/lib/services/single-rule-apply.service';

import {
  transactionMatchesRule,
  loadEntityFirstContext,
  type Transaction,
  type Rule,
} from '@/lib/services/rule-matching-engine';

const bankRuleEntityContextAuditSelect = {
  id: true,
  userDescription: true,
  role: true,
  pattern: true,
} as const;

// ─── GET /api/bank-rules/[id] ──────────────────────────────────────
export const GET = apiHandler(async (request: NextRequest, context: RouteContext) => {
  const { userId, companyId } = requireCompanyContext();
  await requireModuleEntitlement('banking');
  const { id } = await context.params;

  const rule = await db.bankRule.findFirst({
    where: { id, companyId },
    include: {
      glAccount: {
        select: { id: true, code: true, name: true, accountType: true },
      },
      entityContext: {
        select: bankRuleEntityContextAuditSelect,
      },
      _count: {
        select: { transactions: true },
      },
    },
  });

  if (!rule) {
    return NextResponse.json({ error: 'Rule not found' }, { status: 404 });
  }

  return NextResponse.json({
    ...rule,
    createdAt: rule.createdAt.toISOString(),
    updatedAt: rule.updatedAt.toISOString(),
    _matchCount: rule._count.transactions,
  });
});

// ─── PUT /api/bank-rules/[id] ──────────────────────────────────────
export const PUT = apiHandler(async (request: NextRequest, context: RouteContext) => {
  const { userId, companyId } = requireCompanyContext();
  await requireCompanyRole(companyId, ['company_admin']);
  await requireModuleEntitlement('banking');
  const { id } = await context.params;

  const body = await request.json();
  const {
    name,
    conditionType,
    conditionValue,
    transactionDirection,
    glAccountId,
    priority,
    isActive,
    conditions,
    debitGlAccountId,
    creditGlAccountId,
    intent,
  } = body;

  // Find existing rule
  const existing = await db.bankRule.findFirst({ where: { id, companyId } });
  if (!existing) {
    return NextResponse.json({ error: 'Rule not found' }, { status: 404 });
  }

  // Scoped drafts cannot use the generic edit/activation path to shed review.
  const scopedWriteFields = ['name', 'conditionType', 'conditionValue', 'transactionDirection',
    'glAccountId', 'conditions', 'debitGlAccountId', 'creditGlAccountId', 'priority', 'intent'];
  if (hasBankAccountScope(existing.conditions) &&
    !(isActive === false && scopedWriteFields.every(field => body[field] === undefined))) {
    return NextResponse.json({
      error: 'Scoped rules require the reviewed preview flow; only deactivation is allowed here',
    }, { status: 409 });
  }

  // Validate fields if provided
  if (name !== undefined && name !== null && !String(name).trim()) {
    return NextResponse.json({ error: 'name cannot be empty' }, { status: 400 });
  }

  // Check for duplicate name within the same company
  if (name !== undefined && name !== null && String(name).trim()) {
    const dupName = await db.bankRule.findFirst({
      where: { companyId, name: String(name).trim(), NOT: { id } },
    });
    if (dupName) {
      const locale = request.headers.get('x-locale') || 'es';
      return NextResponse.json(
        { error: serverT(locale, 'bankRules.errors.duplicateName') },
        { status: 409 },
      );
    }
  }

  if (transactionDirection !== undefined) {
    const validDirections = ['debit', 'credit', 'any'];
    if (!validDirections.includes(transactionDirection)) {
      return NextResponse.json(
        { error: 'transactionDirection must be debit, credit, or any' },
        { status: 400 },
      );
    }
  }

  const hasIntent = Object.prototype.hasOwnProperty.call(body, 'intent');
  const intentResult = !hasIntent || intent == null ? null : transactionIntentSchema.safeParse(intent);
  if (intentResult !== null && !intentResult.success) {
    return NextResponse.json({ error: 'Invalid intent value' }, { status: 400 });
  }
  const parsedIntent = intentResult === null ? null : intentResult.data;

  if (conditions !== undefined) {
    if (!Array.isArray(conditions) || conditions.length === 0) {
      return NextResponse.json({ error: 'conditions must be a non-empty array' }, { status: 400 });
    }
    for (const cond of conditions) {
      if (!cond.field || !['description', 'amount'].includes(cond.field.toLowerCase())) {
        return NextResponse.json(
          { error: "condition field must be 'description' or 'amount'" },
          { status: 400 },
        );
      }
      const validConditionTypes = [
        'contains',
        'starts_with',
        'ends_with',
        'equals',
        'amount_greater',
        'amount_less',
        'greater_than',
        'less_than',
      ];
      if (!cond.operator || !validConditionTypes.includes(cond.operator)) {
        return NextResponse.json(
          { error: `condition operator must be one of: ${validConditionTypes.join(', ')}` },
          { status: 400 },
        );
      }
      if (
        cond.value === undefined ||
        cond.value === null ||
        cond.value === '' ||
        !String(cond.value).trim()
      ) {
        return NextResponse.json({ error: 'condition value cannot be empty' }, { status: 400 });
      }
      if (
        (cond.operator === 'amount_greater' || cond.operator === 'amount_less') &&
        isNaN(Number(cond.value))
      ) {
        return NextResponse.json(
          { error: 'condition value must be a number for amount conditions' },
          { status: 400 },
        );
      }
    }
  } else if (conditionType !== undefined || conditionValue !== undefined) {
    const type = conditionType !== undefined ? conditionType : existing.conditionType;
    const val = conditionValue !== undefined ? conditionValue : existing.conditionValue;

    const validConditionTypes = [
      'contains',
      'starts_with',
      'ends_with',
      'equals',
      'amount_greater',
      'amount_less',
      'greater_than',
      'less_than',
    ];
    if (!validConditionTypes.includes(type)) {
      return NextResponse.json(
        { error: `conditionType must be one of: ${validConditionTypes.join(', ')}` },
        { status: 400 },
      );
    }
    if (!val || !String(val).trim()) {
      return NextResponse.json({ error: 'conditionValue cannot be empty' }, { status: 400 });
    }
    if ((type === 'amount_greater' || type === 'amount_less') && isNaN(Number(val))) {
      return NextResponse.json(
        { error: 'conditionValue must be a number for amount conditions' },
        { status: 400 },
      );
    }
  }

  // BRE-011 Decision #1 — shared write/import barrier: reject '*' on excluded
  // operators (amount, regex) on update too, mirroring the create path.
  const wildcardError = wildcardExclusionError(
    (conditions ?? [
      { field: 'description', operator: conditionType, value: conditionValue },
    ]) as { field?: string; operator?: string; type?: string; value: unknown }[],
  );
  if (wildcardError) {
    return NextResponse.json({ error: wildcardError }, { status: 400 });
  }

  const glAccountIdsToCheck: string[] = [];
  if (glAccountId !== undefined) glAccountIdsToCheck.push(glAccountId);
  if (debitGlAccountId !== undefined && debitGlAccountId !== null)
    glAccountIdsToCheck.push(debitGlAccountId);
  if (creditGlAccountId !== undefined && creditGlAccountId !== null)
    glAccountIdsToCheck.push(creditGlAccountId);

  if (glAccountIdsToCheck.length > 0) {
    const existingAccounts = await db.glAccount.findMany({
      where: { id: { in: glAccountIdsToCheck }, companyId: existing.companyId, isActive: true },
      select: { id: true },
    });
    const existingAccountIds = new Set(existingAccounts.map((a) => a.id));

    if (glAccountId !== undefined && !existingAccountIds.has(glAccountId)) {
      return NextResponse.json(
        { error: 'GL account not found or does not belong to this company' },
        { status: 400 },
      );
    }
    if (
      debitGlAccountId !== undefined &&
      debitGlAccountId !== null &&
      !existingAccountIds.has(debitGlAccountId)
    ) {
      return NextResponse.json(
        { error: 'Debit GL account not found or does not belong to this company' },
        { status: 400 },
      );
    }
    if (
      creditGlAccountId !== undefined &&
      creditGlAccountId !== null &&
      !existingAccountIds.has(creditGlAccountId)
    ) {
      return NextResponse.json(
        { error: 'Credit GL account not found or does not belong to this company' },
        { status: 400 },
      );
    }
  }

  if (priority !== undefined) {
    const p = Math.round(priority);
    if (p < 0 || p > 20) {
      return NextResponse.json({ error: 'priority must be between 0 and 20' }, { status: 400 });
    }
  }

  const updateData: Record<string, unknown> = {};
  if (name !== undefined) updateData.name = String(name).trim();
  if (conditionType !== undefined) updateData.conditionType = conditionType;
  if (conditionValue !== undefined) updateData.conditionValue = String(conditionValue).trim();

  if (conditions !== undefined) {
    updateData.conditions = conditions;
    updateData.conditionType = conditions[0].operator;
    updateData.conditionValue = conditions[0].value;
  } else if (conditionType !== undefined || conditionValue !== undefined) {
    const activeType = conditionType !== undefined ? conditionType : existing.conditionType;
    const activeValue =
      conditionValue !== undefined ? String(conditionValue).trim() : existing.conditionValue;
    updateData.conditions = [
      {
        field: 'description',
        operator: activeType,
        value: activeValue,
      },
    ];
  }

  if (transactionDirection !== undefined) updateData.transactionDirection = transactionDirection;
  if (glAccountId !== undefined) updateData.glAccountId = glAccountId;
  if (debitGlAccountId !== undefined) updateData.debitGlAccountId = debitGlAccountId;
  if (creditGlAccountId !== undefined) updateData.creditGlAccountId = creditGlAccountId;
  if (hasIntent) updateData.intent = parsedIntent;

  const finalDirection =
    transactionDirection !== undefined ? transactionDirection : existing.transactionDirection;
  const bifurcatedChanged = debitGlAccountId !== undefined || creditGlAccountId !== undefined;

  // When a legacy caller updates glAccountId without explicit bifurcated fields,
  // keep debitGlAccountId/creditGlAccountId synchronized with finalDirection so
  // stale bifurcated columns cannot bypass validation or contradict glAccountId.
  let finalDebit = debitGlAccountId !== undefined ? debitGlAccountId : existing.debitGlAccountId;
  let finalCredit =
    creditGlAccountId !== undefined ? creditGlAccountId : existing.creditGlAccountId;
  if (glAccountId !== undefined && !bifurcatedChanged) {
    const hasDistinctBifurcatedAccounts = Boolean(
      existing.debitGlAccountId &&
        existing.creditGlAccountId &&
        existing.debitGlAccountId !== existing.creditGlAccountId,
    );
    const wouldClearExplicitOppositeSide =
      (finalDirection === 'debit' &&
        Boolean(existing.creditGlAccountId) &&
        existing.transactionDirection !== 'credit') ||
      (finalDirection === 'credit' &&
        Boolean(existing.debitGlAccountId) &&
        existing.transactionDirection !== 'debit');

    if (hasDistinctBifurcatedAccounts || wouldClearExplicitOppositeSide) {
      return NextResponse.json(
        {
          error:
            'Cannot update a rule with explicit bifurcated GL accounts using legacy glAccountId alone. Provide debitGlAccountId and/or creditGlAccountId explicitly.',
        },
        { status: 409 },
      );
    }

    finalDebit = finalDirection === 'debit' || finalDirection === 'any' ? glAccountId : null;
    finalCredit = finalDirection === 'credit' || finalDirection === 'any' ? glAccountId : null;
    updateData.debitGlAccountId = finalDebit;
    updateData.creditGlAccountId = finalCredit;
  }

  const finalIsActive = isActive !== undefined ? Boolean(isActive) : existing.isActive;
  if (glAccountId === undefined && (bifurcatedChanged || finalDebit || finalCredit)) {
    if (finalDirection === 'debit') {
      updateData.glAccountId = finalDebit;
    } else if (finalDirection === 'credit') {
      updateData.glAccountId = finalCredit;
    } else {
      updateData.glAccountId = finalDebit || finalCredit || null;
    }
  }
  const finalGl =
    updateData.glAccountId !== undefined
      ? (updateData.glAccountId as string | null)
      : existing.glAccountId;

  // Validate effective persisted state:
  // - If the rule will be active, enforce complete GL destinations + direction compatibility.
  // - If the rule stays inactive or is being deactivated, preserve draft policy and
  //   only validate direction when GL/direction fields were explicitly changed.
  if (finalIsActive) {
    try {
      await validateActiveRuleAccountingIntegrity({
        companyId,
        transactionDirection: finalDirection,
        glAccountId: finalGl,
        debitGlAccountId: finalDebit,
        creditGlAccountId: finalCredit,
      });
    } catch (validationErr: unknown) {
      const validationMsg =
        validationErr instanceof Error
          ? validationErr.message
          : 'Direction profile validation failed';
      return NextResponse.json({ error: validationMsg }, { status: 400 });
    }
  } else if (
    debitGlAccountId !== undefined ||
    creditGlAccountId !== undefined ||
    glAccountId !== undefined ||
    transactionDirection !== undefined
  ) {
    const effectiveDebit =
      debitGlAccountId !== undefined
        ? finalDebit
        : finalDirection === 'debit' || finalDirection === 'any'
          ? glAccountId !== undefined
            ? finalGl
            : (finalDebit ?? finalGl)
          : null;
    const effectiveCredit =
      creditGlAccountId !== undefined
        ? finalCredit
        : finalDirection === 'credit' || finalDirection === 'any'
          ? glAccountId !== undefined
            ? finalGl
            : (finalCredit ?? finalGl)
          : null;

    try {
      await validateDirectionProfile(companyId, effectiveDebit, effectiveCredit);
    } catch (validationErr: unknown) {
      const validationMsg =
        validationErr instanceof Error
          ? validationErr.message
          : 'Direction profile validation failed';
      return NextResponse.json({ error: validationMsg }, { status: 400 });
    }
  }

  if (priority !== undefined) updateData.priority = Math.round(priority);
  if (isActive !== undefined) updateData.isActive = Boolean(isActive);

  // ─── Manual edit detection ────────────────────────────────────────
  // Any field change besides isActive flips isManuallyEdited=true
  const nonIsActiveFields = ['name', 'conditionType', 'conditionValue', 'transactionDirection',
    'glAccountId', 'conditions', 'debitGlAccountId', 'creditGlAccountId', 'priority', 'intent'];
  const hasNonIsActiveChange = nonIsActiveFields.some((f) => {
    if (!Object.prototype.hasOwnProperty.call(body, f)) return false;

    const nextValue = f === 'intent' ? parsedIntent : body[f];
    return String(nextValue) !== String((existing as Record<string, unknown>)[f]);
  });
  if (hasNonIsActiveChange) {
    updateData.isManuallyEdited = true;
  }
  // ──────────────────────────────────────────────────────────────────

  const rule = await db.bankRule.update({
    where: { id },
    data: updateData,
    include: {
      glAccount: {
        select: { id: true, code: true, name: true, accountType: true },
      },
      debitGlAccount: {
        select: { id: true, code: true, name: true, accountType: true },
      },
      creditGlAccount: {
        select: { id: true, code: true, name: true, accountType: true },
      },
      entityContext: {
        select: bankRuleEntityContextAuditSelect,
      },
      _count: {
        select: { transactions: true },
      },
    },
  });

  return NextResponse.json({
    ...rule,
    createdAt: rule.createdAt.toISOString(),
    updatedAt: rule.updatedAt.toISOString(),
    _matchCount: rule._count.transactions,
  });
});

// ─── DELETE /api/bank-rules/[id] ───────────────────────────────────
// S22(f) — deleting a rule preserves provenance in the audit chain and stops
// issuing the explicit `matchedRuleId: null` write. Historical provenance is
// recorded BEFORE the row disappears: rule id, rule name and the transactions
// the rule had classified. BankTransaction.matchedRuleId is a foreign key with
// ON DELETE SET NULL, so the column itself is nulled by the database (the
// classification — glAccountId, journalEntryId — is never touched).
export const DELETE = apiHandler(async (request: NextRequest, context: RouteContext) => {
  const { userId, companyId } = requireCompanyContext();
  await requireCompanyRole(companyId, ['company_admin']);
  await requireModuleEntitlement('banking');
  const { id } = await context.params;

  const existing = await db.bankRule.findFirst({ where: { id, companyId } });
  if (!existing) {
    return NextResponse.json({ error: 'Rule not found' }, { status: 404 });
  }

  const where = { matchedRuleId: id, statement: { companyId } } as const;
  const [matchedTransactionCount, affectedTransactions] = await Promise.all([
    db.bankTransaction.count({ where }),
    db.bankTransaction.findMany({
      where,
      select: { id: true },
      orderBy: [{ date: 'asc' }, { id: 'asc' }],
      take: 500,
    }),
  ]);

  await db.$transaction(async (tx) => {
    await createAuditLogWithRetry(
      {
        companyId,
        userId,
        action: 'RULE_DELETED',
        entity: 'BankRule',
        entityId: id,
        details: JSON.stringify({
          ruleId: id,
          ruleName: existing.name,
          matchedTransactionCount,
          transactionIds: affectedTransactions.map((t) => t.id),
          transactionIdsTruncated: matchedTransactionCount > affectedTransactions.length,
          provenanceNote:
            'Historical classification retained on the transactions; BankTransaction.matchedRuleId is nulled by the FK (ON DELETE SET NULL).',
        }),
      },
      tx as any,
    );

    await tx.bankRule.delete({ where: { id } });
  });

  return NextResponse.json({ success: true });
});

// ─── POST /api/bank-rules/[id] (action=apply) ──────────────────────
// Apply this single rule to all unmatched transactions.
// Body: { action: 'apply' }
export const POST = apiHandler(async (request: NextRequest, context: RouteContext) => {
  const { userId, companyId } = requireCompanyContext();
  await requireCompanyRole(companyId, ['company_admin']);
  await requireModuleEntitlement('banking');
  const { id } = await context.params;

  const body = await request.json();
  const { action } = body;

  if (action !== 'apply') {
    return NextResponse.json({ error: "Invalid action. Use 'apply'." }, { status: 400 });
  }

  const rule = await db.bankRule.findFirst({
    where: { id, companyId },
  });
  if (!rule) {
    return NextResponse.json({ error: 'Rule not found' }, { status: 404 });
  }

  if (!rule.isActive) {
    return NextResponse.json({ error: 'Cannot apply an inactive rule' }, { status: 400 });
  }

  // Load entity-first context for SOCIO conflict detection
  const efCtx = await loadEntityFirstContext(companyId);

  // Find all unmatched transactions for this company (via statements)
  const companyStatements = await db.bankStatement.findMany({
    where: { companyId: rule.companyId },
    select: { id: true, bankAccountId: true },
  });
  const statementIds = companyStatements.map((s) => s.id);
  const sourceAccounts = new Map(companyStatements.map(s => [s.id, s.bankAccountId]));

  // Match-time guard (§6): transactions governed by an ACTIVE pending human
  // decision never enter the candidate set.
  const unmatchedTransactions = await db.bankTransaction.findMany({
    where: {
      AND: [
        eligibleForClassificationWhere({
          statementId: { in: statementIds },
        }),
        await excludePendingHumanDecisions(db, companyId),
      ],
    },
  });

  // Match transactions in memory
  const matchedIds = unmatchedTransactions
    .filter((tx) =>
      transactionMatchesRule(
        { ...tx, bankAccountId: sourceAccounts.get(tx.statementId) } as Transaction,
        rule as Rule,
        efCtx.knownSocioPatterns,
        efCtx.entityFirstMode,
      ),
    )
    .map((tx) => tx.id);

  // Collect unique dates from matched transactions for fiscal period guard
  const matchedTxs = unmatchedTransactions.filter((t) => matchedIds.includes(t.id));
  const uniqueDates = [...new Set(matchedTxs.map((t) => t.date.toISOString()))];
  for (const dateStr of uniqueDates) {
    await assertActiveFiscalPeriod(companyId, dateStr);
  }

  // Apply in a single transaction — both updateMany + audit log
  let actualMatched = 0;

  if (matchedIds.length > 0) {
    const debitIds: string[] = [];
    const creditIds: string[] = [];

    for (const txId of matchedIds) {
      const tx = unmatchedTransactions.find((t) => t.id === txId);
      if (tx) {
        if (tx.amount < 0) debitIds.push(txId);
        else creditIds.push(txId);
      }
    }

    const result = await db.$transaction(async (tx) => {
      return executeSingleRuleClassificationApply(tx, {
        companyId,
        userId,
        rule: {
          id: rule.id,
          name: rule.name,
          glAccountId: rule.glAccountId,
          debitGlAccountId: rule.debitGlAccountId,
          creditGlAccountId: rule.creditGlAccountId,
        },
        debitIds,
        creditIds,
      });
    });
    actualMatched = result.actualMatched;
  } else {
    await createAuditLogWithRetry({
      companyId,
      userId,
      action: 'RULE_APPLIED',
      entity: 'BankRule',
      entityId: rule.id,
      details: JSON.stringify({ matchedCount: 0, ruleName: rule.name }),
    });
  }

  if (actualMatched < matchedIds.length) {
    logger.warn('[single-rule apply] TOCTOU protection', {
      protected: matchedIds.length - actualMatched,
      total: matchedIds.length,
    });
  }

  return NextResponse.json({
    success: true,
    matched: actualMatched,
    total: unmatchedTransactions.length,
  });
});
