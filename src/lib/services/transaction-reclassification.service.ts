import { db } from '@/lib/db';
import { AppError } from '@/lib/api-error';
import { isUnclassifiedMovement, requiresMovementBreakdown } from './movement-breakdown-policy';
import { assertActiveFiscalPeriod } from '@/lib/fiscal-period-guard';
import { JournalEntryService } from '@/lib/services/journal-entry.service';
import { logger } from '@/lib/logger';
import {
  createAdapter,
  learnEntityTreatment,
  recordClassificationObservation,
  recordRuleExecutionEvidence,
  detectConflictingPattern,
  evolveClassificationConfidence,
  degradeKnowledgeOnConflict,
  isKnowledgeImplicatedByPendingConflict,
  isConflictResolved,
  type CorrectionSource,
} from '@/memory/classification-knowledge';
import { resolveEntity } from '@/memory/entity-resolution';
import { confirmEntityIdentity } from '@/internal/company-knowledge/entity/service';
import type { EntityType } from '@/internal/company-knowledge/entity/types';
import type { Prisma } from '@prisma/client';
import {
  recordFinalDecisionTrace,
  type DecisionSource,
} from '@/lib/final-decision-trace';
import {
  IMPORT_AUTHORITY_CONFLICT_ACTION,
  lockBankTransactionsForDecision,
} from '@/lib/services/transaction-invariants';

// ─── S10 1B.2A — transaction reclassification authority ──────────
// Single server authority for: tenant-scoped lookup → GL validation →
// fiscal guard → journal void/repost → Knowledge Engine learning.
// Extracted verbatim from PATCH /api/transactions/[id]; that route is
// now a thin HTTP boundary over this function. Future consumers
// (e.g. ai_classification_proposal) invoke this directly — no HTTP
// hop, no duplicated domain sequence.
//
// Deliberately does NOT receive Request/Response, session, or actor:
// the certified PATCH logic never used them (userId was destructured
// but unused).
//
// S10 1B.2B.1: optional `options.tx` joins an EXISTING caller-owned
// transaction (never a nested db.$transaction). KE learning then runs
// ONLY through the returned once-guarded post-commit hook — never
// inside the open transaction (accounting commits first; KE failure
// never reverts the books).

export type ReclassifyTransactionInput = {
  companyId: string;
  transactionId: string;
  glAccountId: string;
  confirmedEntity?: {
    canonicalName: string;
    entityType: EntityType;
  };
  /**
   * §GAP8-2A — provenance of the correction. The UI/API only propagate
   * this context; learning stays in this authority. Defaults to
   * 'user_correction' so every existing caller is unchanged. Neither
   * value alters gates, confidence, tenant scope, or commit ordering.
   */
  source?: CorrectionSource;
  /**
   * §GAP8-2E — final decision source for the AuditLog lifecycle trace.
   * AI approval consumer passes 'AI_HUMAN_APPROVED' + approvalId; when
   * omitted it is derived from `source` (user_correction → USER_CORRECTION,
   * import_correction → IMPORT_CORRECTION).
   */
  decisionSource?: 'AI_HUMAN_APPROVED' | 'RULE' | 'KNOWLEDGE';
  approvalId?: string;
  userId?: string | null;
  matchedRuleId?: string | null;
  authorityConflictResolution?: {
    approvalId: string;
    userId: string;
    decision: 'APPLY_RULE' | 'APPLY_PATTERN' | 'MANUAL_GL';
  };
  /**
   * BR-04 part 3 — implicit learning separation.
   *
   * Correcting ONE transaction must not authorize teaching a reusable
   * treatment for the whole entity. This field carries the caller's DECLARED
   * intent (derived at the HTTP boundary from an explicit
   * `confirmTreatmentForEntity` value, never from `source`) and is NOT
   * permission on its own: the only accepted authorization is a human decision
   * validated by the server, and that channel does not exist yet (deferred
   * confirm-meaning; no actor column, no new endpoint).
   *
   * Omitted → the post-commit Knowledge Engine phase is skipped (deny by
   * default). The individual accounting correction — GL account, journal
   * void/repost, FINAL_DECISION_SOURCE trace — is applied either way.
   */
  learnTreatment?: boolean;
};

/**
 * BR-04 part 3 — the explicit, non-silent refusal used by the HTTP boundary
 * when a request declares a learning intent that the server cannot validate.
 */
export const TREATMENT_LEARNING_REQUIRES_SERVER_AUTHORIZATION =
  'Reusable entity knowledge requires a server-validated human authorization';

export type ConflictResolutionDecisionType =
  | 'APPLY_RULE'
  | 'APPLY_PATTERN'
  | 'MANUAL_GL';

export type AuthorityConflictResolutionBinding = {
  approvalId: string;
  companyId: string;
  transactionId: string;
  userId: string;
  decision: ConflictResolutionDecisionType;
  glAccountId: string;
  matchedRuleId?: string | null;
};

type BoundGrantRecord = AuthorityConflictResolutionBinding & { consumed: boolean };
const boundConflictResolutionGrants = new WeakMap<object, Map<string, BoundGrantRecord>>();

function conflictGrantKey(companyId: string, transactionId: string, approvalId: string): string {
  return `${companyId}::${transactionId}::${approvalId}`;
}

export function bindAuthorityConflictResolutionGrant(
  tx: Prisma.TransactionClient,
  binding: AuthorityConflictResolutionBinding,
): void {
  if (
    !binding.approvalId ||
    !binding.companyId ||
    !binding.transactionId ||
    !binding.userId ||
    binding.userId === 'anonymous'
  ) {
    throw new AppError(403, 'Invalid authority conflict resolution binding', 'FORBIDDEN');
  }
  let map = boundConflictResolutionGrants.get(tx as unknown as object);
  if (!map) {
    map = new Map<string, BoundGrantRecord>();
    boundConflictResolutionGrants.set(tx as unknown as object, map);
  }
  map.set(conflictGrantKey(binding.companyId, binding.transactionId, binding.approvalId), {
    ...binding,
    consumed: false,
  });
}

async function assertNoPendingAuthorityConflict(
  tx: Prisma.TransactionClient,
  companyId: string,
  transactionId: string,
  importHash: string | null | undefined,
): Promise<void> {
  const pendingClient = (tx as unknown as {
    pendingApproval?: {
      findFirst?: (args: Record<string, unknown>) => Promise<unknown>;
      findMany?: (args: Record<string, unknown>) => Promise<Array<{ payload: unknown }>>;
    };
  }).pendingApproval;
  if (!pendingClient) return;

  if (typeof pendingClient.findFirst === 'function') {
    const conflict = await pendingClient.findFirst({
      where: {
        companyId,
        action: IMPORT_AUTHORITY_CONFLICT_ACTION,
        status: 'pending',
        OR: [
          { payload: { path: ['transactionId'], equals: transactionId } },
          ...(importHash
            ? [
                { payload: { path: ['importHash'], equals: importHash } },
                { payload: { path: ['transactionId'], equals: importHash } },
              ]
            : []),
        ],
      },
      select: { id: true },
    });
    if (conflict) {
      throw new AppError(
        409,
        'Resolve the pending authority conflict through its review flow first',
        'AUTHORITY_CONFLICT_PENDING',
      );
    }
    return;
  }

  if (typeof pendingClient.findMany === 'function') {
    const rows = await pendingClient.findMany({
      where: {
        companyId,
        action: IMPORT_AUTHORITY_CONFLICT_ACTION,
        status: 'pending',
      },
      select: { payload: true },
    });
    const matched = rows.some((row) => {
      const p = row.payload as { transactionId?: unknown; importHash?: unknown } | null;
      return (
        p?.transactionId === transactionId ||
        (Boolean(importHash) && (p?.importHash === importHash || p?.transactionId === importHash))
      );
    });
    if (matched) {
      throw new AppError(
        409,
        'Resolve the pending authority conflict through its review flow first',
        'AUTHORITY_CONFLICT_PENDING',
      );
    }
  }
}

async function verifyAndConsumeConflictResolutionGrant(
  tx: Prisma.TransactionClient,
  ctx: AccountingPhaseContext,
): Promise<void> {
  const res = ctx.authorityConflictResolution;
  if (!res) return;

  const map = boundConflictResolutionGrants.get(tx as unknown as object);
  const key = conflictGrantKey(ctx.companyId, ctx.transactionId, res.approvalId);
  const grant = map?.get(key);
  if (
    !grant ||
    grant.consumed ||
    grant.userId !== res.userId ||
    grant.decision !== res.decision ||
    grant.glAccountId !== ctx.glAccountId ||
    (grant.matchedRuleId ?? null) !== (ctx.matchedRuleId ?? null)
  ) {
    throw new AppError(
      403,
      'Missing or mismatched authority conflict resolution grant',
      'AUTHORITY_CONFLICT_RESOLUTION_REQUIRED',
    );
  }
  grant.consumed = true;

  const approval = await tx.pendingApproval.findFirst({
    where: {
      id: res.approvalId,
      companyId: ctx.companyId,
      action: IMPORT_AUTHORITY_CONFLICT_ACTION,
    },
    select: { status: true, payload: true },
  });
  if (!approval || approval.status !== 'resolved') {
    throw new AppError(
      409,
      'Authority conflict approval must be resolved atomically inside the same transaction',
      'AUTHORITY_CONFLICT_RESOLUTION_REQUIRED',
    );
  }

  const payload = approval.payload as {
    companyId?: unknown;
    transactionId?: unknown;
    ruleCandidate?: { matchedRuleId?: unknown; glAccountId?: unknown };
    knowledgeCandidate?: { glAccountId?: unknown };
  } | null;

  if (
    !payload ||
    payload.companyId !== ctx.companyId ||
    payload.transactionId !== ctx.transactionId
  ) {
    throw new AppError(403, 'Authority conflict payload mismatch', 'FORBIDDEN');
  }

  if (res.decision === 'APPLY_RULE') {
    if (
      payload.ruleCandidate?.glAccountId !== ctx.glAccountId ||
      payload.ruleCandidate?.matchedRuleId !== ctx.matchedRuleId
    ) {
      throw new AppError(409, 'APPLY_RULE target does not match conflict payload', 'CONFLICT_STALE');
    }
  } else if (res.decision === 'APPLY_PATTERN') {
    if (payload.knowledgeCandidate?.glAccountId !== ctx.glAccountId || ctx.matchedRuleId) {
      throw new AppError(409, 'APPLY_PATTERN target does not match conflict payload', 'CONFLICT_STALE');
    }
  } else if (res.decision === 'MANUAL_GL' && ctx.matchedRuleId) {
    throw new AppError(400, 'MANUAL_GL cannot assign a matchedRuleId', 'VALIDATION_ERROR');
  }
}

/**
 * Resolve whether this reclassification may write REUSABLE entity knowledge
 * (treatment creation/replacement plus its confidence promotion).
 *
 * Deny by default. A declared intent is never the authorization: reading a
 * request-body value as permission would recreate exactly the lumping this
 * intervention removes. The single place a future server-validated human
 * confirmation may be consulted is here — and only from a server-side
 * decision, never from a request body or from the correction's `source`.
 */
function isTreatmentLearningAuthorized(
  declared: ReclassifyTransactionInput['learnTreatment'],
): boolean {
  if (declared !== true) return false;
  // `true` is recorded as intent only: no server-validated human authorization
  // channel exists in this intervention, so it authorizes nothing.
  return false;
}

export type ReclassifyTransactionOptions = {
  /**
   * Caller-owned, ALREADY-OPEN transaction. The accounting phase joins
   * it (no nested db.$transaction) and Knowledge Engine learning is
   * deferred to the returned `runPostCommitLearning` hook: the caller
   * awaits it exactly once AFTER its own commit — never while the
   * transaction is still open. A KE failure never rolls back the books.
   */
  tx?: Prisma.TransactionClient;
};

// ─── KE-EVOL-002 secondary confidence helpers ───────────────────
// Confidence is a SECONDARY KE operation after accounting success.
// Failures are logged with an explicit stage and never revert the
// already-committed accounting correction.

function logConfidenceFailure(
  stage: 'confidence_promotion' | 'confidence_degradation',
  context: {
    transactionId: string;
    companyId: string;
    entityId: string;
    error: string;
  },
  severity: 'warn' | 'error' = 'warn',
): void {
  const message = `[KE] Confidence ${stage === 'confidence_promotion' ? 'promotion' : 'degradation'} failed — accounting correction stands`;
  if (severity === 'error') {
    logger.error(message, {
      ...context,
      stage,
    });
  } else {
    logger.warn(message, {
      ...context,
      stage,
    });
  }
}

/** Promote the confirmed exact treatment to certain (human_confirmation). */
async function promoteConfirmedTreatment(
  itemId: string,
  transactionId: string,
  companyId: string,
  entityId: string,
): Promise<void> {
  // KE-EVOL-005 defect fix: a correction against an exact treatment that is
  // implicated by ANY pending conflict must NOT promote it to certain —
  // promoting would be silently re-degraded by the unresolved conflict in
  // the same request (promote→detect→degrade fight). The knowledge stays
  // uncertain until ALL pending conflicts implicating it are resolved and
  // an explicit human rehabilitation happens.
  const implicated = await isKnowledgeImplicatedByPendingConflict(
    createAdapter(db, (fn) => db.$transaction(fn)),
    companyId,
    itemId,
  );
  if (implicated.implicated) {
    logger.info('[KE] Promotion skipped — exact treatment implicated by pending conflict', {
      transactionId,
      companyId,
      entityId,
      itemId,
      stage: 'confidence_promotion',
    });
    return;
  }
  const result = await evolveClassificationConfidence(
    createAdapter(db, (fn) => db.$transaction(fn)),
    companyId,
    itemId,
    'certain',
    'human_confirmation',
  );
  if (result.status === 'ERROR') {
    logConfidenceFailure('confidence_promotion', {
      transactionId,
      companyId,
      entityId,
      error: result.error,
    });
  } else if (result.status === 'NOT_FOUND') {
    // Internal anomaly: the itemId comes from a successful learnEntityTreatment
    // in the same request, so a missing item means knowledge-state corruption.
    // Observable at error severity; the accounting transaction stands and the
    // HTTP response contract is unchanged (no throw, no retry, no rollback).
    logConfidenceFailure(
      'confidence_promotion',
      {
        transactionId,
        companyId,
        entityId,
        error: 'item_not_found',
      },
      'error',
    );
  }
}

/** Degrade knowledge questioned by a persisted deterministic conflict. */
async function degradeOnPersistedConflict(
  conflictId: string,
  transactionId: string,
  companyId: string,
  entityId: string,
): Promise<void> {
  // KE-EVOL-005 defect fix: when detection returns ALREADY_RECORDED for a
  // conflict that has ALREADY been explicitly resolved by a human, the
  // same-identity re-detection must NOT re-degrade the knowledge — a
  // resolved conflict is no longer active evidence (post-resolution
  // re-degrade fight). A GENUINELY NEW post-resolution conflict (its own
  // new conflictItemId, no resolution record) still degrades normally.
  let resolved = false;
  try {
    const resolvedCheck = await isConflictResolved(
      createAdapter(db, (fn) => db.$transaction(fn)),
      companyId,
      conflictId,
    );
    resolved = resolvedCheck.resolved;
  } catch (resolutionCheckError) {
    logger.warn('[KE] Conflict resolution check failed — degradation proceeds (conflict treated as pending)', {
      transactionId,
      companyId,
      entityId,
      conflictId,
      stage: 'conflict_resolution_check',
      error: resolutionCheckError instanceof Error ? resolutionCheckError.message : String(resolutionCheckError),
    });
  }
  if (resolved) {
    return;
  }
  const degrade = await degradeKnowledgeOnConflict(
    createAdapter(db, (fn) => db.$transaction(fn)),
    companyId,
    conflictId,
  );
  if (degrade.status === 'ERROR') {
    logConfidenceFailure('confidence_degradation', {
      transactionId,
      companyId,
      entityId,
      error: degrade.error,
    });
  }
}

// ─── S10 1B.2B.1 — accounting phase ──────────────────────────────────────
// Runs entirely inside the provided transaction client: the caller
// decides the commit scope (autonomous db.$transaction, or an external
// caller-owned transaction via options.tx). Sequence is the certified
// 1B.2A one: void/repost → GL update → journal creation.

type AccountingPhaseContext = {
  companyId: string;
  transactionId: string;
  glAccountId: string;
  importHash: string | null;
  journalEntryId: string | null;
  bankGlAccountId: string | null;
  // §GAP8-2E — final decision source trace (written in the same tx).
  finalDecisionSource: DecisionSource;
  approvalId?: string;
  userId?: string | null;
  matchedRuleId?: string | null;
  authorityConflictResolution?: {
    approvalId: string;
    userId: string;
    decision: ConflictResolutionDecisionType;
  };
};

async function executeAccountingPhase(
  tx: Prisma.TransactionClient,
  ctx: AccountingPhaseContext,
) {
  const { companyId, transactionId, glAccountId, journalEntryId, bankGlAccountId } = ctx;

  // Level 1 + Level 2 lock on the target transaction before any conflict check or write.
  const lockedRows = await lockBankTransactionsForDecision(tx, companyId, [transactionId]);
  const effectiveImportHash = lockedRows[0]?.importHash ?? ctx.importHash ?? null;

  // Enforce open-conflict guard on BOTH autonomous and external options.tx invocations.
  await assertNoPendingAuthorityConflict(tx, companyId, transactionId, effectiveImportHash);

  if (ctx.authorityConflictResolution) {
    const locked = lockedRows[0];
    if (
      locked &&
      (locked.glAccountId !== null ||
        locked.matchedRuleId !== null ||
        locked.journalEntryId !== null ||
        locked.isReconciled ||
        locked.isIgnored)
    ) {
      throw new AppError(409, 'Movement is already classified or reconciled', 'MOVEMENT_ALREADY_CLASSIFIED');
    }
    await verifyAndConsumeConflictResolutionGrant(tx, ctx);
  }

  // If transaction already has a journal entry, void it and unlink it first,
  // otherwise the previous posted entry keeps counting toward GL balances
  // and the new one double-counts the same economic event.
  if (journalEntryId) {
    const oldEntryLines = await tx.journalLine.findMany({
      where: { entryId: journalEntryId },
      select: { glAccountId: true },
    });
    await tx.journalEntry.update({
      where: { id: journalEntryId },
      data: { status: 'void' },
    });
    const affectedGlIds = [...new Set(oldEntryLines.map((l) => l.glAccountId))];
    for (const glId of affectedGlIds) {
      await JournalEntryService.recalculateBalance(tx, glId);
    }
    await tx.bankTransaction.update({
      where: { id: transactionId },
      data: { journalEntryId: null },
    });
  }

  // Update the transaction with the new GL account (and matchedRuleId when authorized by APPLY_RULE)
  const updated = await tx.bankTransaction.update({
    where: { id: transactionId },
    data: {
      glAccountId,
      ...(ctx.matchedRuleId ? { matchedRuleId: ctx.matchedRuleId } : {}),
    },
    select: {
      id: true,
      date: true,
      amount: true,
      description: true,
      glAccountId: true,
      matchedRuleId: true,
      journalEntryId: true,
    },
  });

  // §GAP8-2E — final decision source trace (same tx = atomic with the GL
  // update). USER_CORRECTION / IMPORT_CORRECTION / AI_HUMAN_APPROVED / RULE / KNOWLEDGE.
  await recordFinalDecisionTrace(
    {
      companyId,
      transactionId,
      source: ctx.finalDecisionSource,
      approvalId: ctx.approvalId,
      userId: ctx.userId ?? undefined,
      matchedRuleId: ctx.matchedRuleId ?? undefined,
    },
    tx,
  );

  // Normalize amount once so BOTH modes return the same contract: the
  // extended client already computes `number`; a caller-provided raw
  // TransactionClient returns Prisma.Decimal.
  const result = { ...updated, amount: Number(updated.amount) };

  // Create the journal entry if the bank account has a GL account linked
  if (bankGlAccountId) {
    const entryId = await JournalEntryService.createFromBankTransaction(tx, {
      bankTxId: result.id,
      bankTxDate: result.date,
      bankTxAmount: result.amount,
      bankTxDescription: result.description,
      bankGlAccountId,
      counterpartyGlAccountId: glAccountId,
      companyId,
    });
    result.journalEntryId = entryId;
  }

  return result;
}

// ─── S10 1B.2B.1 — post-commit KE hook ───────────────────────────────────

type KnowledgeEnginePhaseContext = {
  companyId: string;
  transactionId: string;
  glAccountId: string;
  confirmedEntity?: ReclassifyTransactionInput['confirmedEntity'];
  transactionDescription: string;
  source: CorrectionSource;
  /** §GAP8-2B — prior rule attribution of the transaction being corrected. */
  priorMatchedRuleId?: string | null;
  /** §GAP8-2B — prior GL account before this human correction. */
  priorGlAccountId?: string | null;
  /** BR-04 part 3 — resolved authorization for reusable entity knowledge. */
  treatmentLearningAuthorized: boolean;
};

/**
 * Once-guarded post-commit Knowledge Engine hook. The FIRST invocation
 * latches: any later await returns the same promise, so the KE phase
 * executes exactly once per reclassification. Never rejects — failures
 * are logged inside the phase; the accounting result stands.
 */
function createPostCommitLearningRunner(
  ctx: KnowledgeEnginePhaseContext,
): () => Promise<void> {
  let run: Promise<void> | null = null;
  return () => {
    if (!run) {
      run = executeKnowledgeEnginePhase(ctx);
    }
    return run;
  };
}

/**
 * Reclassify a bank transaction to a final GL account: accounting first
 * (tenant-scoped), Knowledge Engine learning only after accounting
 * success. KE failures are logged and never revert the books.
 *
 * Semantics are byte-for-byte the ones certified in
 * PATCH /api/transactions/[id] before extraction — do not "improve"
 * KNOWN/UNKNOWN handling here; the route maps these domain results to
 * the original HTTP contract.
 *
 * Modes (S10 1B.2B.1):
 *  - Autonomous (no `options.tx`): opens db.$transaction, commits the
 *    books, then runs KE before returning — identical to certified 1B.2A.
 *  - External (`options.tx`): accounting joins the caller's ALREADY-OPEN
 *    transaction (never a nested $transaction). KE must not run inside
 *    the open transaction, so it is deferred: the caller awaits the
 *    returned `runPostCommitLearning()` exactly once AFTER its commit.
 */
export async function reclassifyTransaction(
  input: ReclassifyTransactionInput,
  options?: ReclassifyTransactionOptions,
) {
  const { companyId, transactionId, glAccountId, confirmedEntity, source = 'user_correction' } =
    input;

  if (input.authorityConflictResolution) {
    if (input.learnTreatment === true) {
      throw new AppError(400, TREATMENT_LEARNING_REQUIRES_SERVER_AUTHORIZATION, 'VALIDATION_ERROR');
    }
    if (!options?.tx) {
      throw new AppError(
        403,
        'Authority conflict resolution requires caller-owned locked transaction',
        'AUTHORITY_CONFLICT_RESOLUTION_REQUIRED',
      );
    }
  } else if (input.matchedRuleId !== undefined && input.matchedRuleId !== null) {
    throw new AppError(
      403,
      'matchedRuleId cannot be assigned outside a bound authority conflict resolution',
      'FORBIDDEN',
    );
  }

  // Tenant-scoped reads ride the caller's transaction when provided so
  // validation observes the same snapshot as the accounting phase.
  const readClient = options?.tx ?? db;

  // Verify the transaction exists and belongs to the company
  const transaction = await readClient.bankTransaction.findFirst({
    where: { id: transactionId, statement: { bankAccount: { companyId } } },
    include: {
      statement: {
        select: {
          bankAccount: {
            select: { id: true, glAccountId: true },
          },
        },
      },
    },
  });

  if (!transaction) {
    return { status: 'TRANSACTION_NOT_FOUND' } as const;
  }

  // An unclassified mixed payment cannot be turned into a single-account
  // correction by PATCH or another caller of this shared authority.
  // Existing explicit corrections of already-classified movements are unchanged.
  if (isUnclassifiedMovement(transaction) && requiresMovementBreakdown(transaction.description)) {
    throw new AppError(409, 'Principal and interest breakdown required; movement remains pending', 'BREAKDOWN_REQUIRED');
  }

  // Verify the GL account exists and belongs to the company
  const glAccount = await readClient.glAccount.findFirst({
    where: { id: glAccountId, companyId, isActive: true },
  });
  if (!glAccount) {
    return { status: 'GL_ACCOUNT_NOT_FOUND' } as const;
  }

  const bankGlAccountId = transaction.statement.bankAccount.glAccountId;

  // Fiscal guard: external mode checks inside the caller's transaction
  // (TOCTOU-safe); autonomous mode keeps the original pre-transaction call.
  await assertActiveFiscalPeriod(companyId, transaction.date, options?.tx);

  const accountingCtx: AccountingPhaseContext = {
    companyId,
    transactionId,
    glAccountId,
    importHash: transaction.importHash ?? null,
    journalEntryId: transaction.journalEntryId,
    bankGlAccountId,
    // §GAP8-2E — derive final decision source for the lifecycle trace.
    finalDecisionSource:
      input.decisionSource ??
      (source === 'import_correction' ? 'IMPORT_CORRECTION' : 'USER_CORRECTION'),
    approvalId: input.approvalId,
    userId: input.userId,
    matchedRuleId: input.matchedRuleId,
    authorityConflictResolution: input.authorityConflictResolution,
  };

  // Two modes, ONE accounting sequence:
  //  - Autonomous: our own transaction — certified 1B.2A behavior.
  //  - External: join the caller's transaction — NEVER nest $transaction.
  const result = options?.tx
    ? await executeAccountingPhase(options.tx, accountingCtx)
    : await db.$transaction((tx) =>
        executeAccountingPhase(tx as unknown as Prisma.TransactionClient, accountingCtx),
      );

  logger.info('Transaction GL account updated + journal entry created', {
    transactionId,
    glAccountId,
    journalEntryId: result.journalEntryId,
  });

  // ─── Knowledge Engine: learn from confirmed correction ─────────
  // Only after accounting persistence succeeds.
  // KE failure is logged but does NOT revert the accounting correction.
  // The caller receives no indication — the accounting result stands.
  const runPostCommitLearning = createPostCommitLearningRunner({
    companyId,
    transactionId,
    glAccountId,
    confirmedEntity,
    transactionDescription: transaction.description,
    source,
    // §GAP8-2B — snapshot of the pre-correction classification, so the KE
    // phase can record advisory override evidence when a rule attribution
    // (matchedRuleId) is being replaced by this human decision.
    priorMatchedRuleId: transaction.matchedRuleId,
    priorGlAccountId: transaction.glAccountId,
    // BR-04 part 3 — resolved ONCE here, from the caller's declared intent
    // (never from `source`); deny by default.
    treatmentLearningAuthorized: isTreatmentLearningAuthorized(input.learnTreatment),
  });

  if (!options?.tx) {
    // Autonomous: books already committed → learn now (certified order).
    // External: caller's transaction still open → KE deferred to the hook.
    await runPostCommitLearning();
  }

  return { status: 'OK', transaction: result, runPostCommitLearning } as const;
}

async function executeKnowledgeEnginePhase(
  ctx: KnowledgeEnginePhaseContext,
): Promise<void> {
  const { companyId, transactionId, glAccountId, confirmedEntity, transactionDescription, source } =
    ctx;

  // ─── BR-04 part 3 — implicit learning separation ─────────────────────
  // A per-transaction correction is not an authorization to teach the entity.
  // Without a server-validated authorization the WHOLE post-commit phase is
  // skipped — learn, promote, observation, conflict detection and rule-override
  // evidence — because every one of those writes durable knowledge. The
  // accounting correction has already committed at this point and is untouched.
  if (!ctx.treatmentLearningAuthorized) {
    logger.info(
      '[KE] Post-commit learning skipped — no server-validated treatment-learning authorization',
      {
        transactionId,
        companyId,
        stage: 'treatment_learning_authorization',
        source,
      },
    );
    return;
  }

  // ─── §GAP8-2B — rule override evidence (advisory, post-commit) ───────
  // The correction flowing through this phase remains the human authority
  // (C11); this block only records that a rule-attributed classification
  // was overridden. Prior RuleExecutionAudit rows are never touched, and
  // the evidence itself never promotes confidence or creates knowledge.
  // Advisory channel: any failure here is logged and NEVER breaks the KE
  // phase (the accounting correction already stands at this point).
  if (ctx.priorMatchedRuleId && ctx.priorGlAccountId && ctx.glAccountId !== ctx.priorGlAccountId) {
    try {
      const evidenceResult = await recordRuleExecutionEvidence(
        createAdapter(db, (fn) => db.$transaction(fn)),
        companyId,
        {
          kind: 'RULE_OVERRIDDEN',
          ruleId: ctx.priorMatchedRuleId,
          previousGlAccountId: ctx.priorGlAccountId,
          glAccountId: ctx.glAccountId,
          originalDescription: transactionDescription,
          direction: 'any',
          transactionId,
        },
      );
      if (!evidenceResult.ok) {
        logger.warn('[KE] Rule override evidence not recorded', {
          transactionId,
          companyId,
          ruleId: ctx.priorMatchedRuleId,
          error: evidenceResult.error,
        });
      }
    } catch (error) {
      logger.warn('[KE] Rule override evidence threw — advisory only', {
        transactionId,
        companyId,
        ruleId: ctx.priorMatchedRuleId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  try {
    if (confirmedEntity) {
      // User explicitly confirmed entity identity → persist it and learn treatment
      const entityResolution = await resolveEntity(companyId, transactionDescription);

      // UNKNOWN or approximate-only CANDIDATE + user confirms → create CompanyKnowledge record
      if (entityResolution.status === 'UNKNOWN' || entityResolution.status === 'CANDIDATE') {
        const confirmed = await confirmEntityIdentity({
          companyId,
          canonicalName: confirmedEntity.canonicalName,
          observedAlias: transactionDescription,
          entityType: confirmedEntity.entityType,
        });

        // Learn treatment with the confirmed entity
        const keResult = await learnEntityTreatment(
          createAdapter(db, (fn) => db.$transaction(fn)),
          companyId,
          confirmed.id,
          glAccountId,
          'any',
          source,
          transactionId,
        );

        if (keResult.status === 'ERROR') {
          logger.warn('[KE] Treatment learn failed after identity confirmation', {
            transactionId,
            companyId,
            entityId: confirmed.id,
            stage: 'entity_treatment_learning',
            error: keResult.reason,
          });
        } else {
          // KE-EVOL-002: user-confirmed correction is human authority over
          // THIS exact treatment → promote to certain via existing C11.
          await promoteConfirmedTreatment(keResult.itemId, transactionId, companyId, confirmed.id);
        }

        // Record observation (independent of treatment UNCHANGED/UPDATED)
        const obsResult = await recordClassificationObservation(
          createAdapter(db, (fn) => db.$transaction(fn)),
          companyId,
          {
            entityId: confirmed.id,
            originalDescription: transactionDescription,
            glAccountId,
            direction: 'any',
            source,
            transactionId,
          },
        );

        if (!obsResult.ok) {
          logger.warn('[KE] Observation record failed — treatment stands', {
            transactionId,
            companyId,
            entityId: confirmed.id,
            stage: 'observation_recording',
            error: obsResult.error,
          });
        }

        // KE-EVOL-001: detect conflict after observation
        const conflictResult = await detectConflictingPattern(
          createAdapter(db, (fn) => db.$transaction(fn)),
          companyId,
          confirmed.id,
          'any',
        );
        if (conflictResult.status === 'ERROR') {
          logger.warn('[KE] Conflict detection failed — observation stands', {
            transactionId,
            companyId,
            entityId: confirmed.id,
            stage: 'conflict_detection',
            error: conflictResult.error,
          });
        } else if (conflictResult.status === 'RECORDED' || conflictResult.status === 'ALREADY_RECORDED') {
          // KE-EVOL-002: persisted deterministic conflict degrades the
          // questioned knowledge via existing C11 infrastructure.
          await degradeOnPersistedConflict(conflictResult.conflictId, transactionId, companyId, confirmed.id);
        }
      } else if (entityResolution.status === 'KNOWN') {
        // Entity already known — just learn treatment
        const keResult = await learnEntityTreatment(
          createAdapter(db, (fn) => db.$transaction(fn)),
          companyId,
          entityResolution.entityId,
          glAccountId,
          'any',
          source,
          transactionId,
        );
        if (keResult.status === 'ERROR') {
          logger.warn('[KE] Learn failed — accounting correction stands', {
            transactionId,
            companyId,
            stage: 'entity_treatment_learning',
            error: keResult.reason,
          });
        } else {
          // KE-EVOL-002: user-confirmed correction promotes THIS exact
          // treatment to certain via existing C11.
          await promoteConfirmedTreatment(keResult.itemId, transactionId, companyId, entityResolution.entityId);
        }

        // Record observation (independent of treatment UNCHANGED/UPDATED)
        const obsResult = await recordClassificationObservation(
          createAdapter(db, (fn) => db.$transaction(fn)),
          companyId,
          {
            entityId: entityResolution.entityId,
            originalDescription: transactionDescription,
            glAccountId,
            direction: 'any',
            source,
            transactionId,
          },
        );

        if (!obsResult.ok) {
          logger.warn('[KE] Observation record failed — treatment stands', {
            transactionId,
            companyId,
            entityId: entityResolution.entityId,
            stage: 'observation_recording',
            error: obsResult.error,
          });
        }

        // KE-EVOL-001: detect conflict after observation
        const conflictResult = await detectConflictingPattern(
          createAdapter(db, (fn) => db.$transaction(fn)),
          companyId,
          entityResolution.entityId,
          'any',
        );
        if (conflictResult.status === 'ERROR') {
          logger.warn('[KE] Conflict detection failed — observation stands', {
            transactionId,
            companyId,
            entityId: entityResolution.entityId,
            stage: 'conflict_detection',
            error: conflictResult.error,
          });
        } else if (conflictResult.status === 'RECORDED' || conflictResult.status === 'ALREADY_RECORDED') {
          // KE-EVOL-002: persisted deterministic conflict degrades the
          // questioned knowledge via existing C11 infrastructure.
          await degradeOnPersistedConflict(conflictResult.conflictId, transactionId, companyId, entityResolution.entityId);
        }
      } else {
        // ERROR — do not persist identity or treatment silently
        logger.warn('[KE] Entity resolution error — identity confirmation skipped', {
          transactionId,
          companyId,
          stage: 'entity_resolution',
          reason: entityResolution.reason,
        });
      }
    } else {
      // No confirmedEntity — learn treatment if KNOWN, skip if UNKNOWN
      const entityResolution = await resolveEntity(companyId, transactionDescription);

      if (entityResolution.status === 'KNOWN') {
        const keResult = await learnEntityTreatment(
          createAdapter(db, (fn) => db.$transaction(fn)),
          companyId,
          entityResolution.entityId,
          glAccountId,
          'any',
          source,
          transactionId,
        );
        if (keResult.status === 'ERROR') {
          logger.warn('[KE] Learn failed — accounting correction stands', {
            transactionId,
            companyId,
            stage: 'entity_treatment_learning',
            error: keResult.reason,
          });
        } else {
          // KE-EVOL-002: user-confirmed correction promotes THIS exact
          // treatment to certain via existing C11.
          await promoteConfirmedTreatment(keResult.itemId, transactionId, companyId, entityResolution.entityId);
        }

        // Record observation (independent of treatment UNCHANGED/UPDATED)
        const obsResult = await recordClassificationObservation(
          createAdapter(db, (fn) => db.$transaction(fn)),
          companyId,
          {
            entityId: entityResolution.entityId,
            originalDescription: transactionDescription,
            glAccountId,
            direction: 'any',
            source,
            transactionId,
          },
        );

        if (!obsResult.ok) {
          logger.warn('[KE] Observation record failed — treatment stands', {
            transactionId,
            companyId,
            entityId: entityResolution.entityId,
            stage: 'observation_recording',
            error: obsResult.error,
          });
        }

        // KE-EVOL-001: detect conflict after observation
        const conflictResult = await detectConflictingPattern(
          createAdapter(db, (fn) => db.$transaction(fn)),
          companyId,
          entityResolution.entityId,
          'any',
        );
        if (conflictResult.status === 'ERROR') {
          logger.warn('[KE] Conflict detection failed — observation stands', {
            transactionId,
            companyId,
            entityId: entityResolution.entityId,
            stage: 'conflict_detection',
            error: conflictResult.error,
          });
        } else if (conflictResult.status === 'RECORDED' || conflictResult.status === 'ALREADY_RECORDED') {
          // KE-EVOL-002: persisted deterministic conflict degrades the
          // questioned knowledge via existing C11 infrastructure.
          await degradeOnPersistedConflict(conflictResult.conflictId, transactionId, companyId, entityResolution.entityId);
        }
      } else if (entityResolution.status === 'UNKNOWN' || entityResolution.status === 'CANDIDATE') {
        // No confirmed identity (unknown or approximate-only) — learning skipped
        logger.info('[KE] Unknown or candidate-only entity — learning skipped', {
          transactionId,
          companyId,
          description: transactionDescription,
        });
      } else {
        logger.warn('[KE] Entity resolution error — learning skipped', {
          transactionId,
          companyId,
          stage: 'entity_resolution',
          reason: entityResolution.reason,
        });
      }
    }
  } catch (keError) {
    // KE learning failures are explicitly logged and auditable.
    // Accounting correction already committed — response remains successful.
    logger.error('[KE] Post-accounting learning failed — accounting correction stands', {
      transactionId,
      companyId,
      stage: 'entity_learning',
      error: keError instanceof Error ? keError.message : String(keError),
    });
  }
}
