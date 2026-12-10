import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import type { RouteContext } from '@/lib/api-handler';

type PeriodUpdate = {
  status: string; completedAt: Date; statementBalance: number;
  bookBalance: number; difference: number; notes: string;
};
const mocks = vi.hoisted(() => ({
  role: vi.fn(), entitlement: vi.fn(),
  db: {
    bankAccount: { findFirst: vi.fn() },
    reconciliationPeriod: { findFirst: vi.fn(), update: vi.fn() },
    bankStatement: { findFirst: vi.fn() }, journalLine: { findMany: vi.fn() },
    bankTransaction: { count: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
    auditLog: { create: vi.fn() },
  },
}));
vi.mock('@/lib/db', () => ({ db: mocks.db }));
vi.mock('@/lib/api-handler', () => ({
  apiHandler: (handler: (request: NextRequest, context: RouteContext) => Promise<NextResponse>) =>
    async (request: NextRequest, context: RouteContext) => {
      try { return await handler(request, context); }
      catch { return NextResponse.json({ error: 'denied' }, { status: 403 }); }
    },
}));
vi.mock('@/lib/context-storage', () => ({
  requireCompanyContext: () => ({ companyId: 'tenant-test', userId: 'admin-test' }),
}));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: mocks.role }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: mocks.entitlement }));

import { POST } from '@/app/api/reconciliation/periods/route';

const context = { params: Promise.resolve({}) };
const request = (extra: Record<string, unknown> = {}) => new NextRequest('http://localhost/api/reconciliation/periods', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ bankAccountId: 'bank-test', action: 'complete', periodId: 'period-test', ...extra }),
});
const period = {
  id: 'period-test', companyId: 'tenant-test', bankAccountId: 'bank-test', userId: 'admin-test',
  status: 'open', notes: 'Existing note', statementBalance: 1, bookBalance: 2, difference: -1,
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.role.mockResolvedValue(undefined);
  mocks.entitlement.mockResolvedValue(undefined);
  mocks.db.bankAccount.findFirst.mockResolvedValue({
    id: 'bank-test', glAccountId: 'gl-test', balance: 100, glAccount: { id: 'gl-test', normalBalance: 'debit' },
  });
  mocks.db.reconciliationPeriod.findFirst.mockResolvedValue({ ...period });
  mocks.db.bankStatement.findFirst.mockResolvedValue({ closingBalance: 100 });
  mocks.db.journalLine.findMany.mockResolvedValue([{ debit: 130, credit: 30 }]);
  mocks.db.bankTransaction.count.mockResolvedValue(0);
  mocks.db.bankTransaction.findMany.mockResolvedValue([]);
  mocks.db.reconciliationPeriod.update.mockImplementation(async ({ data }: { data: PeriodUpdate }) => {
    // Reject unknown persistence fields just as the generated Prisma client does.
    expect(Object.keys(data).sort()).toEqual([
      'bookBalance', 'completedAt', 'difference', 'notes', 'statementBalance', 'status',
    ]);
    return { ...period, ...data };
  });
  mocks.db.auditLog.create.mockResolvedValue({ id: 'audit-test' });
});

describe('reconciliation completion with synthetic DB and auth', () => {
  it.each([
    { name: 'clean', balance: 100, count: 0, ids: [], notes: undefined, difference: 0 },
    { name: 'pending', balance: 125.25, count: 101, ids: ['tx-test-1', 'tx-test-2'], notes: 'Reviewed pending', difference: 25.25 },
  ])('completes a $name period and records its pending summary only in audit details', async ({ balance, count, ids, notes, difference }) => {
    mocks.db.bankStatement.findFirst.mockResolvedValue({ closingBalance: balance });
    mocks.db.bankTransaction.count.mockResolvedValue(count);
    mocks.db.bankTransaction.findMany.mockResolvedValue(ids.map(id => ({ id })));
    const res = await POST(request({ notes }), context);
    expect(res.status).toBe(200);
    const data = {
      status: 'completed', completedAt: expect.any(Date), statementBalance: balance,
      bookBalance: 100, difference, notes: notes || period.notes,
    };
    expect(mocks.db.reconciliationPeriod.update).toHaveBeenCalledExactlyOnceWith({ where: { id: 'period-test' }, data });
    const updated = mocks.db.reconciliationPeriod.update.mock.calls[0][0].data;
    expect(await res.json()).toEqual({ success: true, period: { ...period, ...updated, completedAt: updated.completedAt.toISOString() } });
    expect(mocks.db.auditLog.create).toHaveBeenCalledExactlyOnceWith({ data: {
      companyId: 'tenant-test', userId: 'admin-test', action: 'complete_reconciliation_period',
      entity: 'ReconciliationPeriod', entityId: 'period-test',
      details: JSON.stringify({
        statementBalance: balance, bookBalance: 100, difference,
        blockers: {
          difference: difference.toFixed(2), differenceInCents: Math.round(difference * 100),
          unmatchedCount: count, unmatchedTransactionIds: ids,
          unmatchedTransactionIdsTruncated: count > ids.length, periodCanClose: true,
        },
      }),
    } });
    expect(mocks.role).toHaveBeenCalledExactlyOnceWith('tenant-test', ['company_admin']);
    expect(mocks.entitlement).toHaveBeenCalledExactlyOnceWith('banking');
    expect(mocks.db.bankAccount.findFirst).toHaveBeenCalledWith({
      where: { id: 'bank-test', companyId: 'tenant-test' },
      include: { glAccount: { select: { id: true, normalBalance: true } } },
    });
    expect(mocks.db.reconciliationPeriod.findFirst).toHaveBeenCalledWith({
      where: { id: 'period-test', bankAccountId: 'bank-test', companyId: 'tenant-test', status: 'open' },
    });
    expect(mocks.db.journalLine.findMany).toHaveBeenCalledWith({ where: {
      glAccountId: 'gl-test', entry: { companyId: 'tenant-test', status: 'posted' },
    } });
    const unmatchedWhere = { statement: { bankAccountId: 'bank-test' }, isReconciled: false, isIgnored: false };
    expect(mocks.db.bankTransaction.count).toHaveBeenCalledExactlyOnceWith({ where: unmatchedWhere });
    expect(mocks.db.bankTransaction.findMany).toHaveBeenCalledExactlyOnceWith({
      where: unmatchedWhere, select: { id: true }, orderBy: [{ date: 'asc' }, { id: 'asc' }], take: 100,
    });
    expect(mocks.db.bankTransaction.updateMany).not.toHaveBeenCalled();
    expect(period).toEqual({
      id: 'period-test', companyId: 'tenant-test', bankAccountId: 'bank-test', userId: 'admin-test',
      status: 'open', notes: 'Existing note', statementBalance: 1, bookBalance: 2, difference: -1,
    });
  });

  it.each(['role', 'entitlement'] as const)('preserves the %s gate without reading or persisting data', async gate => {
    mocks[gate].mockRejectedValue(new Error('denied'));
    const res = await POST(request(), context);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'denied' });
    for (const model of Object.values(mocks.db)) {
      for (const operation of Object.values(model)) expect(operation).not.toHaveBeenCalled();
    }
  });

  it('preserves tenant-scoped account rejection without completion or audit writes', async () => {
    mocks.db.bankAccount.findFirst.mockResolvedValue(null);
    const res = await POST(request({ companyId: 'other-tenant' }), context);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Bank account not found' });
    expect(mocks.db.bankAccount.findFirst.mock.calls[0][0].where).toEqual({ id: 'bank-test', companyId: 'tenant-test' });
    expect(mocks.db.reconciliationPeriod.findFirst).not.toHaveBeenCalled();
    expect(mocks.db.reconciliationPeriod.update).not.toHaveBeenCalled();
    expect(mocks.db.auditLog.create).not.toHaveBeenCalled();
    expect(mocks.db.bankTransaction.updateMany).not.toHaveBeenCalled();
  });
});
