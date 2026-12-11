import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({
  context: vi.fn(), role: vi.fn(), entitlement: vi.fn(), find: vi.fn(),
  findMany: vi.fn(), update: vi.fn(), audit: vi.fn(),
}));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: m.context }));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: m.role }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: m.entitlement }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: m.audit }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn() } }));
vi.mock('@/lib/services/apply-all-engine', () => ({
  matchReviewedRuleCandidate: vi.fn(async () => ({
    match: { totalCount: 2, totalAmount: 150, transactions: [{ id: 't1', amount: 100, description: 'x' }, { id: 't2', amount: 50, description: 'y' }], remaining: 0 },
    snapshot: {},
  })),
}));
vi.mock('@/lib/services/single-rule-apply.service', () => ({
  executeSingleRuleClassificationApply: vi.fn(async () => ({ actualMatched: 2, acquiredIds: ['t1', 't2'] })),
}));
const glAccountFixture = {
  id: 'gl-1', companyId: 'c1', code: '6010', name: 'Rent Expense',
  accountType: 'expense', normalBalance: 'debit', isActive: true,
};
vi.mock('@/lib/db', () => ({ db: {
  bankRule: { findFirst: m.find, update: m.update, findMany: m.findMany },
  glAccount: { findFirst: vi.fn(async () => glAccountFixture), findMany: vi.fn(async () => [{ id: 'gl-1' }]) },
  bankStatement: { findMany: vi.fn(async () => []) },
  bankTransaction: { findMany: vi.fn(async () => []) },
  $transaction: vi.fn(async (work: any) => work({
    $queryRaw: vi.fn(async () => []),
    bankRule: { findFirst: m.find, update: m.update },
    glAccount: { findFirst: vi.fn(async () => glAccountFixture), findMany: vi.fn(async () => [{ id: 'gl-1' }]) },
    bankAccount: { findFirst: vi.fn(async () => ({ id: 'Bank-A', companyId: 'c1', isActive: true })) },
  })),
} }));
import { POST as activate } from '@/app/api/bank-rules/[id]/activate/route';
import { POST as applyPreview } from '@/app/api/bank-rules/[id]/apply-preview/route';
import { POST as apply } from '@/app/api/bank-rules/[id]/apply/route';
const date = new Date('2026-01-01');
const scopedDraft = {
  id: 'r1', companyId: 'c1', name: 'Reviewed payment', isActive: false, priority: 10,
  conditions: [{ field: 'description', operator: 'equals', value: 'PAYMENT' }, { field: 'bankAccountId', operator: 'equals', value: 'Bank-A' }],
  glAccountId: 'gl-1', debitGlAccountId: 'gl-1', creditGlAccountId: null, transactionDirection: 'debit',
  createdAt: date, updatedAt: date, conditionType: 'equals', conditionValue: 'PAYMENT',
};
const activeRule = { ...scopedDraft, isActive: true };
const req = (url: string) => new NextRequest(url, { method: 'POST', body: JSON.stringify({}) });
const params = Promise.resolve({ id: 'r1' });
beforeEach(() => {
  vi.resetAllMocks();
  m.context.mockReturnValue({ companyId: 'c1', userId: 'u1' });
  m.role.mockResolvedValue(undefined);
  m.entitlement.mockResolvedValue(undefined);
  m.find.mockResolvedValue(scopedDraft);
  m.update.mockImplementation(async ({ data }: any) => ({ ...scopedDraft, ...data }));
  m.audit.mockResolvedValue(undefined);
});
describe('reviewed candidate activation', () => {
  it('rejects non-company-admin', async () => {
    m.role.mockRejectedValue(new Error('forbidden'));
    await expect(activate(req('http://localhost/api/bank-rules/r1/activate'), { params })).rejects.toThrow('forbidden');
  });
  it('activates inactive scoped draft and reports preview count', async () => {
    const res = await activate(req('http://localhost/api/bank-rules/r1/activate'), { params });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rule.isActive).toBe(true);
    expect(body.matchedPreviewCount).toBe(2);
  });
  it('rejects already-active rule activation', async () => {
    m.find.mockResolvedValue(activeRule);
    const res = await activate(req('http://localhost/api/bank-rules/r1/activate'), { params });
    expect(res.status).toBe(409);
  });
  it('apply-preview returns match without applying', async () => {
    const res = await applyPreview(req('http://localhost/api/bank-rules/r1/apply-preview'), { params });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.totalCount).toBe(2);
    expect(body.totalAmount).toBe(150);
  });
});
