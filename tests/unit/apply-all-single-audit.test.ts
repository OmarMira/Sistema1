import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  execute: vi.fn(),
  audit: vi.fn(),
  outsideAudit: vi.fn(),
  policy: vi.fn(),
  findTransaction: vi.fn(),
  findRule: vi.fn(),
  findRules: vi.fn(),
  findPeriod: vi.fn(),
  match: vi.fn(),
}));
vi.mock('@/lib/db', () => ({ db: {
  $transaction: mocks.transaction,
  auditLog: { create: mocks.outsideAudit },
  bankTransaction: { findUnique: mocks.findTransaction },
  bankRule: { findUnique: mocks.findRule, findMany: mocks.findRules },
  fiscalPeriod: { findFirst: mocks.findPeriod },
} }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: mocks.audit }));
vi.mock('@/lib/services/apply-all-engine', () => ({ executeApplyAll: mocks.execute, matchTransactionsWithShadow: vi.fn() }));
vi.mock('@/lib/services/rule-precedence-shadow', () => ({
  toRulePrecedenceRule: (rule: unknown) => rule, persistShadowSummaryBestEffort: vi.fn(),
}));
vi.mock('@/lib/services/rule-precedence-engine', () => ({ evaluateTransactionAgainstRules: mocks.match }));
vi.mock('@/lib/services/shadow-metrics-reader', () => ({ ShadowMetricsReader: class {} }));
vi.mock('@/lib/db/audit-log-repository', () => ({ PrismaAuditLogRepository: class {} }));
vi.mock('@/lib/operational-policy/policy-service', () => ({ evaluateOperationalPolicy: mocks.policy }));
vi.mock('@/lib/operational-policy/apply-all-observer', () => ({ observePolicy: vi.fn() }));
vi.mock('@/lib/rule-engine/flag', () => ({ isOperationalPolicyObservationEnabled: () => false }));

import { executeApplyAllUseCase } from '@/lib/services/apply-all-use-case';

describe('manual rule ambiguity audit', () => {
  const tx = { simulated: true };
  const options = { mode: 'single' as const, transactionId: 'bank-1', forcedRuleId: 'rule-1', userId: 'operator-1' };
  let persisted: { applied: boolean; audited: boolean };
  let pending: typeof persisted;

  beforeEach(() => {
    vi.resetAllMocks();
    persisted = { applied: false, audited: false };
    pending = { ...persisted };
    const rule = { id: 'rule-1', companyId: 'company-1', name: 'Synthetic rule', isActive: true, priority: 1 };
    mocks.findTransaction.mockResolvedValue({
      id: 'bank-1', date: new Date('2025-03-15'), description: 'Synthetic movement', amount: -20,
      journalEntryId: null, statement: { companyId: 'company-1', bankAccountId: 'account-1' },
    });
    mocks.findRule.mockResolvedValue(rule);
    mocks.findRules.mockResolvedValue([rule]);
    mocks.findPeriod.mockResolvedValue(null);
    mocks.match.mockReturnValue({ candidates: [{ ruleId: rule.id, confidenceLabel: 'high' }] });
    mocks.policy.mockResolvedValue({ action: 'ALLOW' });
    mocks.transaction.mockImplementation(async run => {
      const result = await run(tx);
      persisted = { ...pending };
      return result;
    });
    mocks.execute.mockImplementation(async () => {
      pending.applied = true;
      return { appliedCount: 1, journalEntryCount: 1, applyRecordId: 'apply-1' };
    });
    mocks.audit.mockImplementation(async (_data, client) => {
      expect(client).toBe(tx);
      expect(pending.applied).toBe(true);
      expect(persisted.applied).toBe(false);
      pending.audited = true;
    });
  });

  it('records the operator and selected rule in the transaction that applies it', async () => {
    await executeApplyAllUseCase('company-1', options);
    expect(persisted).toEqual({ applied: true, audited: true });
    expect(mocks.audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      companyId: 'company-1', userId: 'operator-1', action: 'RULE_AMBIGUITY_RESOLUTION',
      entityId: 'apply-1', details: expect.stringContaining('"selectedRuleId":"rule-1"'),
    }), tx, 1);
    expect(mocks.outsideAudit).not.toHaveBeenCalled();
  });

  it('does not commit the resolution if its mandatory audit cannot be saved', async () => {
    const failure = new Error('Synthetic audit failure');
    mocks.audit.mockRejectedValueOnce(failure);
    await expect(executeApplyAllUseCase('company-1', options)).rejects.toBe(failure);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(persisted).toEqual({ applied: false, audited: false });
    expect(mocks.outsideAudit).not.toHaveBeenCalled();
  });

  it('does not audit an application that did not change a movement', async () => {
    mocks.execute.mockResolvedValueOnce({ appliedCount: 0, journalEntryCount: 0 });
    const result = await executeApplyAllUseCase('company-1', options);
    expect(result.applyResult.appliedCount).toBe(0);
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
