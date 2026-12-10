import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { createAuditLogWithRetry } from '@/lib/audit';
import { assertActiveFiscalPeriod } from '@/lib/fiscal-period-guard';
import { validateDirectionProfile } from '@/lib/services/direction-validation';
import { consultActiveImportRule } from '@/lib/services/rule-precedence-import-resolver';
import {
  IMPORT_AUTHORITY_CONFLICT_ACTION,
  lockBankTransactionsForDecision,
  type AuthorityConflictPayload,
} from '@/lib/services/transaction-invariants';
import {
  bindAuthorityConflictResolutionGrant,
  reclassifyTransaction,
} from '@/lib/services/transaction-reclassification.service';
import { createAdapter, matchAuthorizedPatternWithAuthority } from '@/memory/classification-knowledge';
import type { MemoryPrismaClient, TransactionRunner } from '@/memory/prisma-types';

export const IMPORT_AUTHORITY_CONFLICT_RESOLVED_AUDIT_ACTION =
  'IMPORT_AUTHORITY_CONFLICT_RESOLVED' as const;

export const resolveAuthorityConflictBodySchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('APPLY_RULE') }).strict(),
  z.object({ decision: z.literal('APPLY_PATTERN') }).strict(),
  z
    .object({
      decision: z.literal('MANUAL_GL'),
      glAccountId: z.string().trim().min(1).max(200),
      reason: z.string().trim().min(1).max(500).optional(),
    })
    .strict(),
]);

export type ResolveAuthorityConflictInput = z.infer<typeof resolveAuthorityConflictBodySchema>;

type ConflictValiditySummary = {
  movementEligible: boolean;
  canApplyRule: boolean;
  canApplyPattern: boolean;
  staleReasons: string[];
};

export type AuthorityConflictView = {
  approvalId: string;
  status: string;
  requestedBy: string;
  requestedAt: Date;
  conflictReason: AuthorityConflictPayload['conflictReason'];
  transaction: {
    id: string;
    importHash: string | null;
    statementId: string;
    bankAccountId: string;
    date: Date;
    amount: number;
    description: string;
    reference: string | null;
    glAccountId: string | null;
    matchedRuleId: string | null;
    journalEntryId: string | null;
    isReconciled: boolean;
    isIgnored: boolean;
  };
  ruleCandidate: AuthorityConflictPayload['ruleCandidate'];
  knowledgeCandidate: AuthorityConflictPayload['knowledgeCandidate'];
  validity: ConflictValiditySummary;
};

export type ResolveAuthorityConflictResult =
  | {
      status: 'OK';
      decision: ResolveAuthorityConflictInput['decision'];
      approval: { id: string; status: 'resolved' };
      transaction: {
        id: string;
        date: Date;
        amount: number;
        description: string;
        glAccountId: string | null;
        matchedRuleId?: string | null;
        journalEntryId: string | null;
      };
    }
  | {
      status:
        | 'APPROVAL_NOT_FOUND'
        | 'INVALID_ACTION'
        | 'TENANT_MISMATCH'
        | 'NOT_PENDING'
        | 'MOVEMENT_ALREADY_CLASSIFIED'
        | 'CONFLICT_STALE'
        | 'INVALID_GL_ACCOUNT'
        | 'DIRECTION_PROFILE_MISMATCH';
      detail?: string;
    };

type DbReader = typeof db | Prisma.TransactionClient;

function parseAuthorityConflictPayload(raw: unknown): AuthorityConflictPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Partial<AuthorityConflictPayload>;
  if (
    typeof p.companyId !== 'string' ||
    !p.companyId ||
    typeof p.transactionId !== 'string' ||
    !p.transactionId ||
    typeof p.statementId !== 'string' ||
    typeof p.bankAccountId !== 'string' ||
    typeof p.conflictReason !== 'string' ||
    !p.ruleCandidate ||
    typeof p.ruleCandidate !== 'object' ||
    !p.knowledgeCandidate ||
    typeof p.knowledgeCandidate !== 'object'
  ) {
    return null;
  }
  return p as AuthorityConflictPayload;
}

function getMovementDirection(amount: number): 'debit' | 'credit' | null {
  if (!Number.isFinite(amount) || amount === 0) return null;
  return amount < 0 ? 'debit' : 'credit';
}

function isEligibleMovementRow(row: {
  glAccountId: string | null;
  matchedRuleId: string | null;
  journalEntryId: string | null;
  isReconciled: boolean;
  isIgnored: boolean;
}): boolean {
  return (
    row.glAccountId === null &&
    row.matchedRuleId === null &&
    row.journalEntryId === null &&
    !row.isReconciled &&
    !row.isIgnored
  );
}

async function checkApplyRuleValidity(
  reader: DbReader,
  companyId: string,
  payload: AuthorityConflictPayload,
  bt: {
    id: string;
    date: Date;
    amount: unknown;
    description: string;
    reference: string | null;
    statement: { bankAccountId: string };
  },
): Promise<{ valid: boolean; reason?: string; matchedRuleId?: string; glAccountId?: string }> {
  const { ruleCandidate } = payload;
  if (
    ruleCandidate.status !== 'matched' ||
    !ruleCandidate.matchedRuleId ||
    !ruleCandidate.glAccountId
  ) {
    return { valid: false, reason: `rule_candidate_status_${ruleCandidate.status}` };
  }

  const activeRules = await reader.bankRule.findMany({
    where: { companyId, isActive: true },
    orderBy: [{ priority: 'asc' }, { id: 'asc' }],
  });
  const liveRule = activeRules.find((r) => r.id === ruleCandidate.matchedRuleId);
  if (!liveRule) {
    return { valid: false, reason: 'rule_missing_or_inactive' };
  }

  const consultation = await consultActiveImportRule(
    {
      id: bt.id,
      date: bt.date,
      description: bt.description,
      amount: Number(bt.amount),
      bankAccountId: bt.statement.bankAccountId,
      reference: bt.reference ?? undefined,
    },
    activeRules,
    companyId,
  );

  if (
    consultation.status !== 'matched' ||
    consultation.matchedRuleId !== ruleCandidate.matchedRuleId ||
    consultation.glAccountId !== ruleCandidate.glAccountId
  ) {
    return {
      valid: false,
      reason: `rule_reevaluation_${consultation.status}_or_drifted`,
    };
  }

  const gl = await reader.glAccount.findFirst({
    where: { id: consultation.glAccountId, companyId, isActive: true },
    select: { id: true },
  });
  if (!gl) {
    return { valid: false, reason: 'rule_gl_inactive_or_missing' };
  }

  return {
    valid: true,
    matchedRuleId: consultation.matchedRuleId,
    glAccountId: consultation.glAccountId,
  };
}

async function checkApplyPatternValidity(
  reader: DbReader,
  companyId: string,
  payload: AuthorityConflictPayload,
  bt: {
    amount: unknown;
    description: string;
  },
): Promise<{ valid: boolean; reason?: string; glAccountId?: string }> {
  const { knowledgeCandidate } = payload;
  if (
    knowledgeCandidate.kind !== 's10_authorized_pattern' ||
    !knowledgeCandidate.authorizedPatternId ||
    !knowledgeCandidate.glAccountId
  ) {
    return { valid: false, reason: 'pattern_candidate_not_s10_authorized' };
  }

  const direction = getMovementDirection(Number(bt.amount));
  if (!direction) {
    return { valid: false, reason: 'invalid_movement_direction' };
  }

  const liveItem = await reader.memoryItem.findFirst({
    where: { id: knowledgeCandidate.authorizedPatternId, companyId },
    select: { id: true, status: true, confidence: true },
  });
  if (!liveItem || liveItem.status !== 'active' || liveItem.confidence !== 'certain') {
    return { valid: false, reason: 'authorized_pattern_missing_or_degraded' };
  }

  const adapter = createAdapter(
    reader as unknown as MemoryPrismaClient,
    ((fn: (tx: MemoryPrismaClient) => Promise<unknown>) =>
      fn(reader as unknown as MemoryPrismaClient)) as TransactionRunner,
  );
  const { match, verifiedAuthorization } = await matchAuthorizedPatternWithAuthority(
    adapter,
    companyId,
    knowledgeCandidate.entityId,
    bt.description,
    direction,
  );

  if (
    match.kind !== 'match' ||
    match.confidence !== 'certain' ||
    !verifiedAuthorization ||
    !match.matchedPatternIds.includes(knowledgeCandidate.authorizedPatternId) ||
    match.glAccountId !== knowledgeCandidate.glAccountId
  ) {
    return { valid: false, reason: `pattern_reevaluation_${match.kind}_or_drifted` };
  }

  const gl = await reader.glAccount.findFirst({
    where: { id: match.glAccountId, companyId, isActive: true },
    select: { id: true },
  });
  if (!gl) {
    return { valid: false, reason: 'pattern_gl_inactive_or_missing' };
  }

  return { valid: true, glAccountId: match.glAccountId };
}

async function computeConflictValidity(
  reader: DbReader,
  companyId: string,
  payload: AuthorityConflictPayload,
  bt: {
    id: string;
    date: Date;
    amount: unknown;
    description: string;
    reference: string | null;
    glAccountId: string | null;
    matchedRuleId: string | null;
    journalEntryId: string | null;
    isReconciled: boolean;
    isIgnored: boolean;
    statement: { bankAccountId: string };
  },
): Promise<ConflictValiditySummary> {
  const movementEligible = isEligibleMovementRow(bt);
  const staleReasons: string[] = [];
  if (!movementEligible) {
    staleReasons.push('movement_not_eligible');
  }

  const ruleCheck = await checkApplyRuleValidity(reader, companyId, payload, bt);
  if (!ruleCheck.valid && ruleCheck.reason) {
    staleReasons.push(ruleCheck.reason);
  }

  const patCheck = await checkApplyPatternValidity(reader, companyId, payload, bt);
  if (!patCheck.valid && patCheck.reason) {
    staleReasons.push(patCheck.reason);
  }

  return {
    movementEligible,
    canApplyRule: movementEligible && ruleCheck.valid,
    canApplyPattern: movementEligible && patCheck.valid,
    staleReasons,
  };
}

async function buildConflictView(
  reader: DbReader,
  companyId: string,
  row: {
    id: string;
    companyId: string;
    action: string;
    status: string;
    requestedBy: string;
    requestedAt: Date;
    payload: unknown;
  },
): Promise<AuthorityConflictView | null> {
  if (row.companyId !== companyId || row.action !== IMPORT_AUTHORITY_CONFLICT_ACTION) {
    return null;
  }
  const payload = parseAuthorityConflictPayload(row.payload);
  if (!payload || payload.companyId !== companyId) {
    return null;
  }

  const bt = await reader.bankTransaction.findFirst({
    where: {
      id: payload.transactionId,
      statement: { bankAccount: { companyId } },
    },
    select: {
      id: true,
      importHash: true,
      statementId: true,
      date: true,
      amount: true,
      description: true,
      reference: true,
      glAccountId: true,
      matchedRuleId: true,
      journalEntryId: true,
      isReconciled: true,
      isIgnored: true,
      statement: { select: { bankAccountId: true } },
    },
  });
  if (!bt) {
    return null;
  }

  const validity = await computeConflictViewValidity(reader, companyId, payload, bt);
  return {
    approvalId: row.id,
    status: row.status,
    requestedBy: row.requestedBy,
    requestedAt: row.requestedAt,
    conflictReason: payload.conflictReason,
    transaction: {
      id: bt.id,
      importHash: bt.importHash,
      statementId: bt.statementId,
      bankAccountId: bt.statement.bankAccountId,
      date: bt.date,
      amount: Number(bt.amount),
      description: bt.description,
      reference: bt.reference,
      glAccountId: bt.glAccountId,
      matchedRuleId: bt.matchedRuleId,
      journalEntryId: bt.journalEntryId,
      isReconciled: bt.isReconciled,
      isIgnored: bt.isIgnored,
    },
    ruleCandidate: payload.ruleCandidate,
    knowledgeCandidate: payload.knowledgeCandidate,
    validity,
  };
}

async function computeConflictViewValidity(
  reader: DbReader,
  companyId: string,
  payload: AuthorityConflictPayload,
  bt: {
    id: string;
    date: Date;
    amount: unknown;
    description: string;
    reference: string | null;
    glAccountId: string | null;
    matchedRuleId: string | null;
    journalEntryId: string | null;
    isReconciled: boolean;
    isIgnored: boolean;
    statement: { bankAccountId: string };
  },
): Promise<ConflictValiditySummary> {
  return computeConflictValidity(reader, companyId, payload, bt);
}

export async function listAuthorityConflicts(
  companyId: string,
  opts?: { status?: string; bankAccountId?: string },
): Promise<AuthorityConflictView[]> {
  const statusFilter = opts?.status ?? 'pending';
  const rows = await db.pendingApproval.findMany({
    where: {
      companyId,
      action: IMPORT_AUTHORITY_CONFLICT_ACTION,
      status: statusFilter,
    },
    orderBy: { requestedAt: 'desc' },
  });

  const views: AuthorityConflictView[] = [];
  for (const row of rows) {
    const view = await buildConflictView(db, companyId, row);
    if (!view) continue;
    if (opts?.bankAccountId && view.transaction.bankAccountId !== opts.bankAccountId) {
      continue;
    }
    views.push(view);
  }
  return views;
}

export async function getAuthorityConflictDetail(
  companyId: string,
  approvalId: string,
): Promise<AuthorityConflictView | null> {
  const row = await db.pendingApproval.findFirst({
    where: {
      id: approvalId,
      companyId,
      action: IMPORT_AUTHORITY_CONFLICT_ACTION,
    },
  });
  if (!row) return null;
  return buildConflictView(db, companyId, row);
}

export async function resolveAuthorityConflict(params: {
  companyId: string;
  userId: string;
  approvalId: string;
  input: ResolveAuthorityConflictInput;
}): Promise<ResolveAuthorityConflictResult> {
  const { companyId, userId, approvalId, input } = params;

  return db.$transaction(async (rawTx) => {
    const tx = rawTx as unknown as Prisma.TransactionClient;

    const approval = await tx.pendingApproval.findFirst({
      where: { id: approvalId, companyId },
    });
    if (!approval) {
      return { status: 'APPROVAL_NOT_FOUND' };
    }
    if (approval.action !== IMPORT_AUTHORITY_CONFLICT_ACTION) {
      return { status: 'INVALID_ACTION' };
    }
    if (approval.status !== 'pending') {
      return { status: 'NOT_PENDING' };
    }

    const payload = parseAuthorityConflictPayload(approval.payload);
    if (!payload || payload.companyId !== companyId) {
      return { status: 'TENANT_MISMATCH' };
    }

    // Level 1 + Level 2 lock on the governed movement BEFORE re-reading approval/movement state.
    await lockBankTransactionsForDecision(tx, companyId, [payload.transactionId]);

    const lockedApproval = await tx.pendingApproval.findFirst({
      where: { id: approvalId, companyId, action: IMPORT_AUTHORITY_CONFLICT_ACTION },
      select: { id: true, status: true },
    });
    if (!lockedApproval) {
      return { status: 'APPROVAL_NOT_FOUND' };
    }
    if (lockedApproval.status !== 'pending') {
      return { status: 'NOT_PENDING' };
    }

    const bt = await tx.bankTransaction.findFirst({
      where: {
        id: payload.transactionId,
        statement: { bankAccount: { companyId } },
      },
      select: {
        id: true,
        importHash: true,
        statementId: true,
        date: true,
        amount: true,
        description: true,
        reference: true,
        glAccountId: true,
        matchedRuleId: true,
        journalEntryId: true,
        isReconciled: true,
        isIgnored: true,
        statement: {
          select: {
            bankAccountId: true,
            bankAccount: { select: { companyId: true, glAccountId: true } },
          },
        },
      },
    });
    if (!bt || bt.statement.bankAccount.companyId !== companyId) {
      return { status: 'TENANT_MISMATCH' };
    }
    if (!isEligibleMovementRow(bt)) {
      return { status: 'MOVEMENT_ALREADY_CLASSIFIED' };
    }

    const direction = getMovementDirection(Number(bt.amount));
    if (!direction) {
      return { status: 'CONFLICT_STALE', detail: 'zero_or_invalid_amount' };
    }

    let targetGlAccountId: string;
    let targetMatchedRuleId: string | undefined;
    let traceDecisionSource: 'RULE' | 'KNOWLEDGE' | undefined;

    if (input.decision === 'APPLY_RULE') {
      const check = await checkApplyRuleValidity(tx, companyId, payload, bt);
      if (!check.valid || !check.glAccountId || !check.matchedRuleId) {
        return { status: 'CONFLICT_STALE', detail: check.reason };
      }
      targetGlAccountId = check.glAccountId;
      targetMatchedRuleId = check.matchedRuleId;
      traceDecisionSource = 'RULE';
    } else if (input.decision === 'APPLY_PATTERN') {
      const check = await checkApplyPatternValidity(tx, companyId, payload, bt);
      if (!check.valid || !check.glAccountId) {
        return { status: 'CONFLICT_STALE', detail: check.reason };
      }
      targetGlAccountId = check.glAccountId;
      traceDecisionSource = 'KNOWLEDGE';
    } else {
      const gl = await tx.glAccount.findFirst({
        where: { id: input.glAccountId, companyId, isActive: true },
        select: { id: true },
      });
      if (!gl) {
        return { status: 'INVALID_GL_ACCOUNT' };
      }
      targetGlAccountId = gl.id;
    }

    try {
      await validateDirectionProfile(
        companyId,
        direction === 'debit' ? targetGlAccountId : null,
        direction === 'credit' ? targetGlAccountId : null,
      );
    } catch (err: unknown) {
      return {
        status: 'DIRECTION_PROFILE_MISMATCH',
        detail: err instanceof Error ? err.message : 'Direction profile validation failed',
      };
    }

    await assertActiveFiscalPeriod(companyId, bt.date, tx);

    // Atomic CAS: pending -> resolved. Any competing concurrent writer gets count === 0.
    const cas = await tx.pendingApproval.updateMany({
      where: {
        id: approvalId,
        companyId,
        action: IMPORT_AUTHORITY_CONFLICT_ACTION,
        status: 'pending',
      },
      data: { status: 'resolved' },
    });
    if (cas.count !== 1) {
      return { status: 'NOT_PENDING' };
    }

    bindAuthorityConflictResolutionGrant(tx, {
      approvalId,
      companyId,
      transactionId: bt.id,
      userId,
      decision: input.decision,
      glAccountId: targetGlAccountId,
      matchedRuleId: targetMatchedRuleId ?? null,
    });

    const reclassified = await reclassifyTransaction(
      {
        companyId,
        transactionId: bt.id,
        glAccountId: targetGlAccountId,
        matchedRuleId: targetMatchedRuleId,
        approvalId,
        userId,
        decisionSource: traceDecisionSource,
        learnTreatment: false,
        authorityConflictResolution: {
          approvalId,
          userId,
          decision: input.decision,
        },
      },
      { tx },
    );

    if (reclassified.status !== 'OK') {
      throw new Error(`Authority conflict accounting failed: ${reclassified.status}`);
    }

    // Level 4 chained AuditLog sealed inside the same atomic transaction.
    await createAuditLogWithRetry(
      {
        companyId,
        userId,
        action: IMPORT_AUTHORITY_CONFLICT_RESOLVED_AUDIT_ACTION,
        entity: 'BankTransaction',
        entityId: bt.id,
        details: JSON.stringify({
          approvalId,
          decision: input.decision,
          glAccountId: targetGlAccountId,
          matchedRuleId: targetMatchedRuleId ?? null,
          ...(input.decision === 'MANUAL_GL' && input.reason ? { reason: input.reason } : {}),
        }),
      },
      tx,
    );

    return {
      status: 'OK',
      decision: input.decision,
      approval: { id: approvalId, status: 'resolved' },
      transaction: reclassified.transaction,
    };
  });
}
