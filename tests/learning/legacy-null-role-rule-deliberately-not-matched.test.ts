// A rule created before the observedNameRole column existed stores `null`, so it
// carries no information about the role the operator has now confirmed. This test
// pins the DELIBERATE outcome of that case: a new role-aware rule is created and the
// legacy rule is left exactly as it was.
//
// Do NOT "fix" this back into a match: matching it would report the legacy rule as
// the answer to a confirmation that established a different fact, and reusing it
// would require mutating it. BR-03 forbids mutating or reactivating an existing rule
// from the create path, so a fresh inactive rule is the only correct outcome.

import { describe, it, expect, vi, beforeEach } from 'vitest';

// autoCreateRule receives an explicit transaction client, so the global db must never
// be reached; mocking it proves the call travels through the caller's tx.
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { autoCreateRule } from '@/lib/services/entity-classifier';

const conditions = [
  { type: 'description_contains', value: 'toyota' },
  { type: 'amount_gt', value: 100 },
];

const dto = {
  entityContextId: 'ctx-1',
  pattern: 'TOYOTA',
  glAccountId: 'gl-001',
  conditions,
};

/** A rule stored before the role column existed: the role is unknown, recorded as null. */
function legacyRule() {
  return {
    id: 'legacy-rule',
    entityContextId: 'ctx-1',
    intent: 'OPERATING_EXPENSE',
    transactionDirection: 'debit',
    conditions,
    glAccountId: 'gl-001',
    isActive: true,
    observedNameRole: null,
  };
}

function harness(stored: unknown[]) {
  const findMany = vi.fn().mockResolvedValue(stored);
  const create = vi.fn().mockResolvedValue({ id: 'created-rule', isActive: false });
  const update = vi.fn();
  const updateMany = vi.fn();
  const upsert = vi.fn();
  return {
    findMany,
    create,
    update,
    updateMany,
    upsert,
    tx: { bankRule: { findMany, create, update, updateMany, upsert } },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('a legacy rule with a null observed name role is deliberately not matched by a confirmed role', () => {
  it('creates a new inactive role-aware rule and leaves the legacy rule untouched (BR-03)', async () => {
    const stored = legacyRule();
    const before = structuredClone(stored);
    const { findMany, create, tx } = harness([stored]);

    const result = await autoCreateRule(
      'comp-1',
      dto,
      'debit',
      'OPERATING_EXPENSE',
      tx,
      'PAYEE',
    );

    // The legacy rule is not treated as the answer: a separate rule is created.
    expect(result.ruleState).toBe('created-inactive');
    expect(result.ruleId).toBe('created-rule');
    expect(result.ruleId).not.toBe(before.id);
    expect(create).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledTimes(1);

    // The created rule is inactive and carries the confirmed role.
    const created = create.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(created.data).toMatchObject({
      isActive: false,
      observedNameRole: 'PAYEE',
      entityContextId: 'ctx-1',
      glAccountId: 'gl-001',
      transactionDirection: 'debit',
    });

    // No mutation and no reactivation of the existing rule: BR-03 keeps activation
    // and rewriting outside the create path, so the legacy row keeps null role + active.
    expect(tx.bankRule.update).not.toHaveBeenCalled();
    expect(tx.bankRule.updateMany).not.toHaveBeenCalled();
    expect(tx.bankRule.upsert).not.toHaveBeenCalled();
    expect(stored).toEqual(before);
    expect(stored.observedNameRole).toBeNull();
    expect(stored.isActive).toBe(true);
  });

  it('keeps reporting the legacy rule unchanged when the confirmation sends no role', async () => {
    // The PRESERVE side of the same predicate: no role in, null role stored, still a match.
    const { create, tx } = harness([legacyRule()]);

    const result = await autoCreateRule('comp-1', dto, 'debit', 'OPERATING_EXPENSE', tx);

    expect(create).not.toHaveBeenCalled();
    expect(result.ruleState).toBe('unchanged-active');
    expect(result.ruleId).toBe('legacy-rule');
  });
});
