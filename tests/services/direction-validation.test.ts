import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';
import { NextRequest } from 'next/server';

const routeMocks = vi.hoisted(() => ({
  context: vi.fn(),
  role: vi.fn(),
  entitlement: vi.fn(),
  audit: vi.fn(),
  glFindFirst: vi.fn(),
  glFindMany: vi.fn(),
  ruleFindMany: vi.fn(),
  ruleFindFirst: vi.fn(),
  ruleCreate: vi.fn(),
  ruleUpdate: vi.fn(),
  bankFindFirst: vi.fn(),
  // The POST and PUT responses report the rule's real auto-match count (S2), so
  // they make the same three reads the draft preview makes.
  bankStatementFindMany: vi.fn(),
  bankTransactionFindMany: vi.fn(),
  pendingApprovalFindMany: vi.fn(),
  queryRaw: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    glAccount: {
      findFirst: routeMocks.glFindFirst,
      findMany: routeMocks.glFindMany,
    },
    bankAccount: {
      findFirst: routeMocks.bankFindFirst,
    },
    bankStatement: {
      findMany: routeMocks.bankStatementFindMany,
    },
    bankTransaction: {
      findMany: routeMocks.bankTransactionFindMany,
    },
    pendingApproval: {
      findMany: routeMocks.pendingApprovalFindMany,
    },
    bankRule: {
      findMany: routeMocks.ruleFindMany,
      findFirst: routeMocks.ruleFindFirst,
      create: routeMocks.ruleCreate,
      update: routeMocks.ruleUpdate,
    },
    $queryRaw: routeMocks.queryRaw,
    $transaction: routeMocks.transaction,
  },
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync),
    existsSync: vi.fn(actual.existsSync),
  };
});

vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: routeMocks.context }));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: routeMocks.role }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: routeMocks.entitlement }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: routeMocks.audit }));
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/services/rule-matching-engine', () => ({
  transactionMatchesRule: vi.fn(),
  loadEntityFirstContext: vi.fn(),
}));
vi.mock('@/lib/services/single-rule-apply.service', () => ({
  executeSingleRuleClassificationApply: vi.fn(),
  excludePendingHumanDecisions: vi.fn(),
}));
vi.mock('@/lib/fiscal-period-guard', () => ({ assertActiveFiscalPeriod: vi.fn() }));

import * as fs from 'fs';
import { db } from '@/lib/db';
import { validateDirectionProfile } from '@/lib/services/direction-validation';
import { POST as createBankRule } from '@/app/api/bank-rules/route';
import { PUT as updateBankRule } from '@/app/api/bank-rules/[id]/route';

const mockFindFirst = db.glAccount.findFirst as unknown as Mock;
const mockExistsSync = fs.existsSync as unknown as Mock;
const mockReadFileSync = fs.readFileSync as unknown as Mock;

function account(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'acct-1',
    name: 'Caja',
    code: '1010',
    companyId: 'c1',
    accountType: 'asset',
    normalBalance: 'debit',
    isActive: true,
    ...overrides,
  };
}

describe('validateDirectionProfile (strict contract + Option A)', () => {
  beforeEach(async () => {
    const actualFs = await vi.importActual<typeof import('fs')>('fs');
    vi.resetAllMocks();
    mockExistsSync.mockImplementation(actualFs.existsSync);
    mockReadFileSync.mockImplementation(actualFs.readFileSync);
  });

  // ── 1. Contra-accounts & Revenue (4040 Sales Discounts vs 4010 Sales Revenue) ──

  it('4040 Sales Discounts (revenue, normalBalance=debit): accepts debit outflow (Dr 4040) and rejects credit inflow (Cr 4040)', async () => {
    const salesDiscounts = account({
      code: '4040',
      name: 'Sales Discounts',
      accountType: 'revenue',
      normalBalance: 'debit',
    });
    mockFindFirst.mockResolvedValue(salesDiscounts);

    await expect(validateDirectionProfile('c1', 'acct-1', null)).resolves.toBe(true);
    await expect(validateDirectionProfile('c1', null, 'acct-1')).rejects.toThrow(
      'normal balance of débito but is being used for crédito transactions',
    );
  });

  it('4010 Sales Revenue (revenue, normalBalance=credit): accepts credit inflow (Cr 4010) and rejects debit outflow (Dr 4010)', async () => {
    const salesRevenue = account({
      code: '4010',
      name: 'Sales Revenue',
      accountType: 'revenue',
      normalBalance: 'credit',
    });
    mockFindFirst.mockResolvedValue(salesRevenue);

    await expect(validateDirectionProfile('c1', null, 'acct-1')).resolves.toBe(true);
    await expect(validateDirectionProfile('c1', 'acct-1', null)).rejects.toThrow(
      'normal balance of crédito but is being used for débito transactions',
    );
  });

  // ── 2. All account classes (asset, liability, equity, revenue, expense) ──

  it.each([
    ['asset 1010 (debit-normal) on debit', { code: '1010', name: 'Cash', accountType: 'asset', normalBalance: 'debit' }, 'acct-1', null],
    ['asset 1010 (debit-normal) on credit (allowOpposite=true)', { code: '1010', name: 'Cash', accountType: 'asset', normalBalance: 'debit' }, null, 'acct-1'],
    ['asset contra 1130 (credit-normal) on debit (allowOpposite=true)', { code: '1130', name: 'Accumulated Depreciation', accountType: 'asset', normalBalance: 'credit' }, 'acct-1', null],
    ['asset contra 1130 (credit-normal) on credit', { code: '1130', name: 'Accumulated Depreciation', accountType: 'asset', normalBalance: 'credit' }, null, 'acct-1'],
    ['liability 2010 (credit-normal) on credit', { code: '2010', name: 'Accounts Payable', accountType: 'liability', normalBalance: 'credit' }, null, 'acct-1'],
    ['liability 2010 (credit-normal) on debit (allowOpposite=true)', { code: '2010', name: 'Accounts Payable', accountType: 'liability', normalBalance: 'credit' }, 'acct-1', null],
    ['equity 3010 (credit-normal) on credit', { code: '3010', name: "Owner's Equity", accountType: 'equity', normalBalance: 'credit' }, null, 'acct-1'],
    ['equity 3010 (credit-normal) on debit (allowOpposite=true)', { code: '3010', name: "Owner's Equity", accountType: 'equity', normalBalance: 'credit' }, 'acct-1', null],
    ['equity contra 3040 (debit-normal) on debit', { code: '3040', name: "Owner's Draw", accountType: 'equity', normalBalance: 'debit' }, 'acct-1', null],
    ['equity contra 3040 (debit-normal) on credit (allowOpposite=true)', { code: '3040', name: "Owner's Draw", accountType: 'equity', normalBalance: 'debit' }, null, 'acct-1'],
    ['expense 5010 COGS (debit-normal) on debit', { code: '5010', name: 'Purchases', accountType: 'expense', normalBalance: 'debit' }, 'acct-1', null],
    ['expense 6010 operating (debit-normal) on debit', { code: '6010', name: 'Rent Expense', accountType: 'expense', normalBalance: 'debit' }, 'acct-1', null],
    ['expense 7010 other (debit-normal) on debit', { code: '7010', name: 'Interest Expense', accountType: 'expense', normalBalance: 'debit' }, 'acct-1', null],
    ['expense 8010 tax (debit-normal) on debit', { code: '8010', name: 'Federal Income Tax', accountType: 'expense', normalBalance: 'debit' }, 'acct-1', null],
    ['expense custom code EXP-01 (debit-normal) on debit', { code: 'EXP-01', name: 'Custom Expense', accountType: 'expense', normalBalance: 'debit' }, 'acct-1', null],
  ])('accepts %s using real rules/direction-profiles.json', async (_label, overrides, debitId, creditId) => {
    mockFindFirst.mockResolvedValue(account(overrides));
    await expect(validateDirectionProfile('c1', debitId, creditId)).resolves.toBe(true);
  });

  it.each([
    ['expense 5010 COGS on credit', { code: '5010', name: 'Purchases', accountType: 'expense', normalBalance: 'debit' }, null, 'acct-1', 'normal balance of débito but is being used for crédito transactions'],
    ['expense 6010 operating on credit', { code: '6010', name: 'Rent Expense', accountType: 'expense', normalBalance: 'debit' }, null, 'acct-1', 'normal balance of débito but is being used for crédito transactions'],
    ['expense 7010 other on credit', { code: '7010', name: 'Interest Expense', accountType: 'expense', normalBalance: 'debit' }, null, 'acct-1', 'normal balance of débito but is being used for crédito transactions'],
    ['expense 8010 tax on credit', { code: '8010', name: 'Federal Income Tax', accountType: 'expense', normalBalance: 'debit' }, null, 'acct-1', 'normal balance of débito but is being used for crédito transactions'],
    ['expense custom code EXP-01 on credit', { code: 'EXP-01', name: 'Custom Expense', accountType: 'expense', normalBalance: 'debit' }, null, 'acct-1', 'normal balance of débito but is being used for crédito transactions'],
    ['revenue with misleading 5xxx code on debit (accountType resolves profile "4")', { code: '5999', name: 'Special Revenue', accountType: 'revenue', normalBalance: 'credit' }, 'acct-1', null, 'normal balance of crédito but is being used for débito transactions'],
  ])('rejects %s using real rules/direction-profiles.json', async (_label, overrides, debitId, creditId, expectedError) => {
    mockFindFirst.mockResolvedValue(account(overrides));
    await expect(validateDirectionProfile('c1', debitId, creditId)).rejects.toThrow(expectedError);
  });

  // ── 3. Bank direction vs accounting nature (double-entry alignment) ──

  it('keeps bank outflow/inflow distinct from GL normalBalance per JournalEntryService double-entry contract', async () => {
    // Bank outflow (amount < 0, debitGlAccountId) posts: Cr Bank GL / Dr Counterparty GL
    // Bank inflow  (amount > 0, creditGlAccountId) posts: Dr Bank GL / Cr Counterparty GL
    const apLiability = account({ id: 'ap', code: '2010', name: 'Accounts Payable', accountType: 'liability', normalBalance: 'credit' });
    const arAsset = account({ id: 'ar', code: '1020', name: 'Accounts Receivable', accountType: 'asset', normalBalance: 'debit' });
    const rentExpense = account({ id: 'rent', code: '6010', name: 'Rent Expense', accountType: 'expense', normalBalance: 'debit' });
    const salesRevenue = account({ id: 'rev', code: '4010', name: 'Sales Revenue', accountType: 'revenue', normalBalance: 'credit' });
    const salesDiscounts = account({ id: 'disc', code: '4040', name: 'Sales Discounts', accountType: 'revenue', normalBalance: 'debit' });

    const byId: Record<string, Record<string, unknown>> = {
      ap: apLiability,
      ar: arAsset,
      rent: rentExpense,
      rev: salesRevenue,
      disc: salesDiscounts,
    };
    mockFindFirst.mockImplementation(async ({ where }: { where: { id: string } }) => byId[where.id] ?? null);

    // Paying down A/P (outflow -> Dr 2010 Liability, opposite allowed by liability profile)
    await expect(validateDirectionProfile('c1', 'ap', null)).resolves.toBe(true);
    // Collecting A/R (inflow -> Cr 1020 Asset, opposite allowed by asset profile)
    await expect(validateDirectionProfile('c1', null, 'ar')).resolves.toBe(true);
    // Outflow to expense + inflow to revenue (both match accounting normalBalance)
    await expect(validateDirectionProfile('c1', 'rent', 'rev')).resolves.toBe(true);
    // Outflow to contra-revenue 4040 (Dr 4040 matches debit normalBalance) + inflow to 4010 (Cr 4010 matches credit normalBalance)
    await expect(validateDirectionProfile('c1', 'disc', 'rev')).resolves.toBe(true);
    // Inflow to contra-revenue 4040 (Cr 4040 opposes debit normalBalance, revenue does NOT allowOpposite) -> rejected
    await expect(validateDirectionProfile('c1', null, 'disc')).rejects.toThrow(
      'normal balance of débito but is being used for crédito transactions',
    );
    // Outflow to 4010 Sales Revenue (Dr 4010 opposes credit normalBalance, revenue does NOT allowOpposite) -> rejected
    await expect(validateDirectionProfile('c1', 'rev', null)).rejects.toThrow(
      'normal balance of crédito but is being used for débito transactions',
    );
  });

  // ── 4. Strict profile schema validation & NO silent fallback ──

  it.each([
    ['invalid normalBalance', { '4': { normalBalance: 'sideways', deviationThreshold: 0.9 } }],
    ['missing normalBalance', { '4': { deviationThreshold: 0.9 } }],
    ['invalid allowOpposite string "true"', { '4': { normalBalance: 'credit', deviationThreshold: 0.9, allowOpposite: 'true' } }],
    ['invalid allowOpposite string "false"', { '4': { normalBalance: 'credit', deviationThreshold: 0.9, allowOpposite: 'false' } }],
    ['invalid allowOpposite number 1', { '4': { normalBalance: 'credit', deviationThreshold: 0.9, allowOpposite: 1 } }],
    ['invalid allowOpposite null', { '4': { normalBalance: 'credit', deviationThreshold: 0.9, allowOpposite: null } }],
    ['missing deviationThreshold', { '4': { normalBalance: 'credit' } }],
    ['deviationThreshold <= 0', { '4': { normalBalance: 'credit', deviationThreshold: 0 } }],
    ['deviationThreshold < 0', { '4': { normalBalance: 'credit', deviationThreshold: -0.5 } }],
    ['deviationThreshold > 1', { '4': { normalBalance: 'credit', deviationThreshold: 1.1 } }],
    ['deviationThreshold non-number', { '4': { normalBalance: 'credit', deviationThreshold: '0.9' } }],
    ['profile entry is null', { '4': null }],
    ['profile entry is array', { '4': [] }],
  ])('rejects invalid profile entry (%s) without accepting silently', async (_label, profilesJson) => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(JSON.stringify(profilesJson));
    mockFindFirst.mockResolvedValue(account({ code: '4010', name: 'Sales Revenue', accountType: 'revenue', normalBalance: 'credit' }));

    await expect(validateDirectionProfile('c1', null, 'acct-1')).rejects.toThrow(/direction profile/i);
  });

  it('rejects when canonical key exists with invalid profile EVEN IF valid legacy key exists (no silent fallback)', async () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        revenue: { normalBalance: 'invalid', deviationThreshold: 0.9 },
        '4': { normalBalance: 'credit', deviationThreshold: 0.9 },
      }),
    );
    mockFindFirst.mockResolvedValue(account({ code: '4010', name: 'Sales Revenue', accountType: 'revenue', normalBalance: 'credit' }));

    await expect(validateDirectionProfile('c1', null, 'acct-1')).rejects.toThrow(/direction profile/i);
  });

  it('rejects when preferred legacy key ("6" for 6010) exists with invalid profile EVEN IF alternate legacy key ("5") is valid', async () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        '6': { normalBalance: 'debit', deviationThreshold: 2.5 },
        '5': { normalBalance: 'debit', deviationThreshold: 0.85 },
      }),
    );
    mockFindFirst.mockResolvedValue(account({ code: '6010', name: 'Rent Expense', accountType: 'expense', normalBalance: 'debit' }));

    await expect(validateDirectionProfile('c1', 'acct-1', null)).rejects.toThrow(/direction profile/i);
  });

  it('accepts valid canonical accountType keys when present in rules/direction-profiles.json', async () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        revenue: { normalBalance: 'credit', deviationThreshold: 0.9, allowOpposite: false },
      }),
    );
    mockFindFirst.mockResolvedValue(account({ code: '4010', name: 'Sales Revenue', accountType: 'revenue', normalBalance: 'credit' }));

    await expect(validateDirectionProfile('c1', null, 'acct-1')).resolves.toBe(true);
    await expect(validateDirectionProfile('c1', 'acct-1', null)).rejects.toThrow(
      'normal balance of crédito but is being used for débito transactions',
    );
  });

  // ── 5. Malformed / unreadable existing JSON fails closed; absent file preserves defaultProfiles ──

  it('fails closed when rules/direction-profiles.json exists with malformed JSON (no silent fallback to defaults)', async () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('{ invalid json');
    mockFindFirst.mockResolvedValue(account({ code: '1010', name: 'Cash', accountType: 'asset', normalBalance: 'debit' }));

    await expect(validateDirectionProfile('c1', 'acct-1', null)).rejects.toThrow(/direction profiles/i);
  });

  it('fails closed when rules/direction-profiles.json exists as non-object JSON (array or null)', async () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('[]');
    mockFindFirst.mockResolvedValue(account({ code: '1010', name: 'Cash', accountType: 'asset', normalBalance: 'debit' }));
    await expect(validateDirectionProfile('c1', 'acct-1', null)).rejects.toThrow(/direction profiles/i);

    mockReadFileSync.mockReturnValue('null');
    await expect(validateDirectionProfile('c1', 'acct-1', null)).rejects.toThrow(/direction profiles/i);
  });

  it('fails closed when reading existing rules/direction-profiles.json throws a filesystem error', async () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation(() => {
      throw new Error('EACCES: permission denied');
    });
    mockFindFirst.mockResolvedValue(account({ code: '1010', name: 'Cash', accountType: 'asset', normalBalance: 'debit' }));

    await expect(validateDirectionProfile('c1', 'acct-1', null)).rejects.toThrow(/direction profiles/i);
  });

  it('preserves defaultProfiles fallback when rules/direction-profiles.json does not exist on disk', async () => {
    mockExistsSync.mockReturnValue(false);
    mockFindFirst
      .mockResolvedValueOnce(account({ code: '4040', name: 'Sales Discounts', accountType: 'revenue', normalBalance: 'debit' }))
      .mockResolvedValueOnce(account({ code: '4010', name: 'Sales Revenue', accountType: 'revenue', normalBalance: 'credit' }))
      .mockResolvedValueOnce(account({ code: '9000', name: 'Unknown', accountType: 'other', normalBalance: 'debit' }));

    await expect(validateDirectionProfile('c1', 'acct-1', null)).resolves.toBe(true);
    await expect(validateDirectionProfile('c1', 'acct-1', null)).rejects.toThrow(
      'normal balance of crédito but is being used for débito transactions',
    );
    await expect(validateDirectionProfile('c1', 'acct-1', null)).rejects.toThrow(/direction profile/i);
  });

  // ── 6. Account integrity guards ──

  it('rejects unknown accountType even when code prefix is 1..6', async () => {
    mockFindFirst.mockResolvedValue(account({ code: '1010', name: 'Corrupt', accountType: 'other', normalBalance: 'debit' }));
    await expect(validateDirectionProfile('c1', 'acct-1', null)).rejects.toThrow(/direction profile/i);
  });

  it('rejects prototype key accountType such as constructor', async () => {
    mockFindFirst.mockResolvedValue(account({ code: '1010', name: 'Proto', accountType: 'constructor', normalBalance: 'debit' }));
    await expect(validateDirectionProfile('c1', 'acct-1', null)).rejects.toThrow(/direction profile/i);
  });

  it('rejects account with missing or invalid normalBalance', async () => {
    mockFindFirst.mockResolvedValueOnce(account({ code: '4010', accountType: 'revenue', normalBalance: null }));
    await expect(validateDirectionProfile('c1', null, 'acct-1')).rejects.toThrow(/normalBalance/i);

    mockFindFirst.mockResolvedValueOnce(account({ code: '4010', accountType: 'revenue', normalBalance: 'unknown' }));
    await expect(validateDirectionProfile('c1', null, 'acct-1')).rejects.toThrow(/normalBalance/i);
  });

  it('throws when account does not belong to company', async () => {
    mockFindFirst.mockResolvedValue(null);
    await expect(validateDirectionProfile('c1', 'acct-1', null)).rejects.toThrow(
      'GL account not found or does not belong to this company',
    );
  });

  it('throws when account has no accountType', async () => {
    mockFindFirst.mockResolvedValue(account({ accountType: null }));
    await expect(validateDirectionProfile('c1', 'acct-1', null)).rejects.toThrow(
      'has no accountType defined',
    );
  });

  it('no-ops when both account ids are null without touching config or DB', async () => {
    await expect(validateDirectionProfile('c1', null, null)).resolves.toBe(true);
    expect(mockFindFirst).not.toHaveBeenCalled();
  });
});

// ── 7. Consumer consistency: POST /api/bank-rules & PUT /api/bank-rules/[id] ──

describe('validateDirectionProfile consumer consistency (POST & PUT /api/bank-rules)', () => {
  const existingRule = {
    id: 'rule-1',
    companyId: 'c1',
    name: 'Existing Rule',
    conditionType: 'contains',
    conditionValue: 'ACME',
    conditions: [{ field: 'description', operator: 'contains', value: 'ACME' }],
    transactionDirection: 'debit',
    glAccountId: 'exp-1',
    debitGlAccountId: 'exp-1',
    creditGlAccountId: null,
    priority: 10,
    isActive: true,
    isManuallyEdited: false,
    intent: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    _count: { transactions: 0 },
  };

  beforeEach(async () => {
    const actualFs = await vi.importActual<typeof import('fs')>('fs');
    vi.resetAllMocks();
    mockExistsSync.mockImplementation(actualFs.existsSync);
    mockReadFileSync.mockImplementation(actualFs.readFileSync);

    routeMocks.context.mockReturnValue({ companyId: 'c1', userId: 'u1' });
    routeMocks.role.mockResolvedValue(undefined);
    routeMocks.entitlement.mockResolvedValue(undefined);
    routeMocks.audit.mockResolvedValue(undefined);
    routeMocks.ruleFindMany.mockResolvedValue([]);
    routeMocks.ruleFindFirst.mockResolvedValue(existingRule);
    // No candidate movements in these fixtures: no movement answers to the rule
    // under test, so its auto-match count is 0.
    routeMocks.bankStatementFindMany.mockResolvedValue([]);
    routeMocks.bankTransactionFindMany.mockResolvedValue([]);
    routeMocks.pendingApprovalFindMany.mockResolvedValue([]);
    routeMocks.ruleCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      ...existingRule,
      ...data,
      id: 'created-rule-1',
      _count: { transactions: 0 },
    }));
    routeMocks.ruleUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      ...existingRule,
      ...data,
      _count: { transactions: 0 },
    }));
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

  it('POST and PUT accept 4040 Sales Discounts on debit and reject it on credit with 400 + zero writes', async () => {
    const salesDiscounts = account({
      id: 'disc-4040',
      code: '4040',
      name: 'Sales Discounts',
      accountType: 'revenue',
      normalBalance: 'debit',
    });
    routeMocks.glFindMany.mockResolvedValue([{ id: 'disc-4040' }]);
    routeMocks.glFindFirst.mockResolvedValue(salesDiscounts);

    const postOk = await postRule({
      name: 'Sales Discount Outflow',
      conditions: [{ field: 'description', operator: 'contains', value: 'DISCOUNT' }],
      transactionDirection: 'debit',
      debitGlAccountId: 'disc-4040',
    });
    expect(postOk.status).toBe(201);
    expect(routeMocks.ruleCreate).toHaveBeenCalledTimes(1);

    const putOk = await putRule({ debitGlAccountId: 'disc-4040', creditGlAccountId: null });
    expect(putOk.status).toBe(200);
    expect(routeMocks.ruleUpdate).toHaveBeenCalledTimes(1);

    routeMocks.ruleCreate.mockClear();
    routeMocks.ruleUpdate.mockClear();

    const postBad = await postRule({
      name: 'Sales Discount Inflow Invalid',
      conditions: [{ field: 'description', operator: 'contains', value: 'DISCOUNT' }],
      transactionDirection: 'credit',
      creditGlAccountId: 'disc-4040',
    });
    expect(postBad.status).toBe(400);
    expect((await postBad.json()).error).toContain('normal balance of débito');
    expect(routeMocks.ruleCreate).not.toHaveBeenCalled();

    const putBad = await putRule({
      transactionDirection: 'credit',
      debitGlAccountId: null,
      creditGlAccountId: 'disc-4040',
    });
    expect(putBad.status).toBe(400);
    expect((await putBad.json()).error).toContain('normal balance of débito');
    expect(routeMocks.ruleUpdate).not.toHaveBeenCalled();
  });

  it('POST and PUT reject 4010 Sales Revenue on debit and 6010 Expense on credit with 400 + zero writes', async () => {
    const revAccount = account({ id: 'rev-4010', code: '4010', name: 'Sales Revenue', accountType: 'revenue', normalBalance: 'credit' });
    const expAccount = account({ id: 'exp-6010', code: '6010', name: 'Rent Expense', accountType: 'expense', normalBalance: 'debit' });
    routeMocks.glFindMany.mockResolvedValue([{ id: 'rev-4010' }, { id: 'exp-6010' }]);
    routeMocks.glFindFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'rev-4010' ? revAccount : where.id === 'exp-6010' ? expAccount : null,
    );

    const postRevBad = await postRule({
      name: 'Invalid Revenue Debit',
      conditions: [{ field: 'description', operator: 'contains', value: 'CLIENT' }],
      transactionDirection: 'debit',
      debitGlAccountId: 'rev-4010',
    });
    expect(postRevBad.status).toBe(400);
    expect((await postRevBad.json()).error).toContain('normal balance of crédito');

    const putRevBad = await putRule({ debitGlAccountId: 'rev-4010' });
    expect(putRevBad.status).toBe(400);
    expect((await putRevBad.json()).error).toContain('normal balance of crédito');

    const postExpBad = await postRule({
      name: 'Invalid Expense Credit',
      conditions: [{ field: 'description', operator: 'contains', value: 'VENDOR' }],
      transactionDirection: 'credit',
      creditGlAccountId: 'exp-6010',
    });
    expect(postExpBad.status).toBe(400);
    expect((await postExpBad.json()).error).toContain('normal balance of débito');

    const putExpBad = await putRule({
      transactionDirection: 'credit',
      debitGlAccountId: null,
      creditGlAccountId: 'exp-6010',
    });
    expect(putExpBad.status).toBe(400);
    expect((await putExpBad.json()).error).toContain('normal balance of débito');

    expect(routeMocks.ruleCreate).not.toHaveBeenCalled();
    expect(routeMocks.ruleUpdate).not.toHaveBeenCalled();
  });

  it('POST and PUT both fail closed with 400 and zero writes when rules/direction-profiles.json is malformed', async () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('{ broken json');
    const expAccount = account({ id: 'exp-6010', code: '6010', name: 'Rent Expense', accountType: 'expense', normalBalance: 'debit' });
    routeMocks.glFindMany.mockResolvedValue([{ id: 'exp-6010' }]);
    routeMocks.glFindFirst.mockResolvedValue(expAccount);

    const postRes = await postRule({
      name: 'Blocked By Broken Config',
      conditions: [{ field: 'description', operator: 'contains', value: 'RENT' }],
      transactionDirection: 'debit',
      debitGlAccountId: 'exp-6010',
    });
    expect(postRes.status).toBe(400);
    expect((await postRes.json()).error).toMatch(/direction profiles/i);

    const putRes = await putRule({ debitGlAccountId: 'exp-6010' });
    expect(putRes.status).toBe(400);
    expect((await putRes.json()).error).toMatch(/direction profiles/i);

    expect(routeMocks.ruleCreate).not.toHaveBeenCalled();
    expect(routeMocks.ruleUpdate).not.toHaveBeenCalled();
  });
});
