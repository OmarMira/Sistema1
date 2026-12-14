import { describe, it, expect, vi } from 'vitest';

// Mock db so findMatchingRule tests don't need a real database connection
const mockDb = vi.hoisted(() => ({
  company: { findUnique: vi.fn().mockResolvedValue(null) },
  bankRule: { findMany: vi.fn() },
  bankStatement: { findMany: vi.fn() },
  bankTransaction: { findMany: vi.fn() },
  pendingApproval: { findMany: vi.fn() },
  entityContext: { findMany: vi.fn() },
}));
vi.mock('@/lib/db', () => ({ db: mockDb }));

const mockJournalService = vi.hoisted(() => ({
  createFromBankTransaction: vi.fn(),
  recalculateBalance: vi.fn(),
}));
vi.mock('@/lib/services/journal-entry.service', () => ({ JournalEntryService: mockJournalService }));
vi.mock('@/lib/fiscal-period-guard', () => ({ assertActiveFiscalPeriod: vi.fn() }));

import { transactionMatchesRule, findMatchingRule, evaluateWinningRule } from '@/lib/services/rule-matching-engine';
import type { Transaction, Rule, MatchingRule } from '@/lib/services/rule-matching-engine';
import { evaluateTransactionAgainstRules } from '@/lib/services/rule-precedence-engine';
import { matchTransactions, executeApplyAll } from '@/lib/services/apply-all-engine';
import { simulateApply } from '@/lib/services/rule-simulation.service';
import { runRuleEngineV2Shadow } from '@/lib/services/rule-engine-adapter';
import type { RulePrecedenceRule } from '@/lib/services/rule-precedence-engine';

function tx(overrides: Partial<Transaction> = {}): Transaction {
  return { description: 'Zelle payment to John', amount: -150.0, ...overrides };
}

function v2Rule(conditions: any[], overrides: Partial<Rule> = {}): Rule {
  return { conditions, ...overrides };
}

function v1Rule(overrides: Partial<Rule> = {}): Rule {
  return {
    conditionType: 'contains',
    conditionValue: 'zelle',
    ...overrides,
  };
}

describe('transactionMatchesRule', () => {
  // ── Direction ──────────────────────────────────────────
  describe('direction filter', () => {
    it('returns false if direction=debit and amount >= 0', () => {
      expect(transactionMatchesRule(tx({ amount: 100 }), v1Rule({ transactionDirection: 'debit' }))).toBe(false);
    });

    it('returns false if direction=credit and amount < 0', () => {
      expect(transactionMatchesRule(tx({ amount: -50 }), v1Rule({ transactionDirection: 'credit' }))).toBe(false);
    });

    it('passes direction filter when direction matches', () => {
      expect(transactionMatchesRule(tx({ amount: -50 }), v1Rule({ transactionDirection: 'debit' }))).toBe(true);
      expect(transactionMatchesRule(tx({ amount: 100 }), v1Rule({ transactionDirection: 'credit' }))).toBe(true);
    });
  });

  // ── V2 conditions ──────────────────────────────────────
  describe('v2 conditions array (AND logic)', () => {
    it('matches all conditions with AND logic', () => {
      const r = v2Rule([
        { field: 'description', operator: 'contains', value: 'Zelle' },
        { field: 'amount', operator: 'greater_than', value: '100' },
      ]);
      expect(transactionMatchesRule(tx({ amount: -200 }), r)).toBe(true);
    });

    it('fails if ANY condition fails (AND)', () => {
      const r = v2Rule([
        { field: 'description', operator: 'contains', value: 'Zelle' },
        { field: 'amount', operator: 'greater_than', value: '200' },
      ]);
      expect(transactionMatchesRule(tx({ amount: -150 }), r)).toBe(false);
    });

    it('supports equals operator on description', () => {
      const r = v2Rule([{ field: 'description', operator: 'equals', value: 'zelle payment to john' }]);
      expect(transactionMatchesRule(tx(), r)).toBe(true);
      expect(transactionMatchesRule(tx({ description: 'Other' }), r)).toBe(false);
    });

    it('supports starts_with operator', () => {
      const r = v2Rule([{ field: 'description', operator: 'starts_with', value: 'Zelle' }]);
      expect(transactionMatchesRule(tx(), r)).toBe(true);
      expect(transactionMatchesRule(tx({ description: 'Payment via Zelle' }), r)).toBe(false);
    });

    it('supports ends_with operator', () => {
      const r = v2Rule([{ field: 'description', operator: 'ends_with', value: 'John' }]);
      expect(transactionMatchesRule(tx(), r)).toBe(true);
      expect(transactionMatchesRule(tx({ description: 'John payment' }), r)).toBe(false);
    });

    it('supports amount_greater and amount_less operators', () => {
      const tx150 = tx({ amount: -150 });
      expect(transactionMatchesRule(tx150, v2Rule([{ field: 'amount', operator: 'amount_greater', value: '100' }]))).toBe(true);
      expect(transactionMatchesRule(tx150, v2Rule([{ field: 'amount', operator: 'amount_greater', value: '200' }]))).toBe(false);
      expect(transactionMatchesRule(tx150, v2Rule([{ field: 'amount', operator: 'amount_less', value: '200' }]))).toBe(true);
      expect(transactionMatchesRule(tx150, v2Rule([{ field: 'amount', operator: 'amount_less', value: '100' }]))).toBe(false);
    });

    it('uses absolute value for amount comparisons', () => {
      expect(transactionMatchesRule(tx({ amount: -150 }), v2Rule([{ field: 'amount', operator: 'equals', value: '150' }]))).toBe(true);
      expect(transactionMatchesRule(tx({ amount: 150 }), v2Rule([{ field: 'amount', operator: 'equals', value: '150' }]))).toBe(true);
    });

    it('normalizes whitespace consistently', () => {
      const r = v2Rule([{ field: 'description', operator: 'contains', value: '  zelle   payment  ' }]);
      expect(transactionMatchesRule(tx({ description: 'Zelle   Payment   to   John' }), r)).toBe(true);
    });

    it('returns false for empty conditions array (falls through)', () => {
      expect(transactionMatchesRule(tx(), v2Rule([]))).toBe(false);
    });

    it('returns false for null/undefined conditions', () => {
      expect(transactionMatchesRule(tx(), v2Rule(null as any))).toBe(false);
    });
  });

  // ── V1 legacy ──────────────────────────────────────────
  describe('v1 legacy fields', () => {
    it('matches by description contains', () => {
      expect(transactionMatchesRule(tx(), v1Rule({ conditionType: 'contains', conditionValue: 'zelle' }))).toBe(true);
      expect(transactionMatchesRule(tx(), v1Rule({ conditionType: 'contains', conditionValue: 'paypal' }))).toBe(false);
    });

    it('matches by amount_greater', () => {
      const r = v1Rule({ conditionType: 'amount_greater', conditionValue: 100 });
      expect(transactionMatchesRule(tx({ amount: -200 }), r)).toBe(true);
      expect(transactionMatchesRule(tx({ amount: -50 }), r)).toBe(false);
    });

    it('matches by amount_less', () => {
      const r = v1Rule({ conditionType: 'amount_less', conditionValue: 200 });
      expect(transactionMatchesRule(tx({ amount: -150 }), r)).toBe(true);
      expect(transactionMatchesRule(tx({ amount: -300 }), r)).toBe(false);
    });

    it('matches by starts_with', () => {
      const r = v1Rule({ conditionType: 'starts_with', conditionValue: 'zelle' });
      expect(transactionMatchesRule(tx({ description: 'Zelle payment' }), r)).toBe(true);
    });

    it('matches by ends_with', () => {
      const r = v1Rule({ conditionType: 'ends_with', conditionValue: 'john' });
      expect(transactionMatchesRule(tx({ description: 'Payment to John' }), r)).toBe(true);
    });
  });

  // ── Edge cases ─────────────────────────────────────────
  describe('edge cases', () => {
    it('returns false when conditionValue is null/undefined', () => {
      const r = v1Rule({ conditionType: 'contains', conditionValue: null });
      expect(transactionMatchesRule(tx(), r)).toBe(false);
    });

    it('v2 takes precedence over v1 when both present', () => {
      const r = {
        conditionType: 'contains',
        conditionValue: 'paypal',
        conditions: [{ field: 'description', operator: 'contains', value: 'zelle' }],
      } as Rule;
      expect(transactionMatchesRule(tx(), r)).toBe(true);
    });

    it('skips rule with empty condition value after normalization', () => {
      const r = v2Rule([{ field: 'description', operator: 'contains', value: '' }]);
      expect(transactionMatchesRule(tx(), r)).toBe(false);
    });

    it('wildcard * matches any non-empty value', () => {
      const r = v2Rule([{ field: 'description', operator: 'contains', value: '*' }]);
      expect(transactionMatchesRule(tx({ description: 'anything' }), r)).toBe(true);
      // Should NOT match empty description (but our Transaction type requires a string, so skip that case)
    });
  });
});

// BRE-012 (D2): the Legacy winner cutover is gated behind the EXISTING
// RULE_ENGINE_V2_ENABLED flag. The canonical comparator tests below run with the
// flag ON; a dedicated describe exercises the flag OFF (Legacy preserved) path.
beforeEach(() => {
  vi.stubEnv('RULE_ENGINE_V2_ENABLED', 'true');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

// ── findMatchingRule ─────────────────────────────────────
function matchingRule(overrides: Partial<MatchingRule> = {}): MatchingRule {
  return {
    id: 'rule-1',
    name: 'Test Rule',
    priority: 5,
    conditions: [{ field: 'description', operator: 'contains', value: 'interes' }],
    glAccountId: 'gl-001',
    ...overrides,
  };
}

describe('findMatchingRule', () => {
  it('matches with normalized whitespace and casing', async () => {
    const rules = [
      matchingRule({
        id: 'rule-1',
        conditions: [{ field: 'description', operator: 'contains', value: '  INTERES  ' }],
      }),
    ];
    const result = await findMatchingRule(
      { description: 'interes bancario', amount: -500 },
      rules,
      'company-1',
    );
    expect(result.matchedRuleId).toBe('rule-1');
    expect(result.glAccountId).toBe('gl-001');
  });

  it('higher priority rule wins over lower', async () => {
    const rules = [
      matchingRule({
        id: 'rule-low',
        priority: 99,
        glAccountId: 'gl-low',
        conditions: [{ field: 'description', operator: 'contains', value: 'interes' }],
      }),
      matchingRule({
        id: 'rule-high',
        priority: 1,
        glAccountId: 'gl-high',
        conditions: [{ field: 'description', operator: 'contains', value: 'interes' }],
      }),
    ];
    const result = await findMatchingRule(
      { description: 'interes bancario', amount: -500 },
      rules,
      'company-1',
    );
    expect(result.matchedRuleId).toBe('rule-high');
    expect(result.glAccountId).toBe('gl-high');
  });

  it('same priority — full semantic tie is AMBIGUOUS (BRE-012), not first-rule-wins', async () => {
    // BRE-012: two rules identical on every canonical key (tier, weight, quality,
    // priority) are semantically indistinguishable → AMBIGUOUS. The old
    // input-order stable-sort tiebreak is removed; ruleId never fabricates a winner.
    const rules = [
      matchingRule({
        id: 'rule-first',
        priority: 5,
        glAccountId: 'gl-first',
        conditions: [{ field: 'description', operator: 'contains', value: 'interes' }],
      }),
      matchingRule({
        id: 'rule-second',
        priority: 5,
        glAccountId: 'gl-second',
        conditions: [{ field: 'description', operator: 'contains', value: 'interes' }],
      }),
    ];
    const result = await findMatchingRule(
      { description: 'interes bancario', amount: -500 },
      rules,
      'company-1',
    );
    expect(result.matchedRuleId).toBeNull();
    expect(result.glAccountId).toBeNull();
  });

  it('wildcard * condition matches any non-empty value', async () => {
    const rules = [
      matchingRule({
        id: 'rule-wild',
        conditions: [{ field: 'description', operator: 'contains', value: '*' }],
      }),
    ];
    const result = await findMatchingRule(
      { description: 'anything here', amount: -100 },
      rules,
      'company-1',
    );
    expect(result.matchedRuleId).toBe('rule-wild');
  });

  it('returns null when no rule matches', async () => {
    const rules = [
      matchingRule({
        conditions: [{ field: 'description', operator: 'contains', value: 'nonexistent' }],
      }),
    ];
    const result = await findMatchingRule(
      { description: 'interes bancario', amount: -500 },
      rules,
      'company-1',
    );
    expect(result.matchedRuleId).toBeNull();
    expect(result.glAccountId).toBeNull();
  });

  it('skips rule with empty condition and falls through to no match', async () => {
    const rules = [
      matchingRule({
        id: 'rule-empty',
        conditions: [{ field: 'description', operator: 'contains', value: '' }],
      }),
    ];
    const result = await findMatchingRule(
      { description: 'interes bancario', amount: -500 },
      rules,
      'company-1',
    );
    expect(result.matchedRuleId).toBeNull();
  });
});

// ── evaluateWinningRule (BRE-012 canonical winner selection) ─────────────
describe('evaluateWinningRule', () => {
  it('single candidate wins directly', () => {
    const winner = evaluateWinningRule(
      [matchingRule({ id: 'only', priority: 5 })],
      { description: 'interes bancario', amount: -500 },
      'company-1',
      {},
      [],
    );
    expect(winner.id).toBe('only');
  });

  it('higher manual priority wins over lower (key 4, priority ASC)', () => {
    const winner = evaluateWinningRule(
      [
        matchingRule({ id: 'low', priority: 99, conditions: [{ field: 'description', operator: 'contains', value: 'interes' }] }),
        matchingRule({ id: 'high', priority: 1, conditions: [{ field: 'description', operator: 'contains', value: 'interes' }] }),
      ],
      { description: 'interes bancario', amount: -500 },
      'company-1',
      {},
      [],
    );
    expect(winner.id).toBe('high');
  });

  it('R-1 closure: tier-2 starts_with beats two tier-1 contains (BRE-012)', () => {
    // R-1 parity vector: R-B (description_starts_with, tier 2) vs R-A
    // (two description_contains, tier 1). Legacy must adopt the shared
    // tier-first canonical comparator and pick R-B, matching V2/Precedence.
    const winner = evaluateWinningRule(
      [
        matchingRule({
          id: 'R-A',
          priority: 10,
          conditions: [
            { field: 'description', operator: 'contains', value: 'mercado' },
            { field: 'description', operator: 'contains', value: 'pago' },
          ],
        }),
        matchingRule({
          id: 'R-B',
          priority: 10,
          conditions: [{ field: 'description', operator: 'starts_with', value: 'mercado' }],
        }),
      ],
      { description: 'mercado pago sa', amount: -100 },
      'company-1',
      {},
      [],
    );
    expect(winner.id).toBe('R-B');
  });

  it('full semantic tie (identical canonical keys) resolves to no winner (BRE-012)', () => {
    // Two rules differing only by ruleId tie on tier/weight/quality/priority:
    // classifyCanonical emits AMBIGUOUS, ruleId never fabricates a business winner.
    const winner = evaluateWinningRule(
      [
        matchingRule({ id: 'A', priority: 5, conditions: [{ field: 'description', operator: 'contains', value: 'interes' }] }),
        matchingRule({ id: 'B', priority: 5, conditions: [{ field: 'description', operator: 'contains', value: 'interes' }] }),
      ],
      { description: 'interes bancario', amount: -500 },
      'company-1',
      {},
      [],
    );
    expect(winner).toBeUndefined();
  });

  it('input order does not decide the winner (order-insensitive, BRE-012)', () => {
    const ruleA = matchingRule({ id: 'A', priority: 10, conditions: [{ field: 'description', operator: 'contains', value: 'mercado' }, { field: 'description', operator: 'contains', value: 'pago' }] });
    const ruleB = matchingRule({ id: 'B', priority: 10, conditions: [{ field: 'description', operator: 'starts_with', value: 'mercado' }] });
    const winner = evaluateWinningRule(
      [ruleB, ruleA],
      { description: 'mercado pago sa', amount: -100 },
      'company-1',
      {},
      [],
    );
    expect(winner.id).toBe('B');
  });
});

// ── BRE-012 D2: flag-gated Legacy cutover ─────────────────
// The Legacy winner-selection switch to the canonical comparator must be gated
// behind the existing RULE_ENGINE_V2_ENABLED flag (no new flag). These tests
// pin BOTH states: OFF (Legacy rolePriority → dbPriority → input order retained)
// and ON (canonical comparator decides).
describe('evaluateWinningRule — BRE-012 D2 flag gate (RULE_ENGINE_V2_ENABLED)', () => {
  // R-1 parity vector: R-A (two tier-1 contains) vs R-B (tier-2 starts_with).
  // Canonical tier-first picks R-B; Legacy input-order picks R-A.
  const r1Rules = (): MatchingRule[] => [
    matchingRule({
      id: 'R-A',
      priority: 10,
      conditions: [
        { field: 'description', operator: 'contains', value: 'mercado' },
        { field: 'description', operator: 'contains', value: 'pago' },
      ],
    }),
    matchingRule({
      id: 'R-B',
      priority: 10,
      conditions: [{ field: 'description', operator: 'starts_with', value: 'mercado' }],
    }),
  ];

  it('flag OFF keeps the previous Legacy winner (R-1 → R-A by input order)', () => {
    vi.stubEnv('RULE_ENGINE_V2_ENABLED', 'false');
    const winner = evaluateWinningRule(
      r1Rules(),
      { description: 'mercado pago sa', amount: -100 },
      'company-1',
      {},
      [],
    );
    expect(winner?.id).toBe('R-A');
  });

  it('flag ON produces R-1 → R-B via the canonical comparator', () => {
    vi.stubEnv('RULE_ENGINE_V2_ENABLED', 'true');
    const winner = evaluateWinningRule(
      r1Rules(),
      { description: 'mercado pago sa', amount: -100 },
      'company-1',
      {},
      [],
    );
    expect(winner?.id).toBe('R-B');
  });

  it('no new flag exists: Legacy preserves input order when RULE_ENGINE_V2_ENABLED is unset', () => {
    // The gate reads the pre-existing RULE_ENGINE_V2_ENABLED env key only; no
    // new flag is introduced. Unset behaves like OFF (Legacy path).
    delete process.env.RULE_ENGINE_V2_ENABLED;
    const winner = evaluateWinningRule(
      r1Rules(),
      { description: 'mercado pago sa', amount: -100 },
      'company-1',
      {},
      [],
    );
    expect(winner?.id).toBe('R-A');
  });

  it('AMBIGUOUS fail-safe applies only in the canonical (enabled) path', () => {
    const identical = () => [
      matchingRule({ id: 'A', priority: 5, conditions: [{ field: 'description', operator: 'contains', value: 'interes' }] }),
      matchingRule({ id: 'B', priority: 5, conditions: [{ field: 'description', operator: 'contains', value: 'interes' }] }),
    ];

    // ON: full semantic tie → AMBIGUOUS → no winner.
    vi.stubEnv('RULE_ENGINE_V2_ENABLED', 'true');
    expect(
      evaluateWinningRule(identical(), { description: 'interes bancario', amount: -500 }, 'company-1', {}, []),
    ).toBeUndefined();

    // OFF: Legacy retains the input-order tiebreak → a winner always exists.
    vi.stubEnv('RULE_ENGINE_V2_ENABLED', 'false');
    expect(
      evaluateWinningRule(identical(), { description: 'interes bancario', amount: -500 }, 'company-1', {}, [])?.id,
    ).toBe('A');
  });

  it('canonical path still emits AMBIGUOUS → undefined (flag ON) for full semantic tie', () => {
    vi.stubEnv('RULE_ENGINE_V2_ENABLED', 'true');
    const winner = evaluateWinningRule(
      [
        matchingRule({ id: 'A', priority: 5, conditions: [{ field: 'description', operator: 'contains', value: 'interes' }] }),
        matchingRule({ id: 'B', priority: 5, conditions: [{ field: 'description', operator: 'contains', value: 'interes' }] }),
      ],
      { description: 'interes bancario', amount: -500 },
      'company-1',
      {},
      [],
    );
    expect(winner).toBeUndefined();
  });
});

// ── BankRule.intent / BankRule.observedNameRole: metadata, not matching input ──
//
// Both columns are provenance and dedupe metadata written when a rule is
// created: `entity-classifier` compares them to decide whether an equivalent
// rule already exists. They are NOT matching input. `BankTransaction` has no
// intent column and no name-role column, the matchers below never read either
// field, and whether a movement is eligible is decided only by
// `transactionDirection` and `conditions`. The tests in this block pin that
// contract, so nobody mistakes the absence of an intent/name-role filter for a
// bug: describing these fields as matching input would promise behaviour the
// engine does not deliver.

// Rule shapes extended with the two metadata columns the database row carries.
type MetadataRule = Rule & { intent?: string | null; observedNameRole?: string | null };
type MetadataMatchingRule = MatchingRule & { intent?: string | null; observedNameRole?: string | null };
type MetadataPrecedenceRule = RulePrecedenceRule & {
  intent?: string | null;
  observedNameRole?: string | null;
};

/** A rule whose direction and conditions are identical for every metadata value. */
function metadataRule(overrides: Partial<MetadataRule> = {}): MetadataRule {
  return {
    transactionDirection: 'debit',
    conditions: [{ field: 'description', operator: 'contains', value: 'zelle' }],
    ...overrides,
  };
}

function metadataMatchingRule(overrides: Partial<MetadataMatchingRule> = {}): MetadataMatchingRule {
  return {
    id: 'rule-1',
    name: 'Test Rule',
    priority: 5,
    transactionDirection: 'debit',
    conditions: [{ field: 'description', operator: 'contains', value: 'zelle' }],
    glAccountId: 'gl-001',
    ...overrides,
  };
}

function metadataPrecedenceRule(overrides: Partial<MetadataPrecedenceRule> = {}): MetadataPrecedenceRule {
  return {
    id: 'rule-1',
    priority: 5,
    conditionType: 'contains',
    conditionValue: 'zelle',
    transactionDirection: 'debit',
    conditions: [{ field: 'description', operator: 'contains', value: 'zelle' }],
    glAccountId: 'gl-001',
    isActive: true,
    ...overrides,
  };
}

const metadataMovement = { description: 'Zelle payment to John', amount: -150 };
const metadataPrecedenceMovement = {
  id: 'tx-1',
  date: new Date('2026-01-01'),
  description: 'Zelle payment to John',
  amount: -150,
  bankAccountId: 'Bank-A',
};

describe('BankRule.intent is provenance metadata, not matching input', () => {
  it('two rules identical in direction and conditions but with different intent both match the same transaction', () => {
    const movement = tx(metadataMovement);
    const rentRule = metadataRule({ intent: 'RENT_PAYMENT' });
    const transferRule = metadataRule({ intent: 'TRANSFER' });

    // Intent gates nothing: the very same movement satisfies both rules.
    expect(transactionMatchesRule(movement, rentRule)).toBe(true);
    expect(transactionMatchesRule(movement, transferRule)).toBe(true);

    // Intent decides nothing either: the two rules stay indistinguishable, so
    // winner selection reports AMBIGUOUS rather than letting intent pick one.
    const winner = evaluateWinningRule(
      [
        metadataMatchingRule({ id: 'rent', intent: 'RENT_PAYMENT' }),
        metadataMatchingRule({ id: 'transfer', intent: 'TRANSFER' }),
      ],
      movement,
      'company-1',
      {},
      [],
    );
    expect(winner).toBeUndefined();
  });

  it('precedence matcher keeps both candidates when only intent differs', () => {
    const out = evaluateTransactionAgainstRules(metadataPrecedenceMovement, [
      metadataPrecedenceRule({ id: 'rent', intent: 'RENT_PAYMENT' }),
      metadataPrecedenceRule({ id: 'transfer', intent: 'TRANSFER' }),
    ]);

    expect(out.candidates.map((c) => c.ruleId).sort()).toEqual(['rent', 'transfer']);
    // Identical ranking keys: intent did not make one rule more or less specific.
    expect(out.candidates[0].specificityScore).toBe(out.candidates[1].specificityScore);
    expect(out.candidates[0].matchQuality).toBe(out.candidates[1].matchQuality);
    expect(out.winner).toBeUndefined();
    expect(out.reason).toBe('AMBIGUOUS');
  });
});

describe('BankRule.observedNameRole is provenance metadata, not matching input', () => {
  it('two rules identical in direction and conditions but with different observedNameRole both match the same transaction', () => {
    const movement = tx(metadataMovement);
    const payerRule = metadataRule({ observedNameRole: 'PAYER' });
    const payeeRule = metadataRule({ observedNameRole: 'PAYEE' });

    // The observed name role gates nothing: both rules apply to the movement.
    expect(transactionMatchesRule(movement, payerRule)).toBe(true);
    expect(transactionMatchesRule(movement, payeeRule)).toBe(true);

    // And it decides nothing either: the pair remains a semantic tie.
    const winner = evaluateWinningRule(
      [
        metadataMatchingRule({ id: 'payer', observedNameRole: 'PAYER' }),
        metadataMatchingRule({ id: 'payee', observedNameRole: 'PAYEE' }),
      ],
      movement,
      'company-1',
      {},
      [],
    );
    expect(winner).toBeUndefined();
  });

  it('precedence matcher keeps both candidates when only observedNameRole differs', () => {
    const out = evaluateTransactionAgainstRules(metadataPrecedenceMovement, [
      metadataPrecedenceRule({ id: 'payer', observedNameRole: 'PAYER' }),
      metadataPrecedenceRule({ id: 'payee', observedNameRole: 'PAYEE' }),
    ]);

    expect(out.candidates.map((c) => c.ruleId).sort()).toEqual(['payee', 'payer']);
    expect(out.candidates[0].specificityScore).toBe(out.candidates[1].specificityScore);
    expect(out.candidates[0].matchQuality).toBe(out.candidates[1].matchQuality);
    expect(out.winner).toBeUndefined();
    expect(out.reason).toBe('AMBIGUOUS');
  });
});

// Apply All (the operator's manual path) must never pick a winner between two
// active rules matching the same movement: the movement is excluded and the
// competing rules are reported so the operator can decide which rule to keep.
describe('Apply All reports rule conflicts instead of picking a winner', () => {
  function applyAllRule(overrides: Record<string, unknown> = {}) {
    return {
      id: 'rule-a',
      name: 'Gas Rule',
      companyId: 'c1',
      priority: 1,
      conditions: null,
      conditionType: 'contains',
      conditionValue: 'gas',
      transactionDirection: 'debit',
      glAccountId: 'gl-a',
      debitGlAccountId: null,
      creditGlAccountId: null,
      isActive: true,
      ...overrides,
    };
  }

  function movement(overrides: Record<string, unknown> = {}) {
    return {
      id: 'tx-1',
      statementId: 'stmt-1',
      date: new Date('2026-01-15T00:00:00.000Z'),
      description: 'GAS STATION PAYMENT',
      amount: -45.5,
      isReconciled: false,
      isIgnored: false,
      journalEntryId: null,
      matchedRuleId: null,
      glAccountId: null,
      importHash: null,
      status: 'unreviewed',
      updatedAt: new Date('2026-01-15T00:00:00.000Z'),
      ...overrides,
    };
  }

  function setupMatch(rules: any[], rows: any[]) {
    mockDb.company.findUnique.mockResolvedValue({ entityFirstMode: false, maxApplyTransactions: 200 });
    mockDb.bankRule.findMany.mockImplementation(async (args?: any) =>
      args?.where?.isActive === undefined ? rules : rules.filter((r) => r.isActive === args.where.isActive));
    mockDb.bankStatement.findMany.mockResolvedValue([{ id: 'stmt-1', bankAccountId: 'ba-1' }]);
    mockDb.bankTransaction.findMany.mockResolvedValue(rows);
    mockDb.entityContext.findMany.mockResolvedValue([]);
    mockDb.pendingApproval.findMany.mockResolvedValue([]);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('RULE_ENGINE_ADAPTER_ENABLED', 'false');
    vi.stubEnv('RULE_ENGINE_V2_ENABLED', 'false');
  });

  it('excludes a movement matched by two active rules and names both rules as a conflict', async () => {
    const gasRule = applyAllRule({ id: 'rule-a', name: 'Gas Rule', priority: 1, conditionValue: 'gas' });
    const stationRule = applyAllRule({ id: 'rule-b', name: 'Station Rule', priority: 2, conditionValue: 'station' });
    const row = movement();
    setupMatch([gasRule, stationRule], [row]);

    const result = await matchTransactions('c1');

    expect(result.matchedRules).toEqual([]);
    expect(result.transactions).toEqual([]);
    expect(result.totalCount).toBe(0);
    expect(result.totalAmount).toBe(0);
    expect(result.conflicts).toEqual([
      {
        transaction: {
          id: 'tx-1',
          date: row.date,
          description: 'GAS STATION PAYMENT',
          amount: -45.5,
        },
        rules: [
          { id: 'rule-a', name: 'Gas Rule' },
          { id: 'rule-b', name: 'Station Rule' },
        ],
      },
    ]);
  });

  it('applies exactly as today when exactly one active rule matches and reports no conflicts', async () => {
    const gasRule = applyAllRule({ id: 'rule-a', name: 'Gas Rule', priority: 1, conditionValue: 'gas' });
    const row = movement();
    setupMatch([gasRule], [row]);

    const result = await matchTransactions('c1');

    expect(result.conflicts).toBeUndefined();
    expect(result.matchedRules).toHaveLength(1);
    expect(result.matchedRules[0].rule).toEqual({ id: 'rule-a', name: 'Gas Rule', priority: 1 });
    expect(result.matchedRules[0].txIds).toEqual(['tx-1']);
    expect(result.transactions).toEqual([
      { id: 'tx-1', amount: -45.5, description: 'GAS STATION PAYMENT' },
    ]);
    expect(result.totalCount).toBe(1);
    expect(result.totalAmount).toBe(-45.5);
  });

  it('does not treat a matching inactive rule as a conflict: one active match still applies', async () => {
    const activeRule = applyAllRule({ id: 'rule-active', name: 'Active Gas', conditionValue: 'gas', isActive: true });
    const inactiveRule = applyAllRule({
      id: 'rule-inactive', name: 'Inactive Station', conditionValue: 'station', priority: 1, isActive: false,
    });
    const row = movement();
    setupMatch([activeRule, inactiveRule], [row]);

    const result = await matchTransactions('c1');

    expect(mockDb.bankRule.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { companyId: 'c1', isActive: true },
    }));
    expect(result.conflicts).toBeUndefined();
    expect(result.matchedRules).toHaveLength(1);
    expect(result.matchedRules[0].rule.id).toBe('rule-active');
    expect(result.matchedRules[0].txIds).toEqual(['tx-1']);
    expect(result.transactions.map((t) => t.id)).toEqual(['tx-1']);
    expect(result.totalCount).toBe(1);
  });

  it('writes nothing for a conflicted movement while an unambiguous movement still applies', async () => {
    const gasRule = applyAllRule({ id: 'rule-a', name: 'Gas Rule', priority: 1, conditionValue: 'gas', glAccountId: 'gl-a' });
    const stationRule = applyAllRule({ id: 'rule-b', name: 'Station Rule', priority: 2, conditionValue: 'station', glAccountId: 'gl-b' });
    const groceryRule = applyAllRule({ id: 'rule-c', name: 'Grocery Rule', priority: 3, conditionValue: 'grocery', glAccountId: 'gl-c' });
    const conflicted = movement({ id: 'tx-conflict' });
    const unambiguous = movement({ id: 'tx-ok', description: 'GROCERY MARKET', amount: -20 });
    setupMatch([gasRule, stationRule, groceryRule], [conflicted, unambiguous]);

    const match = await matchTransactions('c1');
    expect(match.conflicts).toHaveLength(1);
    expect(match.conflicts![0].transaction.id).toBe('tx-conflict');
    expect(match.matchedRules.map((r) => [r.rule.id, r.txIds])).toEqual([['rule-c', ['tx-ok']]]);
    expect(match.totalCount).toBe(1);
    expect(match.totalAmount).toBe(-20);

    mockJournalService.createFromBankTransaction.mockResolvedValue('je-1');
    const writeCalls: any[] = [];
    const tx = {
      bankRule: { findMany: vi.fn().mockResolvedValue([gasRule, stationRule, groceryRule]) },
      pendingApproval: { findMany: vi.fn().mockResolvedValue([]) },
      bankTransaction: {
        findMany: vi.fn(async (args: any) => {
          if (args?.where?.glAccountId) {
            return [{
              id: 'tx-ok', date: unambiguous.date, amount: unambiguous.amount,
              description: unambiguous.description, glAccountId: 'gl-c', statementId: 'stmt-1',
            }];
          }
          if (args?.select?.date) return [{ id: 'tx-ok', date: unambiguous.date }];
          return [{ id: 'tx-ok' }];
        }),
        updateManyAndReturn: vi.fn(async (args: any) => {
          writeCalls.push(args);
          const ids = args.where.AND[1].id.in as string[];
          return ids.map((id) => ({ id }));
        }),
        updateMany: vi.fn(),
      },
      bankStatement: { findMany: vi.fn().mockResolvedValue([{ id: 'stmt-1', bankAccountId: 'ba-1' }]) },
      bankAccount: { findMany: vi.fn().mockResolvedValue([{ id: 'ba-1', glAccountId: 'gl-bank' }]) },
      journalEntry: { updateMany: vi.fn() },
      ruleApplyRecord: { create: vi.fn().mockResolvedValue({ id: 'record-1' }) },
    };

    const applied = await executeApplyAll('c1', tx, match, { userId: 'u1', origin: 'batch' });

    expect(applied.appliedCount).toBe(1);
    expect(tx.bankTransaction.updateManyAndReturn).toHaveBeenCalledTimes(1);
    expect(writeCalls).toHaveLength(1);
    expect(writeCalls[0].where.AND[1].id.in).toEqual(['tx-ok']);
    expect(JSON.stringify(writeCalls)).not.toContain('tx-conflict');
    expect(writeCalls[0].data).toEqual({ glAccountId: 'gl-c', matchedRuleId: 'rule-c' });
    expect(mockJournalService.createFromBankTransaction).toHaveBeenCalledTimes(1);
    expect(mockJournalService.createFromBankTransaction.mock.calls[0][1].bankTxId).toBe('tx-ok');
    expect(tx.ruleApplyRecord.create).toHaveBeenCalledTimes(1);
    expect(tx.bankTransaction.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['tx-ok'] } },
      data: { ruleApplyRecordId: 'record-1' },
    });
    expect(tx.journalEntry.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['je-1'] } },
      data: { ruleApplyRecordId: 'record-1' },
    });
  });

  it('creates no apply record or write when every movement conflicts', async () => {
    const gasRule = applyAllRule({ id: 'rule-a', name: 'Gas Rule', conditionValue: 'gas' });
    const stationRule = applyAllRule({ id: 'rule-b', name: 'Station Rule', priority: 2, conditionValue: 'station' });
    setupMatch([gasRule, stationRule], [movement({ id: 'tx-conflict' })]);

    const match = await matchTransactions('c1');
    expect(match.matchedRules).toEqual([]);
    expect(match.conflicts).toHaveLength(1);

    const tx = {
      bankRule: { findMany: vi.fn().mockResolvedValue([gasRule, stationRule]) },
      pendingApproval: { findMany: vi.fn().mockResolvedValue([]) },
      bankTransaction: {
        findMany: vi.fn().mockResolvedValue([]),
        updateManyAndReturn: vi.fn(),
        updateMany: vi.fn(),
      },
      bankStatement: { findMany: vi.fn().mockResolvedValue([]) },
      bankAccount: { findMany: vi.fn().mockResolvedValue([]) },
      journalEntry: { updateMany: vi.fn() },
      ruleApplyRecord: { create: vi.fn() },
    };

    const applied = await executeApplyAll('c1', tx, match, { userId: 'u1', origin: 'batch' });

    expect(applied).toMatchObject({ appliedCount: 0, journalEntryCount: 0 });
    expect(tx.bankTransaction.updateManyAndReturn).not.toHaveBeenCalled();
    expect(tx.bankTransaction.updateMany).not.toHaveBeenCalled();
    expect(tx.journalEntry.updateMany).not.toHaveBeenCalled();
    expect(tx.ruleApplyRecord.create).not.toHaveBeenCalled();
    expect(mockJournalService.createFromBankTransaction).not.toHaveBeenCalled();
  });

  // BR-01: the read-only simulator's contract is to report what the legacy
  // engine decides for each movement, so it keeps the concrete winner the
  // conflict refusal above denies to the write path.
  it('keeps the legacy winner in the read-only simulator when two active rules match', async () => {
    const gasRule = applyAllRule({ id: 'rule-a', name: 'Gas Rule', priority: 1, conditionValue: 'gas' });
    const stationRule = applyAllRule({ id: 'rule-b', name: 'Station Rule', priority: 2, conditionValue: 'station' });
    setupMatch([gasRule, stationRule], [movement()]);

    const simulation = await simulateApply('c1', { limit: 200 });

    expect(simulation.matchResult.conflicts).toBeUndefined();
    expect(simulation.matchResult.matchedRules).toHaveLength(1);
    expect(simulation.matchResult.matchedRules[0].rule.id).toBe('rule-a');
    expect(simulation.matchResult.matchedRules[0].txIds).toEqual(['tx-1']);
    expect(simulation.matchResult.transactions).toEqual([
      { id: 'tx-1', amount: -45.5, description: 'GAS STATION PAYMENT' },
    ]);
    expect(simulation.matchResult.totalCount).toBe(1);
    expect(simulation.matchResult.totalAmount).toBe(-45.5);
    expect(simulation.readOnly).toBe(true);
    expect(simulation.recordCreated).toBe(false);
  });
});

// ADR-012 Decision 3: manual priority decides the winner when the top-2 share
// tier and weight, even though the comparator lists the better-quality rule first.
describe('evaluateTransactionAgainstRules — winner follows the canonical priority decision', () => {
  // Both rules carry a single `description_contains` condition, so they tie on
  // tier (1) and weight (120) and differ only in match quality and priority.
  const fullDescriptionCondition = [{ field: 'description', operator: 'contains', value: 'zelle payment to john' }];
  const partialDescriptionCondition = [{ field: 'description', operator: 'contains', value: 'john' }];

  it('returns the better-priority rule when the quality leader has worse manual priority', () => {
    const out = evaluateTransactionAgainstRules(metadataPrecedenceMovement, [
      metadataPrecedenceRule({ id: 'quality-leader', priority: 10, conditions: fullDescriptionCondition }),
      metadataPrecedenceRule({ id: 'priority-leader', priority: 1, conditions: partialDescriptionCondition }),
    ]);

    // Canonical ranking order still puts match quality first.
    expect(out.candidates.map((c) => c.ruleId)).toEqual(['quality-leader', 'priority-leader']);
    expect(out.candidates[0].specificityScore).toBe(out.candidates[1].specificityScore);
    expect(out.candidates[0].matchQuality).toBeCloseTo(1, 10);
    expect(out.candidates[1].matchQuality).toBeCloseTo(4 / 21, 10);

    // The winner is the rule with the better (lower) manual priority.
    expect(out.winner?.ruleId).toBe('priority-leader');
    expect(out.winner?.priority).toBe(1);
    expect(out.ambiguous).toBe(false);
    expect(out.reason).toBe('WINNER');
  });

  it('keeps the quality leader as winner when it also has the better priority', () => {
    const out = evaluateTransactionAgainstRules(metadataPrecedenceMovement, [
      metadataPrecedenceRule({ id: 'quality-leader', priority: 1, conditions: fullDescriptionCondition }),
      metadataPrecedenceRule({ id: 'lower-quality', priority: 10, conditions: partialDescriptionCondition }),
    ]);

    expect(out.candidates.map((c) => c.ruleId)).toEqual(['quality-leader', 'lower-quality']);
    expect(out.winner?.ruleId).toBe('quality-leader');
    expect(out.winner?.priority).toBe(1);
    expect(out.ambiguous).toBe(false);
    expect(out.reason).toBe('WINNER');
  });

  it('reports AMBIGUOUS with no winner for a semantic tie', () => {
    const out = evaluateTransactionAgainstRules(metadataPrecedenceMovement, [
      metadataPrecedenceRule({ id: 'tie-a', priority: 5 }),
      metadataPrecedenceRule({ id: 'tie-b', priority: 5 }),
    ]);

    expect(out.candidates).toHaveLength(2);
    expect(out.winner).toBeUndefined();
    expect(out.ambiguous).toBe(true);
    expect(out.reason).toBe('AMBIGUOUS');
  });
});

// The V2 engine's classification must come from the same canonical winner: with
// equal tier and weight, manual priority picks a rule the ranking lists second.
describe('runRuleEngineV2Shadow — classification follows the canonical winner', () => {
  it('classifies with the priority winner, not the match-quality leader', () => {
    const baseRule = {
      companyId: 'company-1',
      isActive: true,
      conditionType: 'contains',
      transactionDirection: 'debit',
      debitGlAccountId: null,
      creditGlAccountId: null,
    };
    const rules = [
      {
        ...baseRule,
        id: 'quality-leader',
        priority: 10,
        conditions: [{ field: 'description', operator: 'contains', value: 'zelle payment to john' }],
        conditionValue: 'zelle payment to john',
        glAccountId: 'gl-quality',
      },
      {
        ...baseRule,
        id: 'priority-winner',
        priority: 1,
        conditions: [{ field: 'description', operator: 'contains', value: 'john' }],
        conditionValue: 'john',
        glAccountId: 'gl-priority',
      },
    ];

    const result = runRuleEngineV2Shadow(
      { id: 'tx-1', date: new Date('2026-01-01'), description: 'Zelle payment to John', amount: -150, bankAccountId: 'Bank-A' },
      rules,
      { status: 'not_run' },
      'company-1',
    );

    expect(result.outcome).toBe('matched');
    expect(result.matchedRuleId).toBe('priority-winner');
    expect(result.classification?.glAccountId).toBe('gl-priority');
  });
});

// The rules screen writes amount rules as `{ field, operator, value }`. Whatever
// the form writes must classify the same movement the same way in the legacy
// engine and in the canonical engine: an operator the form offers may never be
// stored in a shape that silently never matches.
describe('amount conditions agree across the legacy and canonical engines', () => {
  function amountRule(
    conditionType: 'amount_greater' | 'amount_less',
    conditionValue: string,
    field: 'amount' | 'description' = 'amount',
  ) {
    return {
      id: 'r-amount',
      companyId: 'company-1',
      name: 'Monto',
      priority: 5,
      isActive: true,
      conditionType,
      conditionValue,
      conditions: [{ field, operator: conditionType, value: conditionValue }],
      transactionDirection: 'any',
      glAccountId: 'gl-1',
      debitGlAccountId: 'gl-1',
      creditGlAccountId: 'gl-1',
    };
  }

  function legacyMatches(amount: number, rule: any): boolean {
    return transactionMatchesRule(tx({ amount, description: 'Transferencia recibida' }), rule);
  }

  function canonicalVerdict(amount: number, rule: any): 'matched' | 'no_match' {
    const result = runRuleEngineV2Shadow(
      {
        id: 'tx-amount',
        date: new Date('2026-01-01'),
        description: 'Transferencia recibida',
        amount,
        bankAccountId: 'Bank-A',
      },
      [rule],
      { status: 'not_run' },
      'company-1',
    );
    return result.outcome === 'matched' ? 'matched' : 'no_match';
  }

  describe('amount_greater', () => {
    const rule = amountRule('amount_greater', '50000');

    it('legacy engine matches above the amount and rejects below', () => {
      expect(legacyMatches(-60000, rule)).toBe(true);
      expect(legacyMatches(-40000, rule)).toBe(false);
    });

    it('canonical engine matches above the amount and rejects below', () => {
      expect(canonicalVerdict(-60000, rule)).toBe('matched');
      expect(canonicalVerdict(-40000, rule)).toBe('no_match');
    });

    it('both engines reach the same verdict', () => {
      for (const amount of [-60000, -40000]) {
        expect(legacyMatches(amount, rule)).toBe(canonicalVerdict(amount, rule) === 'matched');
      }
    });

    it('both engines agree on a rule already saved with the description field', () => {
      const staleRule = amountRule('amount_greater', '50000', 'description');
      for (const amount of [-60000, -40000]) {
        expect(legacyMatches(amount, staleRule)).toBe(canonicalVerdict(amount, staleRule) === 'matched');
      }
      expect(legacyMatches(-60000, staleRule)).toBe(true);
      expect(legacyMatches(-40000, staleRule)).toBe(false);
    });
  });

  describe('amount_less', () => {
    const rule = amountRule('amount_less', '50000');

    it('legacy engine matches below the amount and rejects above', () => {
      expect(legacyMatches(-40000, rule)).toBe(true);
      expect(legacyMatches(-60000, rule)).toBe(false);
    });

    it('canonical engine matches below the amount and rejects above', () => {
      expect(canonicalVerdict(-40000, rule)).toBe('matched');
      expect(canonicalVerdict(-60000, rule)).toBe('no_match');
    });

    it('both engines reach the same verdict', () => {
      for (const amount of [-40000, -60000]) {
        expect(legacyMatches(amount, rule)).toBe(canonicalVerdict(amount, rule) === 'matched');
      }
    });

    it('both engines agree on a rule already saved with the description field', () => {
      const staleRule = amountRule('amount_less', '50000', 'description');
      for (const amount of [-40000, -60000]) {
        expect(legacyMatches(amount, staleRule)).toBe(canonicalVerdict(amount, staleRule) === 'matched');
      }
      expect(legacyMatches(-40000, staleRule)).toBe(true);
      expect(legacyMatches(-60000, staleRule)).toBe(false);
    });
  });
});
