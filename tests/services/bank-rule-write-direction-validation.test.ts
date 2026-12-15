import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  context: vi.fn(),
  role: vi.fn(),
  entitlement: vi.fn(),
  audit: vi.fn(),
  saveContext: vi.fn(),
  recordRole: vi.fn(),
  glFindFirst: vi.fn(),
  glFindMany: vi.fn(),
  glFindUnique: vi.fn(),
  glCreate: vi.fn(),
  ruleFindFirst: vi.fn(),
  ruleFindMany: vi.fn(),
  ruleCreate: vi.fn(),
  ruleUpdate: vi.fn(),
  entityContextUpsert: vi.fn(),
  companyKnowledgeFindMany: vi.fn(),
  bankFindFirst: vi.fn(),
  // The PUT response reports the rule's real auto-match count (S2), so it makes
  // the same three reads the draft preview makes.
  bankStatementFindMany: vi.fn(),
  bankTransactionFindMany: vi.fn(),
  pendingApprovalFindMany: vi.fn(),
  queryRaw: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('@/lib/db', () => {
  const client = {
    glAccount: {
      findFirst: mocks.glFindFirst,
      findMany: mocks.glFindMany,
      findUnique: mocks.glFindUnique,
      create: mocks.glCreate,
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
    entityContext: {
      upsert: mocks.entityContextUpsert,
    },
    companyKnowledge: {
      findMany: mocks.companyKnowledgeFindMany,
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
vi.mock('@/lib/services/entity-context-service', () => ({ saveContext: mocks.saveContext }));
vi.mock('@/memory/classification-knowledge', () => ({
  createAdapter: vi.fn(),
  recordEntityRoleKnowledge: mocks.recordRole,
  lookupTreatment: vi.fn(),
}));
vi.mock('@/memory/entity-resolution', () => ({ resolveEntity: vi.fn() }));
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
import { POST as createLearningRule } from '@/app/api/learning/rules/route';
import { classifyEntity } from '@/lib/services/entity-classifier';
import { PUT as updateBankRule } from '@/app/api/bank-rules/[id]/route';
import { ValidationError } from '@/lib/api-error';

interface GlFixture {
  id: string;
  companyId: string;
  code: string;
  name: string;
  accountType: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  normalBalance: 'debit' | 'credit';
  parentId: string | null;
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
    parentId: null,
    isActive: true,
  },
  'liab-2010': {
    id: 'liab-2010',
    companyId: 'c1',
    code: '2010',
    name: 'Accounts Payable',
    accountType: 'liability',
    normalBalance: 'credit',
    parentId: null,
    isActive: true,
  },
  'rev-4010': {
    id: 'rev-4010',
    companyId: 'c1',
    code: '4010',
    name: 'Sales Revenue',
    accountType: 'revenue',
    normalBalance: 'credit',
    parentId: null,
    isActive: true,
  },
  'disc-4040': {
    id: 'disc-4040',
    companyId: 'c1',
    code: '4040',
    name: 'Sales Discounts',
    accountType: 'revenue',
    normalBalance: 'debit',
    parentId: null,
    isActive: true,
  },
  'exp-6010': {
    id: 'exp-6010',
    companyId: 'c1',
    code: '6010',
    name: 'Rent Expense',
    accountType: 'expense',
    normalBalance: 'debit',
    parentId: null,
    isActive: true,
  },
};

function findFixture(where: Record<string, unknown>): GlFixture | null {
  const all = Object.values(ACCOUNTS);
  return (
    all.find((acc) => {
      if (where.companyId && acc.companyId !== where.companyId) return false;
      if (where.id && acc.id !== where.id) return false;
      if (where.code && acc.code !== where.code) return false;
      if (where.isActive !== undefined && acc.isActive !== where.isActive) return false;
      return true;
    }) ?? null
  );
}

beforeEach(() => {
  vi.resetAllMocks();

  mocks.context.mockReturnValue({ companyId: 'c1', userId: 'u1' });
  mocks.role.mockResolvedValue(undefined);
  mocks.entitlement.mockResolvedValue(undefined);
  mocks.audit.mockResolvedValue(undefined);
  mocks.recordRole.mockResolvedValue({ status: 'OK' });
  mocks.saveContext.mockResolvedValue({
    id: 'ctx-1',
    companyId: 'c1',
    pattern: 'ACME',
    role: 'PROVEEDOR',
    roles: null,
  });

  mocks.glFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
    findFixture(where),
  );
  mocks.glFindMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
    const idFilter = where?.id as { in?: string[] } | undefined;
    if (idFilter?.in) {
      return idFilter.in.map((id) => ACCOUNTS[id]).filter(Boolean);
    }
    return [];
  });
  mocks.glFindUnique.mockResolvedValue(null);
  mocks.glCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'sub-gl-1',
    ...data,
  }));

  mocks.ruleFindMany.mockResolvedValue([]);
  mocks.ruleCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'rule-created-1',
    ...data,
  }));
  mocks.ruleUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'rule-1',
    companyId: 'c1',
    name: 'Updated Rule',
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...data,
    _count: { transactions: 0 },
  }));
  // No candidate movements in these fixtures: the direction suites never put a
  // movement in front of the rule, so its auto-match count is 0.
  mocks.bankStatementFindMany.mockResolvedValue([]);
  mocks.bankTransactionFindMany.mockResolvedValue([]);
  mocks.pendingApprovalFindMany.mockResolvedValue([]);

  mocks.entityContextUpsert.mockResolvedValue({ id: 'ctx-1' });
  mocks.transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => work(db));
});

const postLearningRule = (body: Record<string, unknown>) =>
  createLearningRule(
    new NextRequest('http://localhost/api/learning/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );

const putBankRule = (body: Record<string, unknown>) =>
  updateBankRule(
    new NextRequest('http://localhost/api/bank-rules/rule-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: 'rule-1' }) },
  );

// ═══════════════════════════════════════════════════════════════════════
// 1. POST /api/learning/rules
// ═══════════════════════════════════════════════════════════════════════

describe('POST /api/learning/rules — direction validation & GL resolution', () => {
  it('accepts valid inactive creation for revenue 4010 on credit and expense 6010 on debit (BR-03 preserved)', async () => {
    const revRes = await postLearningRule({
      pattern: 'STRIPE PAYOUT',
      role: 'CLIENTE',
      glAccountCode: '4010',
      lockedDirection: 'credit',
    });
    expect(revRes.status).toBe(200);
    const revBody = await revRes.json();
    expect(revBody).toMatchObject({ success: true, ruleSaved: true, ruleActivated: false });
    expect(revBody.data.isActive).toBe(false);

    const expRes = await postLearningRule({
      pattern: 'LANDLORD RENT',
      role: 'PROVEEDOR',
      glAccountCode: '6010',
      lockedDirection: 'debit',
    });
    expect(expRes.status).toBe(200);
    expect((await expRes.json()).data.isActive).toBe(false);
  });

  it('rejects revenue 4010 on debit and expense 6010 on credit with 400 and ZERO writes', async () => {
    const revBad = await postLearningRule({
      pattern: 'CLIENT REFUND',
      role: 'CLIENTE',
      glAccountCode: '4010',
      lockedDirection: 'debit',
    });
    expect(revBad.status).toBe(400);
    expect((await revBad.json()).error).toContain('normal balance of crédito');

    const expBad = await postLearningRule({
      pattern: 'VENDOR CREDIT',
      role: 'PROVEEDOR',
      glAccountCode: '6010',
      lockedDirection: 'credit',
      createSubAccount: true,
      subAccountName: 'Should Not Create',
    });
    expect(expBad.status).toBe(400);
    expect((await expBad.json()).error).toContain('normal balance of débito');

    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.glCreate).not.toHaveBeenCalled();
    expect(mocks.ruleCreate).not.toHaveBeenCalled();
    expect(mocks.entityContextUpsert).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('supports contra-account 4040 Sales Discounts (debit valid, credit rejected with 0 writes)', async () => {
    const okRes = await postLearningRule({
      pattern: 'PROMO DISCOUNT',
      role: 'CLIENTE',
      glAccountCode: '4040',
      lockedDirection: 'debit',
    });
    expect(okRes.status).toBe(200);
    expect(mocks.ruleCreate).toHaveBeenCalledTimes(1);

    mocks.ruleCreate.mockClear();
    mocks.transaction.mockClear();

    const badRes = await postLearningRule({
      pattern: 'PROMO DISCOUNT INFLOW',
      role: 'CLIENTE',
      glAccountCode: '4040',
      lockedDirection: 'credit',
    });
    expect(badRes.status).toBe(400);
    expect((await badRes.json()).error).toContain('normal balance of débito');
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.ruleCreate).not.toHaveBeenCalled();
  });

  it('validates bifurcated V2 accounts independently (valid pair passes, invalid side rejects with 0 writes)', async () => {
    const okRes = await postLearningRule({
      pattern: 'STRIPE',
      lockedDirection: 'any',
      debitGlAccountId: 'exp-6010',
      creditGlAccountId: 'rev-4010',
    });
    expect(okRes.status).toBe(200);

    const okContraRes = await postLearningRule({
      pattern: 'STRIPE DISCOUNTS',
      lockedDirection: 'any',
      debitGlAccountCode: '4040',
      creditGlAccountCode: '4010',
    });
    expect(okContraRes.status).toBe(200);

    mocks.ruleCreate.mockClear();
    mocks.transaction.mockClear();

    const badCreditRes = await postLearningRule({
      pattern: 'BAD BIFURCATED',
      lockedDirection: 'any',
      debitGlAccountId: 'exp-6010',
      creditGlAccountId: 'exp-6010',
    });
    expect(badCreditRes.status).toBe(400);
    expect((await badCreditRes.json()).error).toContain('normal balance of débito');
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.ruleCreate).not.toHaveBeenCalled();
  });

  it('rejects unresolvable debitGlAccountCode and creditGlAccountCode with 400 and 0 writes (no silent null)', async () => {
    const badDebitCode = await postLearningRule({
      pattern: 'MISSING DEBIT CODE',
      debitGlAccountCode: '9999',
    });
    expect(badDebitCode.status).toBe(400);
    expect((await badDebitCode.json()).code).toBe('GL_ACCOUNT_NOT_FOUND');

    const badCreditCode = await postLearningRule({
      pattern: 'MISSING CREDIT CODE',
      creditGlAccountCode: '9998',
    });
    expect(badCreditCode.status).toBe(400);
    expect((await badCreditCode.json()).code).toBe('GL_ACCOUNT_NOT_FOUND');

    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.ruleCreate).not.toHaveBeenCalled();
  });

  it('characterizes lockedDirection="any" legacy single-GL contract (allowOpposite passes, single expense rejects)', async () => {
    const liabAny = await postLearningRule({
      pattern: 'AMEX CARD',
      glAccountCode: '2010',
      lockedDirection: 'any',
    });
    expect(liabAny.status).toBe(200);

    mocks.transaction.mockClear();
    mocks.ruleCreate.mockClear();

    // Legacy 3-way mapping assigns parentAccount to BOTH debitGlAccountId and creditGlAccountId.
    const expAny = await postLearningRule({
      pattern: 'RENT ANY',
      glAccountCode: '6010',
      lockedDirection: 'any',
    });
    expect(expAny.status).toBe(400);
    expect((await expAny.json()).error).toContain('normal balance of débito');
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.ruleCreate).not.toHaveBeenCalled();
  });

  it('preserves current contract for inactive candidate draft with no GL account specified', async () => {
    const draftRes = await postLearningRule({
      pattern: 'INCOMPLETE DRAFT',
    });
    expect(draftRes.status).toBe(200);
    const body = await draftRes.json();
    expect(body.data.isActive).toBe(false);
    expect(body.ruleActivated).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// 2. classifyEntity (src/lib/services/entity-classifier.ts)
// ═══════════════════════════════════════════════════════════════════════

describe('classifyEntity — direction validation on rule creation, BR-03 & BR-04 preserved', () => {
  it('accepts valid inactive rule creation (expense 6010 debit, revenue 4010 credit, contra 4040 debit)', async () => {
    const expResult = await classifyEntity({
      companyId: 'c1',
      pattern: 'OFFICE RENT',
      role: 'PROVEEDOR',
      glAccountCode: '6010',
      intent: 'OPERATING_EXPENSE',
      createRule: true,
      transactionDirection: 'debit',
    });
    expect(expResult.ruleState).toBe('created-inactive');

    const revResult = await classifyEntity({
      companyId: 'c1',
      pattern: 'CUSTOMER A',
      role: 'CLIENTE',
      glAccountCode: '4010',
      intent: 'CUSTOMER_PAYMENT',
      createRule: true,
      transactionDirection: 'credit',
    });
    expect(revResult.ruleState).toBe('created-inactive');

    const contraResult = await classifyEntity({
      companyId: 'c1',
      pattern: 'REBATE',
      role: 'CLIENTE',
      glAccountCode: '4040',
      intent: 'CUSTOMER_PAYMENT',
      createRule: true,
      transactionDirection: 'debit',
    });
    expect(contraResult.ruleState).toBe('created-inactive');
  });

  it('rejects incompatible GL direction BEFORE any EntityContext or BankRule write', async () => {
    await expect(
      classifyEntity({
        companyId: 'c1',
        pattern: 'BAD REVENUE DEBIT',
        role: 'CLIENTE',
        glAccountCode: '4010',
        intent: 'CUSTOMER_PAYMENT',
        createRule: true,
        transactionDirection: 'debit',
      }),
    ).rejects.toThrow(ValidationError);

    await expect(
      classifyEntity({
        companyId: 'c1',
        pattern: 'BAD EXPENSE CREDIT',
        role: 'PROVEEDOR',
        glAccountCode: '6010',
        intent: 'OPERATING_EXPENSE',
        createRule: true,
        transactionDirection: 'credit',
      }),
    ).rejects.toThrow(ValidationError);

    await expect(
      classifyEntity({
        companyId: 'c1',
        pattern: 'BAD CONTRA 4040 CREDIT',
        role: 'CLIENTE',
        glAccountCode: '4040',
        intent: 'CUSTOMER_PAYMENT',
        createRule: true,
        transactionDirection: 'credit',
      }),
    ).rejects.toThrow(ValidationError);

    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.saveContext).not.toHaveBeenCalled();
    expect(mocks.ruleCreate).not.toHaveBeenCalled();
    expect(mocks.recordRole).not.toHaveBeenCalled();
  });

  it('preserves BR-04 relationship/identity save without rule creation (no direction validation triggered)', async () => {
    mocks.queryRaw.mockResolvedValue([{ id: 'c1' }]);
    mocks.companyKnowledgeFindMany.mockResolvedValue([
      {
        id: 'ent-1',
        companyId: 'c1',
        canonicalName: 'ACME CORP',
        aliases: [],
        status: 'active',
        source: 'user',
        mergedIntoId: null,
      },
    ]);

    const result = await classifyEntity({
      companyId: 'c1',
      entityId: 'ent-1',
      pattern: 'ACME CORP',
      role: 'CLIENTE',
      glAccountCode: '4010',
      createRule: false,
    });

    expect(result.context.id).toBe('ctx-1');
    expect(result.ruleState).toBeUndefined();
    expect(mocks.saveContext).toHaveBeenCalledTimes(1);
    expect(mocks.ruleCreate).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════
// 3. PUT /api/bank-rules/[id] — direction & legacy glAccountId revalidation
// ═══════════════════════════════════════════════════════════════════════

describe('PUT /api/bank-rules/[id] — effective state direction revalidation', () => {
  const baseRule = {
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
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    _count: { transactions: 0 },
  };

  it('revalidates when PUT changes ONLY transactionDirection (debit->credit or debit->any on expense rejected)', async () => {
    // Pure V1 expense rule switching to credit/any -> fails direction compatibility
    mocks.ruleFindFirst.mockResolvedValue({
      ...baseRule,
      debitGlAccountId: null,
      creditGlAccountId: null,
    });

    const toCredit = await putBankRule({ transactionDirection: 'credit' });
    expect(toCredit.status).toBe(400);
    expect((await toCredit.json()).error).toContain('normal balance of débito');

    const toAny = await putBankRule({ transactionDirection: 'any' });
    expect(toAny.status).toBe(400);
    expect((await toAny.json()).error).toContain('normal balance of débito');

    // V2 debit-only rule switching to credit without creditGlAccountId -> fails missing credit GL
    mocks.ruleFindFirst.mockResolvedValue(baseRule);
    const v2ToCredit = await putBankRule({ transactionDirection: 'credit' });
    expect(v2ToCredit.status).toBe(400);
    expect((await v2ToCredit.json()).error).toMatch(/credit GL account/i);

    expect(mocks.ruleUpdate).not.toHaveBeenCalled();
  });

  it('revalidates when PUT changes ONLY transactionDirection (credit->debit on revenue 4010 rejected, on liability 2010 allowed)', async () => {
    mocks.ruleFindFirst.mockResolvedValue({
      ...baseRule,
      transactionDirection: 'credit',
      glAccountId: 'rev-4010',
      debitGlAccountId: null,
      creditGlAccountId: null,
    });

    const revToDebit = await putBankRule({ transactionDirection: 'debit' });
    expect(revToDebit.status).toBe(400);
    expect((await revToDebit.json()).error).toContain('normal balance of crédito');
    expect(mocks.ruleUpdate).not.toHaveBeenCalled();

    mocks.ruleFindFirst.mockResolvedValue({
      ...baseRule,
      transactionDirection: 'credit',
      glAccountId: 'liab-2010',
      debitGlAccountId: null,
      creditGlAccountId: null,
    });

    const liabToDebit = await putBankRule({ transactionDirection: 'debit' });
    expect(liabToDebit.status).toBe(200);
    expect(mocks.ruleUpdate).toHaveBeenCalledTimes(1);
  });

  it('revalidates when PUT changes ONLY legacy glAccountId (revenue 4010 on debit rejected; 4040 on debit allowed; 4040 on credit rejected)', async () => {
    mocks.ruleFindFirst.mockResolvedValue({
      ...baseRule,
      transactionDirection: 'debit',
      glAccountId: 'exp-6010',
      debitGlAccountId: null,
      creditGlAccountId: null,
    });

    const badLegacy = await putBankRule({ glAccountId: 'rev-4010' });
    expect(badLegacy.status).toBe(400);
    expect((await badLegacy.json()).error).toContain('normal balance of crédito');
    expect(mocks.ruleUpdate).not.toHaveBeenCalled();

    const contraDebitOk = await putBankRule({ glAccountId: 'disc-4040' });
    expect(contraDebitOk.status).toBe(200);
    expect(mocks.ruleUpdate).toHaveBeenCalledTimes(1);

    mocks.ruleUpdate.mockClear();
    mocks.ruleFindFirst.mockResolvedValue({
      ...baseRule,
      transactionDirection: 'credit',
      glAccountId: 'rev-4010',
      debitGlAccountId: null,
      creditGlAccountId: 'rev-4010',
    });

    const contraCreditBad = await putBankRule({ glAccountId: 'disc-4040' });
    expect(contraCreditBad.status).toBe(400);
    expect((await contraCreditBad.json()).error).toContain('normal balance of débito');
    expect(mocks.ruleUpdate).not.toHaveBeenCalled();
  });

  it('accepts valid PUT switching both direction and legacy glAccountId (credit/4010 -> debit/6010) and bifurcated narrowing (any -> debit)', async () => {
    mocks.ruleFindFirst.mockResolvedValue({
      ...baseRule,
      transactionDirection: 'credit',
      glAccountId: 'rev-4010',
      debitGlAccountId: null,
      creditGlAccountId: 'rev-4010',
    });

    const switchBoth = await putBankRule({ transactionDirection: 'debit', glAccountId: 'exp-6010' });
    expect(switchBoth.status).toBe(200);

    mocks.ruleFindFirst.mockResolvedValue({
      ...baseRule,
      transactionDirection: 'any',
      glAccountId: 'exp-6010',
      debitGlAccountId: 'exp-6010',
      creditGlAccountId: 'rev-4010',
    });

    const narrowBifurcated = await putBankRule({ transactionDirection: 'debit' });
    expect(narrowBifurcated.status).toBe(200);
  });
});
