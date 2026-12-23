if (typeof process === 'undefined' || !process.versions?.node) {
  throw new Error('Requires Node.js runtime (not Edge)');
}

import crypto from 'crypto';
import { db } from '@/lib/db';
import { AppError } from '@/lib/api-error';
import type { BankTransaction, Prisma } from '@prisma/client';
import { fromCents, sumCents, toCents } from '@/lib/money';
import { assertActiveFiscalPeriod } from '@/lib/fiscal-period-guard';
import {
  loadEntityFirstContext,
  loadRolePriorities,
  transactionMatchesRule,
  type Rule,
} from '@/lib/services/rule-matching-engine';
import { hasBankAccountScope } from '@/lib/rule-engine/bank-account-scope';
import {
  resolveApplyAllRule,
  type LegacyRuleContext,
} from '@/lib/services/rule-precedence-apply-all-resolver';
import type { RuleRecord } from '@/lib/services/rule-precedence-import-resolver';
import { JournalEntryService } from '@/lib/services/journal-entry.service';
import {
  eligibleForClassificationWhere,
  loadPendingHumanDecisionRefs,
  lockBankTransactionsForDecision,
  withoutPendingHumanDecision,
} from '@/lib/services/transaction-invariants';
import { orderStableBatch } from '@/lib/services/apply-all-batch';
import { requiresMovementBreakdown } from '@/lib/services/movement-breakdown-policy';
import {
  isRulePrecedenceShadowEnabled,
  toRulePrecedenceRule,
  runShadowComparison,
  createEmptyApplyAllShadowSummary,
  accumulateApplyAllShadowSummary,
  classifyDivergenceReason,
  toPersistencePayload,
  type ShadowExecutionSummary,
  type ShadowPersistencePayload,
  type ComparisonEvidence,
  type DivergenceClassification,
} from '@/lib/services/rule-precedence-shadow';
import { evaluateTransactionAgainstRules, type RulePrecedenceRule, type RulePrecedenceTransaction } from '@/lib/services/rule-precedence-engine';
import { getEngineMode, isRuleEngineAdapterEnabled, isRuleEngineV2Enabled } from '@/lib/rule-engine/flag';

function toRuleRecord(rule: {
  id: string;
  name: string;
  companyId: string;
  priority: number;
  conditions: Prisma.JsonValue;
  conditionType: string | null;
  conditionValue: string | null;
  transactionDirection: string | null;
  glAccountId: string | null;
  debitGlAccountId: string | null;
  creditGlAccountId: string | null;
  isActive: boolean;
}): RuleRecord {
  return {
    id: rule.id,
    name: rule.name,
    companyId: rule.companyId,
    priority: rule.priority,
    conditions: rule.conditions,
    conditionType: rule.conditionType,
    conditionValue: rule.conditionValue,
    transactionDirection: rule.transactionDirection,
    glAccountId: rule.glAccountId,
    debitGlAccountId: rule.debitGlAccountId,
    creditGlAccountId: rule.creditGlAccountId,
    isActive: rule.isActive,
  };
}

// ─── Constants ──────────────────────────────────────────────
export const MAX_PER_BATCH = 200;

// ─── Pending human-decision guard (E2E Decision-Learning Loop §2) ──────
//
// A BankTransaction governed by an ACTIVE human decision must never be
// classified by Apply-All. The governing decision is a PendingApproval row
// with action='ai_classification_proposal' and status='pending'; it
// references the transaction through payload.transactionId, whose real
// value is BankTransaction.importHash (documented in
// ai-proposal-approval.service: "payload.transactionId interpreted as
// BankTransaction.importHash"). Resolved approvals (accepted/corrected/
// rejected/...) never exclude — only the still-pending decision does.

// PendingApproval protection migrated to SSOT in transaction-invariants.ts
// (covers both ai_classification_proposal and import_authority_conflict).

// ─── Types ──────────────────────────────────────────────────

export interface AmbiguousTxEntry {
  transactionId: string;
  candidates: Array<{
    ruleId: string;
    ruleName: string;
    confidenceLabel: 'high' | 'medium' | 'low';
    matchQuality: number;
    specificityScore: number;
    evaluatedConditions: { type: string; detail: string }[];
  }>;
}

export interface ApplyAllConflict {
  transaction: {
    id: string;
    date: Date;
    description: string;
    amount: number;
  };
  rules: Array<{ id: string; name: string }>;
}

export interface MatchResult {
  matchedRules: Array<{
    rule: { id: string; name: string; priority: number | null };
    txIds: string[];
    confidenceDistribution: { high: number; medium: number; low: number };
  }>;
  transactions: Array<{ id: string; amount: number; description: string }>;
  totalAmount: number;
  totalCount: number;
  remaining: number;
  ambiguousTransactions?: AmbiguousTxEntry[];
  conflicts?: ApplyAllConflict[];
}

export interface ApplyResult {
  appliedCount: number;
  journalEntryCount: number;
  /** Entries created as DRAFT because the apply policy required review (S22(b)). */
  draftEntryCount?: number;
  /** Durable apply record id created inside the same transaction, when an apply context was provided. */
  applyRecordId?: string;
}

export interface ApplyExecutionContext {
  userId: string;
  origin: 'batch' | 'single';
  ruleId?: string | null;
  idempotencyKey?: string;
  /**
   * S22(b) — the operational policy required confirmation for this apply. The
   * classification still runs (the user consented), but the generated journal
   * entries are written as DRAFT instead of being silently posted.
   */
  requiresReview?: boolean;
}

/**
 * What the shared matching pass does when more than one active rule matches a
 * movement.
 *
 * - `'report'` (default): the write path never picks a winner. The movement is
 *   excluded from `matchedRules` and named in `MatchResult.conflicts`.
 * - `'legacy-winner'`: the legacy engine decides and its single winner is
 *   reported. This is the read-only simulator's documented contract (BR-01).
 */
export type ConflictPolicy = 'report' | 'legacy-winner';

export interface MatchOptions {
  limit?: number;
  /**
   * Stated explicitly by the diagnostic that needs the legacy answer
   * (`simulateApply` asks for `'legacy-winner'`); omitting it keeps the safe
   * write-path behaviour of never guessing between two active rules.
   */
  conflictPolicy?: ConflictPolicy;
}

// Internal — not exported
type MatchingMode =
  | { shadow: 'disabled' }
  | { shadow: 'collect' };

export interface ShadowCollectionResult {
  summary: ShadowPersistencePayload;
  batchId: string;
}

export type MatchTransactionsWithShadowResult =
  | {
      kind: 'without-shadow';
      matchResult: MatchResult;
    }
  | {
      kind: 'with-shadow';
      matchResult: MatchResult;
      shadow: ShadowCollectionResult;
    };

export type RuleMatchReader = Pick<typeof db,
  'company' | 'bankRule' | 'bankStatement' | 'bankTransaction' | 'pendingApproval' | 'entityContext'>;

export interface ReviewedRuleSnapshot {
  rules: RuleRecord[];
  rows: Array<Omit<BankTransaction, 'amount'> & { amount: number }>;
  statements: Array<{ id: string; bankAccountId: string }>;
  maxApplyTransactions: number;
  knownSocioPatterns: string[];
  entityFirstMode: boolean;
  rolePriorities: Record<string, number>;
  entityContexts: Array<{ pattern: string; role: string }>;
  /**
   * Reviewed mode only: the rows this SAME resolution attributed to another
   * active rule, in MatchResult.matchedRules shape. `matchResult.matchedRules`
   * keeps listing the candidate alone (activation/apply rely on that), so these
   * winners are exposed here instead of being recomputed by a second pass.
   */
  otherWinners: MatchResult['matchedRules'];
  flags: { adapter: boolean; v2: boolean; mode: string };
}

/** Per-rule accumulation shape shared by the candidate winners and the other winners. */
interface WinnerBucket {
  ruleId: string;
  ruleName: string;
  txIds: string[];
  confidenceDistribution: { high: number; medium: number; low: number };
}

function recordWinner(
  target: Map<string, WinnerBucket>,
  rule: { id: string; name: string },
  txId: string,
  confidenceLabel: 'high' | 'medium' | 'low' | undefined,
): void {
  const existing = target.get(rule.id);
  if (existing) {
    existing.txIds.push(txId);
    if (confidenceLabel) {
      existing.confidenceDistribution[confidenceLabel]++;
    }
    return;
  }
  target.set(rule.id, {
    ruleId: rule.id,
    ruleName: rule.name,
    txIds: [txId],
    confidenceDistribution: {
      high: confidenceLabel === 'high' ? 1 : 0,
      medium: confidenceLabel === 'medium' ? 1 : 0,
      low: confidenceLabel === 'low' ? 1 : 0,
    },
  });
}

interface ExecuteMatchingResult {
  matchResult: MatchResult;
  shadowSummary?: ShadowExecutionSummary;
  reviewedSnapshot?: ReviewedRuleSnapshot;
}

export interface ActiveRuleMovement {
  id: string;
  date: Date;
  description: string;
  amount: number;
  bankAccountId?: string;
}

/** Active legacy rules that satisfy every matching rule of the movement. */
function legacyMatchingRules(
  movement: ActiveRuleMovement,
  rules: RuleRecord[],
  entityFirst: { knownSocioPatterns: string[]; entityFirstMode: boolean },
): RuleRecord[] {
  return rules.filter((rule) => {
    if (!rule.isActive) return false;
    const ruleForMatch: Rule = {
      conditions: hasBankAccountScope(rule.conditions) ? rule.conditions as Rule['conditions'] : undefined,
      conditionType: rule.conditionType,
      conditionValue: rule.conditionValue,
      transactionDirection: rule.transactionDirection,
    };
    return transactionMatchesRule(
      movement,
      ruleForMatch,
      entityFirst.knownSocioPatterns,
      entityFirst.entityFirstMode,
    );
  });
}

/** Active canonical rules that evaluate as candidates for the movement. */
async function adapterMatchingRules(
  movement: ActiveRuleMovement,
  rules: RuleRecord[],
): Promise<RuleRecord[]> {
  if (!movement.bankAccountId) return [];
  const canonicalRules = rules.map((rule) => toRulePrecedenceRule(rule));
  const match = await evaluateTransactionAgainstRules(
    {
      id: movement.id,
      date: movement.date,
      description: movement.description,
      amount: movement.amount,
      bankAccountId: movement.bankAccountId,
    },
    canonicalRules,
  );
  const candidateIds = new Set((match?.candidates ?? []).map((candidate) => candidate.ruleId));
  return rules.filter((rule) => rule.isActive && candidateIds.has(rule.id));
}

/**
 * The write-path conflict notion (PR #173): every ACTIVE rule that matches the
 * movement, through the same matcher the caller uses to resolve it. More than
 * one is a conflict — the movement is not applied and the competing rules are
 * reported. Callers pass `adapterEnabled` explicitly so the conflict set is
 * always computed by the engine that owns the resolution.
 */
export async function matchingActiveRules(
  movement: ActiveRuleMovement,
  rules: RuleRecord[],
  entityFirst: { knownSocioPatterns: string[]; entityFirstMode: boolean },
  adapterEnabled: boolean,
): Promise<RuleRecord[]> {
  return adapterEnabled
    ? adapterMatchingRules(movement, rules)
    : legacyMatchingRules(movement, rules, entityFirst);
}

async function executeMatching(
  companyId: string,
  mode: MatchingMode,
  conflictPolicy: ConflictPolicy,
  options?: MatchOptions,
  reviewed?: {
    reader: RuleMatchReader;
    candidate: RuleRecord;
    /** Fase 3c — optional [gte, lt) range the reviewed resolution is scoped to. */
    periodRange?: { gte: Date; lt: Date };
  },
): Promise<ExecuteMatchingResult> {
  const reader = reviewed?.reader ?? db;
  const efCtx = reviewed ? await loadEntityFirstContext(companyId, reader) : await loadEntityFirstContext(companyId);

  const activeRules = await reader.bankRule.findMany({
    where: { companyId, isActive: true },
    orderBy: { priority: 'asc' },
  });
  const rules = reviewed ? [
    ...activeRules.filter(rule => rule.id !== reviewed.candidate.id).map(toRuleRecord),
    { ...reviewed.candidate, isActive: true },
  ].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id)) : activeRules;

  if (rules.length === 0) {
    return {
      matchResult: {
        matchedRules: [],
        transactions: [],
        totalAmount: 0,
        totalCount: 0,
        remaining: 0,
      },
    };
  }

  const company = await reader.company.findUnique({
    where: { id: companyId },
    select: { maxApplyTransactions: true },
  });

  const effectiveCap = company?.maxApplyTransactions !== null && company?.maxApplyTransactions !== undefined
    ? Math.min(company.maxApplyTransactions, MAX_PER_BATCH)
    : MAX_PER_BATCH;

  const companyStatements = await reader.bankStatement.findMany({
    where: { companyId },
    select: { id: true, bankAccountId: true },
  });
  const statementIds = companyStatements.map((s) => s.id);
  const bankAccountByStatement = new Map(
    companyStatements.map((s) => [s.id, s.bankAccountId]),
  );

  // MATCH-TIME GUARD: rows governed by a still-pending human decision are
  // never proposed as candidates.
  const pendingHumanDecisionRefs =
    await loadPendingHumanDecisionRefs(reader, companyId);

  const reviewStatus: Prisma.BankTransactionWhereInput = { status: { in: ['unreviewed', 'posted'] } };
  const loadedRows = await reader.bankTransaction.findMany({
    where: {
      AND: [
        eligibleForClassificationWhere({
          statementId: { in: statementIds },
        }),
        withoutPendingHumanDecision(pendingHumanDecisionRefs),
        ...(reviewed ? [reviewStatus] : []),
        // Fase 3c — optional reviewed-period scope: ONE conditional spread so
        // rows outside the confirmed period never match. Inert when absent:
        // no date clause reaches the query and the pass is byte-identical.
        ...(reviewed?.periodRange
          ? [{ date: { gte: reviewed.periodRange.gte, lt: reviewed.periodRange.lt } }]
          : []),
      ],
    },
  });
  const unmatchedRows = reviewed
    ? loadedRows.filter(row => row.status === 'unreviewed' || row.status === 'posted') : loadedRows;

  if (!Number.isInteger(effectiveCap) || effectiveCap < 1) {
    throw new Error('orderStableBatch: cap must be a positive integer');
  }

  // Scan in stable order, but cap applications rather than the unmatched
  // prefix: rows with no winner must not permanently hide later matches.
  const { batch: unmatchedTransactions } = orderStableBatch(
    unmatchedRows, Math.max(1, unmatchedRows.length),
  );
  let remaining = 0;
  let matchedCount = 0;
  let evaluatedCount = 0;

  const winnerMap = new Map<string, WinnerBucket>();
  // Reviewed mode only: rows this resolution gives to ANOTHER active rule. They
  // never enter `matchedRules` (review mode reports the candidate alone) and
  // never consume the candidate cap, but they are kept from this single pass so
  // callers can attribute them without a second engine run.
  const otherWinnerMap: Map<string, WinnerBucket> | null = reviewed ? new Map() : null;
  const ambiguousTxs: AmbiguousTxEntry[] = [];
  const conflictTxs: ApplyAllConflict[] = [];
  const rolePriorities = await loadRolePriorities();
  const entityContexts = await reader.entityContext.findMany({
    where: { companyId },
    select: { pattern: true, role: true },
  });
  const legacyCtx: LegacyRuleContext = {
    knownSocioPatterns: efCtx.knownSocioPatterns,
    entityFirstMode: efCtx.entityFirstMode,
    rolePriorities,
    entityContexts,
  };
  const ruleRecords = rules.map(toRuleRecord);

  const shadowEnabled = mode.shadow === 'collect'
    && isRulePrecedenceShadowEnabled()
    && !isRuleEngineAdapterEnabled();
  let shadowRules: RulePrecedenceRule[] | undefined;
  let shadowSummary: ShadowExecutionSummary | undefined;

  if (shadowEnabled) {
    shadowRules = rules.map(toRulePrecedenceRule);
    shadowSummary = createEmptyApplyAllShadowSummary();
  }

  for (const tx of unmatchedTransactions) {
    if (matchedCount >= effectiveCap) {
      remaining = unmatchedTransactions.length - evaluatedCount;
      break;
    }
    evaluatedCount += 1;
    // A generic rule must not silently resolve an unanswered mixed loan payment.
    // Keep it eligible for explicit review without consuming another row's slot.
    if (requiresMovementBreakdown(tx.description)) continue;
    const movement = {
      id: tx.id,
      date: tx.date,
      description: tx.description,
      amount: Number(tx.amount),
      bankAccountId: bankAccountByStatement.get(tx.statementId),
    };

    // Product decision: when more than one active rule matches a movement,
    // the write path never picks a winner. The movement is excluded from
    // application and reported as a conflict for the operator to resolve.
    // Callers that need the legacy answer instead (the read-only simulator,
    // BR-01) pass conflictPolicy 'legacy-winner'. Reviewed-candidate matching
    // keeps its own attribution semantics.
    if (!reviewed && conflictPolicy === 'report') {
      const matchingRules = await matchingActiveRules(
        movement,
        ruleRecords,
        efCtx,
        isRuleEngineAdapterEnabled(),
      );
      if (matchingRules.length > 1) {
        conflictTxs.push({
          transaction: {
            id: tx.id,
            date: tx.date,
            description: tx.description,
            amount: movement.amount,
          },
          rules: matchingRules.map((rule) => ({ id: rule.id, name: rule.name })),
        });
        continue;
      }
    }

    const resolution = await resolveApplyAllRule(
      movement,
      ruleRecords,
      companyId,
      legacyCtx,
    );

    if (shadowEnabled && shadowRules && shadowSummary) {
      const txData: RulePrecedenceTransaction = {
        id: tx.id,
        date: tx.date,
        description: tx.description,
        amount: Number(tx.amount),
        bankAccountId: bankAccountByStatement.get(tx.statementId),
      };

      const shadowResult = runShadowComparison(txData, shadowRules, resolution.matchedRuleId, {
        companyId,
        transactionId: tx.id,
      });

      let classification: DivergenceClassification | undefined;

      if (shadowResult.ok) {
        const evidence: ComparisonEvidence = {
          productiveWinnerId: shadowResult.comparison.productiveWinnerId,
          canonicalWinnerId: shadowResult.comparison.canonicalWinnerId,
          canonicalReason: shadowResult.comparison.canonicalReason,
        };

        classification = classifyDivergenceReason(evidence);
      }

      shadowSummary = accumulateApplyAllShadowSummary(shadowSummary, shadowResult, classification);
    }

    if (!resolution.resolvedRule) {
      if (resolution.ambiguousCandidates && resolution.ambiguousCandidates.length > 0) {
        ambiguousTxs.push({
          transactionId: tx.id,
          candidates: resolution.ambiguousCandidates,
        });
      }
      continue;
    }

    if (reviewed && resolution.resolvedRule.id !== reviewed.candidate.id) {
      if (otherWinnerMap) {
        recordWinner(otherWinnerMap, resolution.resolvedRule, tx.id, resolution.confidenceLabel);
      }
      continue;
    }
    matchedCount += 1;
    recordWinner(winnerMap, resolution.resolvedRule, tx.id, resolution.confidenceLabel);
  }

  const toMatchedRuleEntries = (buckets: Map<string, WinnerBucket>): MatchResult['matchedRules'] =>
    Array.from(buckets.entries()).map(([ruleId, entry]) => {
      const rule = rules.find((r) => r.id === ruleId);
      return {
        rule: { id: ruleId, name: entry.ruleName, priority: rule?.priority ?? null },
        txIds: entry.txIds,
        confidenceDistribution: entry.confidenceDistribution,
      };
    });

  const matchResult: MatchResult = (() => {
    const matchedRules = toMatchedRuleEntries(winnerMap);

    const matchedTxIds = new Set(matchedRules.flatMap((r) => r.txIds));
    const matchedTransactions = unmatchedTransactions.filter((tx) => matchedTxIds.has(tx.id));

    // S3: batch totals accumulate in integer cents; the response keeps the same
    // number shape, now exact for every valid amount.
    const totalAmountCents = matchedTransactions.reduce(
      (total, tx) => sumCents(total, toCents(tx.amount)),
      0,
    );
    const totalCount = matchedTransactions.length;

    return {
      matchedRules,
      transactions: matchedTransactions.map((tx) => ({
        id: tx.id,
        amount: Number(tx.amount),
        description: tx.description,
      })),
      totalAmount: fromCents(totalAmountCents),
      totalCount,
      remaining,
      ambiguousTransactions: ambiguousTxs.length > 0 ? ambiguousTxs : undefined,
      conflicts: conflictTxs.length > 0 ? conflictTxs : undefined,
    };
  })();

  return {
    matchResult,
    shadowSummary: shadowEnabled ? shadowSummary : undefined,
    ...(reviewed ? { reviewedSnapshot: {
      rules: ruleRecords, rows: unmatchedRows, statements: companyStatements,
      maxApplyTransactions: effectiveCap, ...efCtx, rolePriorities, entityContexts,
      otherWinners: otherWinnerMap ? toMatchedRuleEntries(otherWinnerMap) : [],
      flags: { adapter: isRuleEngineAdapterEnabled(), v2: isRuleEngineV2Enabled(), mode: getEngineMode() },
    } } : {}),
  };
}

/** Optional reviewed-period scope for matchReviewedRuleCandidate (Fase 3c).
 * Absent → the reviewed pass is byte-identical to the unscoped one. */
export interface ReviewedPeriodOptions {
  /** [gte, lt) UTC range covering the confirmed calendar period. */
  periodRange?: { gte: Date; lt: Date };
}

/** Server-only seam: overlay one validated candidate; public options cannot enable it. */
export async function matchReviewedRuleCandidate(
  reader: RuleMatchReader,
  companyId: string,
  candidate: RuleRecord,
  options?: ReviewedPeriodOptions,
) {
  if (candidate.companyId !== companyId) throw new Error('Candidate company mismatch');
  const result = await executeMatching(
    companyId,
    { shadow: 'disabled' },
    'report',
    undefined,
    { reader, candidate, periodRange: options?.periodRange },
  );
  if (!result.reviewedSnapshot) throw new Error('Reviewed matching snapshot unavailable');
  return { match: result.matchResult, snapshot: result.reviewedSnapshot };
}

// ─── matchTransactions — Read-only matching ────────────────

export async function matchTransactions(
  companyId: string,
  options?: MatchOptions,
): Promise<MatchResult> {
  const { matchResult } = await executeMatching(
    companyId,
    { shadow: 'disabled' },
    options?.conflictPolicy ?? 'report',
    options,
  );
  return matchResult;
}

// ─── matchTransactionsWithShadow — Matching + shadow collection ──

export async function matchTransactionsWithShadow(
  companyId: string,
  options?: MatchOptions,
): Promise<MatchTransactionsWithShadowResult> {
  const { matchResult, shadowSummary } = await executeMatching(
    companyId, { shadow: 'collect' }, options?.conflictPolicy ?? 'report', options,
  );

  if (!shadowSummary) {
    return { kind: 'without-shadow', matchResult };
  }

  return {
    kind: 'with-shadow',
    matchResult,
    shadow: {
      batchId: `apply-all-${crypto.randomUUID()}`,
      summary: toPersistencePayload(shadowSummary),
    },
  };
}

// ─── executeApplyAll — All mutations inside a transaction ──

/**
 * S22(b) — review-mode journal writer.
 *
 * `JournalEntryService.createFromBankTransaction` hardcodes a POSTED entry and
 * immediately seals it into the JH2 chain, so it cannot express a review
 * requirement. When the apply policy demands confirmation the generated entry
 * is written here as a DRAFT with the exact same lines, direction and
 * description as the canonical writer:
 *  - no chain append (the JH2 primitive rejects non-posted entries by design);
 *  - no balance recalculation (draft lines never count in any balance);
 *  - the BankTransaction IS linked, so the row leaves the classification
 *    candidate set and the draft cannot be classified twice.
 * Posting later goes through the existing audited
 * `POST /api/journal/[id] { action: 'post' }` transition, which appends to the
 * chain and recalculates the affected GL balances.
 */
async function createDraftEntryForReview(
  tx: any,
  params: {
    bankTxId: string;
    bankTxDate: Date;
    bankTxAmount: number;
    bankTxDescription: string;
    bankGlAccountId: string;
    counterpartyGlAccountId: string;
    companyId: string;
  },
): Promise<string | null> {
  const {
    bankTxId,
    bankTxDate,
    bankTxAmount,
    bankTxDescription,
    bankGlAccountId,
    counterpartyGlAccountId,
    companyId,
  } = params;

  await assertActiveFiscalPeriod(companyId, bankTxDate, tx);

  const amount = Math.abs(bankTxAmount);
  if (amount < 0.01) return null;

  const isDeposit = bankTxAmount > 0;
  const debitAccountId = isDeposit ? bankGlAccountId : counterpartyGlAccountId;
  const creditAccountId = isDeposit ? counterpartyGlAccountId : bankGlAccountId;
  const description = `Bank: ${bankTxDescription}`;

  const entry = await tx.journalEntry.create({
    data: {
      companyId,
      date: bankTxDate,
      description,
      status: 'draft',
      lines: {
        create: [
          { glAccountId: debitAccountId, description, debit: amount, credit: 0 },
          { glAccountId: creditAccountId, description, debit: 0, credit: amount },
        ],
      },
    },
  });

  await tx.bankTransaction.update({
    where: { id: bankTxId },
    data: { journalEntryId: entry.id },
  });

  return entry.id;
}

/**
 * Primary rule of an apply batch: the rule that classified the most
 * transactions, ties broken deterministically by ruleId so the persisted
 * provenance never depends on iteration order.
 */
function selectPrimaryRuleId(appliedByRule: Map<string, number>): string | null {
  let primary: string | null = null;
  let primaryCount = -1;
  for (const [ruleId, count] of appliedByRule) {
    if (count > primaryCount || (count === primaryCount && primary !== null && ruleId < primary)) {
      primary = ruleId;
      primaryCount = count;
    }
  }
  return primary;
}

/**
 * Write-path conflict guard shared by the single/reviewed apply door: the SAME
 * conflict notion Apply All reports (PR #173) — every ACTIVE rule that matches
 * the movement through the engine that owns the resolution. More than one is a
 * conflict: the movement is never applied. Read-only, runs on the caller's tx.
 */
export async function findConflictingMovement(
  reader: Pick<typeof db, 'company' | 'bankRule' | 'entityContext'>,
  companyId: string,
  movements: ActiveRuleMovement[],
): Promise<{ transactionId: string; rules: Array<{ id: string; name: string }> } | null> {
  if (movements.length === 0) return null;

  const efCtx = await loadEntityFirstContext(companyId, reader);
  const activeRules = await reader.bankRule.findMany({
    where: { companyId, isActive: true },
    orderBy: { priority: 'asc' },
  });
  // One matching rule can never be a conflict.
  if (activeRules.length < 2) return null;

  const ruleRecords = activeRules.map(toRuleRecord);
  const adapterEnabled = isRuleEngineAdapterEnabled();
  for (const movement of movements) {
    const matching = await matchingActiveRules(movement, ruleRecords, efCtx, adapterEnabled);
    if (matching.length > 1) {
      return {
        transactionId: movement.id,
        rules: matching.map((rule) => ({ id: rule.id, name: rule.name })),
      };
    }
  }
  return null;
}

/**
 * Posts the canonical accounting entry for every classified movement of a batch
 * — the ONE posting routine both apply doors use (Apply All and single/reviewed
 * apply). Runs on the caller's transaction, so the classification and its entry
 * commit or roll back together, and a movement that already carries a journal
 * entry is skipped, so re-applying can never post a second one.
 */
export async function postJournalEntriesForClassifiedMovements(
  tx: any,
  companyId: string,
  candidateTxIds: string[],
  options?: { requiresReview?: boolean },
): Promise<{
  journalEntryByTx: Map<string, string>;
  journalEntryCount: number;
  draftEntryCount: number;
}> {
  const journalEntryByTx = new Map<string, string>();
  if (candidateTxIds.length === 0) {
    return { journalEntryByTx, journalEntryCount: 0, draftEntryCount: 0 };
  }

  const matchedTxs = await tx.bankTransaction.findMany({
    where: { id: { in: candidateTxIds }, glAccountId: { not: null }, journalEntryId: null },
    select: { id: true, date: true, amount: true, description: true, glAccountId: true, statementId: true },
  });

  const statementIds = [...new Set<string>(matchedTxs.map((t: any) => t.statementId))];
  const statements = await tx.bankStatement.findMany({
    where: { id: { in: statementIds } },
    select: { id: true, bankAccountId: true },
  });
  const bankAccountIds = [...new Set<string>(statements.map((s: any) => s.bankAccountId))];
  const bankAccounts = await tx.bankAccount.findMany({
    where: { id: { in: bankAccountIds } },
    select: { id: true, glAccountId: true },
  });

  const bankGlByStatement = new Map<string, string>();
  for (const st of statements) {
    const ba = bankAccounts.find((b: any) => b.id === st.bankAccountId);
    if (ba) bankGlByStatement.set(st.id, ba.glAccountId);
  }

  let journalEntryCount = 0;
  let draftEntryCount = 0;
  const affectedGlAccountIds = new Set<string>();
  const reviewRequired = options?.requiresReview === true;
  for (const bt of matchedTxs) {
    const bankGl = bankGlByStatement.get(bt.statementId);
    if (!bankGl || !bt.glAccountId) continue;

    const entryId = reviewRequired
      ? await createDraftEntryForReview(tx, {
          bankTxId: bt.id,
          bankTxDate: bt.date,
          bankTxAmount: Number(bt.amount),
          bankTxDescription: bt.description,
          bankGlAccountId: bankGl,
          counterpartyGlAccountId: bt.glAccountId,
          companyId,
        })
      : await JournalEntryService.createFromBankTransaction(tx, {
          bankTxId: bt.id,
          bankTxDate: bt.date,
          bankTxAmount: Number(bt.amount),
          bankTxDescription: bt.description,
          bankGlAccountId: bankGl,
          counterpartyGlAccountId: bt.glAccountId,
          companyId,
          skipRecalculate: true,
        });

    if (entryId) {
      journalEntryCount++;
      if (reviewRequired) draftEntryCount++;
      journalEntryByTx.set(bt.id, entryId);
      affectedGlAccountIds.add(bankGl);
      affectedGlAccountIds.add(bt.glAccountId);
    }
  }
  // Draft entries contribute nothing to any balance, so a review-mode batch
  // skips the recalculation entirely.
  if (!reviewRequired) {
    for (const glAccountId of affectedGlAccountIds) {
      await JournalEntryService.recalculateBalance(tx, glAccountId);
    }
  }

  return { journalEntryByTx, journalEntryCount, draftEntryCount };
}

export async function executeApplyAll(
  companyId: string,
  tx: any,
  matchResult: MatchResult,
  ctx?: ApplyExecutionContext,
): Promise<ApplyResult> {
  let appliedCount = 0;
  const allCandidateIds: string[] = [];
  const appliedByRule = new Map<string, number>();
  const rulesMap = new Map<string, { debitGlAccountId?: string | null; creditGlAccountId?: string | null; glAccountId?: string | null; postingMode?: string | null }>();

  const dbRules = await tx.bankRule.findMany({
    where: { companyId, isActive: true },
    select: { id: true, debitGlAccountId: true, creditGlAccountId: true, glAccountId: true, postingMode: true },
  });
  for (const r of dbRules) {
    rulesMap.set(r.id, r);
  }

  if (matchResult.matchedRules.some(({ rule }) => rulesMap.get(rule.id)?.postingMode === 'classify_only')) {
    throw new AppError(409, 'Una regla de este lote solo clasifica y no puede generar asientos.', 'RULE_CLASSIFY_ONLY');
  }

  const conflictedTxIds = new Set(
    (matchResult.conflicts ?? []).map((conflict) => conflict.transaction.id),
  );
  const allTxIds = matchResult.matchedRules
    .flatMap((r) => r.txIds)
    .filter((id) => !conflictedTxIds.has(id));

  // Level 1 + Level 2 lock before re-reading PendingApproval and claiming rows:
  // prevents TOCTOU races with concurrent conflict creation or resolution.
  await lockBankTransactionsForDecision(tx, companyId, allTxIds);

  // WRITE-TIME GUARD: re-read all pending human decisions (AI proposals and
  // authority conflicts) inside the transaction after acquiring row/advisory locks.
  const pendingHumanDecisionRefs = await loadPendingHumanDecisionRefs(tx, companyId);
  const hasPendingDecisions =
    pendingHumanDecisionRefs.importHashes.length > 0 ||
    pendingHumanDecisionRefs.transactionIds.length > 0;
  const writeGuard = (base: Prisma.BankTransactionWhereInput): Prisma.BankTransactionWhereInput =>
    !hasPendingDecisions
      ? base
      : { AND: [base, withoutPendingHumanDecision(pendingHumanDecisionRefs)] };

  const stillUnmatched = await tx.bankTransaction.findMany({
    where: writeGuard(eligibleForClassificationWhere({
      id: { in: allTxIds },
    })),
    select: { id: true },
  });
  const unmatchedSet = new Set(stillUnmatched.map((t: any) => t.id));

  // Fiscal-period guard: validate every targeted transaction date inside the
  // same transaction. If ANY falls in a closed/locked period the whole apply
  // aborts with no partial classification (spec: Requirement "Fiscal period
  // guard applies per-transaction").
  const guardTransactions = await tx.bankTransaction.findMany({
    where: { id: { in: allTxIds } },
    select: { id: true, date: true },
  });
  for (const gt of guardTransactions) {
    await assertActiveFiscalPeriod(companyId, gt.date, tx);
  }

  for (const { rule, txIds } of matchResult.matchedRules) {
    const ruleData = rulesMap.get(rule.id);
    if (!ruleData) continue;

    const debitGlAccountId = ruleData.debitGlAccountId || ruleData.glAccountId;
    const creditGlAccountId = ruleData.creditGlAccountId || ruleData.glAccountId;

    const debitIds: string[] = [];
    const creditIds: string[] = [];

    for (const txId of txIds) {
      if (conflictedTxIds.has(txId) || !unmatchedSet.has(txId)) continue;
      const tx = matchResult.transactions.find((t) => t.id === txId);
      if (!tx) continue;
      if (tx.amount < 0) debitIds.push(txId);
      else creditIds.push(txId);
    }

    debitIds.sort();
    creditIds.sort();

    if (debitIds.length > 0) {
      const updatedRows = await tx.bankTransaction.updateManyAndReturn({
        where: writeGuard(eligibleForClassificationWhere({ id: { in: debitIds } })),
        data: { glAccountId: debitGlAccountId, matchedRuleId: rule.id },
        select: { id: true },
      });
      appliedCount += updatedRows.length;
      appliedByRule.set(rule.id, (appliedByRule.get(rule.id) ?? 0) + updatedRows.length);
      allCandidateIds.push(...updatedRows.map((r: any) => r.id));
    }

    if (creditIds.length > 0) {
      const updatedRows = await tx.bankTransaction.updateManyAndReturn({
        where: writeGuard(eligibleForClassificationWhere({ id: { in: creditIds } })),
        data: { glAccountId: creditGlAccountId, matchedRuleId: rule.id },
        select: { id: true },
      });
      appliedCount += updatedRows.length;
      appliedByRule.set(rule.id, (appliedByRule.get(rule.id) ?? 0) + updatedRows.length);
      allCandidateIds.push(...updatedRows.map((r: any) => r.id));
    }
  }

  const {
    journalEntryByTx,
    journalEntryCount,
    draftEntryCount,
  } = await postJournalEntriesForClassifiedMovements(tx, companyId, allCandidateIds, {
    requiresReview: ctx?.requiresReview === true,
  });

  // Durable anchor: create the RuleApplyRecord and link via FK on affected
  // BankTransactions and generated JournalEntries inside the SAME transaction.
  // Re-apply overwrites FKs; historical audit via AuditLog events.
  //
  // S22(e) — provenance: the previous batch record stored ruleId: null. The
  // record now carries the batch's PRIMARY rule (the one that classified the
  // most transactions, ties broken by ruleId) so the anchor is self-describing
  // without splitting the batch into one record per rule — rollback granularity
  // (one record = one revertible batch) is unchanged, and the exact per-row
  // provenance lives on BankTransaction.matchedRuleId.
  let applyRecordId: string | undefined;
  if (ctx && allCandidateIds.length > 0) {
    const recordRuleId = ctx.ruleId ?? selectPrimaryRuleId(appliedByRule);
    const header = await tx.ruleApplyRecord.create({
      data: {
        companyId,
        origin: ctx.origin,
        ruleId: recordRuleId ?? null,
        userId: ctx.userId,
        state: 'applied',
        idempotencyKey: ctx.idempotencyKey ?? crypto.randomUUID(),
      },
    });
    applyRecordId = header.id;

    // Link affected BankTransactions to this record
    await tx.bankTransaction.updateMany({
      where: { id: { in: allCandidateIds } },
      data: { ruleApplyRecordId: header.id },
    });

    // Link generated JournalEntries to this record
    const journalIds = [...journalEntryByTx.values()];
    if (journalIds.length > 0) {
      await tx.journalEntry.updateMany({
        where: { id: { in: journalIds } },
        data: { ruleApplyRecordId: header.id },
      });
    }
  }

  return {
    appliedCount,
    journalEntryCount,
    ...(draftEntryCount > 0 ? { draftEntryCount } : {}),
    applyRecordId,
  };
}
