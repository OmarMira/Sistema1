import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { apiHandler } from '@/lib/api-handler';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { requireCompanyContext } from '@/lib/context-storage';
import { transactionIntentSchema } from '@/lib/constants/transaction-intent';
import { wildcardExclusionError } from '@/lib/rule-engine/wildcard';
import { inspectRuleAccountScope } from '@/lib/services/scoped-bank-rule-write';
import {
  matchReviewedRuleCandidate,
  type MatchResult,
} from '@/lib/services/apply-all-engine';
import { fromCents, sumCents, toCents } from '@/lib/money';
import type { RuleRecord } from '@/lib/services/rule-precedence-import-resolver';

// ─── POST /api/bank-rules/simulate/candidate ───────────────────────
// Faithful forecast for a candidate rule that is NOT saved.
//
// The classification is produced by the REAL matching engine: the candidate is
// overlaid in memory next to the company's active rules through
// `matchReviewedRuleCandidate` (the same reviewed seam the activation preview
// uses), so precedence, account scope, direction, eligibility and the company
// batch cap behave exactly as they would for a persisted rule.
//
// This endpoint NEVER writes. There is no create/update path here, no
// RuleApplyRecord, no journal entry, no audit row and no balance change; the
// engine path is read-only by construction. The candidate id is generated per
// request (`candidate-<uuid>`) and never persisted.
//
// Companion of POST /api/bank-rules/simulate, which forecasts the active rules
// only. This route adds a candidate; it does not change that contract.
//
// Body: {
//   candidate: {
//     conditions: Array<{ field: 'description' | 'amount' | 'bankAccountId'; operator: string; value: string }>,
//     transactionDirection?: 'any' | 'debit' | 'credit',
//     bankAccountId?: string,   // optional source-account scope (merged as a condition)
//     priority?: number,        // 0..20, default 10 (same range as the write path)
//     glAccountId?: string,     // optional destination, validated when present
//     name?: string,
//     intent?: string,          // validated with the shared intent enum
//   }
// }

/** Condition shape accepted by POST /api/bank-rules (the write path contract). */
const CANDIDATE_CONDITION_FIELDS = ['description', 'amount', 'bankAccountId'];
const CANDIDATE_CONDITION_OPERATORS = [
  'contains',
  'starts_with',
  'ends_with',
  'equals',
  'amount_greater',
  'amount_less',
  'greater_than',
  'less_than',
];
const VALID_DIRECTIONS = ['any', 'debit', 'credit'];
const AMOUNT_OPERATORS = ['amount_greater', 'amount_less', 'greater_than', 'less_than'];
const MIN_PRIORITY = 0;
const MAX_PRIORITY = 20;
const DEFAULT_PRIORITY = 10;
const DEFAULT_CANDIDATE_NAME = 'Candidate simulation';

type CandidateCondition = {
  field: string;
  operator: string;
  value: string;
};

interface CandidateSpec {
  name: string;
  conditions: CandidateCondition[];
  transactionDirection: string;
  priority: number;
  glAccountId: string | null;
  debitGlAccountId: string | null;
  creditGlAccountId: string | null;
  intent: string | null;
}

type ParseOutcome = { ok: true; candidate: CandidateSpec } | { ok: false; error: string };

function reject(message: string) {
  return NextResponse.json({ error: message }, { status: 400 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates the candidate input against the same rules POST /api/bank-rules
 * enforces, so a forecast can only be requested for a rule the write path would
 * accept. The shared helpers (`inspectRuleAccountScope`, `wildcardExclusionError`,
 * `transactionIntentSchema`) are the real write-path barriers, not copies.
 */
function parseCandidate(input: unknown): ParseOutcome {
  if (!isRecord(input)) {
    return { ok: false, error: 'candidate.conditions must be a non-empty array' };
  }
  const rawConditions = input.conditions;
  if (!Array.isArray(rawConditions) || rawConditions.length === 0) {
    return { ok: false, error: 'candidate.conditions must be a non-empty array' };
  }

  const conditions: CandidateCondition[] = [];
  for (const raw of rawConditions) {
    if (!isRecord(raw)) {
      return { ok: false, error: 'condition field must be \'description\' or \'amount\'' };
    }
    const field = typeof raw.field === 'string' ? raw.field : '';
    if (!field || !CANDIDATE_CONDITION_FIELDS.includes(field.toLowerCase() === 'bankaccountid' ? 'bankAccountId' : field.toLowerCase())) {
      return { ok: false, error: 'condition field must be \'description\' or \'amount\'' };
    }
    const normalizedField = field.toLowerCase() === 'bankaccountid' ? 'bankAccountId' : field.toLowerCase();
    const operator = typeof raw.operator === 'string' ? raw.operator : '';
    if (!operator || !CANDIDATE_CONDITION_OPERATORS.includes(operator)) {
      return {
        ok: false,
        error: `condition operator must be one of: ${CANDIDATE_CONDITION_OPERATORS.join(', ')}`,
      };
    }
    const value = raw.value;
    if (value === undefined || value === null || value === '' || !String(value).trim()) {
      return { ok: false, error: 'condition value cannot be empty' };
    }
    if (AMOUNT_OPERATORS.includes(operator) && isNaN(Number(value))) {
      return { ok: false, error: 'condition value must be a number for amount conditions' };
    }
    conditions.push({ field: normalizedField, operator, value: String(value) });
  }

  const wildcardError = wildcardExclusionError(conditions);
  if (wildcardError) return { ok: false, error: wildcardError };

  // Optional account scope. It is merged into the V2 conditions exactly like the
  // write path stores an account-scoped rule; a conflict is rejected, never
  // silently resolved.
  if (input.bankAccountId !== undefined && input.bankAccountId !== null) {
    if (typeof input.bankAccountId !== 'string' || !input.bankAccountId.trim()) {
      return { ok: false, error: 'candidate.bankAccountId must be a non-empty string' };
    }
    const declared = input.bankAccountId.trim();
    const accountConditions = conditions.filter((condition) => condition.field === 'bankAccountId');
    if (accountConditions.length > 0) {
      if (accountConditions.length !== 1 || accountConditions[0].value !== declared) {
        return { ok: false, error: 'bankAccountId does not match the bankAccountId condition' };
      }
    } else {
      conditions.push({ field: 'bankAccountId', operator: 'equals', value: declared });
    }
  }

  const scope = inspectRuleAccountScope(conditions);
  if (scope.error) return { ok: false, error: scope.error };

  let intent: string | null = null;
  if (input.intent !== undefined && input.intent !== null) {
    const parsedIntent = transactionIntentSchema.safeParse(input.intent);
    if (!parsedIntent.success) return { ok: false, error: 'Invalid intent value' };
    intent = parsedIntent.data;
  }

  const rawPriority = input.priority === undefined || input.priority === null ? DEFAULT_PRIORITY : input.priority;
  if (typeof rawPriority !== 'number' || !Number.isInteger(rawPriority) ||
      rawPriority < MIN_PRIORITY || rawPriority > MAX_PRIORITY) {
    return { ok: false, error: `priority must be between ${MIN_PRIORITY} and ${MAX_PRIORITY}` };
  }

  const rawDirection = input.transactionDirection === undefined || input.transactionDirection === null
    ? 'any'
    : input.transactionDirection;
  if (typeof rawDirection !== 'string' || !VALID_DIRECTIONS.includes(rawDirection)) {
    return { ok: false, error: `transactionDirection must be one of: ${VALID_DIRECTIONS.join(', ')}` };
  }

  const rawName = input.name;
  if (rawName !== undefined && rawName !== null && typeof rawName !== 'string') {
    return { ok: false, error: 'candidate.name must be a string' };
  }
  const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : DEFAULT_CANDIDATE_NAME;

  const rawGlAccountId = input.glAccountId;
  if (rawGlAccountId !== undefined && rawGlAccountId !== null &&
      (typeof rawGlAccountId !== 'string' || !rawGlAccountId.trim())) {
    return { ok: false, error: 'candidate.glAccountId must be a non-empty string' };
  }
  const glAccountId = typeof rawGlAccountId === 'string' ? rawGlAccountId.trim() : null;

  // Bifurcated destinations mirror the write path: the direction decides which
  // side of the rule the chosen account feeds.
  const debitGlAccountId = glAccountId === null ? null
    : rawDirection === 'credit' ? null : glAccountId;
  const creditGlAccountId = glAccountId === null ? null
    : rawDirection === 'debit' ? null : glAccountId;

  return {
    ok: true,
    candidate: {
      name,
      conditions,
      transactionDirection: rawDirection,
      priority: rawPriority,
      glAccountId,
      debitGlAccountId,
      creditGlAccountId,
      intent,
    },
  };
}

/**
 * Synthetic RuleRecord for a candidate that does NOT exist in the database.
 * The id is server-generated and cannot collide with a persisted rule id, and
 * nothing is written: `matchReviewedRuleCandidate` only reads.
 */
function toCandidateRecord(companyId: string, candidate: CandidateSpec, id: string): RuleRecord {
  // V1 mirror of the first non-scope condition, exactly as the write path
  // persists it (legacy resolution reads these fields for unscoped rules).
  const primary = candidate.conditions.find((condition) => condition.field !== 'bankAccountId')
    ?? candidate.conditions[0];
  return {
    id,
    name: candidate.name,
    companyId,
    priority: candidate.priority,
    conditions: candidate.conditions as unknown as RuleRecord['conditions'],
    conditionType: primary.operator,
    conditionValue: String(primary.value),
    transactionDirection: candidate.transactionDirection,
    glAccountId: candidate.glAccountId,
    debitGlAccountId: candidate.debitGlAccountId,
    creditGlAccountId: candidate.creditGlAccountId,
    // The overlay treats the candidate as the rule it would become once active.
    isActive: true,
  };
}

const LIMITATIONS = [
  'Review mode keeps only the rows the candidate wins in `matchedRules`. The rows the other active rules keep come from the SAME single resolution and are reported separately (baseline.matchResult, breakdown.claimedByOtherRulesTxIds), never from a second engine run.',
  'Attribution is not a per-row verdict exposed by the engine: the forecast groups the winners the engine itself kept per rule. A row is adjudicated exactly once — candidate win, other-rule win or ambiguity — so those sets never overlap; breakdown.uncovered is the remainder (rows with no winner, rows skipped for movement breakdown and rows left unexamined).',
  'Resolved by single resolution: this forecast previously derived the other-rule attribution from a second read-only pass, so the two passes could diverge (a row claimed by the candidate in one and by another rule in the other). There is now one resolution and both attributions come from it.',
  'Still open (out of scope here): the engine reads its inputs through several independent queries (rules, statements, rows, pending decisions) rather than one snapshot transaction, so a concurrent write landing between those reads can still make the forecast differ from a later apply.',
  'The company batch cap (engine.maxApplyTransactions) applies to the resolution, so a capped run can leave eligible rows unexamined (forecast.remaining).',
  'Ambiguity is reported only when the active resolution mode produces candidates for it (adapter/precedence mode). The legacy selector always resolves by role priority, database priority and rule id, so it never reports an ambiguity.',
  'The ambiguity list of the overlay pass covers every ambiguous row the engine evaluates in that mode, not only rows the candidate competes for; breakdown.ambiguousIncludingCandidate narrows it to the rows where the candidate is one of the equal-ranking candidates.',
  'No ledger effect is forecast: postings, journal lines and GL balances are out of scope, exactly as in POST /api/bank-rules/simulate.',
];

export const POST = apiHandler(async (request: NextRequest) => {
  const { companyId } = requireCompanyContext();
  await requireModuleEntitlement('banking');

  let body: Record<string, unknown> = {};
  try {
    const parsed = await request.json();
    if (!isRecord(parsed)) throw new Error('not an object');
    body = parsed;
  } catch {
    return reject('Invalid JSON body');
  }

  // The forecast is capped by the company batch cap; a per-request limit would
  // promise something this contract cannot honour.
  if (body.limit !== undefined) {
    return reject('limit is not supported by the candidate forecast: the engine uses the company batch cap');
  }

  const outcome = parseCandidate(body.candidate);
  if (!outcome.ok) return reject(outcome.error);
  const candidate = outcome.candidate;

  // The scope account must exist in this company and be active: the write path
  // locks it through `withScopedBankAccount` before persisting a scoped rule.
  const scope = inspectRuleAccountScope(candidate.conditions);
  if (scope.bankAccountId) {
    const account = await db.bankAccount.findFirst({
      where: { id: scope.bankAccountId, companyId, isActive: true },
      select: { id: true },
    });
    if (!account) return reject('Source bank account not found or forbidden');
  }

  if (candidate.glAccountId) {
    const glAccount = await db.glAccount.findFirst({
      where: { id: candidate.glAccountId, companyId, isActive: true },
      select: { id: true },
    });
    if (!glAccount) return reject('GL account not found or forbidden');
  }

  const candidateRecord = toCandidateRecord(companyId, candidate, `candidate-${crypto.randomUUID()}`);

  // ONE resolution: the candidate overlaid on the active rules. The same pass
  // returns the rows the other active rules keep (snapshot.otherWinners), so the
  // forecast and the other-rule attribution can never come from two runs that
  // disagree (read-only).
  const { match, snapshot } = await matchReviewedRuleCandidate(db, companyId, candidateRecord);

  const candidateTxIds = new Set(match.transactions.map((transaction) => transaction.id));
  const ambiguous = match.ambiguousTransactions ?? [];
  const ambiguousIds = new Set(ambiguous.map((entry) => entry.transactionId));
  const candidateAmbiguousRows = ambiguous.filter((entry) =>
    entry.candidates.some((candidateEntry) => candidateEntry.ruleId === candidateRecord.id),
  );
  // Rows won by another active rule in the same resolution. Disjoint from the
  // candidate wins and from the ambiguous rows by construction of that pass.
  const otherWinners = snapshot.otherWinners;
  const otherWinTxIds = otherWinners.flatMap((entry) => entry.txIds);
  const eligibleRows = snapshot.rows.length;
  const uncovered = Math.max(0, eligibleRows - candidateTxIds.size - otherWinTxIds.length - ambiguousIds.size);
  const otherRuleAttribution = buildOtherRuleAttribution(otherWinners, otherWinTxIds, snapshot.rows, match.remaining);

  const forecast = {
    matchResult: canonicalMatchResult(match),
    readOnly: true as const,
    recordCreated: false as const,
    ledgerAccuracyNotGuaranteed: true as const,
  };

  return NextResponse.json({
    candidate: {
      id: candidateRecord.id,
      name: candidateRecord.name,
      priority: candidateRecord.priority,
      transactionDirection: candidateRecord.transactionDirection,
      conditions: candidate.conditions,
      glAccountId: candidateRecord.glAccountId,
      debitGlAccountId: candidateRecord.debitGlAccountId,
      creditGlAccountId: candidateRecord.creditGlAccountId,
      intent: candidate.intent,
    },
    forecast,
    baseline: {
      matchResult: canonicalMatchResult(otherRuleAttribution),
      readOnly: true as const,
      recordCreated: false as const,
    },
    breakdown: {
      eligibleRows,
      candidateWins: candidateTxIds.size,
      claimedByOtherRules: otherWinTxIds.length,
      claimedByOtherRulesTxIds: otherWinTxIds.slice().sort(),
      ambiguous: ambiguousIds.size,
      ambiguousIncludingCandidate: candidateAmbiguousRows.length,
      uncovered,
      remaining: match.remaining,
    },
    engine: {
      mode: snapshot.flags.mode,
      adapter: snapshot.flags.adapter,
      v2: snapshot.flags.v2,
      maxApplyTransactions: snapshot.maxApplyTransactions,
    },
    limitations: LIMITATIONS,
  });
});

/**
 * Rows kept by the other active rules, as a MatchResult, from the SAME
 * resolution. It is an attribution, not a counterfactual run without the
 * candidate: a row the candidate wins is not attributed to anyone here.
 */
function buildOtherRuleAttribution(
  otherWinners: MatchResult['matchedRules'],
  otherWinTxIds: string[],
  rows: Array<{ id: string; amount: number; description: string }>,
  remaining: number,
): MatchResult {
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const claimed = otherWinTxIds
    .map((id) => rowById.get(id))
    .filter((row): row is { id: string; amount: number; description: string } => row !== undefined);
  const totalAmountCents = claimed.reduce((total, row) => sumCents(total, toCents(row.amount)), 0);
  return {
    matchedRules: otherWinners,
    transactions: claimed.map((row) => ({
      id: row.id,
      amount: Number(row.amount),
      description: row.description,
    })),
    totalAmount: fromCents(totalAmountCents),
    totalCount: claimed.length,
    remaining,
  };
}

/**
 * Same canonical ordering POST /api/bank-rules/simulate returns, so both read-only
 * forecasts are comparable byte for byte.
 */
function canonicalMatchResult(matchResult: MatchResult): MatchResult {
  return {
    ...matchResult,
    matchedRules: matchResult.matchedRules
      .map((rule) => ({ ...rule, txIds: [...rule.txIds].sort() }))
      .sort((a, b) => (a.rule.priority ?? 0) - (b.rule.priority ?? 0)),
  };
}
