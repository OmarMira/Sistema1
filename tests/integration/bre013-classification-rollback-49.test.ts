import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { revertApplyRecord } from '@/lib/services/rollback-apply.service';
import { eligibleForClassificationWhere } from '@/lib/services/transaction-invariants';
import {
  createTestUser,
  createTestCompany,
  createTestCompanyMember,
  createTestGlAccount,
  createTestBankAccount,
  createTestBankStatement,
  createTestBankTransaction,
  clearDatabase,
} from '../helpers/factories';

const mockGetSessionUserId = vi.hoisted(() => vi.fn());

vi.mock('@/lib/sessions', () => ({
  getSessionUserId: mockGetSessionUserId,
}));

describe('4.9 - Apply posts the entry and rollback voids it (integration, accountexpress_test)', () => {
  beforeEach(async () => {
    await clearDatabase();
    mockGetSessionUserId.mockReset();
  });

  afterEach(async () => {
    await clearDatabase();
  });

  it('action=apply creates a durable record and posts the entry; rollback clears classification and voids it', async () => {
    const user = await createTestUser('class49@example.com');
    const company = await createTestCompany('Class Only 4.9');
    await createTestCompanyMember(user.id, company.id);
    mockGetSessionUserId.mockResolvedValue(user.id);

    const expenseGl = await createTestGlAccount({
      companyId: company.id,
      code: '6000',
      name: 'Expense',
      accountType: 'expense',
      normalBalance: 'debit',
    });
    const bankGl = await createTestGlAccount({
      companyId: company.id,
      code: '1000',
      name: 'Cash',
      accountType: 'asset',
      normalBalance: 'debit',
    });
    const bankAccount = await createTestBankAccount(company.id, bankGl.id);
    const statement = await createTestBankStatement(company.id, bankAccount.id);

    const tx = await createTestBankTransaction(company.id, statement.id, {
      date: '2025-06-15',
      amount: 100,
      description: 'CLASSIFY ONLY',
    });

    const rule = await db.bankRule.create({
      data: {
        companyId: company.id,
        name: 'Classify And Post Rule',
        conditionType: 'contains',
        conditionValue: 'CLASSIFY',
        transactionDirection: 'any',
        glAccountId: expenseGl.id,
        priority: 10,
        isActive: true,
      },
    });

    const initialExpense = await db.glAccount.findUniqueOrThrow({ where: { id: expenseGl.id } });
    const initialBank = await db.glAccount.findUniqueOrThrow({ where: { id: bankGl.id } });
    expect(Number(initialExpense.balance)).toBe(0);
    expect(Number(initialBank.balance)).toBe(0);

    // ── 1) action=apply via the REAL route ──
    const { POST: applyRoute } = await import('@/app/api/bank-rules/[id]/route');
    const applyReq = new NextRequest(
      `http://localhost/api/bank-rules/${rule.id}?companyId=${company.id}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'apply' }),
      },
    );
    const applyRes = await applyRoute(applyReq, { params: Promise.resolve({ id: rule.id }) });
    expect(applyRes.status).toBe(200);
    const applyBody = await applyRes.json();
    expect(applyBody.matched).toBe(1);

    // Durable record created, origin single-rule, state applied.
    const record = await db.ruleApplyRecord.findFirstOrThrow({ where: { companyId: company.id } });
    expect(record.origin).toBe('single-rule');
    expect(record.ruleId).toBe(rule.id);
    expect(record.state).toBe('applied');

    // Applying ALWAYS posts: one posted entry with its two lines, anchored to
    // the durable record so a rollback voids it with the classification.
    expect(await db.journalEntry.count({ where: { companyId: company.id } })).toBe(1);
    expect(await db.journalLine.count({ where: { entry: { companyId: company.id } } })).toBe(2);
    const entryPosted = await db.journalEntry.findFirstOrThrow({
      where: { companyId: company.id },
      include: { lines: true },
    });
    expect(entryPosted.status).toBe('posted');
    expect(entryPosted.ruleApplyRecordId).toBe(record.id);
    // Deposit (amount > 0): debit the bank account, credit the rule's account.
    expect(entryPosted.lines).toHaveLength(2);
    const debitLine = entryPosted.lines.find((l) => l.glAccountId === bankGl.id);
    const creditLine = entryPosted.lines.find((l) => l.glAccountId === expenseGl.id);
    expect(Number(debitLine?.debit)).toBe(100);
    expect(Number(debitLine?.credit)).toBe(0);
    expect(Number(creditLine?.debit)).toBe(0);
    expect(Number(creditLine?.credit)).toBe(100);

    // Transaction classified: glAccountId + matchedRuleId + ruleApplyRecordId,
    // and linked to the posted entry. journalLineId is the reconciliation-link
    // column (only the audit link route sets it), so it stays null here.
    let txApplied = await db.bankTransaction.findUniqueOrThrow({ where: { id: tx.id } });
    expect(txApplied.glAccountId).toBe(expenseGl.id);
    expect(txApplied.matchedRuleId).toBe(rule.id);
    expect(txApplied.ruleApplyRecordId).toBe(record.id);
    expect(txApplied.journalEntryId).toBe(entryPosted.id);
    expect(txApplied.journalLineId).toBeNull();

    // Posting moved the books: bank +100 (debit-normal), expense -100.
    const expenseApplied = await db.glAccount.findUniqueOrThrow({ where: { id: expenseGl.id } });
    const bankApplied = await db.glAccount.findUniqueOrThrow({ where: { id: bankGl.id } });
    expect(Number(bankApplied.balance)).toBe(100);
    expect(Number(expenseApplied.balance)).toBe(-100);

    const recordId = record.id;

    // ── 2) Rollback via the service (same engine the rollback route calls) ──
    const result = await revertApplyRecord(company.id, recordId, user.id);
    expect(result.status).toBe('reverted');

    // Record reverted.
    const recordPost = await db.ruleApplyRecord.findUniqueOrThrow({ where: { id: recordId } });
    expect(recordPost.state).toBe('reverted');

    // Classification cleared and journal unlinked; FK preserved (1-table model).
    const txPost = await db.bankTransaction.findUniqueOrThrow({ where: { id: tx.id } });
    expect(txPost.glAccountId).toBeNull();
    expect(txPost.matchedRuleId).toBeNull();
    expect(txPost.journalEntryId).toBeNull();
    expect(txPost.journalLineId).toBeNull();
    expect(txPost.ruleApplyRecordId).toBe(recordId);

    // The entry this apply posted is voided, not deleted: still one entry and
    // its two lines, still anchored to the reverted record.
    expect(await db.journalEntry.count({ where: { companyId: company.id } })).toBe(1);
    expect(await db.journalLine.count({ where: { entry: { companyId: company.id } } })).toBe(2);
    const entryPost = await db.journalEntry.findUniqueOrThrow({ where: { id: entryPosted.id } });
    expect(entryPost.status).toBe('void');
    expect(entryPost.ruleApplyRecordId).toBe(recordId);

    // Voiding the entry drives the recalculation back: balances identical to
    // initial (rollback compensates the posting, it does not leave it counted).
    const expensePost = await db.glAccount.findUniqueOrThrow({ where: { id: expenseGl.id } });
    const bankPost = await db.glAccount.findUniqueOrThrow({ where: { id: bankGl.id } });
    expect(Number(expensePost.balance)).toBe(Number(initialExpense.balance));
    expect(Number(bankPost.balance)).toBe(Number(initialBank.balance));

    // Exactly one RULE_REVERTED with the full filter.
    const revertAudits = await db.auditLog.count({
      where: {
        companyId: company.id,
        action: 'RULE_REVERTED',
        entity: 'RuleApplyRecord',
        entityId: recordId,
        userId: user.id,
      },
    });
    expect(revertAudits).toBe(1);

    // ── 3) Re-eligibility: the transaction matches the eligibility filter again ──
    const eligible = await db.bankTransaction.count({
      where: eligibleForClassificationWhere({ id: tx.id }),
    });
    expect(eligible).toBe(1);
  });
});