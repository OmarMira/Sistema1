import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const writeTraps = vi.hoisted(() => ({
  pendingApprovalCreate: vi.fn(),
  ruleExecutionAuditCreate: vi.fn(),
  bankTransactionCreate: vi.fn(),
  bankTransactionCreateMany: vi.fn(),
  bankTransactionUpdate: vi.fn(),
  bankTransactionUpdateMany: vi.fn(),
  journalEntryCreate: vi.fn(),
  bankRuleCreate: vi.fn(),
  bankRuleUpdate: vi.fn(),
  memoryItemCreate: vi.fn(),
  memoryItemUpdate: vi.fn(),
  persistRuleExecutionAudit: vi.fn().mockResolvedValue(undefined),
  aiFallback: vi.fn().mockResolvedValue(null),
  recordRuleExecutionEvidence: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/db', () => ({
  db: {
    company: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    entityContext: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    pendingApproval: {
      create: writeTraps.pendingApprovalCreate,
    },
    ruleExecutionAudit: {
      create: writeTraps.ruleExecutionAuditCreate,
    },
    bankTransaction: {
      create: writeTraps.bankTransactionCreate,
      createMany: writeTraps.bankTransactionCreateMany,
      update: writeTraps.bankTransactionUpdate,
      updateMany: writeTraps.bankTransactionUpdateMany,
    },
    journalEntry: {
      create: writeTraps.journalEntryCreate,
    },
    bankRule: {
      create: writeTraps.bankRuleCreate,
      update: writeTraps.bankRuleUpdate,
    },
    memoryItem: {
      create: writeTraps.memoryItemCreate,
      update: writeTraps.memoryItemUpdate,
    },
  },
}));

vi.mock('@/lib/rule-engine/audit', () => ({
  persistRuleExecutionAudit: writeTraps.persistRuleExecutionAudit,
}));

vi.mock('@/lib/rule-engine/ai-bridge', () => ({
  aiFallback: writeTraps.aiFallback,
}));

vi.mock('@/memory/classification-knowledge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/memory/classification-knowledge')>();
  return {
    ...actual,
    recordRuleExecutionEvidence: writeTraps.recordRuleExecutionEvidence,
  };
});

import * as importResolver from '@/lib/services/rule-precedence-import-resolver';
import type {
  ResolveImportRuleParams,
  RuleRecord,
} from '@/lib/services/rule-precedence-import-resolver';

const MODES = ['legacy', 'precedence', 'v2'] as const;
type EngineMode = (typeof MODES)[number];

function setEngineMode(mode: EngineMode, v2Enabled = mode === 'v2'): void {
  process.env.BANK_RULE_ENGINE = mode;
  process.env.RULE_ENGINE_V2_ENABLED = v2Enabled ? 'true' : 'false';
  process.env.RULE_ENGINE_ADAPTER_ENABLED = mode === 'precedence' ? 'true' : 'false';
}

function makeRule(overrides: Partial<RuleRecord> = {}): RuleRecord {
  return {
    id: 'rule-1',
    name: 'Test Rule',
    companyId: 'comp-1',
    priority: 10,
    conditions: [{ field: 'description', operator: 'contains', value: 'ACME' }],
    conditionType: 'contains',
    conditionValue: 'ACME',
    transactionDirection: 'any',
    glAccountId: 'gl-legacy',
    debitGlAccountId: null,
    creditGlAccountId: null,
    isActive: true,
    ...overrides,
  };
}

function makeTx(overrides: Partial<ResolveImportRuleParams> = {}): ResolveImportRuleParams {
  return {
    id: 'tx-1',
    date: new Date('2026-04-01T00:00:00Z'),
    description: 'ACME CORP PAYMENT',
    amount: -100,
    bankAccountId: 'bank-1',
    ...overrides,
  };
}

function assertZeroSideEffects(): void {
  expect(writeTraps.persistRuleExecutionAudit).not.toHaveBeenCalled();
  expect(writeTraps.aiFallback).not.toHaveBeenCalled();
  expect(writeTraps.recordRuleExecutionEvidence).not.toHaveBeenCalled();
  expect(writeTraps.pendingApprovalCreate).not.toHaveBeenCalled();
  expect(writeTraps.ruleExecutionAuditCreate).not.toHaveBeenCalled();
  expect(writeTraps.bankTransactionCreate).not.toHaveBeenCalled();
  expect(writeTraps.bankTransactionCreateMany).not.toHaveBeenCalled();
  expect(writeTraps.bankTransactionUpdate).not.toHaveBeenCalled();
  expect(writeTraps.bankTransactionUpdateMany).not.toHaveBeenCalled();
  expect(writeTraps.journalEntryCreate).not.toHaveBeenCalled();
  expect(writeTraps.bankRuleCreate).not.toHaveBeenCalled();
  expect(writeTraps.bankRuleUpdate).not.toHaveBeenCalled();
  expect(writeTraps.memoryItemCreate).not.toHaveBeenCalled();
  expect(writeTraps.memoryItemUpdate).not.toHaveBeenCalled();
}

describe('consultActiveImportRule — Pure active rule consultation (Stage 2A)', () => {
  const prevEnv = {
    BANK_RULE_ENGINE: process.env.BANK_RULE_ENGINE,
    RULE_ENGINE_V2_ENABLED: process.env.RULE_ENGINE_V2_ENABLED,
    RULE_ENGINE_ADAPTER_ENABLED: process.env.RULE_ENGINE_ADAPTER_ENABLED,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env.BANK_RULE_ENGINE = prevEnv.BANK_RULE_ENGINE;
    process.env.RULE_ENGINE_V2_ENABLED = prevEnv.RULE_ENGINE_V2_ENABLED;
    process.env.RULE_ENGINE_ADAPTER_ENABLED = prevEnv.RULE_ENGINE_ADAPTER_ENABLED;
  });

  const consult = (
    txData: ResolveImportRuleParams,
    bankRules: RuleRecord[],
    companyId: string,
  ) => (importResolver as any).consultActiveImportRule(txData, bankRules, companyId);

  describe.each(MODES)('Mode: %s', (mode) => {
    beforeEach(() => {
      setEngineMode(mode);
    });

    it('A: V1 debit & credit rules resolve matched with legacy GL and return no_match on opposite direction', async () => {
      const debitRule = makeRule({
        id: 'r-v1-d',
        conditions: null,
        conditionType: 'contains',
        conditionValue: 'ACME',
        transactionDirection: 'debit',
        glAccountId: 'gl-v1-d',
        debitGlAccountId: null,
        creditGlAccountId: null,
      });
      const creditRule = makeRule({
        id: 'r-v1-c',
        conditions: null,
        conditionType: 'contains',
        conditionValue: 'ACME',
        transactionDirection: 'credit',
        glAccountId: 'gl-v1-c',
        debitGlAccountId: null,
        creditGlAccountId: null,
      });

      const debitMatch = await consult(makeTx({ amount: -100 }), [debitRule], 'comp-1');
      expect(debitMatch).toMatchObject({
        engineMode: mode,
        status: 'matched',
        matchedRuleId: 'r-v1-d',
        glAccountId: 'gl-v1-d',
        evidence: { reason: 'matched' },
      });

      const debitMiss = await consult(makeTx({ amount: 100 }), [debitRule], 'comp-1');
      expect(debitMiss).toMatchObject({
        engineMode: mode,
        status: 'no_match',
        matchedRuleId: null,
        glAccountId: null,
        evidence: { reason: 'no_match' },
      });

      const creditMatch = await consult(makeTx({ amount: 100 }), [creditRule], 'comp-1');
      expect(creditMatch).toMatchObject({
        engineMode: mode,
        status: 'matched',
        matchedRuleId: 'r-v1-c',
        glAccountId: 'gl-v1-c',
        evidence: { reason: 'matched' },
      });

      assertZeroSideEffects();
    });

    it('B: V2 any bifurcated resolves GL-A on debit and GL-B on credit (ignoring legacy GL-A)', async () => {
      const bifurcatedRule = makeRule({
        id: 'r-v2-any',
        transactionDirection: 'any',
        glAccountId: 'gl-a',
        debitGlAccountId: 'gl-a',
        creditGlAccountId: 'gl-b',
      });

      const debitRes = await consult(makeTx({ amount: -150 }), [bifurcatedRule], 'comp-1');
      expect(debitRes).toMatchObject({
        engineMode: mode,
        status: 'matched',
        matchedRuleId: 'r-v2-any',
        glAccountId: 'gl-a',
        evidence: { reason: 'matched' },
      });

      const creditRes = await consult(makeTx({ amount: 220 }), [bifurcatedRule], 'comp-1');
      expect(creditRes).toMatchObject({
        engineMode: mode,
        status: 'matched',
        matchedRuleId: 'r-v2-any',
        glAccountId: 'gl-b',
        evidence: { reason: 'matched' },
      });

      assertZeroSideEffects();
    });

    it('C: Inactive rules (isActive=false) never participate', async () => {
      const inactiveRule = makeRule({
        id: 'r-inactive',
        isActive: false,
        glAccountId: 'gl-a',
        debitGlAccountId: 'gl-a',
        creditGlAccountId: 'gl-b',
      });

      const res = await consult(makeTx({ amount: -100 }), [inactiveRule], 'comp-1');
      expect(res).toMatchObject({
        engineMode: mode,
        status: 'no_match',
        matchedRuleId: null,
        glAccountId: null,
        evidence: { reason: 'no_match' },
      });

      assertZeroSideEffects();
    });

    it('D: Incomplete matching V2 rule returns invalid + missing_effective_gl (never confused with no_match)', async () => {
      const incompleteRule = makeRule({
        id: 'r-incomplete',
        transactionDirection: 'any',
        glAccountId: 'gl-a',
        debitGlAccountId: 'gl-a',
        creditGlAccountId: null,
      });

      const res = await consult(makeTx({ amount: 200 }), [incompleteRule], 'comp-1');
      expect(res).toMatchObject({
        engineMode: mode,
        status: 'invalid',
        matchedRuleId: null,
        glAccountId: null,
        evidence: { reason: 'missing_effective_gl' },
      });

      assertZeroSideEffects();
    });

    it('E: Zero amount / unknown direction returns invalid + invalid_direction with null winner & GL', async () => {
      const rule = makeRule({
        id: 'r-v2',
        glAccountId: 'gl-a',
        debitGlAccountId: 'gl-a',
        creditGlAccountId: 'gl-b',
      });

      const zeroRes = await consult(makeTx({ amount: 0 }), [rule], 'comp-1');
      expect(zeroRes).toMatchObject({
        engineMode: mode,
        status: 'invalid',
        matchedRuleId: null,
        glAccountId: null,
        evidence: { reason: 'invalid_direction' },
      });

      const nanRes = await consult(makeTx({ amount: Number.NaN }), [rule], 'comp-1');
      expect(nanRes).toMatchObject({
        engineMode: mode,
        status: 'invalid',
        matchedRuleId: null,
        glAccountId: null,
        evidence: { reason: 'invalid_direction' },
      });

      assertZeroSideEffects();
    });

    it('F: Unmatched description returns no_match', async () => {
      const rule = makeRule({ id: 'r-1' });
      const res = await consult(makeTx({ description: 'UNRELATED COFFEE SHOP' }), [rule], 'comp-1');
      expect(res).toMatchObject({
        engineMode: mode,
        status: 'no_match',
        matchedRuleId: null,
        glAccountId: null,
        evidence: { reason: 'no_match', candidateRuleIds: [] },
      });

      assertZeroSideEffects();
    });

    it('H & J & K: Deterministic parity with resolveImportRule and ZERO side effects on matched / no_match', async () => {
      const rule = makeRule({
        id: 'r-parity',
        transactionDirection: 'any',
        glAccountId: 'gl-a',
        debitGlAccountId: 'gl-a',
        creditGlAccountId: 'gl-b',
      });

      for (const amount of [-120, 340]) {
        vi.clearAllMocks();
        const tx = makeTx({ amount });
        const pureRes = await consult(tx, [rule], 'comp-1');
        assertZeroSideEffects();

        const execRes = await importResolver.resolveImportRule(tx, [rule], 'comp-1');
        expect(pureRes.status).toBe('matched');
        expect(pureRes.matchedRuleId).toBe(execRes.matchedRuleId);
        expect(pureRes.glAccountId).toBe(execRes.glAccountId);
      }

      vi.clearAllMocks();
      await consult(makeTx({ description: 'NO HIT' }), [rule], 'comp-1');
      assertZeroSideEffects();
    });
  });

  it('G: Real ambiguity preserves ambiguous status across precedence, v2, and legacy canonical mode (no arbitrary winner)', async () => {
    const tieRules = [
      makeRule({ id: 'r-tie-1', priority: 5, glAccountId: 'gl-1', debitGlAccountId: 'gl-1', creditGlAccountId: 'gl-1' }),
      makeRule({ id: 'r-tie-2', priority: 5, glAccountId: 'gl-2', debitGlAccountId: 'gl-2', creditGlAccountId: 'gl-2' }),
    ];

    for (const [mode, v2Enabled] of [
      ['precedence', false],
      ['v2', true],
      ['legacy', true],
    ] as const) {
      setEngineMode(mode, v2Enabled);
      const res = await consult(makeTx({ amount: -100 }), tieRules, 'comp-1');
      expect(res).toMatchObject({
        engineMode: mode,
        status: 'ambiguous',
        matchedRuleId: null,
        glAccountId: null,
        evidence: { reason: 'ambiguous' },
      });
      if (mode !== 'v2') {
        expect(res.evidence.candidateRuleIds).toEqual(expect.arrayContaining(['r-tie-1', 'r-tie-2']));
      }
      assertZeroSideEffects();
    }
  });

  it('I: BANK_RULE_ENGINE=v2 with RULE_ENGINE_V2_ENABLED=false returns unavailable + engine_disabled', async () => {
    setEngineMode('v2', false);
    const rule = makeRule({
      id: 'r-disabled',
      glAccountId: 'gl-a',
      debitGlAccountId: 'gl-a',
      creditGlAccountId: 'gl-b',
    });

    const res = await consult(makeTx({ amount: -100 }), [rule], 'comp-1');
    expect(res).toEqual({
      engineMode: 'v2',
      status: 'unavailable',
      matchedRuleId: null,
      glAccountId: null,
      evidence: {
        candidateRuleIds: [],
        reason: 'engine_disabled',
      },
    });
    assertZeroSideEffects();
  });
});
