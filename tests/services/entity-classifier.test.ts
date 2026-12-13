import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ValidationError, ConflictError } from '@/lib/api-error';

// ─── Mocks ─────────────────────────────────────────────────────────────

vi.mock('@/lib/db', () => ({
  db: {
    glAccount: { findFirst: vi.fn() },
    bankAccount: { findMany: vi.fn() },
    bankTransaction: { findMany: vi.fn() },
    entityContext: { findMany: vi.fn() },
    bankRule: { findMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));

vi.mock('@/lib/services/entity-detector', () => ({
  loadConfig: vi.fn(),
  clusterCandidates: vi.fn(),
  extractComponents: vi.fn(),
}));

vi.mock('@/lib/services/entity-context-service', () => ({
  saveContext: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@/memory/classification-knowledge', () => ({
  createAdapter: vi.fn(), recordEntityRoleKnowledge: vi.fn().mockResolvedValue({ status: 'OK' }),
}));

// ─── Imports after mocks ──────────────────────────────────────────────

import { db } from '@/lib/db';
import { loadConfig, clusterCandidates, extractComponents } from '@/lib/services/entity-detector';
import { saveContext } from '@/lib/services/entity-context-service';
import {
  classifyEntity,
  autoCreateRule,
  getEntityCandidates,
  getKnownSocioPatterns,
} from '@/lib/services/entity-classifier';
import { detectConflictSync } from '@/lib/services/entity-conflict-detector';
import { ENTITY_ROLES, entityRoleSchema, UI_ROLES } from '@/lib/constants/entity-roles';

// ─── Helpers ───────────────────────────────────────────────────────────

const mockDb = db as unknown as {
  glAccount: { findFirst: ReturnType<typeof vi.fn> };
  bankAccount: { findMany: ReturnType<typeof vi.fn> };
  bankTransaction: { findMany: ReturnType<typeof vi.fn> };
  entityContext: { findMany: ReturnType<typeof vi.fn> };
  bankRule: { findMany: ReturnType<typeof vi.fn> };
  $transaction: ReturnType<typeof vi.fn>;
};

function makeCandidate(overrides: Partial<EntityCandidate> = {}): EntityCandidate {
  return {
    id: 'cand-1',
    canonicalName: 'ACME CORP',
    displayName: 'ACME CORP',
    count: 5,
    totalAmount: 1500,
    avgAmount: 300,
    frequency: 5,
    firstSeen: '2026-01-01',
    lastSeen: '2026-06-01',
    hasContext: false,
    contextRole: '',
    suggestedAccountId: undefined,
    suggestedAccountCode: undefined,
    ...overrides,
  };
}

// We need the EntityCandidate type for the helper above
type EntityCandidate = {
  id: string;
  canonicalName: string;
  displayName: string;
  count: number;
  totalAmount: number;
  avgAmount: number;
  frequency: number;
  firstSeen: string;
  lastSeen: string;
  hasContext: boolean;
  contextRole: string;
  suggestedAccountId: string | undefined;
  suggestedAccountCode: string | undefined;
};

// ═══════════════════════════════════════════════════════════════════════
// classifyEntity
// ═══════════════════════════════════════════════════════════════════════

describe('classifyEntity()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.bankTransaction.findMany.mockResolvedValue([]);
    mockDb.$transaction.mockImplementation(async (fn: Function) => {
      const tx = {
        bankRule: {
          findFirst: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockResolvedValue({}),
        },
      };
      return fn(tx);
    });
  });

  it('calls saveContext with correct params when no glAccountCode', async () => {
    (saveContext as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'ctx-1' });

    await classifyEntity({
      companyId: 'comp-1',
      pattern: 'ACME CORP',
      role: 'PROVEEDOR',
      source: 'user',
      userId: 'user-1',
    });

    expect(saveContext).toHaveBeenCalledWith(
      {
        companyId: 'comp-1',
        pattern: 'ACME CORP',
        role: 'PROVEEDOR',
        roles: undefined,
        glAccountId: null,
        source: 'user',
        userId: 'user-1',
      },
      expect.anything(),
    );
  });

  it('resolves glAccountCode to glAccountId and passes it', async () => {
    mockDb.glAccount.findFirst.mockResolvedValue({ id: 'gl-001', code: '4010' });
    (saveContext as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'ctx-1' });

    await classifyEntity({
      companyId: 'comp-1',
      pattern: 'WAL-MART',
      role: 'PROVEEDOR',
      glAccountCode: '4010',
    });

    expect(mockDb.glAccount.findFirst).toHaveBeenCalledWith({
      where: { companyId: 'comp-1', code: '4010', isActive: true },
    });
    expect(saveContext).toHaveBeenCalledWith(
      expect.objectContaining({ glAccountId: 'gl-001' }),
      expect.anything(),
    );
  });

  it('passes null glAccountId when glAccountCode yields no match', async () => {
    mockDb.glAccount.findFirst.mockResolvedValue(null);
    (saveContext as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'ctx-1' });

    await classifyEntity({
      companyId: 'comp-1',
      pattern: 'UNKNOWN',
      role: 'OTRO',
      glAccountCode: '9999',
      userDescription: 'Miscellaneous expense',
    });

    expect(saveContext).toHaveBeenCalledWith(
      expect.objectContaining({ glAccountId: null }),
      expect.anything(),
    );
  });

  it('defaults source to "user" when not provided', async () => {
    (saveContext as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'ctx-1' });

    await classifyEntity({
      companyId: 'comp-1',
      pattern: 'TEST',
      role: 'CLIENTE',
    });

    expect(saveContext).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'user' }),
      expect.anything(),
    );
  });

  it('forwards roles array when provided', async () => {
    (saveContext as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'ctx-1' });

    await classifyEntity({
      companyId: 'comp-1',
      pattern: 'MULTI-ROLE',
      role: 'SOCIO',
      roles: ['SOCIO', 'CLIENTE'],
    });

    expect(saveContext).toHaveBeenCalledWith(
      expect.objectContaining({ roles: ['SOCIO', 'CLIENTE'] }),
      expect.anything(),
    );
  });

  it('keeps role and intent independent and does not coupling them', async () => {
    (saveContext as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'ctx-1' });
    mockDb.glAccount.findFirst.mockResolvedValue({ id: 'gl-001' });

    await classifyEntity({
      companyId: 'comp-1',
      pattern: 'TOYOTA',
      role: 'PROVEEDOR',
      intent: 'LOAN_PAYMENT',
      glAccountCode: '2040',
    });

    expect(saveContext).toHaveBeenCalledWith(
      expect.objectContaining({
        role: 'PROVEEDOR', // kept explicitly as PROVEEDOR, not overwritten to PRESTAMO
      }),
      expect.anything(),
    );
  });

  it('does not create any rule when intent or account is missing (toggle OFF)', async () => {
    (saveContext as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'ctx-1' });
    mockDb.glAccount.findFirst.mockResolvedValue(null);

    const result = await classifyEntity({
      companyId: 'comp-1',
      pattern: 'APPLE.COM',
      role: 'PROVEEDOR',
    });

    expect(result.warning).toBeUndefined();
  });

  it('throws when createRule=true and GL account code does not resolve to active account', async () => {
    (saveContext as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'ctx-1' });
    mockDb.glAccount.findFirst.mockResolvedValue(null);

    await expect(
      classifyEntity({
        companyId: 'comp-1',
        pattern: 'FAKE CORP',
        role: 'PROVEEDOR',
        glAccountCode: '9999',
        intent: 'OPERATING_EXPENSE',
        createRule: true,
        transactionDirection: 'debit',
      }),
    ).rejects.toThrow(ValidationError);

    expect(saveContext).not.toHaveBeenCalled();
  });

  it('allows creating multiple rules for the same entity if they have different intents', async () => {
    (saveContext as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'ctx-1', pattern: 'TOYOTA' });
    mockDb.glAccount.findFirst.mockResolvedValue({
      id: 'gl-loan',
      code: '5000',
      name: 'Expense',
      accountType: 'expense',
      normalBalance: 'debit',
    });

    // Mock existing rules for this entity Context: 1 rule already exists for LOAN_PAYMENT
    const mockFindMany = vi.fn().mockResolvedValue([
      {
        id: 'rule-loan',
        entityContextId: 'ctx-1',
        intent: 'LOAN_PAYMENT',
        transactionDirection: 'debit',
        conditionValue: 'toyota',
        glAccountId: 'gl-loan',
        isActive: true,
      }
    ]);
    const mockCreate = vi.fn().mockResolvedValue({});

    mockDb.$transaction.mockImplementation(async (fn: Function) => {
      const tx = {
        bankRule: {
          findMany: mockFindMany,
          create: mockCreate,
        },
      };
      return fn(tx);
    });

    // Now try to classify with a different intent (e.g. INSURANCE_EXPENSE)
    await classifyEntity({
      companyId: 'comp-1',
      pattern: 'TOYOTA',
      role: 'PROVEEDOR',
      intent: 'OPERATING_EXPENSE', // Different intent!
      glAccountCode: '5000',
      createRule: true,
      transactionDirection: 'debit',
    });

    // Should create a NEW rule!
    expect(mockCreate).toHaveBeenCalled();
  });

  it('throws a conflict error when rule with same signature exists with a different account', async () => {
    (saveContext as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'ctx-1', pattern: 'TOYOTA' });
    mockDb.glAccount.findFirst.mockResolvedValue({
      id: 'gl-new-loan',
      code: '2040',
      name: 'Loans Payable',
      accountType: 'liability',
      normalBalance: 'credit',
    }); // different account code

    const mockFindMany = vi.fn().mockResolvedValue([
      {
        id: 'rule-loan',
        entityContextId: 'ctx-1',
        intent: 'LOAN_PAYMENT',
        transactionDirection: 'debit', // explicit direction-specific signature
        conditionValue: 'toyota',
        glAccountId: 'gl-old-loan', // different account!
        isActive: true,
      }
    ]);

    mockDb.$transaction.mockImplementation(async (fn: Function) => {
      const tx = {
        bankRule: {
          findMany: mockFindMany,
          create: vi.fn(),
        },
      };
      return fn(tx);
    });

    await expect(
      classifyEntity({
        companyId: 'comp-1',
        pattern: 'TOYOTA',
        role: 'PROVEEDOR',
        intent: 'LOAN_PAYMENT',
        glAccountCode: '2040',
        createRule: true,
        transactionDirection: 'debit',
      })
    ).rejects.toThrow(ConflictError);
  });

  it('dedup matches conditions regardless of array ordering', async () => {
    const mockCreate = vi.fn();
    const mockFindMany = vi.fn().mockResolvedValue([
      {
        id: 'rule-1',
        entityContextId: 'ctx-1',
        intent: 'OPERATING_EXPENSE',
        transactionDirection: 'debit',
        conditions: [
          { type: 'amount_gt', value: 100 },
          { type: 'description_contains', value: 'toyota' },
        ],
        glAccountId: 'gl-001',
        isActive: true,
      },
    ]);

    const tx = {
      bankRule: {
        findMany: mockFindMany,
        create: mockCreate,
        update: vi.fn(),
      },
    };

    const result = await autoCreateRule(
      'comp-1',
      {
        entityContextId: 'ctx-1',
        pattern: 'TOYOTA',
        glAccountId: 'gl-001',
        conditions: [
          { type: 'description_contains', value: 'toyota' },
          { type: 'amount_gt', value: 100 },
        ],
      },
      'debit',
      'OPERATING_EXPENSE',
      tx,
    );

    expect(mockCreate).not.toHaveBeenCalled();
    expect(result.warning).toBeUndefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════
// autoCreateRule — observedNameRole as the fourth dedupe condition
// ═══════════════════════════════════════════════════════════════════════

describe('autoCreateRule() observedNameRole signature', () => {
  const conditions = [
    { type: 'description_contains', value: 'toyota' },
    { type: 'amount_gt', value: 100 },
  ];

  function storedRule(overrides: Record<string, unknown> = {}) {
    return {
      id: 'rule-1',
      entityContextId: 'ctx-1',
      intent: 'OPERATING_EXPENSE',
      transactionDirection: 'debit',
      conditions,
      glAccountId: 'gl-001',
      isActive: true,
      observedNameRole: 'PAYEE',
      ...overrides,
    };
  }

  const dto = {
    entityContextId: 'ctx-1',
    pattern: 'TOYOTA',
    glAccountId: 'gl-001',
    conditions,
  };

  function txWith(stored: unknown[]) {
    const findMany = vi.fn().mockResolvedValue(stored);
    const create = vi.fn().mockResolvedValue({ id: 'created-rule', isActive: false });
    return { findMany, create, tx: { bankRule: { findMany, create, update: vi.fn() } } };
  }

  it('matches when intent, direction, conditions and observedNameRole are all the same', async () => {
    const { create, tx } = txWith([storedRule()]);

    const result = await autoCreateRule(
      'comp-1',
      dto,
      'debit',
      'OPERATING_EXPENSE',
      tx,
      'PAYEE',
    );

    expect(create).not.toHaveBeenCalled();
    expect(result.ruleState).toBe('unchanged-active');
    expect(result.ruleId).toBe('rule-1');
  });

  it('does not match when only observedNameRole differs, and creates a rule', async () => {
    const { create, tx } = txWith([storedRule({ observedNameRole: 'PAYER' })]);

    const result = await autoCreateRule(
      'comp-1',
      dto,
      'debit',
      'OPERATING_EXPENSE',
      tx,
      'PAYEE',
    );

    expect(create).toHaveBeenCalledTimes(1);
    expect(result.ruleState).toBe('created-inactive');
    expect(result.ruleId).toBe('created-rule');
  });

  it('persists observedNameRole on the created rule', async () => {
    const { create, tx } = txWith([]);

    await autoCreateRule('comp-1', dto, 'debit', 'OPERATING_EXPENSE', tx, 'MENTIONED_ONLY');

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].data).toMatchObject({ observedNameRole: 'MENTIONED_ONLY' });
  });

  it('keeps a legacy null-role rule matching a caller that sends no role', async () => {
    const { create, tx } = txWith([storedRule({ observedNameRole: null })]);

    const result = await autoCreateRule('comp-1', dto, 'debit', 'OPERATING_EXPENSE', tx);

    expect(create).not.toHaveBeenCalled();
    expect(result.ruleState).toBe('unchanged-active');
    expect(result.ruleId).toBe('rule-1');
  });

  it('does not match a legacy null-role rule when the caller sends a role', async () => {
    const { create, tx } = txWith([storedRule({ observedNameRole: null })]);

    const result = await autoCreateRule(
      'comp-1',
      dto,
      'debit',
      'OPERATING_EXPENSE',
      tx,
      'PAYEE',
    );

    expect(create).toHaveBeenCalledTimes(1);
    expect(result.ruleState).toBe('created-inactive');
  });

  it('derives the incoming conditions signature from dto.conditions, never from pattern', async () => {
    // pattern/conditionValue stay 'toyota' so a pattern-derived signature would
    // differ from the stored ARRAY_A conditions instead of coincidentally matching.
    const stored = storedRule({ conditionType: 'contains', conditionValue: 'toyota' });
    const arrayB = [{ type: 'description_contains', value: 'walmart' }];

    const same = txWith([stored]);
    const sameResult = await autoCreateRule(
      'comp-1',
      { ...dto, conditions },
      'debit',
      'OPERATING_EXPENSE',
      same.tx,
      'PAYEE',
    );
    expect(same.create).not.toHaveBeenCalled();
    expect(sameResult.ruleState).toBe('unchanged-active');

    const different = txWith([stored]);
    const differentResult = await autoCreateRule(
      'comp-1',
      { ...dto, conditions: arrayB },
      'debit',
      'OPERATING_EXPENSE',
      different.tx,
      'PAYEE',
    );
    expect(different.create).toHaveBeenCalledTimes(1);
    expect(differentResult.ruleState).toBe('created-inactive');

    const omitted = txWith([stored]);
    const omittedResult = await autoCreateRule(
      'comp-1',
      { entityContextId: dto.entityContextId, pattern: dto.pattern, glAccountId: dto.glAccountId },
      'debit',
      'OPERATING_EXPENSE',
      omitted.tx,
      'PAYEE',
    );
    expect(omitted.create).toHaveBeenCalledTimes(1);
    expect(omittedResult.ruleState).toBe('created-inactive');
    // The omitted dto produced an empty incoming signature.
    expect(omitted.create.mock.calls[0][0].data.conditions).toBeUndefined();
  });

  it('forwards observedNameRole from classifyEntity into the created rule', async () => {
    (saveContext as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'ctx-1' });
    mockDb.glAccount.findFirst.mockResolvedValue({
      id: 'gl-001',
      code: '5010',
      name: 'Office expense',
      accountType: 'expense',
      normalBalance: 'debit',
    });
    mockDb.bankTransaction.findMany.mockResolvedValue([]);
    const { create, tx } = txWith([]);
    mockDb.$transaction.mockImplementation(async (fn: Function) => fn(tx));

    await classifyEntity({
      companyId: 'comp-1',
      pattern: 'TOYOTA',
      role: 'PROVEEDOR',
      intent: 'OPERATING_EXPENSE',
      glAccountCode: '5010',
      createRule: true,
      transactionDirection: 'debit',
      observedNameRole: 'PAYEE',
    });

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].data).toMatchObject({ observedNameRole: 'PAYEE' });
  });
});

describe('explicit automatic-accounting direction', () => {
  const rule = { findMany: vi.fn(), create: vi.fn(), update: vi.fn() };
  const request = { companyId: 'fictional-co', pattern: 'Fictional', role: 'PROVEEDOR', intent: 'OPERATING_EXPENSE' as const, glAccountCode: '5010' };
  beforeEach(() => {
    vi.clearAllMocks();
    rule.findMany.mockResolvedValue([]);
    // BR-03: creation persists an inactive candidate and reports its id, so the
    // mock must resolve a real row shape instead of `undefined`.
    rule.create.mockResolvedValue({
      id: 'created-rule',
      isActive: false,
      glAccountId: null,
      debitGlAccountId: null,
      creditGlAccountId: null,
    });
    mockDb.glAccount.findFirst.mockResolvedValue({
      id: 'fictional-gl',
      code: '1010',
      name: 'Fictional Asset',
      accountType: 'asset',
      normalBalance: 'debit',
    });
    mockDb.$transaction.mockImplementation(async (fn: Function) => fn({ bankRule: rule }));
    vi.mocked(saveContext).mockResolvedValue({ id: 'fictional-context' } as never);
  });
  it.each([
    ['debit', [100, 100, 100, 100, -10], false],
    ['credit', [-100, 100], false],
    ['debit', [], true],
    ['credit', [], true],
  ] as const)('persists %s and its GL side regardless of history %j (autoAssign=%s)', async (direction, history, autoAssign) => {
    mockDb.bankTransaction.findMany.mockResolvedValue(history.map((amount) => ({ amount })));
    await classifyEntity({ ...request, transactionDirection: direction, createRule: !autoAssign, autoAssign });
    expect(saveContext).toHaveBeenCalledWith(expect.objectContaining({ transactionDirection: direction }), expect.anything());
    expect(rule.create).toHaveBeenCalledTimes(1);
    const data = rule.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ companyId: request.companyId, transactionDirection: direction, glAccountId: 'fictional-gl', [`${direction}GlAccountId`]: 'fictional-gl' });
    expect(data[direction === 'debit' ? 'creditGlAccountId' : 'debitGlAccountId']).toBeUndefined();
  });
  it.each([undefined, null, 'any', 'mixed', ''])('rejects %j before any automatic-operation writes', async (transactionDirection) => {
    for (const flags of [{ createRule: true }, { autoAssign: true }, { autoAssign: 'true' as never }]) {
      await expect(classifyEntity({ ...request, ...flags, transactionDirection })).rejects.toThrow(ValidationError);
    }
    expect(saveContext).not.toHaveBeenCalled();
    expect(mockDb.$transaction).not.toHaveBeenCalled();
    expect(rule.findMany).not.toHaveBeenCalled();
    expect(rule.create).not.toHaveBeenCalled();
    expect(rule.update).not.toHaveBeenCalled();
  });
  it('matches only the explicit direction signature and reports the inactive rule as unchanged (BR-03)', async () => {
    rule.findMany.mockResolvedValue([
      { id: 'opposite', intent: request.intent, transactionDirection: 'credit', isActive: true, glAccountId: 'other' },
      { id: 'same', intent: request.intent, transactionDirection: 'debit', isActive: false, glAccountId: 'fictional-gl' },
    ]);
    const result = await classifyEntity({ ...request, createRule: true, transactionDirection: 'debit' });
    // Only the debit signature matched: the credit rule is not the dedupe target.
    expect(result.ruleState).toBe('unchanged-inactive');
    expect(result.ruleId).toBe('same');
    expect(result.ruleMessage).toBe('existing inactive rule unchanged; activation requires an explicit decision');
    expect(result.warning).toBeUndefined();
    // No reactivation and no GL rewrite of either rule.
    expect(rule.create).not.toHaveBeenCalled();
    expect(rule.update).not.toHaveBeenCalled();
  });

  it('requires a decision instead of rewriting an inactive rule whose GL differs (BR-03)', async () => {
    rule.findMany.mockResolvedValue([
      { id: 'opposite', intent: request.intent, transactionDirection: 'credit', isActive: true, glAccountId: 'other' },
      { id: 'same', intent: request.intent, transactionDirection: 'debit', isActive: false, glAccountId: 'old' },
    ]);
    const result = await classifyEntity({ ...request, createRule: true, transactionDirection: 'debit' });
    expect(result.ruleState).toBe('requires-decision');
    expect(result.ruleId).toBe('same');
    expect(result.warning).toBe('Rule not created: an existing inactive rule uses a different GL account');
    expect(result.ruleMessage).toBe('existing inactive rule has a different GL account; user decision required');
    expect(rule.create).not.toHaveBeenCalled();
    expect(rule.update).not.toHaveBeenCalled();
  });
  it('preserves relationship-only contextual saves without direction', async () => {
    await classifyEntity(request);
    expect(saveContext).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ glAccountId: 'fictional-gl', role: 'PROVEEDOR' }), expect.anything());
    expect(rule.create).not.toHaveBeenCalled();
    expect(rule.update).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════
// getEntityCandidates
// ═══════════════════════════════════════════════════════════════════════

describe('getEntityCandidates()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns empty array when no bank accounts exist', async () => {
    mockDb.bankAccount.findMany.mockResolvedValue([]);

    const result = await getEntityCandidates('comp-1');

    expect(result).toEqual([]);
    expect(mockDb.bankTransaction.findMany).not.toHaveBeenCalled();
  });

  it('returns empty array when no transactions exist', async () => {
    mockDb.bankAccount.findMany.mockResolvedValue([{ id: 'ba-1' }]);
    mockDb.bankTransaction.findMany.mockResolvedValue([]);

    const result = await getEntityCandidates('comp-1');

    expect(result).toEqual([]);
    expect(clusterCandidates).not.toHaveBeenCalled();
  });

  it('returns candidates after filtering existing contexts and rules', async () => {
    mockDb.bankAccount.findMany.mockResolvedValue([{ id: 'ba-1' }, { id: 'ba-2' }]);
    mockDb.bankTransaction.findMany.mockResolvedValue([
      { description: 'Zelle from ACME', amount: 100, date: '2026-06-01', id: 'tx-1' },
      { description: 'Zelle from WAL-MART', amount: 200, date: '2026-06-01', id: 'tx-2' },
    ]);

    const mockConfig = { rules: { anchor: { regex: '^.*$' } } };
    (loadConfig as ReturnType<typeof vi.fn>).mockReturnValue(mockConfig);

    const walMartCandidate = makeCandidate({
      id: 'cand-wm',
      canonicalName: 'WAL-MART',
      count: 1,
      totalAmount: 200,
    });

    (clusterCandidates as ReturnType<typeof vi.fn>).mockReturnValue([walMartCandidate]);

    // Existing context for ACME — prevents ACME from appearing in candidates
    mockDb.entityContext.findMany.mockResolvedValue([
      { pattern: 'acme corp', glAccount: { code: '4010' } },
    ]);

    // No rules exist — doesn't filter anything out
    mockDb.bankRule.findMany.mockResolvedValue([]);

    const result = await getEntityCandidates('comp-1');

    expect(result).toHaveLength(1);
    expect(result[0].canonicalName).toBe('WAL-MART');
    expect(result[0].hasContext).toBe(false);
  });

  it('filters out candidates that match existing rules', async () => {
    mockDb.bankAccount.findMany.mockResolvedValue([{ id: 'ba-1' }]);
    mockDb.bankTransaction.findMany.mockResolvedValue([
      { description: 'Zelle from STARBUCKS', amount: 10, date: '2026-06-01', id: 'tx-1' },
      { description: 'Zelle from MCDONALDS', amount: 20, date: '2026-06-01', id: 'tx-2' },
    ]);

    const mockConfig = { rules: { anchor: { regex: '^.*$' } } };
    (loadConfig as ReturnType<typeof vi.fn>).mockReturnValue(mockConfig);

    const starbucks = makeCandidate({ id: 'cand-sb', canonicalName: 'STARBUCKS' });
    const mcdonalds = makeCandidate({ id: 'cand-md', canonicalName: 'MCDONALDS' });
    (clusterCandidates as ReturnType<typeof vi.fn>).mockReturnValue([starbucks, mcdonalds]);

    mockDb.entityContext.findMany.mockResolvedValue([]);

    // Rule matches STARBUCKS
    mockDb.bankRule.findMany.mockResolvedValue([
      { conditionValue: 'starbucks', conditions: [] },
    ]);

    const result = await getEntityCandidates('comp-1');

    expect(result).toHaveLength(1);
    expect(result[0].canonicalName).toBe('MCDONALDS');
  });

  it('selects bank accounts with correct companyId filter', async () => {
    mockDb.bankAccount.findMany.mockResolvedValue([]);

    await getEntityCandidates('comp-specific');

    expect(mockDb.bankAccount.findMany).toHaveBeenCalledWith({
      where: { companyId: 'comp-specific', isActive: true },
      select: { id: true },
    });
  });

  it('handles candidate filtering by checking rule conditions array', async () => {
    mockDb.bankAccount.findMany.mockResolvedValue([{ id: 'ba-1' }]);
    mockDb.bankTransaction.findMany.mockResolvedValue([
      { description: 'Zelle from ACME', amount: 100, date: '2026-06-01', id: 'tx-1' },
    ]);

    const mockConfig = { rules: { anchor: { regex: '^.*$' } } };
    (loadConfig as ReturnType<typeof vi.fn>).mockReturnValue(mockConfig);

    const acme = makeCandidate({ id: 'cand-acme', canonicalName: 'ACME CORP' });
    (clusterCandidates as ReturnType<typeof vi.fn>).mockReturnValue([acme]);

    mockDb.entityContext.findMany.mockResolvedValue([]);

    // Rule with conditions array matching ACME
    // Note: getEntityCandidates checks if cond.value contains patternLower, not the reverse
    mockDb.bankRule.findMany.mockResolvedValue([
      { conditionValue: null, conditions: [{ field: 'description', operator: 'contains', value: 'acme corp payment' }] },
    ]);

    const result = await getEntityCandidates('comp-1');

    expect(result).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// detectConflictSync (pure function — no mocks needed except entity-detector)
// ═══════════════════════════════════════════════════════════════════════

describe('detectConflictSync()', () => {
  it('detects merchant in description', () => {
    (loadConfig as ReturnType<typeof vi.fn>).mockReturnValue({});
    (extractComponents as ReturnType<typeof vi.fn>).mockReturnValue({
      merchant: 'AMERICAN EXPRESS',
      indnName: null,
    });

    const result = detectConflictSync('AMERICAN EXPRESS payment', ['SOCIO PATTERN']);

    expect(result.hasMerchant).toBe(true);
    expect(result.hasSocioInIndn).toBe(false);
    expect(result.merchantName).toBe('AMERICAN EXPRESS');
  });

  it('detects SOCIO in INDN', () => {
    (loadConfig as ReturnType<typeof vi.fn>).mockReturnValue({});
    (extractComponents as ReturnType<typeof vi.fn>).mockReturnValue({
      merchant: null,
      indnName: 'LAURA QUIJANO',
    });

    const result = detectConflictSync('payment INDN:LAURA QUIJANO', ['laura quijano']);

    expect(result.hasMerchant).toBe(false);
    expect(result.hasSocioInIndn).toBe(true);
    expect(result.socioIndnName).toBe('LAURA QUIJANO');
  });

  it('returns hasSocioInIndn false when known patterns do not match', () => {
    (loadConfig as ReturnType<typeof vi.fn>).mockReturnValue({});
    (extractComponents as ReturnType<typeof vi.fn>).mockReturnValue({
      merchant: null,
      indnName: 'MARIA GOMEZ',
    });

    const result = detectConflictSync('payment INDN:MARIA GOMEZ', ['laura quijano', 'juan perez']);

    expect(result.hasSocioInIndn).toBe(false);
    expect(result.socioIndnName).toBe('MARIA GOMEZ');
  });

  it('returns empty conflict info when no merchant and no INDN', () => {
    (loadConfig as ReturnType<typeof vi.fn>).mockReturnValue({});
    (extractComponents as ReturnType<typeof vi.fn>).mockReturnValue({
      merchant: null,
      indnName: null,
    });

    const result = detectConflictSync('plain description', []);

    expect(result.hasMerchant).toBe(false);
    expect(result.hasSocioInIndn).toBe(false);
    expect(result.merchantName).toBeNull();
    expect(result.socioIndnName).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════
// getKnownSocioPatterns
// ═══════════════════════════════════════════════════════════════════════

describe('getKnownSocioPatterns()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns patterns for contexts with SOCIO role', async () => {
    mockDb.entityContext.findMany.mockResolvedValue([
      { pattern: 'ACME PARTNERS', role: 'SOCIO', roles: null },
      { pattern: 'WAL-MART', role: 'PROVEEDOR', roles: null },
    ]);

    const result = await getKnownSocioPatterns('comp-1');

    expect(result).toEqual(['acme partners']);
  });

  it('checks roles JSON array for SOCIO membership', async () => {
    mockDb.entityContext.findMany.mockResolvedValue([
      { pattern: 'MULTI-ROLE ENTITY', role: 'CLIENTE', roles: JSON.stringify(['SOCIO', 'CLIENTE']) },
      { pattern: 'REGULAR VENDOR', role: 'PROVEEDOR', roles: null },
    ]);

    const result = await getKnownSocioPatterns('comp-1');

    expect(result).toEqual(['multi-role entity']);
  });

  it('returns empty array when no SOCIO contexts exist', async () => {
    mockDb.entityContext.findMany.mockResolvedValue([
      { pattern: 'CLIENTE A', role: 'CLIENTE', roles: null },
      { pattern: 'PROVEEDOR B', role: 'PROVEEDOR', roles: null },
    ]);

    const result = await getKnownSocioPatterns('comp-1');

    expect(result).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Role schema validation (now accepts any string)
// ═══════════════════════════════════════════════════════════════════════

describe('entityRoleSchema', () => {
  it('accepts all base roles from ENTITY_ROLES', () => {
    for (const role of ENTITY_ROLES) {
      const result = entityRoleSchema.safeParse(role);
      expect(result.success).toBe(true);
    }
  });

  it('accepts any custom role string', () => {
    expect(entityRoleSchema.safeParse('FIDEICOMISO').success).toBe(true);
    expect(entityRoleSchema.safeParse('PLATAFORMA').success).toBe(true);
    expect(entityRoleSchema.safeParse('INVERSOR').success).toBe(true);
  });

  it('accepts lowercase strings', () => {
    expect(entityRoleSchema.safeParse('proveedor').success).toBe(true);
    expect(entityRoleSchema.safeParse('cliente').success).toBe(true);
  });

  it('UI_ROLES excludes IGNORADA', () => {
    expect(UI_ROLES).not.toContain('IGNORADA');
    expect(UI_ROLES).toHaveLength(ENTITY_ROLES.length - 1);
  });

  it('contains exactly 11 roles in ENTITY_ROLES', () => {
    expect(ENTITY_ROLES).toHaveLength(11);
    expect(ENTITY_ROLES).toEqual([
      'INQUILINO',
      'PROVEEDOR',
      'SOCIO',
      'CLIENTE',
      'EMPLEADO',
      'TARJETA_CREDITO',
      'PRESTAMO',
      'GASTO_OPERATIVO',
      'INGRESO',
      'OTRO',
      'IGNORADA',
    ]);
  });
});
