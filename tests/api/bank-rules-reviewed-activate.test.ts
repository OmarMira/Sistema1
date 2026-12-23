import { computeReviewedSnapshot } from '@/lib/services/reviewed-activation-service';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({
  context: vi.fn(), role: vi.fn(), entitlement: vi.fn(), find: vi.fn(),
  findMany: vi.fn(), update: vi.fn(), audit: vi.fn(),
  create: vi.fn(), createMany: vi.fn(), upsert: vi.fn(),
  updateMany: vi.fn(), del: vi.fn(), delMany: vi.fn(),
  txFindMany: vi.fn(), fiscalPeriodFindFirst: vi.fn(),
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
  bankRule: { findFirst: m.find, update: m.update, findMany: m.findMany,
    create: m.create, createMany: m.createMany, upsert: m.upsert,
    updateMany: m.updateMany, delete: m.del, deleteMany: m.delMany },
  glAccount: { findFirst: vi.fn(async () => glAccountFixture), findMany: vi.fn(async () => [{ id: 'gl-1' }]) },
  bankStatement: { findMany: vi.fn(async () => []) },
  bankTransaction: { findMany: m.txFindMany },
  fiscalPeriod: { findFirst: m.fiscalPeriodFindFirst },
  $transaction: vi.fn(async (work: any) => work({
    $queryRaw: vi.fn(async () => []),
    bankRule: { findFirst: m.find, update: m.update },
    bankTransaction: { findMany: m.txFindMany },
    fiscalPeriod: { findFirst: m.fiscalPeriodFindFirst },
    glAccount: { findFirst: vi.fn(async () => glAccountFixture), findMany: vi.fn(async () => [{ id: 'gl-1' }]) },
    bankAccount: { findFirst: vi.fn(async () => ({ id: 'Bank-A', companyId: 'c1', isActive: true })) },
  })),
} }));
import { POST as activate } from '@/app/api/bank-rules/[id]/activate/route';
import { POST as applyPreview } from '@/app/api/bank-rules/[id]/apply-preview/route';
import { POST as apply } from '@/app/api/bank-rules/[id]/apply/route';
import { executeSingleRuleClassificationApply } from '@/lib/services/single-rule-apply.service';
const date = new Date('2026-01-01');
const scopedDraft = {
  id: 'r1', companyId: 'c1', name: 'Reviewed payment', isActive: false, priority: 10,
  conditions: [{ field: 'description', operator: 'equals', value: 'PAYMENT' }, { field: 'bankAccountId', operator: 'equals', value: 'Bank-A' }],
  glAccountId: 'gl-1', debitGlAccountId: 'gl-1', creditGlAccountId: null, transactionDirection: 'debit',
  entityContextId: 'ec-1', intent: null, observedNameRole: null,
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
  m.findMany.mockResolvedValue([]);
  m.update.mockImplementation(async ({ data }: any) => ({ ...scopedDraft, ...data }));
  m.audit.mockResolvedValue(undefined);
  // Same default the previous inline mocks had: no movements, no fiscal period.
  m.txFindMany.mockResolvedValue([]);
  m.fiscalPeriodFindFirst.mockResolvedValue(null);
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

// ─── Fiscal period guard on "Aplicar al historial" ───
// A reviewed apply MUST refuse a closed/locked fiscal period BEFORE writing,
// with the SAME error shape the single-rule POST path and the apply-all engine
// produce (ForbiddenError + details.code 'FISCAL_PERIOD_LOCKED').
const applyReq = (body: unknown) =>
  new NextRequest('http://localhost/api/bank-rules/r1/apply', {
    method: 'POST',
    body: JSON.stringify(body),
  });
const applyBody = { reviewedTxIds: ['t1', 't2'], period: '2026-01', previewSnapshot: computeReviewedSnapshot('c1', 'r1', '2026-01', [{id:'t1',date:'2026-01-05',description:'x',amount:100},{id:'t2',date:'2026-01-20',description:'y',amount:50}],activeRule) };

describe('reviewed apply refuses a closed fiscal period before writing', () => {
  beforeEach(() => {
    m.find.mockResolvedValue(activeRule);
    m.txFindMany.mockResolvedValue([
      { id: 't1', date: new Date('2026-01-05') },
      { id: 't2', date: new Date('2026-01-20') },
    ]);
    m.fiscalPeriodFindFirst.mockResolvedValue(null);
    vi.mocked(executeSingleRuleClassificationApply).mockResolvedValue({
      actualMatched: 2,
      acquiredIds: ['t1', 't2'],
    });
  });

  it('a CLOSED (locked) period rejects the apply and writes NOTHING', async () => {
    m.fiscalPeriodFindFirst.mockResolvedValue({ id: 'fp-2026', name: 'Ejercicio 2026', isLocked: true });

    await expect(apply(applyReq(applyBody), { params })).rejects.toMatchObject({
      statusCode: 403,
      details: { code: 'FISCAL_PERIOD_LOCKED' },
    });

    // The period lock was consulted for this company's locked periods.
    expect(m.fiscalPeriodFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ companyId: 'c1', isLocked: true }) }),
    );
    // No classification was written.
    expect(vi.mocked(executeSingleRuleClassificationApply)).not.toHaveBeenCalled();
  });

  it('an OPEN period still applies exactly as today', async () => {
    const res = await apply(applyReq(applyBody), { params });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ appliedCount: 2, status: 'APPLIED' });
    expect(vi.mocked(executeSingleRuleClassificationApply)).toHaveBeenCalledTimes(1);
  });
});

// ─── BR-03 twin guard: report an inactive twin, never touch it, never block ───
// The operator confirms a group, the classifier leaves the old inactive rule
// untouched and creates a metadata-bearing twin, and the two now differ only in
// intent/observedNameRole. Activating the metadata-less one would reintroduce
// the "asks again" problem, so activation reports its twins — read-only.
const twin = (over: Record<string, unknown>) => ({
  ...scopedDraft, id: 'r-twin', name: 'Reviewed payment',
  ...over,
});

describe('reviewed activation reports inactive twins without touching them', () => {
  it('reports the twin that differs in intent and the one that differs in role, and still activates', async () => {
    m.findMany.mockResolvedValue([
      twin({ id: 'r-twin-intent', name: 'Renta · sin intención', intent: 'RENT_PAYMENT', createdAt: new Date('2025-12-01') }),
      twin({ id: 'r-twin-role', name: 'Renta · sin rol', observedNameRole: 'PAYEE', createdAt: new Date('2025-12-02') }),
      // Same company/entity context/direction but DIFFERENT conditions: not a twin.
      twin({ id: 'r-not-a-twin', intent: 'RENT_PAYMENT', createdAt: new Date('2025-12-03'),
        conditions: [{ field: 'description', operator: 'equals', value: 'ALQUILER' },
          { field: 'bankAccountId', operator: 'equals', value: 'Bank-A' }] }),
    ]);

    const res = await activate(req('http://localhost/api/bank-rules/r1/activate'), { params });

    // Activation still succeeds exactly as before.
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rule.isActive).toBe(true);
    expect(body.matchedPreviewCount).toBe(2);
    expect(body.twinInactiveRules.map((t: any) => t.id)).toEqual(['r-twin-intent', 'r-twin-role']);
    expect(body.twinInactiveRules[0]).toEqual({
      id: 'r-twin-intent', name: 'Renta · sin intención', intent: 'RENT_PAYMENT',
      observedNameRole: null, createdAt: '2025-12-01T00:00:00.000Z',
    });

    // The twin lookup is one read of same-scope inactive rules of this company.
    expect(m.findMany).toHaveBeenCalledTimes(1);
    expect(m.findMany.mock.calls[0][0]).toMatchObject({
      where: { companyId: 'c1', entityContextId: 'ec-1', transactionDirection: 'debit', isActive: false, id: { not: 'r1' } },
    });

    // READ-ONLY: the only write is the activated rule's own isActive flip.
    expect(m.update).toHaveBeenCalledTimes(1);
    expect(m.update.mock.calls[0][0]).toEqual({ where: { id: 'r1' }, data: { isActive: true } });
    for (const write of [m.create, m.createMany, m.upsert, m.updateMany, m.del, m.delMany]) {
      expect(write).not.toHaveBeenCalled();
    }
  });

  it('does NOT report a same-scope inactive rule whose direction and conditions and metadata are identical', async () => {
    m.findMany.mockResolvedValue([twin({ id: 'r-same', intent: null, observedNameRole: null })]);

    const res = await activate(req('http://localhost/api/bank-rules/r1/activate'), { params });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rule.isActive).toBe(true);
    expect(body.twinInactiveRules).toBeUndefined();
    expect(m.update).toHaveBeenCalledTimes(1);
    expect(m.create).not.toHaveBeenCalled();
    expect(m.updateMany).not.toHaveBeenCalled();
    expect(m.del).not.toHaveBeenCalled();
  });

  it('preserves the previous activation result when there is no twin at all', async () => {
    m.findMany.mockResolvedValue([]);

    const res = await activate(req('http://localhost/api/bank-rules/r1/activate'), { params });

    expect(res.status).toBe(200);
    const body = await res.json();
    // Byte-identical accepted shape of the pre-existing flow: nothing added.
    expect(Object.keys(body).sort()).toEqual(['matchedPreviewCount', 'rule']);
    expect(body.rule.isActive).toBe(true);
    expect(body.matchedPreviewCount).toBe(2);
  });
});
