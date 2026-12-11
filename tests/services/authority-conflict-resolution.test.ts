import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  db: {
    $transaction: vi.fn(),
    pendingApproval: { findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
    bankTransaction: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    bankRule: { findMany: vi.fn() },
    memoryItem: { findFirst: vi.fn(), findMany: vi.fn() },
    glAccount: { findFirst: vi.fn() },
  },
  context: vi.fn(),
  requireRole: vi.fn(),
  requireEntitlement: vi.fn(),
  lockDecision: vi.fn(),
  consultRule: vi.fn(),
  matchPattern: vi.fn(),
  validateDirection: vi.fn(),
  fiscalGuard: vi.fn(),
  auditRetry: vi.fn(),
  reclassify: vi.fn(),
  issueGrant: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ db: mocks.db }));
vi.mock('@/lib/api-handler', () => ({
  apiHandler:
    (fn: (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>) =>
    (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) =>
      fn(req, ctx),
}));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: mocks.context }));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: mocks.requireRole }));
vi.mock('@/lib/module-entitlement-guard', () => ({
  requireModuleEntitlement: mocks.requireEntitlement,
}));
vi.mock('@/lib/services/transaction-invariants', async (orig) => {
  const actual = await orig<typeof import('@/lib/services/transaction-invariants')>();
  return {
    ...actual,
    lockBankTransactionsForDecision: mocks.lockDecision,
  };
});
vi.mock('@/lib/services/rule-precedence-import-resolver', () => ({
  consultActiveImportRule: mocks.consultRule,
}));
vi.mock('@/memory/classification-knowledge', async (orig) => {
  const actual = await orig<typeof import('@/memory/classification-knowledge')>();
  return {
    ...actual,
    matchAuthorizedPatternWithAuthority: mocks.matchPattern,
  };
});
vi.mock('@/lib/services/direction-validation', () => ({
  validateDirectionProfile: mocks.validateDirection,
}));
vi.mock('@/lib/fiscal-period-guard', () => ({
  assertActiveFiscalPeriod: mocks.fiscalGuard,
}));
vi.mock('@/lib/audit', () => ({
  createAuditLogWithRetry: mocks.auditRetry,
}));
vi.mock('@/lib/services/transaction-reclassification.service', () => ({
  reclassifyTransaction: mocks.reclassify,
  bindAuthorityConflictResolutionGrant: mocks.issueGrant,
}));

import { GET as listConflictsRoute } from '@/app/api/import/authority-conflicts/route';
import { POST as resolveConflictRoute } from '@/app/api/import/authority-conflicts/[approvalId]/resolve/route';
import { resolveAuthorityConflict } from '@/lib/services/authority-conflict-resolution.service';
import { IMPORT_AUTHORITY_CONFLICT_ACTION } from '@/lib/services/transaction-invariants';
import { ForbiddenError } from '@/lib/api-error';

function makePayload(overrides?: Partial<Record<string, unknown>>) {
  return {
    transactionId: 'tx_1',
    importHash: 'hash_1',
    statementId: 'stmt_1',
    bankAccountId: 'bank_1',
    companyId: 'comp_1',
    conflictReason: 'rule_vs_authorized_pattern',
    ruleCandidate: {
      engineMode: 'precedence',
      status: 'matched',
      matchedRuleId: 'rule_1',
      glAccountId: 'gl_rule',
      candidateRuleIds: ['rule_1'],
      reason: 'matched',
    },
    knowledgeCandidate: {
      kind: 's10_authorized_pattern',
      entityId: 'ent_1',
      memoryItemId: 'pat_1',
      authorizedPatternId: 'pat_1',
      glAccountId: 'gl_pat',
    },
    status: 'pending_human_decision',
    ...overrides,
  };
}

describe('Etapa 2B-2A — authority conflict resolution unit contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.context.mockReturnValue({ companyId: 'comp_1', userId: 'admin_1' });
    mocks.requireRole.mockResolvedValue(undefined);
    mocks.requireEntitlement.mockResolvedValue({ effectiveEnabled: true });
    mocks.db.$transaction.mockImplementation(async (fn: (tx: typeof mocks.db) => unknown) =>
      fn(mocks.db),
    );
    mocks.lockDecision.mockResolvedValue([]);
    mocks.validateDirection.mockResolvedValue(true);
    mocks.fiscalGuard.mockResolvedValue(undefined);
    mocks.auditRetry.mockResolvedValue({ id: 'audit_1' });
    mocks.reclassify.mockResolvedValue({
      status: 'OK',
      transaction: {
        id: 'tx_1',
        date: new Date('2025-04-01'),
        amount: -100,
        description: 'APEX LOAN 999',
        glAccountId: 'gl_rule',
        journalEntryId: 'je_1',
      },
      runPostCommitLearning: vi.fn(),
    });
    mocks.db.pendingApproval.findFirst.mockResolvedValue({
      id: 'app_1',
      companyId: 'comp_1',
      action: IMPORT_AUTHORITY_CONFLICT_ACTION,
      status: 'pending',
      requestedBy: 'admin_1',
      requestedAt: new Date('2025-04-01'),
      payload: makePayload(),
    });
    mocks.db.pendingApproval.updateMany.mockResolvedValue({ count: 1 });
    mocks.db.bankTransaction.findFirst.mockResolvedValue({
      id: 'tx_1',
      importHash: 'hash_1',
      statementId: 'stmt_1',
      date: new Date('2025-04-01'),
      amount: -100,
      description: 'APEX LOAN 999',
      reference: null,
      glAccountId: null,
      matchedRuleId: null,
      journalEntryId: null,
      isReconciled: false,
      isIgnored: false,
      statement: { bankAccountId: 'bank_1', bankAccount: { companyId: 'comp_1', glAccountId: 'gl_bank' } },
    });
    mocks.db.bankRule.findMany.mockResolvedValue([
      {
        id: 'rule_1',
        companyId: 'comp_1',
        name: 'Rule 1',
        isActive: true,
        priority: 10,
        conditionType: 'contains',
        conditionValue: 'APEX LOAN',
        transactionDirection: 'debit',
        glAccountId: 'gl_rule',
        debitGlAccountId: 'gl_rule',
        creditGlAccountId: null,
        conditions: [{ field: 'description', operator: 'contains', value: 'APEX LOAN' }],
      },
    ]);
    mocks.db.glAccount.findFirst.mockResolvedValue({
      id: 'gl_rule',
      companyId: 'comp_1',
      isActive: true,
    });
  });

  it('rejects non-executable decisions (MARK_OBSOLETE, CANCEL) and body authority fields with 400', async () => {
    for (const invalidBody of [
      { decision: 'MARK_OBSOLETE' },
      { decision: 'CANCEL', reason: 'nope' },
      { decision: 'APPLY_RULE', userId: 'forged_user' },
      { decision: 'APPLY_RULE', companyId: 'other_comp' },
      { decision: 'MANUAL_GL', glAccountId: 'gl_manual', learnTreatment: true },
      { decision: 'MANUAL_GL', glAccountId: 'gl_manual', confirmTreatmentForEntity: true },
    ]) {
      const req = new NextRequest('http://localhost/api/import/authority-conflicts/app_1/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(invalidBody),
      });
      const res = await resolveConflictRoute(req, { params: Promise.resolve({ approvalId: 'app_1' }) });
      expect(res.status).toBe(400);
      expect(mocks.db.$transaction).not.toHaveBeenCalled();
    }
  });

  it('enforces company_admin on POST while allowing employee/company_admin on GET', async () => {
    mocks.db.pendingApproval.findMany.mockResolvedValue([]);
    const getReq = new NextRequest('http://localhost/api/import/authority-conflicts', { method: 'GET' });
    const getRes = await listConflictsRoute(getReq, { params: Promise.resolve({}) });
    expect(getRes.status).toBe(200);
    expect(mocks.requireRole).toHaveBeenCalledWith('comp_1', ['company_admin', 'employee']);

    mocks.requireRole.mockRejectedValueOnce(new ForbiddenError('Forbidden'));
    const postReq = new NextRequest('http://localhost/api/import/authority-conflicts/app_1/resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'APPLY_RULE' }),
    });
    await expect(
      resolveConflictRoute(postReq, { params: Promise.resolve({ approvalId: 'app_1' }) }),
    ).rejects.toThrow('Forbidden');
    expect(mocks.requireRole).toHaveBeenLastCalledWith('comp_1', ['company_admin']);
  });

  it.each(['no_match', 'ambiguous', 'invalid', 'unavailable'] as const)(
    'returns CONFLICT_STALE without CAS or reclassification when APPLY_RULE live consultation is %s',
    async (status) => {
      mocks.consultRule.mockResolvedValue({
        engineMode: 'precedence',
        status,
        matchedRuleId: null,
        glAccountId: null,
        evidence: { candidateRuleIds: [], reason: status },
      });

      const result = await resolveAuthorityConflict({
        companyId: 'comp_1',
        userId: 'admin_1',
        approvalId: 'app_1',
        input: { decision: 'APPLY_RULE' },
      });

      expect(result.status).toBe('CONFLICT_STALE');
      expect(mocks.db.pendingApproval.updateMany).not.toHaveBeenCalled();
      expect(mocks.reclassify).not.toHaveBeenCalled();
      expect(mocks.auditRetry).not.toHaveBeenCalled();
    },
  );
});
