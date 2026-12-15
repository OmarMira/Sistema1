import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// S2 — the "Auto-coincidencias" column must report the real number of
// movements matching a rule, through the same notion the draft preview uses.
const reads = vi.hoisted(() => ({
  rules: vi.fn(),
  ruleCount: vi.fn(),
  ruleFindFirst: vi.fn(),
  ruleCreate: vi.fn(),
  ruleUpdate: vi.fn(),
  statements: vi.fn(),
  movements: vi.fn(),
  pendingApprovals: vi.fn(),
  glAccounts: vi.fn(),
  glAccount: vi.fn(),
}));

vi.mock('@/lib/sessions', () => ({
  getSessionUserId: vi.fn().mockResolvedValue('user-id-123'),
}));

// The audit chain is another collaborator; the number under test is the count.
vi.mock('@/lib/audit', () => ({
  createAuditLogWithRetry: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/db', () => ({
  db: {
    companyModuleEntitlement: { findFirst: async () => ({ enabled: true }) },
    user: { findUnique: vi.fn().mockResolvedValue({ id: 'user-id-123', platformRole: 'user' }) },
    companyMember: {
      findUnique: vi.fn().mockResolvedValue({ id: 'member-123', userId: 'user-id-123', companyId: 'c1', role: 'company_admin' }),
    },
    company: { findUnique: vi.fn().mockResolvedValue({ id: 'c1', isActive: true }) },
    bankRule: {
      findMany: reads.rules,
      count: reads.ruleCount,
      findFirst: reads.ruleFindFirst,
      create: reads.ruleCreate,
      update: reads.ruleUpdate,
    },
    bankStatement: { findMany: reads.statements },
    bankTransaction: { findMany: reads.movements },
    pendingApproval: { findMany: reads.pendingApprovals },
    glAccount: { findMany: reads.glAccounts, findFirst: reads.glAccount },
  },
}));

import { GET as bankRulesGET, POST as bankRulesPOST } from '@/app/api/bank-rules/route';
import { GET as bankRuleGET, PUT as bankRulePUT } from '@/app/api/bank-rules/[id]/route';
import { countRuleAutoMatches, previewRuleDraft } from '@/lib/services/rule-draft-preview';

const STATEMENTS = [{ id: 's1', bankAccountId: 'ba1' }];

const MOVEMENTS = [
  {
    id: 'm1',
    statementId: 's1',
    description: 'Zelle payment to laura quijano',
    amount: -50,
    date: new Date('2026-01-02T00:00:00.000Z'),
  },
  {
    id: 'm2',
    statementId: 's1',
    description: 'ZELLE PAYMENT TO LAURA QUIJANO',
    amount: -80,
    date: new Date('2026-01-03T00:00:00.000Z'),
  },
  {
    id: 'm3',
    statementId: 's1',
    description: 'Zelle payment to someone else',
    amount: -10,
    date: new Date('2026-01-04T00:00:00.000Z'),
  },
];

/** The rule from the report: "Contiene 'laura quijano' (Débito)", Inactivo. */
function lauraRule(overrides: Record<string, unknown> = {}) {
  return {
    id: 'rule-laura',
    companyId: 'c1',
    name: "3010 / Owner's Equity - Laura Quijano",
    conditionType: 'contains',
    conditionValue: 'laura quijano',
    conditions: [{ field: 'description', operator: 'contains', value: 'laura quijano' }],
    transactionDirection: 'debit',
    glAccountId: 'gl-3010-03',
    priority: 10,
    isActive: false,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    _count: { transactions: 0 },
    ...overrides,
  };
}

const listRules = async (query = '') => {
  const response = await bankRulesGET(
    new NextRequest(`http://localhost:3000/api/bank-rules?companyId=c1${query}`),
    { params: Promise.resolve({}) },
  );
  return { response, body: await response.json() };
};

const detailRule = async (id = 'rule-laura') => {
  const response = await bankRuleGET(
    new NextRequest(`http://localhost:3000/api/bank-rules/${id}?companyId=c1`),
    { params: Promise.resolve({ id }) },
  );
  return { response, body: await response.json() };
};

const updateRule = async (body: unknown, id = 'rule-laura') => {
  const response = await bankRulePUT(
    new NextRequest(`http://localhost:3000/api/bank-rules/${id}?companyId=c1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
  return { response, body: await response.json() };
};

const createRule = async (body: unknown) => {
  const response = await bankRulesPOST(
    new NextRequest('http://localhost:3000/api/bank-rules?companyId=c1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );
  return { response, body: await response.json() };
};

beforeEach(() => {
  reads.rules.mockReset();
  reads.ruleCount.mockReset().mockResolvedValue(1);
  reads.ruleFindFirst.mockReset();
  reads.ruleCreate.mockReset();
  reads.ruleUpdate.mockReset();
  reads.statements.mockReset().mockResolvedValue(STATEMENTS);
  reads.movements.mockReset().mockResolvedValue(MOVEMENTS);
  reads.pendingApprovals.mockReset().mockResolvedValue([]);
  reads.glAccounts
    .mockReset()
    .mockImplementation(async ({ where }: { where?: { id?: { in?: string[] } } }) =>
      (where?.id?.in ?? []).map((id) => ({ id })),
    );
  reads.glAccount
    .mockReset()
    .mockImplementation(async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      code: '6010',
      name: 'Expense',
      accountType: 'expense',
      normalBalance: 'debit',
    }));
});

describe('GET /api/bank-rules — Auto-coincidencias count (S2)', () => {
  it('reports the movements the pattern occurs in, never the 0 rows already applied to the rule', async () => {
    reads.rules.mockResolvedValue([lauraRule()]);

    const { response, body } = await listRules();

    expect(response.status).toBe(200);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]._matchCount).toBe(2);
  });

  it('counts only the direction the rule asks for and answers 0 when the pattern does not occur', async () => {
    reads.rules.mockResolvedValue([
      lauraRule({ id: 'rule-credit', transactionDirection: 'credit' }),
      lauraRule({
        id: 'rule-absent',
        name: 'Absent pattern',
        conditionValue: 'never appears',
        conditions: [{ field: 'description', operator: 'contains', value: 'never appears' }],
      }),
    ]);

    const { body } = await listRules();

    const byId = new Map(body.data.map((r: { id: string; _matchCount: number }) => [r.id, r._matchCount]));
    expect(byId.get('rule-credit')).toBe(0);
    expect(byId.get('rule-absent')).toBe(0);
  });

  it('reports the same count for the paginated list branch', async () => {
    reads.rules.mockResolvedValue([lauraRule()]);

    const { body } = await listRules('&page=1&limit=50');

    expect(body.data[0]._matchCount).toBe(2);
    expect(body.pagination).toEqual({ page: 1, limit: 50, total: 1, totalPages: 1 });
  });

  it('counts over the same candidate set the draft preview measures, so preview and column never disagree', async () => {
    reads.pendingApprovals.mockResolvedValue([
      { action: 'ai_classification_proposal', payload: { transactionId: 'hash-1' } },
    ]);
    reads.rules.mockResolvedValue([lauraRule()]);

    const { body } = await listRules();
    const preview = await previewRuleDraft('c1', {
      conditionType: 'contains',
      conditionValue: 'laura quijano',
      transactionDirection: 'debit',
    });

    expect(preview.matchCount).toBe(2);
    expect(body.data[0]._matchCount).toBe(preview.matchCount);
    // One candidate query: the list count reads exactly what the preview reads.
    expect(reads.statements).toHaveBeenCalledTimes(2);
    expect(reads.movements).toHaveBeenCalledTimes(2);
    expect(reads.movements.mock.calls[0]).toEqual(reads.movements.mock.calls[1]);
  });

  it('keeps listing the rules when one rule carries conditions the normalizer cannot read', async () => {
    reads.rules.mockResolvedValue([
      lauraRule(),
      lauraRule({
        id: 'rule-broken',
        name: 'Broken rule',
        conditions: [{ field: 'description', operator: 'amount_greater', value: '50' }],
      }),
    ]);

    const { response, body } = await listRules();

    expect(response.status).toBe(200);
    const byId = new Map(body.data.map((r: { id: string; _matchCount: number }) => [r.id, r._matchCount]));
    expect(byId.get('rule-laura')).toBe(2);
    expect(byId.get('rule-broken')).toBe(0);
  });
});

describe('GET /api/bank-rules/[id] — Auto-coincidencias count (S2)', () => {
  it('reports the movements the pattern occurs in, never the 0 rows already applied to the rule', async () => {
    reads.ruleFindFirst.mockResolvedValue(lauraRule());

    const { response, body } = await detailRule();

    expect(response.status).toBe(200);
    expect(body.id).toBe('rule-laura');
    expect(body.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(body._matchCount).toBe(2);
  });

  it('reports the same number the list reports for the same rule', async () => {
    reads.ruleFindFirst.mockResolvedValue(lauraRule());
    reads.rules.mockResolvedValue([lauraRule()]);

    const { body: detail } = await detailRule();
    const { body: list } = await listRules();

    expect(detail._matchCount).toBe(2);
    expect(detail._matchCount).toBe(list.data[0]._matchCount);
  });

  it('reports 0 for a pattern that occurs in no movement', async () => {
    reads.ruleFindFirst.mockResolvedValue(
      lauraRule({
        conditionValue: 'never appears',
        conditions: [{ field: 'description', operator: 'contains', value: 'never appears' }],
      }),
    );

    const { body } = await detailRule();

    expect(body._matchCount).toBe(0);
  });

  it('still answers 404 for an unknown rule without counting any movement', async () => {
    reads.ruleFindFirst.mockResolvedValue(null);

    const { response, body } = await detailRule('missing-rule');

    expect(response.status).toBe(404);
    expect(body.error).toBe('Rule not found');
    expect(reads.movements).not.toHaveBeenCalled();
  });
});

describe('PUT /api/bank-rules/[id] — Auto-coincidencias count (S2)', () => {
  const existingRule = (where: { id?: string }) => (where.id === 'rule-laura' ? lauraRule() : null);

  it('answers the saved rule with the movements it matches, not the rows already applied', async () => {
    const existing = lauraRule();
    reads.ruleFindFirst.mockImplementation(async ({ where }: { where: { id?: string } }) => existingRule(where));
    reads.ruleUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      ...existing,
      ...data,
      // The applied-rows counter the response used to read: 5 is not the answer.
      _count: { transactions: 5 },
    }));

    const { response, body } = await updateRule({ name: 'Renamed laura rule' });

    expect(response.status).toBe(200);
    expect(body.name).toBe('Renamed laura rule');
    expect(body.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(body._matchCount).toBe(2);
  });

  it('counts the conditions the update saved, so a pattern with no movement answers 0', async () => {
    const existing = lauraRule();
    reads.ruleFindFirst.mockImplementation(async ({ where }: { where: { id?: string } }) => existingRule(where));
    reads.ruleUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      ...existing,
      ...data,
      _count: { transactions: 3 },
    }));

    const { response, body } = await updateRule({
      conditions: [{ field: 'description', operator: 'contains', value: 'never appears' }],
    });

    expect(response.status).toBe(200);
    expect(body.conditions).toEqual([
      { field: 'description', operator: 'contains', value: 'never appears' },
    ]);
    expect(body._matchCount).toBe(0);
  });

  it('still rejects an empty name with 400 and writes nothing', async () => {
    reads.ruleFindFirst.mockImplementation(async ({ where }: { where: { id?: string } }) => existingRule(where));

    const { response, body } = await updateRule({ name: '   ' });

    expect(response.status).toBe(400);
    expect(body.error).toBe('name cannot be empty');
    expect(reads.ruleUpdate).not.toHaveBeenCalled();
  });
});

describe('POST /api/bank-rules — Auto-coincidencias count (S2)', () => {
  /** The row the write returns: a stored rule, with no applied-row counter. */
  const createdRule = (overrides: Record<string, unknown> = {}) => {
    const { _count: _ignored, ...rest } = lauraRule({ id: 'rule-created', ...overrides });
    return rest;
  };

  const newRuleBody = (conditions: Array<Record<string, string>>) => ({
    name: 'New laura rule',
    transactionDirection: 'debit',
    glAccountId: 'gl-3010-03',
    priority: 10,
    isActive: false,
    conditions,
  });

  it('reports the movements the created pattern occurs in, never a fixed 0', async () => {
    reads.rules.mockResolvedValue([]);
    reads.ruleCreate.mockResolvedValue(createdRule());

    const { response, body } = await createRule(
      newRuleBody([{ field: 'description', operator: 'contains', value: 'laura quijano' }]),
    );

    expect(response.status).toBe(201);
    expect(body.data.id).toBe('rule-created');
    expect(body.data._matchCount).toBe(2);
  });

  it('reports 0 when the created pattern occurs in no movement', async () => {
    reads.rules.mockResolvedValue([]);
    reads.ruleCreate.mockResolvedValue(
      createdRule({
        conditionValue: 'never appears',
        conditions: [{ field: 'description', operator: 'contains', value: 'never appears' }],
      }),
    );

    const { response, body } = await createRule(
      newRuleBody([{ field: 'description', operator: 'contains', value: 'never appears' }]),
    );

    expect(response.status).toBe(201);
    expect(body.data._matchCount).toBe(0);
  });

  it('still rejects a rule without a name with 400 and creates nothing', async () => {
    reads.rules.mockResolvedValue([]);

    const { response, body } = await createRule({
      transactionDirection: 'debit',
      glAccountId: 'gl-3010-03',
      conditions: [{ field: 'description', operator: 'contains', value: 'laura quijano' }],
    });

    expect(response.status).toBe(400);
    expect(body.error).toBe('name is required');
    expect(reads.ruleCreate).not.toHaveBeenCalled();
  });
});

describe('countRuleAutoMatches — the shared notion behind the column', () => {
  it('counts a rule by its pattern and answers nothing for the inverse direction', async () => {
    const counts = await countRuleAutoMatches('c1', [
      {
        id: 'rule-debit',
        conditions: [{ field: 'description', operator: 'contains', value: 'laura quijano' }],
        transactionDirection: 'debit',
        priority: 10,
        isActive: true,
      },
      {
        id: 'rule-credit',
        conditions: [{ field: 'description', operator: 'contains', value: 'laura quijano' }],
        transactionDirection: 'credit',
        priority: 10,
        isActive: true,
      },
    ]);

    expect(counts.get('rule-debit')).toBe(2);
    expect(counts.get('rule-credit')).toBeUndefined();
  });

  it('answers nothing for an empty rule set without reading any movement', async () => {
    const counts = await countRuleAutoMatches('c1', []);

    expect(counts.size).toBe(0);
    expect(reads.movements).not.toHaveBeenCalled();
  });
});
