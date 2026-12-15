import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { NextRequest } from 'next/server';
import { existsSync, readFileSync } from 'fs';

const mocks = vi.hoisted(() => ({
  parse: vi.fn(),
  audit: vi.fn(),
  role: vi.fn(),
  entitlement: vi.fn(),
  glFindFirst: vi.fn(),
  glFindMany: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    default: {
      ...actual,
      existsSync: vi.fn(actual.existsSync),
      readFileSync: vi.fn(actual.readFileSync),
    },
    existsSync: vi.fn(actual.existsSync),
    readFileSync: vi.fn(actual.readFileSync),
  };
});

vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/context-storage', () => ({
  requireCompanyContext: () => ({ companyId: 'co-1', userId: 'user-1' }),
}));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: mocks.role }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: mocks.entitlement }));
vi.mock('@/lib/services/conversational-service', () => ({ parseConversationalContext: mocks.parse }));
vi.mock('@/lib/services/audit-service', () => ({ safeAuditLog: mocks.audit }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: mocks.audit }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/db', () => ({
  db: {
    glAccount: {
      findFirst: mocks.glFindFirst,
      findMany: mocks.glFindMany,
    },
    bankRule: {
      findMany: vi.fn(async () => []),
    },
    $transaction: mocks.transaction,
  },
}));

import { GET as getDirectionProfiles } from '@/app/api/config/direction-profiles/route';
import { POST as parseRoute } from '@/app/api/learning/conversational-parse/route';
import { POST as createLearningRule } from '@/app/api/learning/rules/route';

interface AccountFixture {
  id: string;
  code: string;
  name: string;
  accountType: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  normalBalance: 'debit' | 'credit';
  parentId: string | null;
}

const ACCOUNTS: Record<string, AccountFixture> = {
  '1010': { id: 'acc-1010', code: '1010', name: 'Cash', accountType: 'asset', normalBalance: 'debit', parentId: null },
  '2010': { id: 'acc-2010', code: '2010', name: 'Accounts Payable', accountType: 'liability', normalBalance: 'credit', parentId: null },
  '3010': { id: 'acc-3010', code: '3010', name: 'Owner Capital', accountType: 'equity', normalBalance: 'credit', parentId: null },
  '4010': { id: 'acc-4010', code: '4010', name: 'Sales Revenue', accountType: 'revenue', normalBalance: 'credit', parentId: null },
  '4040': { id: 'acc-4040', code: '4040', name: 'Sales Discounts (Contra)', accountType: 'revenue', normalBalance: 'debit', parentId: null },
  '6010': { id: 'acc-6010', code: '6010', name: 'Operating Expense', accountType: 'expense', normalBalance: 'debit', parentId: null },
};

function makePostRequest(url: string, body: unknown): NextRequest {
  return new NextRequest(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-locale': 'en' },
    body: JSON.stringify(body),
  });
}

async function restoreRealFsMocks() {
  const actualFs = await vi.importActual<typeof import('fs')>('fs');
  (existsSync as Mock).mockImplementation(actualFs.existsSync);
  (readFileSync as Mock).mockImplementation(actualFs.readFileSync);
}

describe('Conversational parse & direction-profiles API consistency (Cases 1-10, 12)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await restoreRealFsMocks();

    mocks.role.mockResolvedValue(undefined);
    mocks.entitlement.mockResolvedValue(undefined);
    mocks.audit.mockResolvedValue(undefined);
    mocks.transaction.mockImplementation(async () => ({
      rule: { id: 'rule-1' },
      context: { id: 'ctx-1' },
    }));

    mocks.glFindFirst.mockImplementation(async (args?: { where?: { id?: string; code?: string } }) => {
      const code = args?.where?.code;
      const id = args?.where?.id;
      if (code && ACCOUNTS[code]) return ACCOUNTS[code];
      if (id) return Object.values(ACCOUNTS).find((a) => a.id === id) ?? null;
      return null;
    });
    mocks.glFindMany.mockResolvedValue([]);
  });

  function mockSuggestedCode(code: string) {
    const acc = ACCOUNTS[code];
    mocks.parse.mockResolvedValue({
      role: 'TEST_ROLE',
      glAccountCode: acc.code,
      glAccountId: null,
      suggestSubAccount: false,
      subAccountName: null,
      account: {
        code: acc.code,
        name: acc.name,
        accountType: acc.accountType,
        normalBalance: acc.normalBalance,
      },
      conditions: [{ field: 'description', operator: 'contains', value: 'ACME' }],
      confidence: 0.9,
      confidenceLabel: 'high',
      explanation: 'test suggestion',
      uncertaintyReasons: [],
    });
  }

  it('Case 1 & 2: revenue 4010 credit is allowed (200), revenue 4010 debit is rejected (400) without rule/knowledge writes', async () => {
    mockSuggestedCode('4010');

    const okRes = await parseRoute(
      makePostRequest('http://localhost/api/learning/conversational-parse', {
        pattern: 'ACME',
        userInput: 'customer payment',
        directionProfile: { creditPct: 1, debitPct: 0 },
      }),
      { params: Promise.resolve({}) } as never,
    );
    expect(okRes.status).toBe(200);
    expect(mocks.glFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          accountType: true,
          code: true,
          normalBalance: true,
        }),
      }),
    );

    const badRes = await parseRoute(
      makePostRequest('http://localhost/api/learning/conversational-parse', {
        pattern: 'ACME',
        userInput: 'customer payment',
        directionProfile: { creditPct: 0, debitPct: 1 },
      }),
      { params: Promise.resolve({}) } as never,
    );
    expect(badRes.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('Case 3 & 4: contra-revenue 4040 (normalBalance=debit) allows debit (200) and rejects credit (400)', async () => {
    mockSuggestedCode('4040');

    const okRes = await parseRoute(
      makePostRequest('http://localhost/api/learning/conversational-parse', {
        pattern: 'ACME',
        userInput: 'sales discount',
        directionProfile: { creditPct: 0, debitPct: 1 },
      }),
      { params: Promise.resolve({}) } as never,
    );
    expect(okRes.status).toBe(200);

    const badRes = await parseRoute(
      makePostRequest('http://localhost/api/learning/conversational-parse', {
        pattern: 'ACME',
        userInput: 'sales discount',
        directionProfile: { creditPct: 1, debitPct: 0 },
      }),
      { params: Promise.resolve({}) } as never,
    );
    expect(badRes.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('Case 5 & 6: expense 6010 allows debit (200) and rejects credit (400)', async () => {
    mockSuggestedCode('6010');

    const okRes = await parseRoute(
      makePostRequest('http://localhost/api/learning/conversational-parse', {
        pattern: 'ACME',
        userInput: 'office expense',
        directionProfile: { creditPct: 0, debitPct: 1 },
      }),
      { params: Promise.resolve({}) } as never,
    );
    expect(okRes.status).toBe(200);

    const badRes = await parseRoute(
      makePostRequest('http://localhost/api/learning/conversational-parse', {
        pattern: 'ACME',
        userInput: 'office expense',
        directionProfile: { creditPct: 1, debitPct: 0 },
      }),
      { params: Promise.resolve({}) } as never,
    );
    expect(badRes.status).toBe(400);
  });

  it('Case 7: asset 1010, liability 2010, and equity 3010 honor allowOpposite: true for both debit and credit', async () => {
    for (const code of ['1010', '2010', '3010']) {
      mockSuggestedCode(code);
      for (const directionProfile of [
        { creditPct: 0, debitPct: 1 },
        { creditPct: 1, debitPct: 0 },
      ]) {
        const res = await parseRoute(
          makePostRequest('http://localhost/api/learning/conversational-parse', {
            pattern: 'ACME',
            userInput: 'balanced movement',
            directionProfile,
          }),
          { params: Promise.resolve({}) } as never,
        );
        expect(res.status).toBe(200);
      }
    }
  });

  it('Case 8: GET /api/config/direction-profiles exposes canonical accountType keys with exact thresholds (0.85 vs 0.90) and preserves legacy keys', async () => {
    const res = await getDirectionProfiles();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);

    // Canonical accountType keys resolved from rules/direction-profiles.json
    expect(body.data.asset).toEqual({ normalBalance: 'debit', deviationThreshold: 0.85, allowOpposite: true });
    expect(body.data.liability).toEqual({ normalBalance: 'credit', deviationThreshold: 0.9, allowOpposite: true });
    expect(body.data.equity).toEqual({ normalBalance: 'credit', deviationThreshold: 0.9, allowOpposite: true });
    expect(body.data.revenue).toEqual({ normalBalance: 'credit', deviationThreshold: 0.9 });
    expect(body.data.expense).toEqual({ normalBalance: 'debit', deviationThreshold: 0.85 });

    // Legacy keys preserved for backwards compatibility
    expect(body.data['1']).toEqual({ normalBalance: 'debit', deviationThreshold: 0.85, allowOpposite: true });
    expect(body.data['4']).toEqual({ normalBalance: 'credit', deviationThreshold: 0.9 });
    expect(body.data['6']).toEqual({ normalBalance: 'debit', deviationThreshold: 0.85 });
  });

  it('Case 9: existing but invalid direction profile fails closed (500) on both GET /api/config/direction-profiles and conversational-parse', async () => {
    (existsSync as Mock).mockReturnValue(true);
    (readFileSync as Mock).mockReturnValue(
      JSON.stringify({
        '1': { normalBalance: 'debit', deviationThreshold: 0.85, allowOpposite: true },
        '2': { normalBalance: 'credit', deviationThreshold: 0.9, allowOpposite: true },
        '3': { normalBalance: 'credit', deviationThreshold: 0.9, allowOpposite: true },
        '4': { normalBalance: 'invalid', deviationThreshold: 0.9 },
        '5': { normalBalance: 'debit', deviationThreshold: 0.85 },
      }),
    );

    const cfgRes = await getDirectionProfiles();
    expect(cfgRes.status).toBe(500);

    mockSuggestedCode('4010');
    const parseRes = await parseRoute(
      makePostRequest('http://localhost/api/learning/conversational-parse', {
        pattern: 'ACME',
        userInput: 'sales',
        directionProfile: { creditPct: 1, debitPct: 0 },
      }),
      { params: Promise.resolve({}) } as never,
    );
    expect(parseRes.status).toBe(500);
  });

  it('Case 10: malformed JSON in rules/direction-profiles.json fails closed (500) without silent fallback', async () => {
    (existsSync as Mock).mockReturnValue(true);
    (readFileSync as Mock).mockReturnValue('{ invalid json');

    const cfgRes = await getDirectionProfiles();
    expect(cfgRes.status).toBe(500);

    mockSuggestedCode('6010');
    const parseRes = await parseRoute(
      makePostRequest('http://localhost/api/learning/conversational-parse', {
        pattern: 'ACME',
        userInput: 'expense',
        directionProfile: { creditPct: 0, debitPct: 1 },
      }),
      { params: Promise.resolve({}) } as never,
    );
    expect(parseRes.status).toBe(500);
  });

  it('Case 12: POST /api/learning/rules keeps independent backend validation even when client sends mismatched lockedDirection', async () => {
    const reqInvalidRevenue = makePostRequest('http://localhost/api/learning/rules', {
      companyId: 'co-1',
      pattern: 'ACME',
      lockedDirection: 'debit',
      glAccountCode: '4010',
      role: 'CLIENTE',
    });
    const res1 = await createLearningRule(reqInvalidRevenue, { params: Promise.resolve({}) } as never);
    expect(res1.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();

    const reqInvalidContra = makePostRequest('http://localhost/api/learning/rules', {
      companyId: 'co-1',
      pattern: 'ACME',
      lockedDirection: 'credit',
      glAccountCode: '4040',
      role: 'CLIENTE',
    });
    const res2 = await createLearningRule(reqInvalidContra, { params: Promise.resolve({}) } as never);
    expect(res2.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
