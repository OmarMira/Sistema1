import { Prisma } from '@prisma/client';
import { createAuditLogWithRetry } from '@/lib/audit';

export const ELIGIBLE_FOR_CLASSIFICATION_FILTER = Object.freeze({
  isReconciled: false,
  isIgnored: false,
  journalEntryId: null,
  matchedRuleId: null,
  glAccountId: null,
}) satisfies Prisma.BankTransactionWhereInput;

export function eligibleForClassificationWhere(
  extra: Prisma.BankTransactionWhereInput = {},
): Prisma.BankTransactionWhereInput {
  return {
    AND: [ELIGIBLE_FOR_CLASSIFICATION_FILTER, extra],
  };
}

export const AI_CLASSIFICATION_PROPOSAL_ACTION = 'ai_classification_proposal' as const;
export const IMPORT_AUTHORITY_CONFLICT_ACTION = 'import_authority_conflict' as const;
export const IMPORT_AUTHORITY_CONFLICT_AUDIT_ACTION = 'IMPORT_AUTHORITY_CONFLICT' as const;
export const IMPORT_RULE_OVER_LEGACY_KE_DIVERGENCE_ACTION =
  'IMPORT_RULE_OVER_LEGACY_KE_DIVERGENCE' as const;

export const PENDING_HUMAN_DECISION_ACTIONS = [
  AI_CLASSIFICATION_PROPOSAL_ACTION,
  IMPORT_AUTHORITY_CONFLICT_ACTION,
] as const;

export interface PendingHumanDecisionRefs {
  importHashes: string[];
  transactionIds: string[];
}

export interface LockedBankTransactionRow {
  id: string;
  importHash: string | null;
  glAccountId: string | null;
  matchedRuleId: string | null;
  journalEntryId: string | null;
  isReconciled: boolean;
  isIgnored: boolean;
}

export interface AuthorityConflictPayload {
  transactionId: string;
  importHash: string | null;
  statementId: string;
  bankAccountId: string;
  companyId: string;
  conflictReason:
    | 'rule_vs_authorized_pattern'
    | 'rule_engine_ambiguous_vs_knowledge'
    | 'active_rule_missing_effective_gl_vs_knowledge'
    | 'rule_engine_unavailable_vs_knowledge';
  ruleCandidate: {
    engineMode: 'legacy' | 'precedence' | 'v2';
    status: 'matched' | 'no_match' | 'ambiguous' | 'invalid' | 'unavailable';
    matchedRuleId: string | null;
    glAccountId: string | null;
    candidateRuleIds: string[];
    reason: string;
    errorCode?: string;
  };
  knowledgeCandidate: {
    kind: 'legacy_certain' | 's10_authorized_pattern';
    entityId: string;
    memoryItemId: string | null;
    authorizedPatternId: string | null;
    glAccountId: string;
  };
  status: 'pending_human_decision';
}

export interface CreateAuthorityConflictInput {
  companyId: string;
  userId: string;
  knowledgeId?: string | null;
  transactionId: string;
  importHash: string | null;
  statementId: string;
  bankAccountId: string;
  conflictReason: AuthorityConflictPayload['conflictReason'];
  ruleCandidate: AuthorityConflictPayload['ruleCandidate'];
  knowledgeCandidate: AuthorityConflictPayload['knowledgeCandidate'];
}

export function canonicalDecisionLockKey(companyId: string, key: string): string {
  return `tx-decision:${companyId}:${key}`;
}

type LockExecutor = {
  $queryRaw?(query: TemplateStringsArray | Prisma.Sql, ...values: unknown[]): Promise<unknown>;
  bankTransaction?: {
    findMany(args: {
      where: { id: { in: string[] }; statement: { bankAccount: { companyId: string } } };
      select: { id: true; importHash: true };
    }): Promise<Array<{ id: string; importHash: string | null }>>;
  };
};

type PendingApprovalReader = {
  pendingApproval?: {
    findMany(args: {
      where: {
        companyId: string;
        action: { in: string[] };
        status: string;
      };
      select: { action: true; payload: true };
    }): Promise<Array<{ action: string; payload: Prisma.JsonValue }>>;
  };
};

/**
 * Level 1 lock: acquires transaction-scoped PostgreSQL advisory locks in strict
 * ascending lexicographical order to prevent circular waits.
 * Never swallows lock errors when running against a real Prisma executor.
 */
export async function lockBankTransactionDecisions(
  executor: LockExecutor,
  companyId: string,
  keys: readonly string[],
): Promise<void> {
  if (typeof executor?.$queryRaw !== 'function') return;

  const uniqueKeys = Array.from(
    new Set(keys.filter((k): k is string => typeof k === 'string' && k.length > 0)),
  ).sort();

  for (const key of uniqueKeys) {
    const lockKey = canonicalDecisionLockKey(companyId, key);
    await executor.$queryRaw(
      Prisma.sql`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
    );
  }
}

/**
 * Level 1 → Level 2 lock sequence for one or more BankTransactions:
 *   1. Acquire `pg_advisory_xact_lock` on canonical `(companyId, importHash ?? id)` keys (sorted).
 *   2. Acquire `SELECT ... FOR UPDATE OF bt` ordered by `bt.id ASC`.
 * Under PostgreSQL ReadCommitted, subsequent queries in the same transaction read
 * freshly committed PendingApproval and BankTransaction state.
 */
export async function lockBankTransactionsForDecision(
  executor: LockExecutor,
  companyId: string,
  transactionIds: readonly string[],
): Promise<LockedBankTransactionRow[]> {
  if (typeof executor?.$queryRaw !== 'function') return [];

  const uniqueIds = Array.from(
    new Set(transactionIds.filter((id): id is string => typeof id === 'string' && id.length > 0)),
  ).sort();
  if (uniqueIds.length === 0) return [];

  const existingRefs = executor.bankTransaction?.findMany
    ? await executor.bankTransaction.findMany({
        where: { id: { in: uniqueIds }, statement: { bankAccount: { companyId } } },
        select: { id: true, importHash: true },
      })
    : [];

  const keyById = new Map<string, string>();
  for (const row of existingRefs) {
    keyById.set(row.id, row.importHash ?? row.id);
  }
  const lockKeys = uniqueIds.map((id) => keyById.get(id) ?? id);

  await lockBankTransactionDecisions(executor, companyId, lockKeys);

  const lockedRows = (await executor.$queryRaw(
    Prisma.sql`
      SELECT bt.id, bt."importHash", bt."glAccountId", bt."matchedRuleId", bt."journalEntryId", bt."isReconciled", bt."isIgnored"
      FROM "BankTransaction" bt
      INNER JOIN "BankStatement" bs ON bs.id = bt."statementId"
      INNER JOIN "BankAccount" ba ON ba.id = bs."bankAccountId"
      WHERE ba."companyId" = ${companyId}
        AND bt.id IN (${Prisma.join(uniqueIds)})
      ORDER BY bt.id ASC
      FOR UPDATE OF bt
    `,
  )) as LockedBankTransactionRow[];

  return lockedRows;
}

/**
 * Reads all ACTIVE pending human decisions (`ai_classification_proposal` and
 * `import_authority_conflict`) for `companyId`, returning both `importHash` and
 * persisted `BankTransaction.id` anchors.
 */
export async function loadPendingHumanDecisionRefs(
  executor: PendingApprovalReader,
  companyId: string,
): Promise<PendingHumanDecisionRefs> {
  if (typeof executor?.pendingApproval?.findMany !== 'function') {
    return { importHashes: [], transactionIds: [] };
  }

  const rows = await executor.pendingApproval.findMany({
    where: {
      companyId,
      action: { in: [...PENDING_HUMAN_DECISION_ACTIONS] },
      status: 'pending',
    },
    select: { action: true, payload: true },
  });

  const importHashes = new Set<string>();
  const transactionIds = new Set<string>();

  for (const row of rows) {
    const payload = row.payload as { transactionId?: unknown; importHash?: unknown } | null;
    if (typeof payload?.importHash === 'string' && payload.importHash.length > 0) {
      importHashes.add(payload.importHash);
    }
    if (typeof payload?.transactionId === 'string' && payload.transactionId.length > 0) {
      if (row.action === IMPORT_AUTHORITY_CONFLICT_ACTION) {
        transactionIds.add(payload.transactionId);
      } else {
        // Legacy ai_classification_proposal stores importHash in payload.transactionId.
        importHashes.add(payload.transactionId);
      }
    }
  }

  return {
    importHashes: Array.from(importHashes),
    transactionIds: Array.from(transactionIds),
  };
}

export async function loadPendingHumanDecisionImportHashes(
  executor: PendingApprovalReader,
  companyId: string,
): Promise<string[]> {
  const refs = await loadPendingHumanDecisionRefs(executor, companyId);
  return Array.from(new Set([...refs.importHashes, ...refs.transactionIds]));
}

export function withoutPendingHumanDecision(
  refs: readonly string[] | PendingHumanDecisionRefs,
): Prisma.BankTransactionWhereInput {
  const normalized: PendingHumanDecisionRefs = Array.isArray(refs)
    ? { importHashes: [...refs], transactionIds: [] }
    : (refs as PendingHumanDecisionRefs);

  const clauses: Prisma.BankTransactionWhereInput[] = [];

  if (normalized.importHashes.length > 0) {
    // importHash is nullable (NULL for non-imported rows) — preserve NULL rows.
    clauses.push({
      OR: [{ importHash: null }, { importHash: { notIn: normalized.importHashes } }],
    });
  }

  if (normalized.transactionIds.length > 0) {
    clauses.push({
      id: { notIn: normalized.transactionIds },
    });
  }

  if (clauses.length === 0) return {};
  if (clauses.length === 1) return clauses[0]!;
  return { AND: clauses };
}

function buildAuthorityConflictPayload(
  input: CreateAuthorityConflictInput,
): AuthorityConflictPayload {
  return {
    transactionId: input.transactionId,
    importHash: input.importHash,
    statementId: input.statementId,
    bankAccountId: input.bankAccountId,
    companyId: input.companyId,
    conflictReason: input.conflictReason,
    ruleCandidate: input.ruleCandidate,
    knowledgeCandidate: input.knowledgeCandidate,
    status: 'pending_human_decision',
  };
}

export interface BatchConflictCreateResult {
  createdConflicts: Array<{
    approvalId: string;
    payload: AuthorityConflictPayload;
    userId: string;
    entityId: string;
  }>;
  skipped: Array<{
    transactionId: string;
    reason: 'already_classified' | 'already_exists' | 'not_found';
    approvalId?: string;
  }>;
}

/**
 * Batch creation (Level 1 + Level 2 + PendingApproval) WITHOUT acquiring Level 4
 * `audit:chain-tail`, allowing callers like ImportService to issue JournalEntry
 * (Level 3) and chained AuditLogs (Level 4) in strictly ascending lock order.
 */
export async function createAuthorityConflictsBatchIfEligible(
  tx: Prisma.TransactionClient,
  companyId: string,
  items: readonly CreateAuthorityConflictInput[],
): Promise<BatchConflictCreateResult> {
  if (items.length === 0) {
    return { createdConflicts: [], skipped: [] };
  }

  const orderedItems = [...items].sort((a, b) => a.transactionId.localeCompare(b.transactionId));
  const lockedRows = await lockBankTransactionsForDecision(
    tx as unknown as LockExecutor,
    companyId,
    orderedItems.map((i) => i.transactionId),
  );
  const lockedById = new Map(lockedRows.map((row) => [row.id, row]));

  const existingApprovals = await tx.pendingApproval.findMany({
    where: {
      companyId,
      action: IMPORT_AUTHORITY_CONFLICT_ACTION,
      status: 'pending',
    },
    select: { id: true, payload: true },
  });

  const existingApprovalByKey = new Map<string, string>();
  for (const approval of existingApprovals) {
    const payload = approval.payload as { transactionId?: unknown; importHash?: unknown } | null;
    if (typeof payload?.transactionId === 'string') {
      existingApprovalByKey.set(`tx:${payload.transactionId}`, approval.id);
    }
    if (typeof payload?.importHash === 'string') {
      existingApprovalByKey.set(`hash:${payload.importHash}`, approval.id);
    }
  }

  const createdConflicts: BatchConflictCreateResult['createdConflicts'] = [];
  const skipped: BatchConflictCreateResult['skipped'] = [];

  for (const item of orderedItems) {
    const row = lockedById.get(item.transactionId);
    if (!row) {
      skipped.push({ transactionId: item.transactionId, reason: 'not_found' });
      continue;
    }

    if (
      row.glAccountId !== null ||
      row.matchedRuleId !== null ||
      row.journalEntryId !== null ||
      row.isReconciled ||
      row.isIgnored
    ) {
      skipped.push({ transactionId: item.transactionId, reason: 'already_classified' });
      continue;
    }

    const dupId =
      existingApprovalByKey.get(`tx:${item.transactionId}`) ??
      (item.importHash ? existingApprovalByKey.get(`hash:${item.importHash}`) : undefined);
    if (dupId) {
      skipped.push({
        transactionId: item.transactionId,
        reason: 'already_exists',
        approvalId: dupId,
      });
      continue;
    }

    const payload = buildAuthorityConflictPayload(item);
    const created = await tx.pendingApproval.create({
      data: {
        companyId,
        knowledgeId: item.knowledgeId ?? null,
        action: IMPORT_AUTHORITY_CONFLICT_ACTION,
        payload: payload as unknown as Prisma.InputJsonValue,
        requestedBy: item.userId,
        status: 'pending',
      },
      select: { id: true },
    });

    existingApprovalByKey.set(`tx:${item.transactionId}`, created.id);
    if (item.importHash) {
      existingApprovalByKey.set(`hash:${item.importHash}`, created.id);
    }

    createdConflicts.push({
      approvalId: created.id,
      payload,
      userId: item.userId,
      entityId: item.transactionId,
    });
  }

  return { createdConflicts, skipped };
}

/**
 * Single-row conflict creation acquiring Level 1 → Level 2 → PendingApproval → Level 4
 * (`audit:chain-tail`) atomically inside `tx`. Refuses creation if the movement
 * was already classified/posted or already has an open conflict.
 */
export async function createAuthorityConflictIfEligible(
  tx: Prisma.TransactionClient,
  input: CreateAuthorityConflictInput,
): Promise<{
  created: boolean;
  reason: 'created' | 'already_classified' | 'already_exists' | 'not_found';
  approvalId?: string;
}> {
  const batch = await createAuthorityConflictsBatchIfEligible(tx, input.companyId, [input]);
  if (batch.skipped.length > 0) {
    const s = batch.skipped[0]!;
    return { created: false, reason: s.reason, approvalId: s.approvalId };
  }

  const created = batch.createdConflicts[0]!;
  await createAuditLogWithRetry(
    {
      companyId: input.companyId,
      userId: input.userId,
      action: IMPORT_AUTHORITY_CONFLICT_AUDIT_ACTION,
      entity: 'BankTransaction',
      entityId: created.entityId,
      details: JSON.stringify({ approvalId: created.approvalId, ...created.payload }),
    },
    tx,
  );

  return { created: true, reason: 'created', approvalId: created.approvalId };
}
