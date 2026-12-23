import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { inspectRuleAccountScope, withScopedBankAccount, ScopedRuleWriteError } from './scoped-bank-rule-write';
import { matchReviewedRuleCandidate, type MatchResult } from './apply-all-engine';
import { db } from '@/lib/db';
import { assertActiveFiscalPeriod } from '@/lib/fiscal-period-guard';
import { type RuleRecord } from '@/lib/services/rule-precedence-import-resolver';
import { executeSingleRuleClassificationApply, type SingleRuleApplyInput } from './single-rule-apply.service';
import { validateActiveRuleAccountingIntegrity } from './active-rule-integrity';
import { conditionsSig } from './entity-classifier';

/**
 * READ-ONLY advisory: an inactive rule that shares the activated rule's
 * company, entity context, direction and conditions signature but carries a
 * different intent or observedNameRole. It is reported so the operator
 * activates the rule they meant; it is never mutated.
 */
export interface InactiveTwinRule {
  id: string;
  name: string;
  intent: string | null;
  observedNameRole: string | null;
  createdAt: Date;
}

export interface ReviewedActivationResult {
  rule: {
    id: string;
    name: string;
    isActive: boolean;
    conditions: unknown;
    glAccountId: string | null;
    debitGlAccountId: string | null;
    creditGlAccountId: string | null;
    transactionDirection: string | null;
  };
  matchedPreviewCount: number;
  /**
   * Advisory only, absent when there is no twin: activating a rule whose
   * inactive twin lacks the intent/observedNameRole reopens the "asks again"
   * problem, so the operator is told which rule the twin is. Present twins
   * never change the outcome of the activation itself.
   */
  twinInactiveRules?: InactiveTwinRule[];
}

export interface ReviewedApplyMovement {
  id: string;
  /** ISO date (YYYY-MM-DD) of the movement. */
  date: string;
  description: string;
  amount: number;
}

export interface ReviewedApplyPreviewResult {
  previewSnapshot: string;
  totalCount: number;
  totalAmount: number;
  matchedRules: Array<{ id: string; name: string; priority: number | null; txIds: string[] }>;
  remaining: number;
  /** Concrete movements the user reviews before confirming. */
  movements: ReviewedApplyMovement[];
  /** Calendar month(s) the movements fall in: 'YYYY-MM' or 'YYYY-MM..YYYY-MM'; null when empty. */
  period: string | null;
}

export async function activateReviewedRule(
  companyId: string,
  ruleId: string,
  userId: string,
): Promise<ReviewedActivationResult> {
  const existing = await db.bankRule.findFirst({ where: { id: ruleId, companyId } });
  if (!existing) throw new ScopedRuleWriteError('Rule not found', 404);

  const scope = inspectRuleAccountScope(existing.conditions);
  if (scope.error || !scope.bankAccountId) {
    throw new ScopedRuleWriteError('This rule is not account-scoped; review activation requires the reviewed flow', 400);
  }
  if (existing.isActive) {
    throw new ScopedRuleWriteError('Rule is already active', 409);
  }

  const updated = await withScopedBankAccount(companyId, scope.bankAccountId, async (tx) => {
    const fresh = await tx.bankRule.findFirst({ where: { id: ruleId, companyId } });
    if (!fresh) throw new ScopedRuleWriteError('Rule not found during scoped activation', 404);

    const freshScope = inspectRuleAccountScope(fresh.conditions);
    if (
      freshScope.error ||
      !freshScope.bankAccountId ||
      freshScope.bankAccountId !== scope.bankAccountId
    ) {
      throw new ScopedRuleWriteError('Scope changed since preview; activation blocked', 409);
    }

    try {
      await validateActiveRuleAccountingIntegrity(
        {
          companyId,
          transactionDirection: fresh.transactionDirection,
          glAccountId: fresh.glAccountId,
          debitGlAccountId: fresh.debitGlAccountId,
          creditGlAccountId: fresh.creditGlAccountId,
        },
        tx,
      );
    } catch (validationErr: unknown) {
      const message =
        validationErr instanceof Error
          ? validationErr.message
          : 'Active rule accounting validation failed';
      throw new ScopedRuleWriteError(message, 400);
    }

    return tx.bankRule.update({
      where: { id: ruleId },
      data: { isActive: true },
    });
  });

  const candidate = toCandidate(updated);
  const { match } = await matchReviewedRuleCandidate(db, companyId, candidate);
  const twinInactiveRules = await findInactiveTwins(companyId, updated);

  return {
    rule: formatRule(updated),
    matchedPreviewCount: match.totalCount,
    ...(twinInactiveRules.length > 0 ? { twinInactiveRules } : {}),
  };
}

/**
 * READ-ONLY twin lookup: one ordinary read of the company's same-scope
 * inactive rules (no new index, no join). It never creates, updates, upserts
 * or deletes a rule, and it can never fail the activation: a corrupt
 * conditions blob simply matches nothing.
 */
async function findInactiveTwins(
  companyId: string,
  rule: {
    id: string;
    entityContextId: string | null;
    transactionDirection: string;
    conditions: unknown;
    intent: string | null;
    observedNameRole: string | null;
  },
): Promise<InactiveTwinRule[]> {
  if (!rule.entityContextId) return [];
  const signature = signatureOf(rule.conditions);
  if (signature === null) return [];

  // A twin is advice, never a gate: a failed read leaves the activation intact.
  try {
    const sameScopeInactive = await db.bankRule.findMany({
      where: {
        companyId,
        entityContextId: rule.entityContextId,
        transactionDirection: rule.transactionDirection,
        isActive: false,
        id: { not: rule.id },
      },
      select: {
        id: true,
        name: true,
        intent: true,
        observedNameRole: true,
        createdAt: true,
        conditions: true,
      },
      orderBy: { createdAt: 'asc' },
    });

    return sameScopeInactive
      // Identical metadata is the SAME rule conceptually: not a twin.
      .filter(
        (twin) =>
          (twin.intent ?? null) !== (rule.intent ?? null) ||
          (twin.observedNameRole ?? null) !== (rule.observedNameRole ?? null),
      )
      .filter((twin) => signatureOf(twin.conditions) === signature)
      .map((twin) => ({
        id: twin.id,
        name: twin.name,
        intent: twin.intent ?? null,
        observedNameRole: twin.observedNameRole ?? null,
        createdAt: twin.createdAt,
      }));
  } catch {
    return [];
  }
}

/** conditionsSig throws on an unrecognised blob; an unmatched twin is the safe answer. */
function signatureOf(conditions: unknown): string | null {
  if (!Array.isArray(conditions)) return null;
  try {
    return conditionsSig(conditions);
  } catch {
    return null;
  }
}

export async function reviewedApplyPreview(
  companyId: string,
  ruleId: string,
  period?: string,
): Promise<ReviewedApplyPreviewResult> {
  const existing = await db.bankRule.findFirst({ where: { id: ruleId, companyId } });
  if (!existing) throw new ScopedRuleWriteError('Rule not found', 404);

  const candidate = toCandidate(existing);
  // Fase 3c — the SAME server-side period filter the apply re-verifies with:
  // one parsed range injected into the reviewed match, so the FIRST preview
  // only ever reports movements inside the chosen period. Absent period →
  // the legacy 3-argument unscoped call (inert).
  const periodRange = period === undefined ? undefined : requirePeriodRange(period);
  const { match } = await matchReviewedRuleCandidate(
    db,
    companyId,
    candidate,
    ...(periodRange ? [{ periodRange }] : []),
  );

  return buildPreview(companyId, match, existing);
}

/**
 * Fase 3c — parse a confirmed review period ('YYYY-MM' or 'YYYY-MM..YYYY-MM')
 * into a [gte, lt) UTC range covering those calendar months. This is the ONE
 * parser shared by the preview and the apply — the filter is never duplicated.
 * null when the string is not a valid period.
 */
export function parsePeriodRange(period: string): { gte: Date; lt: Date } | null {
  const match = /^(\d{4})-(0[1-9]|1[0-2])(?:\.\.(\d{4})-(0[1-9]|1[0-2]))?$/.exec(period);
  if (!match) return null;
  const startYear = Number(match[1]);
  const startMonth = Number(match[2]) - 1;
  const endYear = match[3] !== undefined ? Number(match[3]) : startYear;
  const endMonth = match[4] !== undefined ? Number(match[4]) - 1 : startMonth;
  if (endYear < startYear || (endYear === startYear && endMonth < startMonth)) return null;
  return {
    gte: new Date(Date.UTC(startYear, startMonth, 1)),
    lt: new Date(Date.UTC(endYear, endMonth + 1, 1)),
  };
}

function requirePeriodRange(period: string): { gte: Date; lt: Date } {
  const range = parsePeriodRange(period);
  if (!range) {
    throw new ScopedRuleWriteError(
      `Invalid period "${period}": expected a month (YYYY-MM) or range (YYYY-MM..YYYY-MM)`,
      400,
    );
  }
  return range;
}

function isoDate(value: unknown): string {
  return value instanceof Date && !Number.isNaN(value.getTime())
    ? value.toISOString().slice(0, 10)
    : '';
}

async function loadTxDates(txIds: string[]): Promise<Map<string, Date>> {
  if (txIds.length === 0) return new Map();
  const rows = await db.bankTransaction.findMany({
    where: { id: { in: txIds } },
    select: { id: true, date: true },
  });
  return new Map(rows.map((row) => [row.id, row.date]));
}

/** Calendar month(s) covered by ISO dates: 'YYYY-MM', 'YYYY-MM..YYYY-MM' or null. */
function periodOf(dates: string[]): string | null {
  const months = [...new Set(dates.filter(Boolean).map((d) => d.slice(0, 7)))].sort();
  if (months.length === 0) return null;
  return months.length === 1 ? months[0] : `${months[0]}..${months[months.length - 1]}`;
}

/** Period the CURRENT match covers, computed from the stored movement dates. */
async function matchPeriod(match: MatchResult): Promise<string | null> {
  const dateById = await loadTxDates(match.transactions.map((tx) => tx.id));
  return periodOf(match.transactions.map((tx) => isoDate(dateById.get(tx.id))));
}

type ReviewedAccounts = { glAccountId: string | null; debitGlAccountId: string | null; creditGlAccountId: string | null };

export function computeReviewedSnapshot(
  companyId: string, ruleId: string, period: string | null,
  movements: Array<{ id: string; date: string; description: string; amount: number }>,
  accounts: ReviewedAccounts,
): string {
  const rows = movements.map(row => [row.id, row.date, row.description, row.amount])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const debit = accounts.debitGlAccountId || accounts.glAccountId;
  const credit = accounts.creditGlAccountId || accounts.glAccountId;
  return createHash('sha256').update(JSON.stringify([companyId, ruleId, period, debit, credit, rows])).digest('hex');
}

async function buildPreview(
  companyId: string,
  match: MatchResult,
  existing: { id: string; name: string; priority: number | null } & ReviewedAccounts,
): Promise<ReviewedApplyPreviewResult> {
  const txIds = match.transactions.map((tx) => tx.id);
  const dateById = await loadTxDates(txIds);
  const movements = match.transactions
    .map((tx) => ({
      id: tx.id,
      date: isoDate(dateById.get(tx.id)),
      description: tx.description,
      amount: Number(tx.amount),
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  return {
    previewSnapshot: computeReviewedSnapshot(companyId, existing.id, periodOf(movements.map(row => row.date)), movements, existing),
    totalCount: match.totalCount,
    totalAmount: match.totalAmount,
    matchedRules: [
      {
        id: existing.id,
        name: existing.name,
        priority: existing.priority ?? null,
        txIds,
      },
    ],
    remaining: match.remaining ?? 0,
    movements,
    period: periodOf(movements.map((m) => m.date)),
  };
}

export interface ApplyReviewedRuleOptions {
  /**
   * Fase 3 — exact movement ids the user reviewed in the preview. When
   * provided, the apply verifies that the CURRENT match set is identical to
   * the reviewed set (per-movement identity, not just the total) BEFORE
   * writing anything. On divergence it fails closed: no writes, and a fresh
   * preview is returned so the caller can re-review the new set.
   */
  reviewedTxIds?: string[];
  previewSnapshot?: string;
  /**
   * Fase 3 — the period the preview reported ('YYYY-MM' or
   * 'YYYY-MM..YYYY-MM'). When provided, the apply verifies that the current
   * match still covers the SAME period before writing anything; a mismatch is
   * rejected with no writes (ScopedRuleWriteError 409).
   */
  period?: string;
}

export interface ApplyReviewedRuleResult {
  appliedCount: number;
  /** 'APPLIED' when writes happened; 'STALE_PREVIEW' when nothing was written. */
  status: 'APPLIED' | 'STALE_PREVIEW';
  /** Fresh preview, present only when status is 'STALE_PREVIEW' (fail closed). */
  preview?: ReviewedApplyPreviewResult;
}

export async function applyReviewedRule(
  companyId: string,
  ruleId: string,
  userId: string,
  options?: ApplyReviewedRuleOptions,
): Promise<ApplyReviewedRuleResult> {
  const existing = await db.bankRule.findFirst({ where: { id: ruleId, companyId } });
  if (!existing) throw new ScopedRuleWriteError('Rule not found', 404);
  if (!existing.isActive) throw new ScopedRuleWriteError('Rule must be active to apply', 409);
  if (existing.postingMode === 'classify_only') {
    throw new ScopedRuleWriteError('This rule only classifies; it cannot post to history.', 409);
  }

  const candidate = toCandidate(existing);
  // Fase 3c — the confirmed period scopes the fresh match itself: rows outside
  // it never match, so they can never be previewed NOR applied. Same parsed
  // range, same engine injection as the preview (one filter, no duplication).
  const periodRange = options?.period === undefined ? undefined : requirePeriodRange(options.period);
  const { match } = await matchReviewedRuleCandidate(
    db,
    companyId,
    candidate,
    ...(periodRange ? [{ periodRange }] : []),
  );

  if (options?.period !== undefined) {
    const currentPeriod = await matchPeriod(match);
    if (currentPeriod !== options.period) {
      // Fail closed: the period the user confirmed no longer describes the
      // current (in-range) match — e.g. it became empty. Nothing is written.
      throw new ScopedRuleWriteError(
        `Period mismatch: confirmed ${options.period}, the current match covers ${currentPeriod ?? 'no movements'}`,
        409,
      );
    }
  }

  if (options?.reviewedTxIds) {
    const reviewed = [...new Set(options.reviewedTxIds)].sort();
    const fresh = match.transactions.map((tx) => tx.id).sort();
    const unchanged =
      reviewed.length === fresh.length && reviewed.every((id, index) => id === fresh[index]);
    if (!unchanged) {
      // Fail closed: the user reviewed a different movement set than the one
      // that matches now. Nothing is written; the fresh preview is returned
      // so the caller can show the new set for re-review.
      return {
        appliedCount: 0,
        status: 'STALE_PREVIEW',
        preview: await buildPreview(companyId, match, existing),
      };
    }
  }

  if (options?.previewSnapshot !== undefined) {
    const preview = await buildPreview(companyId, match, existing);
    if (preview.previewSnapshot !== options.previewSnapshot) {
      return { appliedCount: 0, status: 'STALE_PREVIEW', preview };
    }
  }

  const debitIds = match.transactions
    .filter((tx) => Number(tx.amount) < 0)
    .map((tx) => tx.id);
  const creditIds = match.transactions
    .filter((tx) => Number(tx.amount) >= 0)
    .map((tx) => tx.id);

  const applyInput: SingleRuleApplyInput = {
    companyId,
    userId,
    rule: {
      id: existing.id,
      name: existing.name,
      glAccountId: existing.glAccountId ?? null,
      debitGlAccountId: existing.debitGlAccountId ?? null,
      creditGlAccountId: existing.creditGlAccountId ?? null,
    },
    debitIds,
    creditIds,
  };

  // Dates of exactly the movements this apply targets, read through the ONE
  // existing date loader (same helper the preview period uses).
  const targetedIds = [...debitIds, ...creditIds];
  const dateById = await loadTxDates(targetedIds);

  // Fiscal-period guard, mirroring the single-rule POST path
  // (`app/api/bank-rules/[id]/route.ts`): every movement this apply would
  // classify is asserted BEFORE the write transaction starts. ANY closed or
  // locked period aborts the WHOLE apply (no partial classification) and the
  // guard's own error propagates unchanged, so the API answers with the same
  // fiscal error shape as the single-rule path.
  for (const txId of targetedIds) {
    const date = dateById.get(txId);
    if (date) await assertActiveFiscalPeriod(companyId, date);
  }

  const result = await db.$transaction(async (tx) => {
    const changed = () => new ScopedRuleWriteError('Reviewed movements changed; preview them again', 409);
    const currentRule = await tx.bankRule.findFirst({ where: { id: ruleId, companyId } });
    if (!currentRule?.isActive || JSON.stringify(toCandidate(currentRule)) !== JSON.stringify(candidate)) {
      throw changed();
    }
    if (currentRule.postingMode === 'classify_only') throw changed();
    const { match: lockedMatch } = await matchReviewedRuleCandidate(
      tx, companyId, toCandidate(currentRule), ...(periodRange ? [{ periodRange }] : []),
    );
    const movementSignature = (rows: typeof match.transactions) =>
      rows.map(row => JSON.stringify([row.id, Number(row.amount), row.description])).sort();
    if (JSON.stringify(movementSignature(lockedMatch.transactions)) !== JSON.stringify(movementSignature(match.transactions))) {
      throw changed();
    }
    const lockedDates = await tx.bankTransaction.findMany({
      where: { id: { in: targetedIds } }, select: { id: true, date: true },
    });
    if (lockedDates.length !== targetedIds.length ||
      lockedDates.some(row => isoDate(row.date) !== isoDate(dateById.get(row.id))) ||
      (options?.period !== undefined && periodOf(lockedDates.map(row => isoDate(row.date))) !== options.period)) {
      throw changed();
    }
    if (options?.previewSnapshot !== undefined) {
      const dates = new Map(lockedDates.map(row => [row.id, isoDate(row.date)]));
      const snapshot = computeReviewedSnapshot(companyId, ruleId, options.period ?? null,
        lockedMatch.transactions.map(row => ({
          id: row.id, date: dates.get(row.id) ?? '', description: row.description, amount: Number(row.amount),
        })), currentRule,
      );
      if (snapshot !== options.previewSnapshot) throw changed();
    }
    const transactionalClient = tx as unknown as Prisma.TransactionClient;
    for (const row of lockedDates) await assertActiveFiscalPeriod(companyId, row.date, transactionalClient);
    const applied = await executeSingleRuleClassificationApply(tx, {
      ...applyInput, rule: { ...applyInput.rule, postingMode: currentRule.postingMode }, reviewedPeriod: options?.reviewedTxIds ? options.period : undefined,
    });
    if (applied.actualMatched !== targetedIds.length) throw changed();
    return applied;
  }, { isolationLevel: 'Serializable' });

  return { appliedCount: result.actualMatched, status: 'APPLIED' as const };
}

function toCandidate(rule: {
  id: string;
  name: string;
  companyId: string;
  priority: number | null;
  conditions: unknown;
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
    priority: rule.priority ?? 0,
    conditions: rule.conditions as any,
    conditionType: rule.conditionType ?? null,
    conditionValue: rule.conditionValue ?? null,
    transactionDirection: rule.transactionDirection ?? null,
    glAccountId: rule.glAccountId ?? null,
    debitGlAccountId: rule.debitGlAccountId ?? null,
    creditGlAccountId: rule.creditGlAccountId ?? null,
    isActive: rule.isActive,
  };
}

function formatRule(rule: any) {
  return {
    id: rule.id,
    name: rule.name,
    isActive: rule.isActive,
    conditions: rule.conditions,
    glAccountId: rule.glAccountId ?? null,
    debitGlAccountId: rule.debitGlAccountId ?? null,
    creditGlAccountId: rule.creditGlAccountId ?? null,
    transactionDirection: rule.transactionDirection ?? null,
  };
}
