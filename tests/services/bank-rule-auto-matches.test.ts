import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// S2 — the "Auto-coincidencias" column must report the real number of
// movements matching a rule, through the same notion the draft preview uses.
const reads = vi.hoisted(() => ({
  rules: vi.fn(),
  ruleCount: vi.fn(),
  statements: vi.fn(),
  movements: vi.fn(),
  pendingApprovals: vi.fn(),
}));

vi.mock('@/lib/sessions', () => ({
  getSessionUserId: vi.fn().mockResolvedValue('user-id-123'),
}));

vi.mock('@/lib/db', () => ({
  db: {
    companyModuleEntitlement: { findFirst: async () => ({ enabled: true }) },
    user: { findUnique: vi.fn().mockResolvedValue({ id: 'user-id-123', platformRole: 'user' }) },
    companyMember: {
      findUnique: vi.fn().mockResolvedValue({ id: 'member-123', userId: 'user-id-123', companyId: 'c1' }),
    },
    company: { findUnique: vi.fn().mockResolvedValue({ id: 'c1', isActive: true }) },
    bankRule: { findMany: reads.rules, count: reads.ruleCount },
    bankStatement: { findMany: reads.statements },
    bankTransaction: { findMany: reads.movements },
    pendingApproval: { findMany: reads.pendingApprovals },
  },
}));

import { GET as bankRulesGET } from '@/app/api/bank-rules/route';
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

beforeEach(() => {
  reads.rules.mockReset();
  reads.ruleCount.mockReset().mockResolvedValue(1);
  reads.statements.mockReset().mockResolvedValue(STATEMENTS);
  reads.movements.mockReset().mockResolvedValue(MOVEMENTS);
  reads.pendingApprovals.mockReset().mockResolvedValue([]);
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
