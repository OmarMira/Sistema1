import { readFile } from 'fs/promises';
import { join } from 'path';
import { loadConfig, extractComponents } from '@/lib/services/entity-detector';
import { getKnownSocioPatterns } from '@/lib/services/entity-classifier';
import { db } from '@/lib/db';
import { bankAccountScopeAllows } from '@/lib/rule-engine/bank-account-scope';
import { normalizeText } from '@/lib/rule-engine/conditions/normalize';
import {
  evaluateWildcardCondition,
  isWildcardValue,
  legacyConditionType,
} from '@/lib/rule-engine/wildcard';
import { evaluateCondition as evaluateCanonicalCondition } from '@/lib/rule-engine/conditions';
import { computeSpecificity } from '@/lib/rule-engine/specificity';
import { computeMatchQuality } from '@/lib/rule-engine/scoring';
import { rankCanonical, classifyCanonical } from '@/lib/rule-engine/canonical-ranking';
import type { CanonicalCandidate } from '@/lib/rule-engine/canonical-ranking';
import { isRuleEngineV2Enabled } from '@/lib/rule-engine/flag';
import type { EvaluatedCondition, Transaction as CanonicalTransaction } from '@/lib/rule-engine/types';
import {
  normalizeRuleForPrecedence,
  normalizeInputsForCompatibility,
} from './rule-precedence-compat';
import type { RulePrecedenceRule } from './rule-precedence-engine';
import type { RuleConditionType } from '@/lib/rule-engine/types';
import type { RuleCondition } from '@/lib/types/shared';
import {
  deriveMovementDirection,
  resolveEffectiveRuleGlAccountId,
} from './active-rule-integrity';

export interface EntityContext {
  pattern: string;
  role: string;
}

export type Transaction = { description: string; amount: number; bankAccountId?: string };

export type Rule = {
  // V1 fields (optional, kept for backward compatibility)
  conditionType?: string | null; // e.g. "contains", "starts_with", "amount_greater"
  conditionValue?: string | number | null;
  // V2 field – array of condition objects
  conditions?: RuleCondition[] | null;
  // Direction of transaction
  transactionDirection?: string | null;
};

/**
 * Evaluate a single condition against a transaction.
 * Ensures consistent whitespace normalization: lowercase, trim, collapse multiple spaces.
 */
function evaluateCondition(tx: Transaction, cond: RuleCondition): boolean {
  if (!cond || typeof cond !== 'object') return false;
  const field = cond.field;
  const operator = cond.operator;
  const value = cond.value;

  if (!field) return false;
  if (field === 'bankAccountId') return bankAccountScopeAllows([cond], tx.bankAccountId);

  const txValue = tx[field as keyof Transaction];
  if (txValue === undefined || txValue === null) return false;

  // Normalize: lowercase, trim, and collapse multiple spaces to single space
  const strTxVal = normalizeText(txValue);
  const strCondVal = normalizeText(value);

  // Empty conditions after normalization never match (skip silently)
  if (!strCondVal) return false;

  // Wildcard '*' via shared contract (BRE-011): on the bounded surface it
  // matches any non-empty value; excluded operators (regex, amount) route to
  // an explicit no-match instead of being evaluated literally.
  if (isWildcardValue(cond.value)) {
    const wildcardResult = evaluateWildcardCondition(
      { type: legacyConditionType(field, operator) as RuleConditionType, value: cond.value },
      { description: strTxVal },
    );
    if (wildcardResult !== null) return wildcardResult.match;
    return false;
  }

  switch (operator) {
    case 'equals':
      if (field === 'amount') {
        return Math.abs(Number(txValue)) === Math.abs(Number(value));
      }
      return strTxVal === strCondVal;
    case 'contains':
      return strTxVal.includes(strCondVal);
    case 'starts_with':
      return strTxVal.startsWith(strCondVal);
    case 'ends_with':
      return strTxVal.endsWith(strCondVal);
    case 'greater_than':
    case 'greaterThan':
    case 'amount_greater':
      // Amount operators compare the movement amount, never the field the
      // condition was stored under: the rules form used to write them with
      // `field: 'description'`, which made the comparison read text as a number.
      return Math.abs(Number(tx.amount)) > Math.abs(Number(value));
    case 'less_than':
    case 'lessThan':
    case 'amount_less':
      return Math.abs(Number(tx.amount)) < Math.abs(Number(value));
    default:
      return false;
  }
}

/**
 * Preload entity-first context for a company (known SOCIO patterns + entityFirstMode flag).
 * Call once per request to avoid repeated DB queries on every transaction.
 */
export async function loadEntityFirstContext(
  companyId: string,
  reader?: Pick<typeof db, 'company' | 'entityContext'>,
): Promise<{
  knownSocioPatterns: string[];
  entityFirstMode: boolean;
}> {
  const company = await (reader ?? db).company.findUnique({
    where: { id: companyId },
    select: { entityFirstMode: true },
  });
  const entityFirstMode = company?.entityFirstMode ?? false;
  const knownSocioPatterns = entityFirstMode
    ? await (reader ? getKnownSocioPatterns(companyId, reader) : getKnownSocioPatterns(companyId)) : [];
  return { knownSocioPatterns, entityFirstMode };
}

/**
 * Entity-first pre-filter: checks if a transaction should be excluded from SOCIO rule matching
 * due to entity conflict (merchant at P1 + SOCIO name at P3/INDN).
 */
export function entityFirstCheck(
  tx: Transaction,
  knownSocioPatterns: string[],
  entityFirstMode: boolean,
): { skipSocioRules: boolean; reason?: string } {
  if (!entityFirstMode || knownSocioPatterns.length === 0) {
    return { skipSocioRules: false };
  }

  const config = loadConfig();
  const components = extractComponents(tx.description, config);

  if (components.merchant && components.indnName) {
    const isSocioInIndn = knownSocioPatterns.some((p) =>
      components.indnName!.toLowerCase().includes(p.toLowerCase()),
    );
    if (isSocioInIndn) {
      return {
        skipSocioRules: true,
        reason: `Merchant "${components.merchant}" detected at P1 with SOCIO name "${components.indnName}" in INDN: — excluding SOCIO rule match`,
      };
    }
  }

  return { skipSocioRules: false };
}

/**
 * Main exported helper – returns true if a transaction satisfies a rule.
 * Supports optional entity-first conflict pre-filter via knownSocioPatterns.
 */
export function transactionMatchesRule(
  tx: Transaction,
  rule: Rule,
  knownSocioPatterns: string[] = [],
  entityFirstMode: boolean = false,
): boolean {
  if (!bankAccountScopeAllows(rule.conditions, tx.bankAccountId)) return false;
  // Entity-first pre-filter: skip SOCIO rules when merchant + SOCIO INDN conflict detected
  if (entityFirstMode && knownSocioPatterns?.length) {
    const check = entityFirstCheck(tx, knownSocioPatterns, entityFirstMode);
    if (check.skipSocioRules) {
      const ruleConditions = Array.isArray(rule.conditions) ? rule.conditions : [];
      const isSocioRule = ruleConditions.some(
        (c: RuleCondition) =>
          c.field === 'description' &&
          knownSocioPatterns.some((p: string) =>
            String(c.value).toLowerCase().includes(p.toLowerCase()),
          ),
      );
      // Legacy V1 fallback: check conditionValue against known patterns when conditions array is absent
      if (!isSocioRule && (!rule.conditions || rule.conditions.length === 0)) {
        const legacyMatch = knownSocioPatterns.some(p =>
          String(rule.conditionValue || '').toLowerCase().includes(p.toLowerCase()) ||
          (rule.conditionType || '').toLowerCase().includes(p.toLowerCase())
        );
        if (legacyMatch) return false;
      }
      if (isSocioRule) return false;
    }
  }

  // Direction validation
  if (rule.transactionDirection === 'debit' && tx.amount >= 0) return false;
  if (rule.transactionDirection === 'credit' && tx.amount < 0) return false;

  // V2 handling – array of conditions
  if (Array.isArray(rule.conditions) && rule.conditions.length > 0) {
    return rule.conditions.every((c) => evaluateCondition(tx, c));
  }

  // Legacy V1 handling
  if (rule.conditionType && rule.conditionValue !== undefined && rule.conditionValue !== null) {
    const field =
      rule.conditionType === 'amount_greater' || rule.conditionType === 'amount_less'
        ? 'amount'
        : 'description';
    return evaluateCondition(tx, {
      field: field as 'description' | 'amount',
      operator: rule.conditionType as RuleCondition['operator'],
      value: rule.conditionValue,
    });
  }

  return false;
}

interface CachedPriorities {
  data: Record<string, number>;
  timestamp: number;
}

let cachedRolePriorities: CachedPriorities | null = null;
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const ROLE_PRIORITIES_PATH = join(process.cwd(), 'rules/entity-roles.json');

/**
 * Load role priorities from entity-roles.json with async TTL cache (5-minute).
 * Uses fs.promises.readFile — does not block the event loop.
 */
export async function loadRolePriorities(): Promise<Record<string, number>> {
  const now = Date.now();
  if (cachedRolePriorities && now - cachedRolePriorities.timestamp < CACHE_TTL_MS) {
    return cachedRolePriorities.data;
  }
  try {
    const content = await readFile(ROLE_PRIORITIES_PATH, 'utf-8');
    const roles = JSON.parse(content) as string[];
    const map: Record<string, number> = {};
    roles.forEach((role, index) => {
      map[role.toUpperCase()] = index + 1;
    });
    cachedRolePriorities = { data: map, timestamp: now };
    return map;
  } catch {
    return {};
  }
}

/** Internal sync fallback — returns cached data or empty (non-blocking, no fs call). */
function loadRolePrioritiesSync(): Record<string, number> {
  if (cachedRolePriorities) return cachedRolePriorities.data;
  return {};
}

export interface MatchingRule {
  id: string;
  name: string;
  priority: number;
  conditionType?: string | null;
  conditionValue?: string | number | null;
  conditions?: RuleCondition[] | null;
  transactionDirection?: string | null;
  glAccountId?: string | null;
  debitGlAccountId?: string | null;
  creditGlAccountId?: string | null;
}

export interface MatchResult {
  matchedRuleId: string | null;
  glAccountId: string | null;
}

export type LegacyRuleInspectionStatus = 'matched' | 'no_match' | 'ambiguous' | 'invalid';

export type LegacyRuleInspectionReason =
  | 'matched'
  | 'no_match'
  | 'ambiguous'
  | 'missing_effective_gl'
  | 'invalid_direction';

export interface LegacyRuleInspection {
  status: LegacyRuleInspectionStatus;
  matchedRuleId: string | null;
  glAccountId: string | null;
  candidateRuleIds: string[];
  reason: LegacyRuleInspectionReason;
}

/**
 * Pure read-only inspection of matching legacy rules: loads entity context,
 * filters active/matching rules, evaluates winner via `evaluateWinningRule`,
 * resolves effective GL via `resolveEffectiveRuleGlAccountId`, and preserves
 * explicit status/reason without inventing winners on missing GL or ties.
 */
export async function inspectMatchingRule(
  tx: Transaction,
  rules: MatchingRule[],
  companyId: string,
): Promise<LegacyRuleInspection> {
  const direction = deriveMovementDirection(tx.amount);
  if (!direction) {
    return {
      status: 'invalid',
      matchedRuleId: null,
      glAccountId: null,
      candidateRuleIds: [],
      reason: 'invalid_direction',
    };
  }

  const context = await loadEntityFirstContext(companyId);
  const rolePriorities = await loadRolePriorities();

  const matchingRules = rules
    .filter((rule) =>
      transactionMatchesRule(tx, rule, context.knownSocioPatterns, context.entityFirstMode),
    )
    .filter((rule) => bankAccountScopeAllows(rule.conditions, tx.bankAccountId));

  if (matchingRules.length === 0) {
    return {
      status: 'no_match',
      matchedRuleId: null,
      glAccountId: null,
      candidateRuleIds: [],
      reason: 'no_match',
    };
  }

  const candidateRuleIds = matchingRules.map((rule) => rule.id);
  const winner = evaluateWinningRule(matchingRules, tx, companyId, rolePriorities);

  if (!winner) {
    // BRE-012: canonical classifier emitted AMBIGUOUS (semantic tie) — no winner.
    return {
      status: 'ambiguous',
      matchedRuleId: null,
      glAccountId: null,
      candidateRuleIds,
      reason: 'ambiguous',
    };
  }

  const effectiveGlAccountId = resolveEffectiveRuleGlAccountId(winner, direction);
  if (!effectiveGlAccountId) {
    return {
      status: 'invalid',
      matchedRuleId: null,
      glAccountId: null,
      candidateRuleIds,
      reason: 'missing_effective_gl',
    };
  }

  return {
    status: 'matched',
    matchedRuleId: winner.id,
    glAccountId: effectiveGlAccountId,
    candidateRuleIds,
    reason: 'matched',
  };
}

/**
 * High-level matching — delegates to `inspectMatchingRule` to preserve
 * exact legacy selection and effective GL resolution without duplicating logic.
 */
export async function findMatchingRule(
  tx: Transaction,
  rules: MatchingRule[],
  companyId: string,
): Promise<MatchResult> {
  const inspection = await inspectMatchingRule(tx, rules, companyId);
  return {
    matchedRuleId: inspection.matchedRuleId,
    glAccountId: inspection.glAccountId,
  };
}

/**
 * Ordinal (code-unit) string compare for rule ids — the deterministic final
 * tiebreak of the Legacy winner selector, mirroring canonical-ranking.ts.
 */
function compareRuleIdOrdinal(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Previous Legacy winner selector (BRE-012 D2 fallback): orders candidates by
 * `rolePriority → dbPriority → ruleId (ascending ordinal)`. Retained temporarily behind
 * the existing `RULE_ENGINE_V2_ENABLED` flag so production behavior is unchanged
 * until the canonical cutover is enabled. Removable in a later change.
 */
function selectLegacyWinner(
  matchingRules: MatchingRule[],
  tx: Transaction,
  rolePriorities: Record<string, number>,
  contexts?: Array<{ pattern: string; role: string }>,
): MatchingRule {
  const descLower = tx.description.toLowerCase();

  const scored = matchingRules.map((rule) => {
    let highestRolePriority = 999;

    const conditions: RuleCondition[] =
      Array.isArray(rule.conditions) && rule.conditions.length > 0
        ? rule.conditions
        : rule.conditionValue
          ? [
              {
                field: 'description' as const,
                operator: (rule.conditionType || 'contains') as RuleCondition['operator'],
                value: rule.conditionValue,
              },
            ]
          : [];

    for (const cond of conditions) {
      if (cond.field === 'description') {
        const condValue = String(cond.value).toLowerCase();
        if (descLower.includes(condValue) && contexts) {
          for (const ctx of contexts) {
            if (condValue.includes(ctx.pattern.toLowerCase())) {
              const prio = rolePriorities[ctx.role.toUpperCase()] ?? 99;
              if (prio < highestRolePriority) {
                highestRolePriority = prio;
              }
            }
          }
        }
      }
    }

    return { rule, rolePriority: highestRolePriority, dbPriority: rule.priority ?? 99 };
  });

  scored.sort((a, b) => {
    if (a.rolePriority !== b.rolePriority) return a.rolePriority - b.rolePriority;
    if (a.dbPriority !== b.dbPriority) return a.dbPriority - b.dbPriority;
    // Deterministic final tiebreak (same intent as canonical-ranking.ts): equal
    // role/db priority must not depend on rule input order.
    return compareRuleIdOrdinal(a.rule.id, b.rule.id);
  });

  return scored[0]!.rule;
}

export function evaluateWinningRule(
  matchingRules: MatchingRule[],
  tx: Transaction,
  companyId: string,
  rolePriorities: Record<string, number> = loadRolePrioritiesSync(),
  contexts?: Array<{ pattern: string; role: string }>,
): MatchingRule | undefined {
  matchingRules = matchingRules.filter(rule => bankAccountScopeAllows(rule.conditions, tx.bankAccountId));
  if (matchingRules.length === 0) return undefined;
  if (matchingRules.length === 1) return matchingRules[0]!;

  // BRE-012 (D2): the Legacy winner cutover to the shared canonical comparator is
  // gated behind the EXISTING `RULE_ENGINE_V2_ENABLED` flag — no new flag is
  // introduced and `BANK_RULE_ENGINE` (global engine mode selector) is not reused
  // for this internal branch. Flag OFF keeps the Legacy ordering
  // (rolePriority → dbPriority → ruleId ascending; S11 deterministic tiebreak);
  // flag ON uses the canonical comparator.
  if (!isRuleEngineV2Enabled()) {
    return selectLegacyWinner(matchingRules, tx, rolePriorities, contexts);
  }

  // BRE-012 (D1): rank with the SHARED canonical comparator using ONLY the shared
  // scoring pipeline (evaluateCondition + computeSpecificity + computeMatchQuality).
  // rolePriority/dbPriority/input order are no longer ranking signals.
  const fullTx: CanonicalTransaction = {
    id: 'dummy-id',
    date: new Date(),
    description: tx.description,
    amount: tx.amount,
    bankAccountId: tx.bankAccountId ?? 'dummy-bank',
    companyId,
  };

  const canonicalCandidates: CanonicalCandidate[] = [];

  for (const rule of matchingRules) {
    const conditions = normalizeRuleForPrecedence(rule as unknown as RulePrecedenceRule);
    if (conditions.length === 0) continue;

    const evaluated: EvaluatedCondition[] = [];
    let allMatch = true;
    for (const cond of conditions) {
      const { cond: compatCond, tx: compatTx } = normalizeInputsForCompatibility(cond, fullTx);
      let result: EvaluatedCondition;
      try {
        result = evaluateCanonicalCondition(compatCond, compatTx);
      } catch {
        result = { type: cond.type, score: 0, match: false, detail: 'Unsupported type' };
      }
      evaluated.push(result);
      if (!result.match) allMatch = false;
    }

    if (!allMatch) continue;

    canonicalCandidates.push({
      ruleId: rule.id,
      specificityScore: computeSpecificity(evaluated),
      matchQuality: computeMatchQuality(evaluated.filter(e => e.type !== 'bank_account_eq').map((e) => e.score)),
      priority: rule.priority ?? 99,
    });
  }

  if (canonicalCandidates.length === 0) return undefined;

  const ranked = rankCanonical(canonicalCandidates);
  const decision = classifyCanonical(ranked);

  if (decision.ambiguous || !decision.winner) return undefined;

  return matchingRules.find((r) => r.id === decision.winner!.ruleId);
}
