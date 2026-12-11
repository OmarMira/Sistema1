import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    company: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    entityContext: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    ruleExecutionAudit: {
      create: vi.fn().mockResolvedValue({}),
    },
  },
}));

vi.mock('@/lib/rule-engine/ai-bridge', () => ({
  aiFallback: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/rule-engine/audit', () => ({
  persistRuleExecutionAudit: vi.fn().mockResolvedValue(undefined),
}));

import {
  resolveImportRule,
  type ResolveImportRuleParams,
  type RuleRecord,
} from '@/lib/services/rule-precedence-import-resolver';

const MODES = ['legacy', 'precedence', 'v2'] as const;
type EngineMode = (typeof MODES)[number];

function setEngineMode(mode: EngineMode): void {
  process.env.BANK_RULE_ENGINE = mode;
  process.env.RULE_ENGINE_V2_ENABLED = mode === 'v2' ? 'true' : 'false';
  process.env.RULE_ENGINE_ADAPTER_ENABLED = mode === 'precedence' ? 'true' : 'false';
}

function makeRule(overrides: Partial<RuleRecord> = {}): RuleRecord {
  return {
    id: 'rule-1',
    name: 'Test Rule',
    companyId: 'comp-1',
    priority: 10,
    conditions: [{ field: 'description', operator: 'contains', value: 'ACME' }],
    conditionType: 'contains',
    conditionValue: 'ACME',
    transactionDirection: 'any',
    glAccountId: 'gl-legacy',
    debitGlAccountId: null,
    creditGlAccountId: null,
    isActive: true,
    ...overrides,
  };
}

function makeTx(overrides: Partial<ResolveImportRuleParams> = {}): ResolveImportRuleParams {
  return {
    id: 'tx-1',
    date: new Date('2026-04-01T00:00:00Z'),
    description: 'ACME CORP PAYMENT',
    amount: -100,
    bankAccountId: 'bank-1',
    ...overrides,
  };
}

describe('Effective GL Account Resolution across V1/V2 and engine modes (A–K)', () => {
  const prevEnv = {
    BANK_RULE_ENGINE: process.env.BANK_RULE_ENGINE,
    RULE_ENGINE_V2_ENABLED: process.env.RULE_ENGINE_V2_ENABLED,
    RULE_ENGINE_ADAPTER_ENABLED: process.env.RULE_ENGINE_ADAPTER_ENABLED,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env.BANK_RULE_ENGINE = prevEnv.BANK_RULE_ENGINE;
    process.env.RULE_ENGINE_V2_ENABLED = prevEnv.RULE_ENGINE_V2_ENABLED;
    process.env.RULE_ENGINE_ADAPTER_ENABLED = prevEnv.RULE_ENGINE_ADAPTER_ENABLED;
  });

  describe.each(MODES)('Mode: %s', (mode) => {
    beforeEach(() => {
      setEngineMode(mode);
    });

    it('A: V1 debit rule keeps legacy glAccountId on debit and does not match credit', async () => {
      const rule = makeRule({
        id: 'rule-v1-debit',
        conditions: null,
        conditionType: 'contains',
        conditionValue: 'ACME',
        transactionDirection: 'debit',
        glAccountId: 'gl-v1-debit',
        debitGlAccountId: null,
        creditGlAccountId: null,
      });

      const debitRes = await resolveImportRule(makeTx({ amount: -125 }), [rule], 'comp-1');
      expect(debitRes.matchedRuleId).toBe('rule-v1-debit');
      expect(debitRes.glAccountId).toBe('gl-v1-debit');

      const creditRes = await resolveImportRule(makeTx({ amount: 125 }), [rule], 'comp-1');
      expect(creditRes.matchedRuleId).toBeNull();
      expect(creditRes.glAccountId).toBeNull();
    });

    it('B: V1 credit rule keeps legacy glAccountId on credit and does not match debit', async () => {
      const rule = makeRule({
        id: 'rule-v1-credit',
        conditions: null,
        conditionType: 'contains',
        conditionValue: 'ACME',
        transactionDirection: 'credit',
        glAccountId: 'gl-v1-credit',
        debitGlAccountId: null,
        creditGlAccountId: null,
      });

      const creditRes = await resolveImportRule(makeTx({ amount: 250 }), [rule], 'comp-1');
      expect(creditRes.matchedRuleId).toBe('rule-v1-credit');
      expect(creditRes.glAccountId).toBe('gl-v1-credit');

      const debitRes = await resolveImportRule(makeTx({ amount: -250 }), [rule], 'comp-1');
      expect(debitRes.matchedRuleId).toBeNull();
      expect(debitRes.glAccountId).toBeNull();
    });

    it('C: V2 any bifurcated resolves debitGlAccountId (GL-A) on debit', async () => {
      const rule = makeRule({
        id: 'rule-v2-any',
        transactionDirection: 'any',
        glAccountId: 'gl-a',
        debitGlAccountId: 'gl-a',
        creditGlAccountId: 'gl-b',
      });

      const res = await resolveImportRule(makeTx({ amount: -300 }), [rule], 'comp-1');
      expect(res.matchedRuleId).toBe('rule-v2-any');
      expect(res.glAccountId).toBe('gl-a');
    });

    it('D: V2 any bifurcated resolves creditGlAccountId (GL-B) on credit even when legacy glAccountId is GL-A', async () => {
      const rule = makeRule({
        id: 'rule-v2-any',
        transactionDirection: 'any',
        glAccountId: 'gl-a',
        debitGlAccountId: 'gl-a',
        creditGlAccountId: 'gl-b',
      });

      const res = await resolveImportRule(makeTx({ amount: 300 }), [rule], 'comp-1');
      expect(res.matchedRuleId).toBe('rule-v2-any');
      expect(res.glAccountId).toBe('gl-b');
    });

    it('E: V2 any with equal debit/credit GL accounts resolves the shared destination in both directions', async () => {
      const rule = makeRule({
        id: 'rule-v2-equal',
        transactionDirection: 'any',
        glAccountId: 'gl-shared',
        debitGlAccountId: 'gl-shared',
        creditGlAccountId: 'gl-shared',
      });

      const debitRes = await resolveImportRule(makeTx({ amount: -50 }), [rule], 'comp-1');
      const creditRes = await resolveImportRule(makeTx({ amount: 50 }), [rule], 'comp-1');
      expect(debitRes).toMatchObject({ matchedRuleId: 'rule-v2-equal', glAccountId: 'gl-shared' });
      expect(creditRes).toMatchObject({ matchedRuleId: 'rule-v2-equal', glAccountId: 'gl-shared' });
    });

    it('F: V2 credit rule with distinct stale legacy glAccountId prefers creditGlAccountId', async () => {
      const rule = makeRule({
        id: 'rule-v2-credit-stale',
        transactionDirection: 'credit',
        glAccountId: 'gl-legacy-stale',
        debitGlAccountId: null,
        creditGlAccountId: 'gl-b',
      });

      const res = await resolveImportRule(makeTx({ amount: 420 }), [rule], 'comp-1');
      expect(res.matchedRuleId).toBe('rule-v2-credit-stale');
      expect(res.glAccountId).toBe('gl-b');
    });

    it('G: Contra-account rule (normalBalance opposite to class) selects effective direction account', async () => {
      const rule = makeRule({
        id: 'rule-contra',
        transactionDirection: 'any',
        glAccountId: 'gl-4040-contra',
        debitGlAccountId: 'gl-4040-contra',
        creditGlAccountId: 'gl-4010-revenue',
      });

      const debitRes = await resolveImportRule(makeTx({ amount: -75 }), [rule], 'comp-1');
      const creditRes = await resolveImportRule(makeTx({ amount: 75 }), [rule], 'comp-1');
      expect(debitRes).toMatchObject({ matchedRuleId: 'rule-contra', glAccountId: 'gl-4040-contra' });
      expect(creditRes).toMatchObject({ matchedRuleId: 'rule-contra', glAccountId: 'gl-4010-revenue' });
    });

    it('H: Incomplete V2 rule (missing creditGlAccountId) does NOT fall back to debit/legacy GL and returns null matchedRuleId & glAccountId', async () => {
      const partialBifurcated = makeRule({
        id: 'rule-v2-incomplete',
        transactionDirection: 'any',
        glAccountId: 'gl-a',
        debitGlAccountId: 'gl-a',
        creditGlAccountId: null,
      });

      const creditRes = await resolveImportRule(makeTx({ amount: 180 }), [partialBifurcated], 'comp-1');
      expect(creditRes.matchedRuleId).toBeNull();
      expect(creditRes.glAccountId).toBeNull();

      const allNullRule = makeRule({
        id: 'rule-all-null',
        transactionDirection: 'any',
        glAccountId: null,
        debitGlAccountId: null,
        creditGlAccountId: null,
      });

      const allNullRes = await resolveImportRule(makeTx({ amount: -180 }), [allNullRule], 'comp-1');
      expect(allNullRes.matchedRuleId).toBeNull();
      expect(allNullRes.glAccountId).toBeNull();
    });

    it('I: Zero amount / unknown direction fails closed without inventing a GL account', async () => {
      const rule = makeRule({
        id: 'rule-v2-any',
        transactionDirection: 'any',
        glAccountId: 'gl-a',
        debitGlAccountId: 'gl-a',
        creditGlAccountId: 'gl-b',
      });

      const zeroRes = await resolveImportRule(makeTx({ amount: 0 }), [rule], 'comp-1');
      expect(zeroRes.matchedRuleId).toBeNull();
      expect(zeroRes.glAccountId).toBeNull();

      const nanRes = await resolveImportRule(makeTx({ amount: Number.NaN }), [rule], 'comp-1');
      expect(nanRes.matchedRuleId).toBeNull();
      expect(nanRes.glAccountId).toBeNull();
    });

    it('J: Competing active rules keep identical winner selection while using effective directional GL', async () => {
      const highPrioSpecific = makeRule({
        id: 'rule-winner',
        priority: 1,
        conditions: [{ field: 'description', operator: 'equals', value: 'ACME CORP PAYMENT' }],
        transactionDirection: 'any',
        glAccountId: 'gl-winner-debit',
        debitGlAccountId: 'gl-winner-debit',
        creditGlAccountId: 'gl-winner-credit',
      });
      const lowPrioBroad = makeRule({
        id: 'rule-loser',
        priority: 50,
        conditions: [{ field: 'description', operator: 'contains', value: 'ACME' }],
        transactionDirection: 'any',
        glAccountId: 'gl-loser',
        debitGlAccountId: 'gl-loser',
        creditGlAccountId: 'gl-loser',
      });

      const debitRes = await resolveImportRule(
        makeTx({ amount: -90 }),
        [lowPrioBroad, highPrioSpecific],
        'comp-1',
      );
      expect(debitRes.matchedRuleId).toBe('rule-winner');
      expect(debitRes.glAccountId).toBe('gl-winner-debit');

      const creditRes = await resolveImportRule(
        makeTx({ amount: 90 }),
        [lowPrioBroad, highPrioSpecific],
        'comp-1',
      );
      expect(creditRes.matchedRuleId).toBe('rule-winner');
      expect(creditRes.glAccountId).toBe('gl-winner-credit');
    });
  });

  it('K: All three modes produce identical matchedRuleId and effective glAccountId for comparable scenarios', async () => {
    const bifurcatedAny = makeRule({
      id: 'rule-k',
      transactionDirection: 'any',
      glAccountId: 'gl-a',
      debitGlAccountId: 'gl-a',
      creditGlAccountId: 'gl-b',
    });
    const incompleteAny = makeRule({
      id: 'rule-k-incomplete',
      transactionDirection: 'any',
      glAccountId: 'gl-a',
      debitGlAccountId: 'gl-a',
      creditGlAccountId: null,
    });

    const resultsByMode = [];
    for (const mode of MODES) {
      setEngineMode(mode);
      const debit = await resolveImportRule(makeTx({ amount: -100 }), [bifurcatedAny], 'comp-1');
      const credit = await resolveImportRule(makeTx({ amount: 100 }), [bifurcatedAny], 'comp-1');
      const incompleteCredit = await resolveImportRule(makeTx({ amount: 100 }), [incompleteAny], 'comp-1');
      const zero = await resolveImportRule(makeTx({ amount: 0 }), [bifurcatedAny], 'comp-1');
      resultsByMode.push({
        debit: { matchedRuleId: debit.matchedRuleId, glAccountId: debit.glAccountId },
        credit: { matchedRuleId: credit.matchedRuleId, glAccountId: credit.glAccountId },
        incompleteCredit: {
          matchedRuleId: incompleteCredit.matchedRuleId,
          glAccountId: incompleteCredit.glAccountId,
        },
        zero: { matchedRuleId: zero.matchedRuleId, glAccountId: zero.glAccountId },
      });
    }

    expect(resultsByMode[0]).toEqual({
      debit: { matchedRuleId: 'rule-k', glAccountId: 'gl-a' },
      credit: { matchedRuleId: 'rule-k', glAccountId: 'gl-b' },
      incompleteCredit: { matchedRuleId: null, glAccountId: null },
      zero: { matchedRuleId: null, glAccountId: null },
    });
    expect(resultsByMode[1]).toEqual(resultsByMode[0]);
    expect(resultsByMode[2]).toEqual(resultsByMode[0]);
  });
});
