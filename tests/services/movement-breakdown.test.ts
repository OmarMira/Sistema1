import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  db: {
    $transaction: vi.fn(),
    bankTransaction: { findFirst: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    glAccount: { findMany: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    journalEntry: { create: vi.fn() },
    bankRule: { create: vi.fn(), createMany: vi.fn(), update: vi.fn(), updateMany: vi.fn(), upsert: vi.fn(), delete: vi.fn(), deleteMany: vi.fn() },
    pendingApproval: { findFirst: vi.fn() },
    journalLine: { aggregate: vi.fn() },
  },
  chain: vi.fn(), fiscal: vi.fn(), trace: vi.fn(),
}));
vi.mock('@/lib/db', () => ({ db: mocks.db }));
vi.mock('@/lib/fiscal-period-guard', () => ({ assertActiveFiscalPeriod: mocks.fiscal }));
vi.mock('@/lib/journal-chain', () => ({ appendEntryToJournalChain: mocks.chain }));
vi.mock('@/lib/final-decision-trace', () => ({ recordFinalDecisionTrace: mocks.trace }));
import { submitMovementBreakdown, requiresMovementBreakdown } from '@/lib/services/movement-breakdown';
import { reclassifyTransaction } from '@/lib/services/transaction-reclassification.service';
import { MemoryAdapter } from '@/memory/adapter';
import { createAdapter } from '@/memory/classification-knowledge';
import { db } from '@/lib/db';

const tx = {
  id: 'payment', description: 'Pago préstamo capital e intereses', amount: -100,
  date: new Date('2026-01-15'), isReconciled: false, isIgnored: false,
  glAccountId: null, matchedRuleId: null, journalEntryId: null,
  statement: { bankAccount: { glAccountId: 'bank' } },
};
const answer = {
  principal: { glAccountId: 'loan', amount: '80.00' },
  interest: { glAccountId: 'interest', amount: '20.00' },
};
const submit = (breakdown: unknown = answer) => submitMovementBreakdown('company', 'payment', breakdown);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.db.$transaction.mockImplementation(async (fn: any) => fn(mocks.db));
  mocks.db.pendingApproval.findFirst.mockResolvedValue(null);
  mocks.db.bankTransaction.findFirst.mockResolvedValue(structuredClone(tx));
  mocks.db.bankTransaction.updateMany.mockResolvedValue({ count: 1 });
  mocks.db.bankTransaction.update.mockResolvedValue({ id: 'payment', journalEntryId: 'entry' });
  mocks.db.glAccount.findMany.mockImplementation(async args => [
    { id: 'loan', code: 'CUSTOM-L', name: 'Loan' },
    { id: 'interest', code: 'CUSTOM-I', name: 'Interest' },
    { id: 'bank', code: 'CUSTOM-B', name: 'Bank' },
  ].filter(account => args.where.id.in.includes(account.id)));
  mocks.db.glAccount.findFirst.mockResolvedValue({ id: 'loan', companyId: 'company', isActive: true });
  mocks.db.glAccount.findUnique.mockResolvedValue({ normalBalance: 'debit', companyId: 'company' });
  mocks.db.journalLine.aggregate.mockResolvedValue({ _sum: { debit: 0, credit: 0 } });
  mocks.db.journalEntry.create.mockResolvedValue({ id: 'entry' });
});
const expectNoWrites = () => {
  expect(mocks.db.bankTransaction.updateMany).not.toHaveBeenCalled();
  expect(mocks.db.bankTransaction.update).not.toHaveBeenCalled();
  expect(mocks.db.journalEntry.create).not.toHaveBeenCalled();
  expect(mocks.db.glAccount.update).not.toHaveBeenCalled();
  expect(mocks.chain).not.toHaveBeenCalled();
  expect(mocks.trace).not.toHaveBeenCalled();
};

describe('Individual movement clarification', () => {
  it('no-learning boundary: rejects memory-adapter or rule writes even when errors are swallowed', async () => {
    const adapterWrites = ['record', 'relate', 'update', 'evolve', 'forget', 'confirm', 'reject', 'updateConfidence'] as const;
    const guards = [
      ...adapterWrites.map(method => vi.spyOn(MemoryAdapter.prototype, method)),
      ...Object.keys(mocks.db.bankRule).map(method => vi.spyOn(mocks.db.bankRule, method as keyof typeof mocks.db.bankRule)),
    ];
    const rejectWrite = () => { throw new Error('Forbidden learning or rule write'); };
    const assertNoLearningWrites = () => {
      for (const guard of guards) expect(guard).not.toHaveBeenCalled();
    };
    try {
      for (const guard of guards) guard.mockImplementation(rejectWrite);
      // Negative controls prove each real boundary is instrumented. Swallow
      // the error as best-effort learning might: the assertion must still fail.
      const adapter = createAdapter(mocks.db as unknown as Parameters<typeof createAdapter>[0], fn => mocks.db.$transaction(fn));
      const targets = [
        ...adapterWrites.map(method => () => Reflect.apply(adapter[method], adapter, [])),
        ...Object.keys(mocks.db.bankRule).map(method => () => Reflect.apply(db.bankRule[method as keyof typeof mocks.db.bankRule], db.bankRule, [])),
      ];
      for (const [index, guard] of guards.entries()) {
        try { targets[index]!(); } catch { /* deliberately swallowed */ }
        expect(guard).toHaveBeenCalledTimes(1);
        expect(assertNoLearningWrites).toThrow();
        guard.mockClear();
      }
      assertNoLearningWrites();
      await expect(submit()).resolves.toEqual({ transactionId: 'payment', glAccountId: 'loan', journalEntryId: 'entry' });
      expect(mocks.db.journalEntry.create).toHaveBeenCalledTimes(1);
      expect(mocks.trace).toHaveBeenCalledTimes(1);
      assertNoLearningWrites();
    } finally {
      for (const guard of guards) guard.mockRestore();
    }
  });
  it('prevents the existing single-account authority from bypassing a pending breakdown', async () => {
    const outcome = await reclassifyTransaction({ companyId: 'company', transactionId: 'payment', glAccountId: 'loan' })
      .catch(error => ({ error }));
    expect(mocks.db.$transaction).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ error: { code: 'BREAKDOWN_REQUIRED' } });
    expectNoWrites();
  });
  it('asks for mixed or unspecified loan payments, not ordinary expenses or explicit interest only', () => {
    expect(requiresMovementBreakdown('Pago capital e intereses')).toBe(true);
    expect(requiresMovementBreakdown('Cuota préstamo ACME')).toBe(true);
    expect(requiresMovementBreakdown('LOAN PAYMENT ACME')).toBe(true);
    expect(requiresMovementBreakdown('INTERÉS PRÉSTAMO ACME')).toBe(false);
    expect(requiresMovementBreakdown('Office supplies')).toBe(false);
  });

  it.each([undefined, null, {}, { ...answer, interest: { glAccountId: 'interest', amount: '19.99' } },
    { ...answer, interest: { glAccountId: 'interest', amount: '-20' } },
    { ...answer, interest: { glAccountId: 'interest', amount: '20.001' } },
    { ...answer, interest: { glAccountId: 'interest', amount: 'garbage' } },
  ])('leaves unanswered/invalid breakdown pending, with no accounting or learning writes (%j)', async (value) => {
    await expect(submitMovementBreakdown('company', 'payment', value)).rejects.toThrow();
    expectNoWrites();
  });

  it.each(['isReconciled', 'isIgnored', 'glAccountId', 'matchedRuleId', 'journalEntryId'])('does not modify a protected movement (%s)', async (field) => {
    mocks.db.bankTransaction.findFirst.mockResolvedValue({ ...tx, [field]: field.startsWith('is') ? true : 'existing' });
    await expect(submit()).rejects.toThrow();
    expectNoWrites();
  });

  it('rejects foreign/inactive accounts before writes and scopes the transaction and catalog to the tenant', async () => {
    mocks.db.glAccount.findMany.mockResolvedValue([{ id: 'loan' }, { id: 'bank' }]);
    await expect(submit()).rejects.toThrow();
    expectNoWrites();
    expect(mocks.db.bankTransaction.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'payment', statement: { bankAccount: { companyId: 'company' } } },
    }));
    expect(mocks.db.glAccount.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ companyId: 'company', isActive: true }),
    }));
  });

  it('uses the exact user amounts and active company accounts, writes one balanced entry, no universal account fallback', async () => {
    await expect(submit()).resolves.toEqual({ transactionId: 'payment', glAccountId: 'loan', journalEntryId: 'entry' });
    expect(mocks.db.journalEntry.create).toHaveBeenCalledTimes(1);
    const lines = mocks.db.journalEntry.create.mock.calls[0][0].data.lines.create;
    expect(lines).toEqual([
      expect.objectContaining({ glAccountId: 'bank', debit: 0, credit: 100 }),
      expect.objectContaining({ glAccountId: 'loan', debit: 80, credit: 0 }),
      expect.objectContaining({ glAccountId: 'interest', debit: 20, credit: 0 }),
    ]);
    expect(mocks.chain).toHaveBeenCalledWith(mocks.db, { companyId: 'company', entryId: 'entry' });
    expect(mocks.trace).toHaveBeenCalledTimes(1);
  });

  it('does not bypass a pending AI proposal', async () => {
    mocks.db.bankTransaction.findFirst.mockResolvedValue({ ...tx, importHash: 'hash' });
    mocks.db.pendingApproval.findFirst.mockResolvedValue({ id: 'pending' });
    await expect(submit()).rejects.toThrow('pending AI proposal');
    expectNoWrites();
  });

  it('accepts an explicitly confirmed zero component without inventing an account or a zero journal line', async () => {
    await expect(submit({ principal: { glAccountId: 'loan', amount: '100' }, interest: { amount: '0' } }))
      .resolves.toMatchObject({ glAccountId: 'loan' });
    const lines = mocks.db.journalEntry.create.mock.calls[0][0].data.lines.create;
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ glAccountId: 'loan', debit: 100, credit: 0 });
  });

  it('refuses a stale submission before creating an entry', async () => {
    mocks.db.bankTransaction.updateMany.mockResolvedValue({ count: 0 });
    await expect(submit()).rejects.toThrow();
    expect(mocks.db.journalEntry.create).not.toHaveBeenCalled();
    expect(mocks.chain).not.toHaveBeenCalled();
  });
});
