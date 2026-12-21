import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  context: vi.fn(),
  role: vi.fn(),
  entitlement: vi.fn(),
  audit: vi.fn(),
  direction: vi.fn(),
  glFindFirst: vi.fn(),
  glFindMany: vi.fn(),
  ruleFindMany: vi.fn(),
  ruleCreate: vi.fn(),
  entityContextUpsert: vi.fn(),
  transaction: vi.fn(),
  rules: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/db', () => {
  const client = {
    glAccount: {
      findFirst: mocks.glFindFirst,
      findMany: mocks.glFindMany,
    },
    bankRule: {
      findMany: mocks.ruleFindMany,
      create: mocks.ruleCreate,
    },
    entityContext: {
      upsert: mocks.entityContextUpsert,
    },
    $transaction: mocks.transaction,
  };
  return { db: client };
});

vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: mocks.context }));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: mocks.role }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: mocks.entitlement }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: mocks.audit }));
vi.mock('@/lib/services/direction-validation', () => ({ validateDirectionProfile: mocks.direction }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { db } from '@/lib/db';
import { POST as createLearningRule } from '@/app/api/learning/rules/route';

const LAURA_CONDITIONS = [{ field: 'description', operator: 'contains', value: 'laura quijano' }];

beforeEach(() => {
  vi.resetAllMocks();
  mocks.rules.length = 0;
  mocks.context.mockReturnValue({ companyId: 'c1', userId: 'u1' });
  mocks.role.mockResolvedValue(undefined);
  mocks.entitlement.mockResolvedValue(undefined);
  mocks.audit.mockResolvedValue(undefined);
  mocks.direction.mockResolvedValue(undefined);
  mocks.entityContextUpsert.mockResolvedValue({ id: 'ctx-1' });
  mocks.glFindFirst.mockResolvedValue(null);
  mocks.glFindMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
    const idFilter = where?.id as { in?: string[] } | undefined;
    return (idFilter?.in ?? []).map((id) => ({ id }));
  });
  mocks.ruleFindMany.mockImplementation(async ({ where }: { where: { companyId?: string } }) =>
    mocks.rules.filter((rule) => rule.companyId === where.companyId),
  );
  mocks.ruleCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
    const row = { id: `rule-${mocks.rules.length + 1}`, ...data };
    mocks.rules.push(row);
    return row;
  });
  mocks.transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => work(db));
});

const postRule = (body: Record<string, unknown>) =>
  createLearningRule(
    new NextRequest('http://localhost/api/learning/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );

describe('POST /api/learning/rules — duplicate signature guard (S1)', () => {
  it('rejects a second create with the same conditions + direction and inserts no second row', async () => {
    const first = await postRule({
      conditions: LAURA_CONDITIONS,
      lockedDirection: 'debit',
      debitGlAccountId: 'gl-3010-03',
    });
    expect(first.status).toBe(200);
    expect(mocks.rules).toHaveLength(1);

    const second = await postRule({
      conditions: LAURA_CONDITIONS,
      lockedDirection: 'debit',
      debitGlAccountId: 'gl-3010-02',
    });
    expect(second.status).toBe(409);
    const body = await second.json();
    expect(body).toMatchObject({
      conflictingRuleId: 'rule-1',
      conflictingRuleName: mocks.rules[0]!.name,
    });
    expect(body.error).toContain('identical conditions');

    // The rejected create writes nothing: one row, one audit entry, one upsert.
    expect(mocks.rules).toHaveLength(1);
    expect(mocks.ruleCreate).toHaveBeenCalledTimes(1);
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(mocks.entityContextUpsert).not.toHaveBeenCalled();
  });

  it('rejects the reported legacy-pattern repeat (same pattern + direction, different account)', async () => {
    const first = await postRule({
      pattern: 'laura quijano',
      lockedDirection: 'debit',
      debitGlAccountId: 'gl-3010-03',
    });
    expect(first.status).toBe(200);

    const second = await postRule({
      pattern: 'laura quijano',
      lockedDirection: 'debit',
      debitGlAccountId: 'gl-3010-02',
    });
    expect(second.status).toBe(409);
    expect(mocks.rules).toHaveLength(1);
  });

  it('still creates a rule whose conditions or direction differ', async () => {
    const first = await postRule({
      conditions: LAURA_CONDITIONS,
      lockedDirection: 'debit',
      debitGlAccountId: 'gl-3010-03',
    });
    expect(first.status).toBe(200);

    const otherDirection = await postRule({
      conditions: LAURA_CONDITIONS,
      lockedDirection: 'credit',
      creditGlAccountId: 'gl-3010-03',
    });
    expect(otherDirection.status).toBe(200);

    const otherValue = await postRule({
      conditions: [{ field: 'description', operator: 'contains', value: 'otro proveedor' }],
      lockedDirection: 'debit',
      debitGlAccountId: 'gl-3010-03',
    });
    expect(otherValue.status).toBe(200);

    expect(mocks.rules).toHaveLength(3);
  });
});

describe('legacy learning rule draft owns no identity persistence', () => {
  it.each([undefined, false])('saves an inactive draft without upserting entity context (isActive=%s)', async isActive => {
    const res = await postRule({
      pattern: 'synthetic vendor',
      role: 'PROVEEDOR',
      conditions: [{ field: 'description', operator: 'contains', value: 'synthetic vendor' }],
      lockedDirection: 'debit', debitGlAccountId: 'gl-synthetic', isActive,
    });
    expect(res.status).toBe(200);
    expect(mocks.ruleCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ isActive: false }) }));
    expect(mocks.entityContextUpsert).not.toHaveBeenCalled();
  });
});
