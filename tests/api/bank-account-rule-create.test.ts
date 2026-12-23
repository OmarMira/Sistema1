import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({
  context: vi.fn(), role: vi.fn(), entitlement: vi.fn(), bank: vi.fn(),
  create: vi.fn(), find: vi.fn(), update: vi.fn(), rules: vi.fn(), audit: vi.fn(),
  query: vi.fn(), transaction: vi.fn(), direction: vi.fn(),
  statements: vi.fn(), movements: vi.fn(), pending: vi.fn(), movementWrite: vi.fn(),
  identityWrite: vi.fn(), roleWrite: vi.fn(),
  rows: [] as unknown[], events: [] as string[],
}));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: m.context }));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: m.role }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: m.entitlement }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: m.audit }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn() } }));
vi.mock('@/lib/services/direction-validation', () => ({ validateDirectionProfile: m.direction }));
vi.mock('@/lib/services/rule-matching-engine', () => ({
  transactionMatchesRule: vi.fn(), loadEntityFirstContext: vi.fn(),
}));
vi.mock('@/lib/services/single-rule-apply.service', () => ({
  executeSingleRuleClassificationApply: vi.fn(), excludePendingHumanDecisions: vi.fn(),
}));
vi.mock('@/lib/fiscal-period-guard', () => ({ assertActiveFiscalPeriod: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: {
  bankAccount: { findFirst: m.bank },
  bankRule: { findMany: m.rules, create: m.create, findFirst: m.find, update: m.update },
  bankStatement: { findMany: m.statements },
  bankTransaction: { findMany: m.movements, updateMany: m.movementWrite },
  pendingApproval: { findMany: m.pending },
  entityContext: { update: m.roleWrite, upsert: m.identityWrite, create: m.identityWrite, updateMany: m.roleWrite },
  glAccount: { findMany: vi.fn(async () => [{ id: 'gl-1' }]) },
  $queryRaw: m.query, $transaction: m.transaction,
} }));
const applyAllMocks = vi.hoisted(() => ({
  useCase: vi.fn(), matchTransactions: vi.fn(),
}));
vi.mock('@/lib/services/apply-all-use-case', () => ({
  executeApplyAllUseCase: applyAllMocks.useCase,
}));
vi.mock('@/lib/services/apply-all-engine', () => ({
  matchTransactions: applyAllMocks.matchTransactions,
}));
import { db } from '@/lib/db';
import { POST } from '@/app/api/bank-rules/route';
import { POST as preview } from '@/app/api/bank-rules/preview/route';
import { PUT } from '@/app/api/bank-rules/[id]/route';
import { POST as applyAllPOST } from '@/app/api/bank-rules/apply-all/route';
import { GET as applyAllPreviewGET } from '@/app/api/bank-rules/apply-all/preview/route';
const conditions = [
  { field: 'description', operator: 'equals', value: 'PAYMENT' },
  { field: 'bankAccountId', operator: 'equals', value: 'Bank-A' },
];
const body = { name: 'Reviewed payment', conditions, transactionDirection: 'debit', glAccountId: 'gl-1' };
const date = new Date('2026-01-01');
const row = { ...body, id: 'r1', companyId: 'c1', isActive: false, priority: 10,
  createdAt: date, updatedAt: date, _count: { transactions: 0 },
  debitGlAccountId: 'gl-1', creditGlAccountId: null, conditionType: 'equals', conditionValue: 'PAYMENT' };
const create = (payload: unknown = body) => POST(new NextRequest('http://localhost/api/bank-rules', {
  method: 'POST', body: JSON.stringify(payload),
}), { params: Promise.resolve({}) });
const update = (payload: unknown) => PUT(new NextRequest('http://localhost/api/bank-rules/r1', {
  method: 'PUT', body: JSON.stringify(payload),
}), { params: Promise.resolve({ id: 'r1' }) });

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(db.glAccount.findMany).mockResolvedValue([{ id: 'gl-1' }] as any);
  m.rows.length = 0; m.events.length = 0;
  m.context.mockReturnValue({ companyId: 'c1', userId: 'u1' });
  m.bank.mockImplementation(async () => { m.events.push('bank-read'); return { id: 'Bank-A', companyId: 'c1', isActive: true }; });
  m.rules.mockResolvedValue([]); m.find.mockResolvedValue(row); m.update.mockResolvedValue(row);
  // The POST and PUT responses report the rule's real auto-match count (S2), so
  // they make the same three reads the draft preview makes. No candidate
  // movements in these fixtures unless a describe below supplies them.
  m.statements.mockResolvedValue([]); m.movements.mockResolvedValue([]); m.pending.mockResolvedValue([]);
  m.create.mockImplementation(async ({ data }) => { m.events.push('create'); m.rows.push(data); return { ...row, ...data }; });
  m.query.mockImplementation(async (strings: TemplateStringsArray) => {
    m.events.push(strings.join('').includes('"Company"') ? 'lock-company' : 'lock-bank'); return [];
  });
  m.transaction.mockImplementation(async (work: (client: unknown) => Promise<unknown>) => {
    m.events.push('begin');
    const before = m.rows.slice();
    try { const result = await work(db); m.events.push('commit'); return result; }
    catch (error) { m.rows.splice(0, m.rows.length, ...before); m.events.push('rollback'); throw error; }
  });
});

describe('account-scoped inactive rule creation', () => {
  it('creates an inactive draft after locking and validating its source account', async () => {
    const response = await create();
    expect(response.status).toBe(201);
    expect((await response.json()).data).toMatchObject({ companyId: 'c1', isActive: false, conditions });
    expect(m.identityWrite).not.toHaveBeenCalled();
    expect(m.roleWrite).not.toHaveBeenCalled();
    expect(m.movementWrite).not.toHaveBeenCalled();
    expect(m.events).toEqual(['begin', 'lock-company', 'lock-bank', 'bank-read', 'create', 'commit']);
    expect(m.bank).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'Bank-A', companyId: 'c1', isActive: true },
      select: { id: true, companyId: true, isActive: true },
    });
    expect(m.role).toHaveBeenCalledExactlyOnceWith('c1', ['company_admin']);
    expect(m.entitlement).toHaveBeenCalledExactlyOnceWith('banking');
    expect(m.rows).toHaveLength(1);
    expect(m.query.mock.calls.map(call => call.slice(1))).toEqual([['c1'], ['Bank-A', 'c1']]);
  });
  it.each([
    [[conditions[0], { ...conditions[1], operator: 'contains' }], 'Invalid source bank account condition'],
    [[conditions[0], { ...conditions[1], value: '*' }], 'Invalid source bank account condition'],
    [[conditions[0], { ...conditions[1], value: 0 }], 'Invalid source bank account condition'],
    [[...conditions, { ...conditions[1], value: 'Bank-B' }], 'Exactly one source bank account condition is required'],
    [conditions[1], 'Invalid source bank account condition'],
    [[conditions[1]], 'Account-scoped rules also require a description or amount condition'],
    [[conditions[0], null, conditions[1]], 'Invalid source bank account condition'],
  ])('rejects invalid scoped JSON without transactions or writes %#', async (invalid, error) => {
    const response = await create({ ...body, conditions: invalid });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(m.transaction).not.toHaveBeenCalled(); expect(m.create).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled(); expect(m.rows).toEqual([]);
  });
  it('keeps zero numeric semantic values and never copies the account ID into legacy columns', async () => {
    const response = await create({ ...body, isActive: false, transactionDirection: 'any', conditions: [
      conditions[1], { field: 'amount', operator: 'equals', value: 0 },
    ] });
    expect(response.status).toBe(201);
    expect((await response.json()).data).toMatchObject({ isActive: false, conditionType: 'equals', conditionValue: '0' });
  });
  it.each([true, 'true', 1])('does not create an already-active scoped rule with isActive=%s', async isActive => {
    const response = await create({ ...body, isActive });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Account-scoped rules must be created inactive' });
    expect(m.create).not.toHaveBeenCalled(); expect(m.audit).not.toHaveBeenCalled(); expect(m.rows).toEqual([]);
  });
  it.each([null, { id: 'Bank-A', companyId: 'foreign', isActive: true },
    { id: 'Bank-B', companyId: 'c1', isActive: true }, { id: 'Bank-A', companyId: 'c1', isActive: false },
  ])('rejects absent, foreign, substituted or inactive bank without writes %#', async account => {
    m.bank.mockResolvedValue(account);
    const response = await create();
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Source bank account not found or forbidden' });
    expect(m.create).not.toHaveBeenCalled(); expect(m.audit).not.toHaveBeenCalled(); expect(m.rows).toEqual([]);
    expect(m.events.at(-1)).toBe('rollback');
  });
  it.each(['context', 'role', 'entitlement'] as const)('preserves the %s denial before writes', async guard => {
    m[guard].mockImplementation(() => { throw Error('Denied'); });
    await expect(create()).rejects.toThrow('Denied');
    expect(m.transaction).not.toHaveBeenCalled(); expect(m.create).not.toHaveBeenCalled();
  });
  it('does not accept a body tenant as source-account authority', async () => {
    expect((await create({ ...body, companyId: 'foreign' })).status).toBe(201);
    expect(m.create.mock.calls[0][0].data.companyId).toBe('c1');
  });
  it('preserves legacy unscoped creation, including its active default', async () => {
    const response = await create({ name: 'Legacy', conditionType: 'contains', conditionValue: 'PAYMENT', glAccountId: 'gl-1' });
    expect(response.status).toBe(201);
    expect((await response.json()).data.isActive).toBe(true);
    expect(m.bank).not.toHaveBeenCalled(); expect(m.transaction).not.toHaveBeenCalled();
  });
  it('keeps ordinary unscoped PUT behavior and does not introduce an account transaction', async () => {
    const legacy = { ...row, conditions: [conditions[0]], isActive: true };
    m.find.mockResolvedValue(legacy);
    m.update.mockImplementation(async ({ data }) => ({ ...legacy, ...data }));
    const response = await update({ priority: 11 });
    expect(response.status).toBe(200);
    expect((await response.json()).priority).toBe(11);
    expect(m.update.mock.calls[0][0].where).toEqual({ id: 'r1' });
    expect(m.transaction).not.toHaveBeenCalled(); expect(m.bank).not.toHaveBeenCalled();
  });
  it.each([{ isActive: true }, { conditions: [conditions[0]] },
    { conditionType: 'contains', conditionValue: 'PAY' }, { isActive: false, conditions: [conditions[0]] },
  ])('does not activate or strip scope through generic PUT %#', async payload => {
    const response = await update(payload);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Scoped rules require the reviewed preview flow; only deactivation is allowed here' });
    expect(m.update).not.toHaveBeenCalled();
  });
  it('still permits explicit deactivation of a scoped rule', async () => {
    expect((await update({ isActive: false })).status).toBe(200);
    expect(m.update.mock.calls[0][0].data.isActive).toBe(false);
  });
});

describe('duplicate detection covers every rule of the company, active or inactive', () => {
  it('rejects a second identical inactive draft with 409 and writes nothing', async () => {
    expect((await create()).status).toBe(201);
    m.rules.mockResolvedValue([{
      id: 'r1', name: 'Reviewed payment', transactionDirection: 'debit',
      conditions, conditionType: 'equals', conditionValue: 'PAYMENT', priority: 10, isActive: false,
    }]);
    const second = await create();
    expect(second.status).toBe(409);
    const body = await second.json();
    expect(body).toMatchObject({
      conflictingRuleId: 'r1',
      conflictingRuleName: 'Reviewed payment',
    });
    expect(body.error).toContain('identical conditions');
    expect(body.error).toContain('Reviewed payment');
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(m.rows).toHaveLength(1);
  });

  it('rejects an identical inactive legacy draft against an inactive stored rule', async () => {
    const legacy = {
      name: 'Legacy draft', conditionType: 'contains', conditionValue: 'PAYMENT',
      glAccountId: 'gl-1', isActive: false,
    };
    m.rules.mockResolvedValue([{
      id: 'r2', name: 'Old draft', transactionDirection: 'any',
      conditions: null, conditionType: 'contains', conditionValue: 'PAYMENT', priority: 10, isActive: false,
    }]);
    const response = await create(legacy);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ conflictingRuleId: 'r2' });
    expect(m.create).not.toHaveBeenCalled();
  });

  it('queries duplicates for the company across active and inactive rules', async () => {
    await create();
    expect(m.rules.mock.calls[0][0].where).toEqual({ companyId: 'c1' });
  });
});

describe('POST /api/bank-rules/preview answers what a draft matches, and writes nothing', () => {
  const previewRequest = (payload: unknown) => preview(
    new NextRequest('http://localhost/api/bank-rules/preview', {
      method: 'POST', body: JSON.stringify(payload),
    }),
    { params: Promise.resolve({}) },
  );
  const draft = { conditionType: 'contains', conditionValue: 'WALMART' };

  beforeEach(() => {
    m.statements.mockResolvedValue([{ id: 's1', bankAccountId: 'Bank-A' }]);
    m.pending.mockResolvedValue([]);
    m.movements.mockResolvedValue([
      { id: 't1', statementId: 's1', description: 'WALMART SUPERCENTER', amount: -100,
        date: new Date('2026-01-02T00:00:00.000Z') },
      { id: 't2', statementId: 's1', description: 'UBER TRIP', amount: -20,
        date: new Date('2026-01-03T00:00:00.000Z') },
    ]);
  });

  it('returns the count, sample and window under the company entitlement and writes nothing', async () => {
    const response = await previewRequest(draft);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      matchCount: 1,
      sample: [{ id: 't1', date: '2026-01-02T00:00:00.000Z',
        description: 'WALMART SUPERCENTER', amount: -100 }],
      window: { movements: 2,
        from: '2026-01-02T00:00:00.000Z', to: '2026-01-03T00:00:00.000Z' },
    });
    expect(m.entitlement).toHaveBeenCalledExactlyOnceWith('banking');
    // Read-only: no write path, no audit, no transaction, no lock and no movement write.
    expect(m.transaction).not.toHaveBeenCalled();
    expect(m.create).not.toHaveBeenCalled();
    expect(m.update).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
    expect(m.query).not.toHaveBeenCalled();
    expect(m.movementWrite).not.toHaveBeenCalled();
    expect(m.events).toEqual([]);
  });

  it('scopes the read to the context company and never the body', async () => {
    await previewRequest({ ...draft, companyId: 'foreign' });
    expect(m.statements.mock.calls[0][0].where).toEqual({ companyId: 'c1' });
  });

  it.each(['context', 'entitlement'] as const)('preserves the %s denial before any read', async guard => {
    m[guard].mockImplementation(() => { throw Error('Denied'); });
    await expect(previewRequest(draft)).rejects.toThrow('Denied');
    expect(m.statements).not.toHaveBeenCalled();
    expect(m.movements).not.toHaveBeenCalled();
    expect(m.movementWrite).not.toHaveBeenCalled();
  });

  it('rejects an unreadable draft with 400 before reading any movement', async () => {
    const response = await previewRequest({
      conditions: [{ field: 'description', operator: 'amount_greater', value: '50' }],
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('conditions_normalization_failed');
    expect(m.statements).not.toHaveBeenCalled();
    expect(m.movements).not.toHaveBeenCalled();
  });

  it('rejects a malformed body with 400 and reads nothing', async () => {
    const response = await preview(
      new NextRequest('http://localhost/api/bank-rules/preview', { method: 'POST', body: 'not json' }),
      { params: Promise.resolve({}) },
    );
    expect(response.status).toBe(400);
    expect(m.movements).not.toHaveBeenCalled();
  });
});

describe('apply-all and its preview expose rule conflicts additively', () => {
  const conflict = {
    transaction: {
      id: 'tx-conflict',
      date: new Date('2026-01-15T00:00:00.000Z'),
      description: 'GAS STATION PAYMENT',
      amount: -45.5,
    },
    rules: [
      { id: 'r1', name: 'Gas Rule' },
      { id: 'r2', name: 'Station Rule' },
    ],
  };
  const matchWithConflict = {
    matchedRules: [{
      rule: { id: 'r3', name: 'Grocery Rule', priority: 3 },
      txIds: ['tx-ok'],
      confidenceDistribution: { high: 0, medium: 0, low: 0 },
    }],
    transactions: [{ id: 'tx-ok', amount: -20, description: 'GROCERY MARKET' }],
    totalAmount: -20,
    totalCount: 1,
    remaining: 0,
    conflicts: [conflict],
  };
  const serializedConflicts = [{
    transaction: {
      id: 'tx-conflict',
      date: '2026-01-15T00:00:00.000Z',
      description: 'GAS STATION PAYMENT',
      amount: -45.5,
    },
    rules: [
      { id: 'r1', name: 'Gas Rule' },
      { id: 'r2', name: 'Station Rule' },
    ],
  }];

  it('preview carries conflicts without changing its existing totals', async () => {
    applyAllMocks.matchTransactions.mockResolvedValue(matchWithConflict);

    const response = await applyAllPreviewGET(
      new NextRequest('http://localhost/api/bank-rules/apply-all/preview'),
      { params: Promise.resolve({}) },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      totalTransactions: 1,
      totalAmount: -20,
      rulesToApply: 1,
      remaining: 0,
      warning: null,
      conflicts: serializedConflicts,
    });
  });

  it('preview omits conflicts when there are none', async () => {
    applyAllMocks.matchTransactions.mockResolvedValue({
      ...matchWithConflict, conflicts: undefined,
    });

    const response = await applyAllPreviewGET(
      new NextRequest('http://localhost/api/bank-rules/apply-all/preview'),
      { params: Promise.resolve({}) },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty('conflicts');
  });

  it('apply-all EXECUTED response carries conflicts without changing existing fields', async () => {
    applyAllMocks.useCase.mockResolvedValue({
      matchResult: matchWithConflict,
      applyResult: { appliedCount: 1, journalEntryCount: 1 },
    });

    const response = await applyAllPOST(
      new NextRequest('http://localhost/api/bank-rules/apply-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ companyId: 'c1' }),
      }),
      { params: Promise.resolve({}) },
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      status: 'EXECUTED',
      success: true,
      matched: 1,
      total: 1,
      remaining: 0,
      rulesApplied: [{ ruleId: 'r3', ruleName: 'Grocery Rule', count: 1 }],
      conflicts: serializedConflicts,
    });
    expect(body).not.toHaveProperty('warning');
    expect(body).not.toHaveProperty('policyObservation');
  });

  it('apply-all CONFIRMATION_REQUIRED response carries conflicts', async () => {
    applyAllMocks.useCase.mockResolvedValue({
      matchResult: matchWithConflict,
      applyResult: { appliedCount: 0, journalEntryCount: 0 },
      enforcement: {
        status: 'CONFIRMATION_REQUIRED',
        decision: { reasonCode: 'READINESS_NOT_MET', readinessStatus: 'NOT_READY' },
        context: { transactionCount: 1, matchedRuleCount: 1 },
      },
    });

    const response = await applyAllPOST(
      new NextRequest('http://localhost/api/bank-rules/apply-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ companyId: 'c1' }),
      }),
      { params: Promise.resolve({}) },
    );

    const body = await response.json();
    expect(body.status).toBe('CONFIRMATION_REQUIRED');
    expect(body.conflicts).toEqual(serializedConflicts);
  });

  it('apply-all omits conflicts when there are none', async () => {
    applyAllMocks.useCase.mockResolvedValue({
      matchResult: { ...matchWithConflict, conflicts: undefined },
      applyResult: { appliedCount: 1, journalEntryCount: 1 },
    });

    const response = await applyAllPOST(
      new NextRequest('http://localhost/api/bank-rules/apply-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ companyId: 'c1' }),
      }),
      { params: Promise.resolve({}) },
    );

    const body = await response.json();
    expect(body.status).toBe('EXECUTED');
    expect(body).not.toHaveProperty('conflicts');
  });
});
