import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  context: vi.fn(),
  role: vi.fn(),
  entitlement: vi.fn(),
  audit: vi.fn(),
  glFindFirst: vi.fn(),
  glFindMany: vi.fn(),
  ruleFindFirst: vi.fn(),
  ruleFindMany: vi.fn(),
  ruleCreate: vi.fn(),
  ruleUpdate: vi.fn(),
  bankFindFirst: vi.fn(),
  // The PUT and POST responses report the rule's real auto-match count (S2), so
  // they make the same three reads the draft preview makes.
  bankStatementFindMany: vi.fn(),
  bankTransactionFindMany: vi.fn(),
  pendingApprovalFindMany: vi.fn(),
  queryRaw: vi.fn(),
  transaction: vi.fn(),
  matchCandidate: vi.fn(),
}));

vi.mock('@/lib/db', () => {
  const client = {
    glAccount: {
      findFirst: mocks.glFindFirst,
      findMany: mocks.glFindMany,
    },
    bankAccount: {
      findFirst: mocks.bankFindFirst,
    },
    bankStatement: {
      findMany: mocks.bankStatementFindMany,
    },
    bankTransaction: {
      findMany: mocks.bankTransactionFindMany,
    },
    pendingApproval: {
      findMany: mocks.pendingApprovalFindMany,
    },
    bankRule: {
      findFirst: mocks.ruleFindFirst,
      findMany: mocks.ruleFindMany,
      create: mocks.ruleCreate,
      update: mocks.ruleUpdate,
    },
    $queryRaw: mocks.queryRaw,
    $transaction: mocks.transaction,
  };
  return { db: client };
});

vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: mocks.context }));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: mocks.role }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: mocks.entitlement }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: mocks.audit }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/services/apply-all-engine', () => ({
  matchReviewedRuleCandidate: mocks.matchCandidate,
}));
vi.mock('@/lib/services/rule-matching-engine', () => ({
  transactionMatchesRule: vi.fn(),
  loadEntityFirstContext: vi.fn(),
}));
vi.mock('@/lib/services/single-rule-apply.service', () => ({
  executeSingleRuleClassificationApply: vi.fn(),
  excludePendingHumanDecisions: vi.fn(),
}));
vi.mock('@/lib/fiscal-period-guard', () => ({ assertActiveFiscalPeriod: vi.fn() }));

import { db } from '@/lib/db';
import { POST as createBankRule } from '@/app/api/bank-rules/route';
import { PUT as updateBankRule } from '@/app/api/bank-rules/[id]/route';
import { POST as activateBankRule } from '@/app/api/bank-rules/[id]/activate/route';

interface GlFixture {
  id: string;
  companyId: string;
  code: string;
  name: string;
  accountType: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  normalBalance: 'debit' | 'credit';
  isActive: boolean;
}

const ACCOUNTS: Record<string, GlFixture> = {
  'asset-1010': {
    id: 'asset-1010',
    companyId: 'c1',
    code: '1010',
    name: 'Cash',
    accountType: 'asset',
    normalBalance: 'debit',
    isActive: true,
  },
  'liab-2010': {
    id: 'liab-2010',
    companyId: 'c1',
    code: '2010',
    name: 'Accounts Payable',
    accountType: 'liability',
    normalBalance: 'credit',
    isActive: true,
  },
  'rev-4010': {
    id: 'rev-4010',
    companyId: 'c1',
    code: '4010',
    name: 'Sales Revenue',
    accountType: 'revenue',
    normalBalance: 'credit',
    isActive: true,
  },
  'disc-4040': {
    id: 'disc-4040',
    companyId: 'c1',
    code: '4040',
    name: 'Sales Discounts',
    accountType: 'revenue',
    normalBalance: 'debit',
    isActive: true,
  },
  'exp-6010': {
    id: 'exp-6010',
    companyId: 'c1',
    code: '6010',
    name: 'Rent Expense',
    accountType: 'expense',
    normalBalance: 'debit',
    isActive: true,
  },
  'inactive-6099': {
    id: 'inactive-6099',
    companyId: 'c1',
    code: '6099',
    name: 'Archived Expense',
    accountType: 'expense',
    normalBalance: 'debit',
    isActive: false,
  },
};

const now = new Date('2026-01-01');

const baseActiveRule = {
  id: 'rule-1',
  companyId: 'c1',
  name: 'Rent Rule',
  conditionType: 'contains',
  conditionValue: 'RENT',
  conditions: [{ field: 'description', operator: 'contains', value: 'RENT' }],
  transactionDirection: 'debit',
  glAccountId: 'exp-6010',
  debitGlAccountId: 'exp-6010',
  creditGlAccountId: null,
  priority: 10,
  isActive: true,
  isManuallyEdited: false,
  intent: null,
  createdAt: now,
  updatedAt: now,
  _count: { transactions: 0 },
};

const scopedConditions = [
  { field: 'description', operator: 'equals', value: 'PAYMENT' },
  { field: 'bankAccountId', operator: 'equals', value: 'Bank-A' },
];

beforeEach(() => {
  vi.resetAllMocks();
  mocks.context.mockReturnValue({ companyId: 'c1', userId: 'u1' });
  mocks.role.mockResolvedValue(undefined);
  mocks.entitlement.mockResolvedValue(undefined);
  mocks.audit.mockResolvedValue(undefined);
  mocks.bankFindFirst.mockResolvedValue({ id: 'Bank-A', companyId: 'c1', isActive: true });
  mocks.queryRaw.mockResolvedValue([]);
  mocks.matchCandidate.mockResolvedValue({
    match: { totalCount: 1, totalAmount: -50, transactions: [{ id: 'tx-1', amount: -50, description: 'PAYMENT' }], remaining: 0 },
    snapshot: {},
  });

  mocks.glFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
    return (
      Object.values(ACCOUNTS).find((acc) => {
        if (where.companyId && acc.companyId !== where.companyId) return false;
        if (where.id && acc.id !== where.id) return false;
        if (where.code && acc.code !== where.code) return false;
        if (where.isActive !== undefined && acc.isActive !== where.isActive) return false;
        return true;
      }) ?? null
    );
  });

  mocks.glFindMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
    const idFilter = where?.id as { in?: string[] } | undefined;
    if (!idFilter?.in) return [];
    return idFilter.in
      .map((id) => ACCOUNTS[id])
      .filter((acc): acc is GlFixture => {
        if (!acc) return false;
        if (where.companyId && acc.companyId !== where.companyId) return false;
        if (where.isActive !== undefined && acc.isActive !== where.isActive) return false;
        return true;
      });
  });

  mocks.ruleFindMany.mockResolvedValue([]);
  mocks.ruleCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...baseActiveRule,
    ...data,
    id: 'created-1',
    _count: { transactions: 0 },
  }));
  mocks.ruleUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...baseActiveRule,
    ...data,
    createdAt: now,
    updatedAt: now,
    _count: { transactions: 0 },
  }));
  mocks.transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => work(db));
  // No candidate movements in these fixtures: the integrity suites never put a
  // movement in front of the rule, so its auto-match count is 0.
  mocks.bankStatementFindMany.mockResolvedValue([]);
  mocks.bankTransactionFindMany.mockResolvedValue([]);
  mocks.pendingApprovalFindMany.mockResolvedValue([]);
});

const postRule = (body: Record<string, unknown>) =>
  createBankRule(
    new NextRequest('http://localhost/api/bank-rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );

const putRule = (body: Record<string, unknown>) =>
  updateBankRule(
    new NextRequest('http://localhost/api/bank-rules/rule-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: 'rule-1' }) },
  );

const activateRule = () =>
  activateBankRule(
    new NextRequest('http://localhost/api/bank-rules/rule-1/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }),
    { params: Promise.resolve({ id: 'rule-1' }) },
  );

describe('Active bank rule accounting integrity', () => {
  // 1. Active rule losing all 3 GL accounts via PUT
  it('1: rejects PUT that clears all three GL accounts on an active rule with 0 writes', async () => {
    mocks.ruleFindFirst.mockResolvedValue(baseActiveRule);

    const res = await putRule({
      glAccountId: null,
      debitGlAccountId: null,
      creditGlAccountId: null,
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/GL account/i);
    expect(mocks.ruleUpdate).not.toHaveBeenCalled();

    const clearDebitOnly = await putRule({ debitGlAccountId: null });
    expect(clearDebitOnly.status).toBe(400);
    expect(mocks.ruleUpdate).not.toHaveBeenCalled();
  });

  // 2. Incomplete inactive rule remains permitted (draft policy preserved) + deactivation always permitted
  it('2: preserves editing an incomplete inactive draft and deactivating an active rule', async () => {
    const incompleteDraft = {
      ...baseActiveRule,
      isActive: false,
      glAccountId: null,
      debitGlAccountId: null,
      creditGlAccountId: null,
    };
    mocks.ruleFindFirst.mockResolvedValue(incompleteDraft);

    const editDraftRes = await putRule({ priority: 7 });
    expect(editDraftRes.status).toBe(200);
    expect(mocks.ruleUpdate).toHaveBeenCalledTimes(1);

    mocks.ruleUpdate.mockClear();
    const brokenLegacyActive = { ...incompleteDraft, isActive: true };
    mocks.ruleFindFirst.mockResolvedValue(brokenLegacyActive);

    const deactivateRes = await putRule({ isActive: false });
    expect(deactivateRes.status).toBe(200);
    expect(mocks.ruleUpdate).toHaveBeenCalledTimes(1);
  });

  // 3. Activation of an incomplete or invalid draft (both PUT isActive:true and POST /activate)
  it('3a: rejects activating an incomplete draft via PUT { isActive: true } with 0 writes', async () => {
    const incompleteDraft = {
      ...baseActiveRule,
      isActive: false,
      glAccountId: null,
      debitGlAccountId: null,
      creditGlAccountId: null,
    };
    mocks.ruleFindFirst.mockResolvedValue(incompleteDraft);

    const res = await putRule({ isActive: true });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/GL account/i);
    expect(mocks.ruleUpdate).not.toHaveBeenCalled();
  });

  it('3b: rejects activating an incomplete or archived-GL scoped draft via POST /activate with 0 writes', async () => {
    // Missing all GLs
    mocks.ruleFindFirst.mockResolvedValue({
      ...baseActiveRule,
      isActive: false,
      conditions: scopedConditions,
      glAccountId: null,
      debitGlAccountId: null,
      creditGlAccountId: null,
    });
    const noGlRes = await activateRule();
    expect(noGlRes.status).toBe(400);
    expect((await noGlRes.json()).error).toMatch(/GL account/i);

    // Scoped `any` draft missing credit side
    mocks.ruleFindFirst.mockResolvedValue({
      ...baseActiveRule,
      isActive: false,
      conditions: scopedConditions,
      transactionDirection: 'any',
      glAccountId: null,
      debitGlAccountId: 'asset-1010',
      creditGlAccountId: null,
    });
    const missingCreditRes = await activateRule();
    expect(missingCreditRes.status).toBe(400);
    expect((await missingCreditRes.json()).error).toMatch(/credit GL account/i);

    // Scoped draft pointing to inactive GL account
    mocks.ruleFindFirst.mockResolvedValue({
      ...baseActiveRule,
      isActive: false,
      conditions: scopedConditions,
      transactionDirection: 'debit',
      glAccountId: 'inactive-6099',
      debitGlAccountId: 'inactive-6099',
      creditGlAccountId: null,
    });
    const archivedGlRes = await activateRule();
    expect(archivedGlRes.status).toBe(400);
    expect((await archivedGlRes.json()).error).toMatch(/GL account/i);

    // Scoped draft with direction-incompatible GL (revenue 4010 on debit)
    mocks.ruleFindFirst.mockResolvedValue({
      ...baseActiveRule,
      isActive: false,
      conditions: scopedConditions,
      transactionDirection: 'debit',
      glAccountId: 'rev-4010',
      debitGlAccountId: 'rev-4010',
      creditGlAccountId: null,
    });
    const badDirectionRes = await activateRule();
    expect(badDirectionRes.status).toBe(400);
    expect((await badDirectionRes.json()).error).toContain('normal balance of crédito');

    expect(mocks.ruleUpdate).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  // 4. `any` rule without valid destination for one of the directions (POST and PUT)
  it('4a: rejects active POST rule with direction="any" missing one bifurcated side, or debit rule with only creditGlAccountId', async () => {
    // Active `any` with only debitGlAccountId (expense -> would mispost credits!)
    const anyExpOnly = await postRule({
      name: 'Any Missing Credit Exp',
      conditions: [{ field: 'description', operator: 'contains', value: 'UBER' }],
      transactionDirection: 'any',
      debitGlAccountId: 'exp-6010',
    });
    expect(anyExpOnly.status).toBe(400);

    // Active `any` with only debitGlAccountId (even asset -> creditGlAccountId explicitly omitted)
    const anyAssetOnly = await postRule({
      name: 'Any Missing Credit Asset',
      conditions: [{ field: 'description', operator: 'contains', value: 'TRANSFER' }],
      transactionDirection: 'any',
      debitGlAccountId: 'asset-1010',
    });
    expect(anyAssetOnly.status).toBe(400);

    // Active `debit` rule with only creditGlAccountId (missing debit destination!)
    const debitWrongSide = await postRule({
      name: 'Debit Missing Debit GL',
      conditions: [{ field: 'description', operator: 'contains', value: 'CLIENT' }],
      transactionDirection: 'debit',
      creditGlAccountId: 'rev-4010',
    });
    expect(debitWrongSide.status).toBe(400);

    expect(mocks.ruleCreate).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('4b: rejects PUT clearing one side of an active bifurcated "any" rule with 0 writes', async () => {
    mocks.ruleFindFirst.mockResolvedValue({
      ...baseActiveRule,
      transactionDirection: 'any',
      glAccountId: 'exp-6010',
      debitGlAccountId: 'exp-6010',
      creditGlAccountId: 'rev-4010',
    });

    const clearCredit = await putRule({ creditGlAccountId: null });
    expect(clearCredit.status).toBe(400);

    const clearDebit = await putRule({ debitGlAccountId: null });
    expect(clearDebit.status).toBe(400);

    expect(mocks.ruleUpdate).not.toHaveBeenCalled();
  });

  // 5. Valid bifurcated rule (and contra-account 4040) accepted across POST, PUT, and POST /activate
  it('5: accepts valid bifurcated active rules (6010/4010 and 4040/4010) in POST, PUT, and scoped activation', async () => {
    const postValid = await postRule({
      name: 'Stripe Bifurcated',
      conditions: [{ field: 'description', operator: 'contains', value: 'STRIPE' }],
      transactionDirection: 'any',
      debitGlAccountId: 'exp-6010',
      creditGlAccountId: 'rev-4010',
    });
    expect(postValid.status).toBe(201);

    const postContra = await postRule({
      name: 'Sales Discounts + Revenue',
      conditions: [{ field: 'description', operator: 'contains', value: 'DISCOUNT' }],
      transactionDirection: 'any',
      debitGlAccountId: 'disc-4040',
      creditGlAccountId: 'rev-4010',
    });
    expect(postContra.status).toBe(201);

    mocks.ruleFindFirst.mockResolvedValue({
      ...baseActiveRule,
      transactionDirection: 'any',
      glAccountId: 'exp-6010',
      debitGlAccountId: 'exp-6010',
      creditGlAccountId: 'rev-4010',
    });
    const putValid = await putRule({ debitGlAccountId: 'disc-4040' });
    expect(putValid.status).toBe(200);

    mocks.ruleFindFirst.mockResolvedValue({
      ...baseActiveRule,
      isActive: false,
      conditions: scopedConditions,
      transactionDirection: 'any',
      glAccountId: 'disc-4040',
      debitGlAccountId: 'disc-4040',
      creditGlAccountId: 'rev-4010',
    });
    const activateValid = await activateRule();
    expect(activateValid.status).toBe(200);
    expect((await activateValid.json()).rule.isActive).toBe(true);
  });
});

describe('Focused verification: PUT /api/bank-rules/[id] V2 bifurcated, legacy glAccountId, V1, active any & drafts', () => {
  const bifurcatedV2Rule = {
    ...baseActiveRule,
    transactionDirection: 'any',
    glAccountId: 'exp-6010',
    debitGlAccountId: 'exp-6010',
    creditGlAccountId: 'rev-4010',
  };

  const mockExistingRule = (rule: Record<string, unknown>) => {
    mocks.ruleFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      if (where?.NOT) return null;
      return rule;
    });
  };

  it('Cases 1 & 2: V2 bifurcated rule (GL-A + GL-B) updated with only name or priority preserves both accounts', async () => {
    mockExistingRule(bifurcatedV2Rule);

    const resName = await putRule({ name: 'Renamed V2 Rule' });
    expect(resName.status).toBe(200);
    const nameUpdateData = mocks.ruleUpdate.mock.calls[0][0].data;
    expect(nameUpdateData.name).toBe('Renamed V2 Rule');
    expect(nameUpdateData.debitGlAccountId).toBeUndefined();
    expect(nameUpdateData.creditGlAccountId).toBeUndefined();

    mocks.ruleUpdate.mockClear();
    const resPriority = await putRule({ priority: 4 });
    expect(resPriority.status).toBe(200);
    const priorityUpdateData = mocks.ruleUpdate.mock.calls[0][0].data;
    expect(priorityUpdateData.priority).toBe(4);
    expect(priorityUpdateData.debitGlAccountId).toBeUndefined();
    expect(priorityUpdateData.creditGlAccountId).toBeUndefined();
  });

  it('Case 3 (DEFECT PROBE): legacy PUT with only glAccountId=GL-C on bifurcated V2 rule returns 409 without writes', async () => {
    mockExistingRule(bifurcatedV2Rule);

    const res = await putRule({ glAccountId: 'asset-1010' });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toMatch(/bifurcated|explicit/i);
    expect(mocks.ruleUpdate).not.toHaveBeenCalled();
  });

  it('blocks legacy PUT with only glAccountId when unidirectional configuration has an explicit opposite account (409, zero writes)', async () => {
    // Case A: debit rule with explicit creditGlAccountId (even if debitGlAccountId is null)
    mockExistingRule({
      ...baseActiveRule,
      transactionDirection: 'debit',
      glAccountId: 'exp-6010',
      debitGlAccountId: null,
      creditGlAccountId: 'rev-4010',
    });
    const resA = await putRule({ glAccountId: 'exp-6010' });
    expect(resA.status).toBe(409);
    expect(mocks.ruleUpdate).not.toHaveBeenCalled();

    // Case B: credit rule with explicit debitGlAccountId (even if creditGlAccountId is null)
    mockExistingRule({
      ...baseActiveRule,
      transactionDirection: 'credit',
      glAccountId: 'rev-4010',
      debitGlAccountId: 'exp-6010',
      creditGlAccountId: null,
    });
    const resB = await putRule({ glAccountId: 'rev-4010' });
    expect(resB.status).toBe(409);
    expect(mocks.ruleUpdate).not.toHaveBeenCalled();

    // Case C: debit rule with explicit opposite creditGlAccountId matching debitGlAccountId
    mockExistingRule({
      ...baseActiveRule,
      transactionDirection: 'debit',
      glAccountId: 'exp-6010',
      debitGlAccountId: 'exp-6010',
      creditGlAccountId: 'exp-6010',
    });
    const resC = await putRule({ glAccountId: 'disc-4040' });
    expect(resC.status).toBe(409);
    expect(mocks.ruleUpdate).not.toHaveBeenCalled();
  });

  it('preserves legacy PUT compatibility for equal-account GL-A/GL-A rules and validates direction', async () => {
    mockExistingRule({
      ...baseActiveRule,
      transactionDirection: 'any',
      glAccountId: 'asset-1010',
      debitGlAccountId: 'asset-1010',
      creditGlAccountId: 'asset-1010',
    });

    const okRes = await putRule({ glAccountId: 'liab-2010' });
    expect(okRes.status).toBe(200);
    expect(mocks.ruleUpdate.mock.calls[0][0].data).toMatchObject({
      glAccountId: 'liab-2010',
      debitGlAccountId: 'liab-2010',
      creditGlAccountId: 'liab-2010',
      isManuallyEdited: true,
    });

    mocks.ruleUpdate.mockClear();
    const invalidRes = await putRule({ glAccountId: 'exp-6010' });
    expect(invalidRes.status).toBe(400);
    expect(mocks.ruleUpdate).not.toHaveBeenCalled();
  });

  it('permits explicit V2 bifurcated GL updates with validation and preserves accounts on deactivation', async () => {
    mockExistingRule(bifurcatedV2Rule);

    const validV2Res = await putRule({
      debitGlAccountId: 'disc-4040',
      creditGlAccountId: 'rev-4010',
    });
    expect(validV2Res.status).toBe(200);
    expect(mocks.ruleUpdate.mock.calls[0][0].data).toMatchObject({
      debitGlAccountId: 'disc-4040',
      creditGlAccountId: 'rev-4010',
      isManuallyEdited: true,
    });

    mocks.ruleUpdate.mockClear();
    const invalidV2Res = await putRule({ debitGlAccountId: 'rev-4010' });
    expect(invalidV2Res.status).toBe(400);
    expect(mocks.ruleUpdate).not.toHaveBeenCalled();

    const deactivateRes = await putRule({ isActive: false });
    expect(deactivateRes.status).toBe(200);
    const deactivateData = mocks.ruleUpdate.mock.calls[0][0].data;
    expect(deactivateData.isActive).toBe(false);
    expect(deactivateData.debitGlAccountId).toBeUndefined();
    expect(deactivateData.creditGlAccountId).toBeUndefined();
  });

  it('Case 4: pure V1 rule preserves original behavior on metadata edit and rejects invalid GL', async () => {
    const pureV1Rule = {
      ...baseActiveRule,
      transactionDirection: 'debit',
      glAccountId: 'exp-6010',
      debitGlAccountId: null,
      creditGlAccountId: null,
    };
    mockExistingRule(pureV1Rule);

    const metaRes = await putRule({ name: 'Pure V1 Renamed', priority: 3 });
    expect(metaRes.status).toBe(200);
    const metaData = mocks.ruleUpdate.mock.calls[0][0].data;
    expect(metaData).toEqual({ name: 'Pure V1 Renamed', priority: 3, isManuallyEdited: true });

    mocks.ruleUpdate.mockClear();
    const validGlRes = await putRule({ glAccountId: 'disc-4040' });
    expect(validGlRes.status).toBe(200);
    const validGlData = mocks.ruleUpdate.mock.calls[0][0].data;
    expect(validGlData.glAccountId).toBe('disc-4040');
    // Note: also record whether legacy V1 PUT writes debitGlAccountId/creditGlAccountId:
    expect(validGlData).toEqual({
      glAccountId: 'disc-4040',
      debitGlAccountId: 'disc-4040',
      creditGlAccountId: null,
      isManuallyEdited: true,
    });

    mocks.ruleUpdate.mockClear();
    const invalidGlRes = await putRule({ glAccountId: 'rev-4010' });
    expect(invalidGlRes.status).toBe(400);
    expect(mocks.ruleUpdate).not.toHaveBeenCalled();
  });

  it('Case 5: enforces active "any" integrity and permits deactivating incomplete drafts or active rules', async () => {
    mocks.ruleFindFirst.mockResolvedValue(bifurcatedV2Rule);
    expect((await putRule({ creditGlAccountId: null })).status).toBe(400);
    expect((await putRule({ debitGlAccountId: null })).status).toBe(400);
    expect(mocks.ruleUpdate).not.toHaveBeenCalled();

    const incompleteDraft = {
      ...baseActiveRule,
      isActive: false,
      glAccountId: null,
      debitGlAccountId: null,
      creditGlAccountId: null,
    };
    mocks.ruleFindFirst.mockResolvedValue(incompleteDraft);
    expect((await putRule({ isActive: false })).status).toBe(200);
    expect((await putRule({ isActive: true })).status).toBe(400);
  });
});
