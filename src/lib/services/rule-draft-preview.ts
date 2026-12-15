import { db } from '@/lib/db';
import { orderStableBatch } from '@/lib/services/apply-all-batch';
import { normalizeRuleForPrecedence } from '@/lib/services/rule-precedence-compat';
import {
  evaluateTransactionAgainstRules,
  type RulePrecedenceRule,
} from '@/lib/services/rule-precedence-engine';
import {
  eligibleForClassificationWhere,
  loadPendingHumanDecisionRefs,
  withoutPendingHumanDecision,
} from '@/lib/services/transaction-invariants';

// ─── Rule draft preview ─────────────────────────────────────────────
// Answers one question, for both creation paths: how many movements would
// THIS draft match, right now?
//
// It never decides matching itself. Candidate movements come from the same
// query the apply-all path builds (executeMatching in apply-all-engine), and
// the verdict per movement comes from the canonical evaluator
// (evaluateTransactionAgainstRules → the normalizer and the rule-engine
// condition evaluators). READ-ONLY: nothing is written, nothing is persisted.

/** Enough matched movements to recognise them, never the whole set. */
export const RULE_DRAFT_PREVIEW_SAMPLE_LIMIT = 5;

const DRAFT_RULE_ID = 'rule-draft-preview';

/**
 * A rule draft: the shapes the rules form builds and POST /api/bank-rules
 * stores — the stored `conditions` array, or the legacy conditionType /
 * conditionValue pair, plus the direction. A source-account scope travels as
 * the `bankAccountId` condition the write path stores with it.
 */
export interface RuleDraft {
  conditionType?: string | null;
  conditionValue?: string | null;
  conditions?: unknown;
  transactionDirection?: string | null;
}

export interface RuleDraftPreviewSample {
  id: string;
  date: string;
  description: string;
  amount: number;
}

export interface RuleDraftPreview {
  matchCount: number;
  sample: RuleDraftPreviewSample[];
  /** What the count was measured over — a number is never shown without it. */
  window: {
    movements: number;
    from: string | null;
    to: string | null;
  };
}

/** The draft is not a rule the canonical normalizer can read. */
export class RuleDraftPreviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuleDraftPreviewError';
  }
}

function toDraftRule(draft: RuleDraft): RulePrecedenceRule {
  const conditions = Array.isArray(draft.conditions) && draft.conditions.length > 0
    ? draft.conditions
    : undefined;
  return {
    id: DRAFT_RULE_ID,
    conditions,
    conditionType: draft.conditionType ?? null,
    conditionValue: draft.conditionValue ?? null,
    transactionDirection: draft.transactionDirection ?? 'any',
    // One draft is evaluated alone, so priority ranks nothing here.
    priority: 0,
    isActive: true,
  };
}

/** A candidate movement: a row the apply-all path would consider. */
interface CandidateMovement {
  id: string;
  date: Date;
  description: string;
  amount: unknown;
  statementId: string;
}

/**
 * The candidate movements, read exactly as apply-all reads them: the same
 * statement scope, the same eligibility and pending-human-decision
 * predicates, the same reviewed status restriction. Composed from the shared
 * exports those predicates live in, so the two paths cannot drift apart.
 */
async function loadCandidateMovements(companyId: string): Promise<{
  candidates: CandidateMovement[];
  bankAccountByStatement: Map<string, string>;
}> {
  const statements = await db.bankStatement.findMany({
    where: { companyId },
    select: { id: true, bankAccountId: true },
  });
  const bankAccountByStatement = new Map(statements.map((s) => [s.id, s.bankAccountId]));
  const pendingHumanDecisionRefs = await loadPendingHumanDecisionRefs(db, companyId);
  const candidates = await db.bankTransaction.findMany({
    where: {
      AND: [
        eligibleForClassificationWhere({
          statementId: { in: statements.map((s) => s.id) },
        }),
        withoutPendingHumanDecision(pendingHumanDecisionRefs),
        { status: { in: ['unreviewed', 'posted'] } },
      ],
    },
  });
  return { candidates, bankAccountByStatement };
}

/**
 * The canonical verdict for one movement: the rule ids the evaluator matched.
 * Shared by the draft preview and the rule list's auto-match count so both
 * answer from one matcher.
 */
function matchedRuleIds(
  movement: CandidateMovement,
  rules: RulePrecedenceRule[],
  bankAccountByStatement: Map<string, string>,
): Set<string> {
  const evaluation = evaluateTransactionAgainstRules(
    {
      id: movement.id,
      date: movement.date,
      description: movement.description,
      amount: Number(movement.amount),
      bankAccountId: bankAccountByStatement.get(movement.statementId),
    },
    rules,
  );
  return new Set(evaluation.candidates.map((candidate) => candidate.ruleId));
}

/**
 * How many candidate movements each rule matches right now — the number the
 * rule list shows as "auto matches". Measured over the same candidate set and
 * through the same per-movement verdict as the draft preview, so the list and
 * the preview can never state different numbers for one pattern.
 *
 * A rule whose conditions the canonical normalizer cannot read matches nothing
 * instead of breaking the list.
 */
export async function countRuleAutoMatches(
  companyId: string,
  rules: RulePrecedenceRule[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const readable = rules.filter((rule) => {
    try {
      normalizeRuleForPrecedence(rule);
      return true;
    } catch {
      return false;
    }
  });
  if (readable.length === 0) return counts;

  const { candidates, bankAccountByStatement } = await loadCandidateMovements(companyId);
  for (const movement of candidates) {
    for (const ruleId of matchedRuleIds(movement, readable, bankAccountByStatement)) {
      counts.set(ruleId, (counts.get(ruleId) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * The JSON shape every bank-rule route answers with: the stored rule plus its
 * "auto matches" number, measured by countRuleAutoMatches. A rule that is
 * inactive today is still counted by its pattern — the number describes the
 * rule, not whether an apply run would pick it.
 */
export async function withAutoMatchCounts<
  T extends {
    id: string;
    conditions: unknown;
    conditionType: string | null;
    conditionValue: string | null;
    transactionDirection: string | null;
    priority: number;
    createdAt: Date;
    updatedAt: Date;
  },
>(companyId: string, rules: T[]) {
  const counts = await countRuleAutoMatches(
    companyId,
    rules.map((rule) => ({
      id: rule.id,
      conditions: rule.conditions,
      conditionType: rule.conditionType,
      conditionValue: rule.conditionValue,
      transactionDirection: rule.transactionDirection,
      priority: rule.priority,
      isActive: true,
    })),
  );
  return rules.map((rule) => ({
    ...rule,
    createdAt: rule.createdAt.toISOString(),
    updatedAt: rule.updatedAt.toISOString(),
    _matchCount: counts.get(rule.id) ?? 0,
  }));
}

export async function previewRuleDraft(
  companyId: string,
  draft: RuleDraft,
): Promise<RuleDraftPreview> {
  const rule = toDraftRule(draft);

  // The canonical normalizer decides whether the draft is a usable rule at all,
  // so an unreadable draft is refused before any movement is read.
  try {
    normalizeRuleForPrecedence(rule);
  } catch (error) {
    throw new RuleDraftPreviewError(
      error instanceof Error ? error.message : 'conditions_normalization_failed',
    );
  }

  const { candidates, bankAccountByStatement } = await loadCandidateMovements(companyId);

  // Visit the movements in the order the apply path would reach them.
  const { batch } = orderStableBatch(candidates, Math.max(1, candidates.length));

  let matchCount = 0;
  const sample: RuleDraftPreviewSample[] = [];
  for (const movement of batch) {
    if (!matchedRuleIds(movement, [rule], bankAccountByStatement).has(DRAFT_RULE_ID)) continue;
    matchCount += 1;
    if (sample.length < RULE_DRAFT_PREVIEW_SAMPLE_LIMIT) {
      sample.push({
        id: movement.id,
        date: new Date(movement.date).toISOString(),
        description: movement.description,
        amount: Number(movement.amount),
      });
    }
  }

  const timestamps = candidates
    .map((movement) => new Date(movement.date).getTime())
    .filter((time) => !Number.isNaN(time));

  return {
    matchCount,
    sample,
    window: {
      movements: candidates.length,
      from: timestamps.length > 0 ? new Date(Math.min(...timestamps)).toISOString() : null,
      to: timestamps.length > 0 ? new Date(Math.max(...timestamps)).toISOString() : null,
    },
  };
}
