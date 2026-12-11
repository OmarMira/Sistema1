import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ db: {
  company: { findUnique: vi.fn() }, entityContext: { findMany: vi.fn() },
} }));
vi.mock('@/lib/services/entity-classifier', () => ({ getKnownSocioPatterns: vi.fn() }));
const flags = vi.hoisted(() => ({ adapter: false, v2: false }));
vi.mock('@/lib/rule-engine/flag', async importOriginal => ({
  ...await importOriginal<object>(),
  isRuleEngineAdapterEnabled: () => flags.adapter,
  isRuleEngineV2Enabled: () => flags.v2,
}));
import { evaluateTransactionAgainstRules } from '@/lib/services/rule-precedence-engine';
import { resolveApplyAllRule } from '@/lib/services/rule-precedence-apply-all-resolver';
import { buildEngineRule, runRuleEngineV2Shadow } from '@/lib/services/rule-engine-adapter';
import { transactionMatchesRule, evaluateWinningRule } from '@/lib/services/rule-matching-engine';
import { evaluateCondition } from '@/lib/rule-engine/conditions';
import { normalize } from '@/lib/services/rule-engine-adapter/conditions-normalizer';

const tx = {
  id: 't1', companyId: 'company-1', bankAccountId: 'Bank-A',
  date: new Date('2026-01-01'), description: 'Exact bank text', amount: -10,
};
const scoped = {
  conditions: [
    { field: 'description', operator: 'equals', value: tx.description },
    { field: 'bankAccountId', operator: 'equals', value: 'Bank-A' },
  ],
  transactionDirection: 'debit',
};
const rule = {
  ...scoped, id: 'rule-1', name: 'Scoped exact text', companyId: 'company-1',
  priority: 10, isActive: true, glAccountId: 'gl-1',
  debitGlAccountId: null, creditGlAccountId: null,
  conditionType: 'equals', conditionValue: tx.description,
};
const legacyCtx = {
  knownSocioPatterns: [], entityFirstMode: false, rolePriorities: {}, entityContexts: [],
};

describe('source-bank scope is an opaque constraint, not normalized text', () => {
  it.each([false, true])('preserves account through Apply All with adapter=%s', async adapter => {
    flags.adapter = adapter;
    for (const bankAccountId of ['Bank-A', 'Bank-B', 'bank-a', undefined]) {
      const out = await resolveApplyAllRule({ ...tx, bankAccountId }, [rule], 'company-1', legacyCtx);
      expect(out.matchedRuleId).toBe(bankAccountId === 'Bank-A' ? 'rule-1' : null);
    }
  });

  it.each([false, true])('checks singletons before winner selection with V2 scoring=%s', v2 => {
    flags.v2 = v2;
    expect(evaluateWinningRule([rule] as any, tx, 'company-1', {})?.id).toBe('rule-1');
    expect(evaluateWinningRule([rule] as any, { ...tx, bankAccountId: 'Bank-B' }, 'company-1', {})).toBeUndefined();
  });

  it('retains real account scope when rescoring multiple canonical candidates', () => {
    flags.v2 = true;
    const broad = { ...rule, id: 'broad', conditions: [
      { field: 'description', operator: 'contains', value: 'bank' },
    ] };
    expect(evaluateWinningRule([rule, broad] as any, tx, 'company-1', {})?.id).toBe('rule-1');
  });

  it('never matches a missing account through synthetic canonical metadata', () => {
    const dummy = { ...rule, conditions: [scoped.conditions[0],
      { field: 'bankAccountId', operator: 'equals', value: 'dummy-bank' },
    ] };
    expect(evaluateTransactionAgainstRules({
      description: tx.description, amount: -10, date: tx.date,
    }, [dummy]).reason).toBe('NO_MATCH');
  });

  it('retains legacy malformed-JSON fallback only without an account constraint', () => {
    expect(buildEngineRule({ ...rule, conditions: [{ bad: 'shape' }] } as any).conditions)
      .toEqual([{ type: 'description_eq', value: tx.description }]);
    expect(() => buildEngineRule({
      ...rule, conditions: [{ bad: 'shape' }, scoped.conditions[1]],
    } as any)).toThrow();
  });

  it('rejects object-shaped account scope instead of using unscoped legacy columns', async () => {
    for (const conditions of [scoped.conditions[1], { type: 'bank_account_eq', value: 'Bank-A' }]) {
      const malformed = { ...rule, conditions } as any;
      const before = JSON.stringify(malformed);
      for (const bankAccountId of ['Bank-A', 'Bank-B']) {
        const input = { ...tx, bankAccountId };
        expect(transactionMatchesRule(input, malformed)).toBe(false);
        expect(evaluateWinningRule([malformed], input, 'company-1', {})).toBeUndefined();
        expect(evaluateTransactionAgainstRules(input, [malformed]).reason).toBe('NO_MATCH');
        expect(() => buildEngineRule(malformed)).toThrow(/conditions_normalization_failed/);
      }
      expect(JSON.stringify(malformed)).toBe(before);
    }
  });

  it('supports actual pure V2 execution, not just its individual evaluator', async () => {
    const result = await runRuleEngineV2Shadow(tx, [rule], { status: 'not_run' }, 'company-1');
    expect(result.matchedRuleId).toBe('rule-1');
    expect((await runRuleEngineV2Shadow({ ...tx, bankAccountId: 'Bank-B' },
      [rule], { status: 'not_run' }, 'company-1')).outcome).toBe('pending');
  });

  it('does not promote a scoped match above the same unscoped semantic evidence', () => {
    const legacy = { ...rule, id: 'legacy', conditions: [scoped.conditions[0]] };
    const output = evaluateTransactionAgainstRules(tx, [rule, legacy]);
    expect(output.candidates.map(c => [c.specificityScore, c.matchQuality]))
      .toEqual([[400, 1], [400, 1]]);
  });

  it.each(['*', ' * ', '', 0, null])('rejects unusable account value %s without fallback', value => {
    const conditions = [scoped.conditions[0], { field: 'bankAccountId', operator: 'equals', value }];
    expect(() => normalize(conditions)).toThrow();
    expect(() => buildEngineRule({ ...rule, conditions } as any)).toThrow();
    expect(transactionMatchesRule(tx, { ...rule, conditions } as any)).toBe(false);
  });

  it.each(['contains', 'starts_with', 'ends_with'])('rejects account operator %s', operator => {
    const conditions = [scoped.conditions[0], { field: 'bankAccountId', operator, value: 'Bank-A' }];
    expect(() => normalize(conditions)).toThrow();
    expect(transactionMatchesRule(tx, { ...rule, conditions } as any)).toBe(false);
  });

  it('retains legacy Apply All column behavior for rules without the new scope', async () => {
    flags.adapter = false;
    const old = { ...rule, conditions: [{ field: 'description', operator: 'equals', value: 'Unrelated' }] };
    expect((await resolveApplyAllRule(tx, [old], 'company-1', legacyCtx)).matchedRuleId).toBe('rule-1');
  });

  it('supports exact canonical account constraints and denies other/missing accounts', () => {
    for (const bankAccountId of ['Bank-A', 'bank-a', 'Bank-B', '']) {
      expect(evaluateCondition({ type: 'bank_account_eq', value: 'Bank-A' },
        { ...tx, bankAccountId }).match).toBe(bankAccountId === 'Bank-A');
    }
  });

  it('does not case-fold opaque account IDs in the legacy matcher', () => {
    expect(transactionMatchesRule(tx, scoped as any)).toBe(true);
    expect(transactionMatchesRule({ ...tx, bankAccountId: 'bank-a' }, scoped as any)).toBe(false);
    expect(transactionMatchesRule({ description: tx.description, amount: tx.amount }, scoped as any)).toBe(false);
  });

  it('normalizes the field into a dedicated constraint rather than a text predicate', () => {
    expect(normalize(scoped.conditions)).toEqual([
      { type: 'description_eq', value: tx.description }, { type: 'bank_account_eq', value: 'Bank-A' },
    ]);
  });

  it('preserves normalized description-only matching without requiring an account', () => {
    expect(transactionMatchesRule({ description: '  EXACT   BANK TEXT ', amount: -10 }, {
      conditions: [{ field: 'description', operator: 'equals', value: tx.description }],
    })).toBe(true);
  });
});
