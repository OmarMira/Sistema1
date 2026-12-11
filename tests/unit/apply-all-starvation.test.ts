import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockDb = vi.hoisted(() => ({
  company: { findUnique: vi.fn() },
  bankRule: { findMany: vi.fn() },
  bankStatement: { findMany: vi.fn() },
  bankTransaction: { findMany: vi.fn() },
  entityContext: { findMany: vi.fn() },
  pendingApproval: { findMany: vi.fn() },
}));
vi.mock('@/lib/db', () => ({ db: mockDb }));
import { matchTransactions } from '@/lib/services/apply-all-engine';

const rule = {
  id: 'rule-gas', name: 'Gas', companyId: 'c1', priority: 1,
  conditionType: 'contains', conditionValue: 'gas', transactionDirection: 'debit',
  glAccountId: 'expense', debitGlAccountId: null, creditGlAccountId: null,
  conditions: null, isActive: true,
};
const row = (id: string, description: string) => ({
  id, description, statementId: 'statement', date: new Date('2026-01-01'), amount: -10,
  isReconciled: false, isIgnored: false, journalEntryId: null,
  matchedRuleId: null, glAccountId: null,
});

describe('Apply All progression through unmatched prefixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.company.findUnique.mockResolvedValue({ entityFirstMode: false, maxApplyTransactions: 2 });
    mockDb.bankRule.findMany.mockResolvedValue([rule]);
    mockDb.bankStatement.findMany.mockResolvedValue([{ id: 'statement', bankAccountId: 'bank' }]);
    mockDb.entityContext.findMany.mockResolvedValue([]);
    mockDb.pendingApproval.findMany.mockResolvedValue([]);
  });

  it('leaves a loan needing clarification pending while another movement proceeds', async () => {
    mockDb.bankRule.findMany.mockResolvedValue([{ ...rule, conditionValue: 'payment' }]);
    mockDb.bankTransaction.findMany.mockResolvedValue([
      row('01', 'Loan payment principal and interest'), row('02', 'Office payment'),
    ]);
    const result = await matchTransactions('c1');
    expect(result.transactions.map(tx => tx.id)).toEqual(['02']);
    expect(result.totalCount).toBe(1);
    expect(result.remaining).toBe(0);
  });

  it('reaches later matches across consecutive batches without consuming the cap on unmatched rows', async () => {
    const rows = [row('01', 'Unclassified alpha'), row('02', 'Unclassified beta'),
      row('03', 'GAS A'), row('04', 'GAS B'), row('05', 'GAS C')];
    const original = structuredClone(rows);
    mockDb.bankTransaction.findMany.mockResolvedValue(rows);

    const first = await matchTransactions('c1');
    expect(first.transactions.map(tx => tx.id)).toEqual(['03', '04']);
    expect(first.totalCount).toBe(2);
    expect(first.totalAmount).toBe(-20);
    expect(first.remaining).toBe(1);

    // A subsequent call sees the same unmatched prefix, but applied rows have
    // left the eligible set. Model that public database boundary, not a cursor.
    const applied = new Set(first.transactions.map(tx => tx.id));
    mockDb.bankTransaction.findMany.mockResolvedValue(rows.filter(tx => !applied.has(tx.id)));
    const second = await matchTransactions('c1');
    expect(second.transactions.map(tx => tx.id)).toEqual(['05']);
    expect(second.totalCount).toBe(1);
    expect(second.totalAmount).toBe(-10);
    expect(second.remaining).toBe(0);
    expect(rows).toEqual(original);
  });
});
