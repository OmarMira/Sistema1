import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  findAccount: vi.fn(),
  transaction: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: { bankAccount: { findFirst: mocks.findAccount }, $transaction: mocks.transaction },
}));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/context-storage', () => ({
  requireCompanyContext: () => ({ companyId: 'company-1', userId: 'user-1' }),
}));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: vi.fn() }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: vi.fn() }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: mocks.audit }));
vi.mock('@/lib/fiscal-period-guard', () => ({ assertActiveFiscalPeriod: vi.fn() }));
vi.mock('@/lib/timing', () => ({ withTiming: (fn: unknown) => fn }));
vi.mock('@/lib/services/journal-entry.service', () => ({ JournalEntryService: {} }));
vi.mock('@/lib/journal-chain', () => ({ appendEntryToJournalChain: vi.fn() }));
vi.mock('@/lib/services/transaction-invariants', () => ({
  lockBankTransactionsForDecision: vi.fn(),
  loadPendingHumanDecisionRefs: () => ({ transactionIds: [], importHashes: [] }),
}));

import { POST } from '@/app/api/reconciliation/route';

describe('manual reconciliation audit', () => {
  let persisted: { reconciled: boolean; auditCount: number };
  let tx: {
    bankTransaction: { findFirst: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
  };

  beforeEach(() => {
    vi.resetAllMocks();
    persisted = { reconciled: false, auditCount: 0 };
    const pending = { ...persisted };
    mocks.findAccount.mockResolvedValue({ glAccountId: 'bank-gl' });
    tx = {
      bankTransaction: {
        findFirst: vi.fn().mockResolvedValue({ id: 'bank-tx', date: new Date('2025-03-15') }),
        update: vi.fn(async ({ data }) => { pending.reconciled = data.isReconciled; }),
      },
    };
    mocks.audit.mockImplementation(async (_data, auditTx) => {
      expect(auditTx).toBe(tx);
      expect(pending.reconciled).toBe(true);
      expect(persisted.reconciled).toBe(false);
      pending.auditCount++;
    });
    mocks.transaction.mockImplementation(async (run) => {
      await run(tx);
      persisted = { ...pending };
    });
  });

  function request() {
    return new NextRequest('http://localhost/api/reconciliation', {
      method: 'POST',
      body: JSON.stringify({
        companyId: 'company-1',
        bankAccountId: 'bank-account',
        transactions: [{ id: 'bank-tx' }],
        createJournalEntries: false,
      }),
    });
  }

  it('commits the reconciliation and its audit together', async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(persisted).toEqual({ reconciled: true, auditCount: 1 });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.audit).toHaveBeenCalledExactlyOnceWith({
      companyId: 'company-1',
      userId: 'user-1',
      action: 'reconcile_transactions',
      entity: 'BankTransaction',
      details: JSON.stringify({ bankAccountId: 'bank-account', count: 1, journalEntriesCreated: 0 }),
    }, tx, 1);
  });

  it('discards the reconciliation when the audit cannot be saved', async () => {
    const error = new Error('Synthetic audit write failure');
    mocks.audit.mockImplementationOnce(async (_data, auditTx) => {
      expect(auditTx).toBe(tx);
      throw error;
    });
    await expect(POST(request())).rejects.toBe(error);
    expect(tx.bankTransaction.update).toHaveBeenCalledOnce();
    expect(persisted).toEqual({ reconciled: false, auditCount: 0 });
  });
});
