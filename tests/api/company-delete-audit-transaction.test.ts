import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(), findCompany: vi.fn(), audit: vi.fn(), oldAudit: vi.fn(),
}));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/context-storage', () => ({ requireCurrentUserId: () => 'admin-1' }));
vi.mock('@/lib/uploads/logo-service', () => ({ saveLogo: vi.fn(), deleteLogo: vi.fn() }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: mocks.audit }));
vi.mock('@/lib/db', () => ({ db: {
  company: { findUnique: mocks.findCompany }, $transaction: mocks.transaction,
  auditLog: { create: mocks.oldAudit },
} }));

import { DELETE } from '@/app/api/admin/companies/[id]/route';

describe('company deletion audit transaction', () => {
  const id = 'synthetic-company';
  let pending: { deleted: boolean; audited: boolean };
  let committed: typeof pending;
  const others = [
    'knowledgeAudit', 'pendingApproval', 'companyKnowledge', 'bankTransaction', 'journalEntry',
    'ruleExecutionAudit', 'bankRule', 'bankStatement', 'bankAccount', 'entityContext',
    'fiscalPeriod', 'glAccount', 'reconciliationPeriod', 'companyMember', 'systemMemory',
  ];
  const tx = {
    ...Object.fromEntries(others.map(name => [name, { deleteMany: vi.fn() }])),
    $queryRaw: vi.fn(),
    company: { delete: vi.fn(async () => { pending.deleted = true; }) },
  };

  function request() {
    return DELETE(new NextRequest('http://localhost/api/admin/companies/' + id, { method: 'DELETE' }), {
      params: Promise.resolve({ id }),
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    pending = { deleted: false, audited: false };
    committed = { ...pending };
    mocks.findCompany.mockResolvedValue({ id, legalName: 'Fictional company' });
    mocks.transaction.mockImplementation(async run => {
      await run(tx);
      committed = { ...pending };
    });
    mocks.audit.mockReset().mockImplementation(async (_data, client) => {
      expect(client).toBe(tx);
      expect(pending.deleted).toBe(true);
      expect(committed.deleted).toBe(false);
      pending.audited = true;
    });
  });

  it('records the operator and company before committing the deletion', async () => {
    const result = await request();
    expect(result.status).toBe(200);
    expect(committed).toEqual({ deleted: true, audited: true });
    expect(mocks.audit).toHaveBeenCalledExactlyOnceWith({
      companyId: id, entityId: id, userId: 'admin-1', action: 'delete_company',
      entity: 'Company', details: JSON.stringify({ permanent: true }),
    }, tx, 1);
    expect(mocks.oldAudit).not.toHaveBeenCalled();
  });

  it('does not commit any deletion if the audit fails', async () => {
    const failure = new Error('Synthetic audit failure');
    mocks.audit.mockRejectedValueOnce(failure);
    await expect(request()).rejects.toBe(failure);
    expect(tx.company.delete).toHaveBeenCalledTimes(1);
    expect(committed).toEqual({ deleted: false, audited: false });
    expect(mocks.oldAudit).not.toHaveBeenCalled();
  });
});
