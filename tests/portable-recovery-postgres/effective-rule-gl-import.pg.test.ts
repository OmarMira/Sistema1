import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { ImportService } from '@/lib/services/import.service';
import { JournalEntryService } from '@/lib/services/journal-entry.service';
import { FINAL_DECISION_SOURCE_ACTION } from '@/lib/final-decision-trace';
import {
  clearDatabase,
  createTestBankAccount,
  createTestBankStatement,
  createTestBankTransaction,
  createTestCompany,
  createTestCompanyMember,
  createTestGlAccount,
  createTestUser,
} from '../helpers/factories';

const ENGINE_MODES = ['legacy', 'precedence', 'v2'] as const;

describe('Effective GL resolution on real statement import (V2 any bifurcated — disposable PG)', () => {
  const prevEnv = {
    BANK_RULE_ENGINE: process.env.BANK_RULE_ENGINE,
    RULE_ENGINE_V2_ENABLED: process.env.RULE_ENGINE_V2_ENABLED,
    RULE_ENGINE_ADAPTER_ENABLED: process.env.RULE_ENGINE_ADAPTER_ENABLED,
  };

  beforeEach(async () => {
    await clearDatabase();
  });

  afterEach(async () => {
    process.env.BANK_RULE_ENGINE = prevEnv.BANK_RULE_ENGINE;
    process.env.RULE_ENGINE_V2_ENABLED = prevEnv.RULE_ENGINE_V2_ENABLED;
    process.env.RULE_ENGINE_ADAPTER_ENABLED = prevEnv.RULE_ENGINE_ADAPTER_ENABLED;
    await clearDatabase();
  });

  it.each(ENGINE_MODES)(
    'mode=%s: debit posts to GL-A (debitGlAccountId) and credit posts to GL-B (creditGlAccountId) even with legacy glAccountId=GL-A',
    async (mode) => {
      process.env.BANK_RULE_ENGINE = mode;
      process.env.RULE_ENGINE_V2_ENABLED = mode === 'v2' ? 'true' : 'false';
      process.env.RULE_ENGINE_ADAPTER_ENABLED = mode === 'precedence' ? 'true' : 'false';

      const user = await createTestUser(`v2-gl-${mode}@example.com`);
      const company = await createTestCompany(`V2 GL Co ${mode}`);
      await createTestCompanyMember(user.id, company.id);

      const glBank = await createTestGlAccount({
        companyId: company.id,
        code: '1010',
        name: 'Bank Cash',
        accountType: 'asset',
        normalBalance: 'debit',
      });
      const glDebitA = await createTestGlAccount({
        companyId: company.id,
        code: '6050',
        name: 'Vendor Expense A',
        accountType: 'expense',
        normalBalance: 'debit',
      });
      const glCreditB = await createTestGlAccount({
        companyId: company.id,
        code: '4050',
        name: 'Refund / Income B',
        accountType: 'revenue',
        normalBalance: 'credit',
      });
      const bankAccount = await createTestBankAccount(company.id, glBank.id, `Main Bank ${mode}`);

      // Historical statement + transaction + posted journal entry must remain untouched
      const oldStatement = await createTestBankStatement(company.id, bankAccount.id);
      const oldTx = await createTestBankTransaction(company.id, oldStatement.id, {
        date: '2025-03-10',
        description: 'HISTORICAL ENTRY',
        amount: -80,
      });
      const oldJeId = await db.$transaction(async (tx) => {
        const jeId = await JournalEntryService.createFromBankTransaction(tx as never, {
          bankTxId: oldTx.id,
          bankTxDate: oldTx.date,
          bankTxAmount: -80,
          bankTxDescription: oldTx.description,
          bankGlAccountId: glBank.id,
          counterpartyGlAccountId: glDebitA.id,
          companyId: company.id,
          skipRecalculate: true,
        });
        await tx.bankTransaction.update({
          where: { id: oldTx.id },
          data: { glAccountId: glDebitA.id },
        });
        return jeId!;
      });

      // Active V2 any bifurcated rule storing glAccountId = GL-A (exactly how API stores it)
      const rule = await db.bankRule.create({
        data: {
          companyId: company.id,
          name: 'ACME Dual Direction Rule',
          conditionType: 'contains',
          conditionValue: 'ACME DUAL',
          transactionDirection: 'any',
          glAccountId: glDebitA.id,
          debitGlAccountId: glDebitA.id,
          creditGlAccountId: glCreditB.id,
          conditions: [{ field: 'description', operator: 'contains', value: 'ACME DUAL' }],
          priority: 10,
          isActive: true,
        },
      });

      const csv = [
        'Date,Description,Amount',
        '2025-04-01,ACME DUAL OUTFLOW,-150.00',
        '2025-04-02,ACME DUAL INFLOW,220.00',
      ].join('\n');

      const importResult = await ImportService.importFile({
        companyId: company.id,
        bankAccountId: bankAccount.id,
        fileName: `v2-gl-${mode}.csv`,
        extension: 'csv',
        buffer: Buffer.from(csv, 'utf8'),
        content: csv,
        userId: user.id,
      });

      expect(importResult.transactionCount).toBe(2);
      expect(importResult.autoCategorizedCount).toBe(2);

      const importedTxs = await db.bankTransaction.findMany({
        where: { statementId: importResult.statementId },
        orderBy: { date: 'asc' },
      });
      expect(importedTxs).toHaveLength(2);

      const debitTx = importedTxs.find((t) => Number(t.amount) < 0)!;
      const creditTx = importedTxs.find((t) => Number(t.amount) > 0)!;

      expect(debitTx.glAccountId).toBe(glDebitA.id);
      expect(debitTx.matchedRuleId).toBe(rule.id);
      expect(debitTx.journalEntryId).not.toBeNull();

      expect(creditTx.glAccountId).toBe(glCreditB.id);
      expect(creditTx.matchedRuleId).toBe(rule.id);
      expect(creditTx.journalEntryId).not.toBeNull();
      expect(creditTx.journalEntryId).not.toBe(debitTx.journalEntryId);

      // Verify balanced JournalEntries and counterparty GL accounts
      const debitJe = await db.journalEntry.findUniqueOrThrow({
        where: { id: debitTx.journalEntryId! },
        include: { lines: true },
      });
      expect(debitJe.lines).toHaveLength(2);
      expect(debitJe.lines.find((l) => l.glAccountId === glDebitA.id)?.debit.toString()).toBe('150');
      expect(debitJe.lines.find((l) => l.glAccountId === glBank.id)?.credit.toString()).toBe('150');

      const creditJe = await db.journalEntry.findUniqueOrThrow({
        where: { id: creditTx.journalEntryId! },
        include: { lines: true },
      });
      expect(creditJe.lines).toHaveLength(2);
      expect(creditJe.lines.find((l) => l.glAccountId === glCreditB.id)?.credit.toString()).toBe('220');
      expect(creditJe.lines.find((l) => l.glAccountId === glBank.id)?.debit.toString()).toBe('220');

      // No duplicate journal entries beyond historical + 2 imported
      const allJeCount = await db.journalEntry.count({ where: { companyId: company.id } });
      expect(allJeCount).toBe(3);

      // FINAL_DECISION_SOURCE traces preserve 'RULE' with matchedRuleId
      const traces = await db.auditLog.findMany({
        where: {
          companyId: company.id,
          action: FINAL_DECISION_SOURCE_ACTION,
          entityId: { in: [debitTx.id, creditTx.id] },
        },
      });
      expect(traces).toHaveLength(2);
      for (const trace of traces) {
        expect(JSON.parse(trace.details ?? '{}')).toMatchObject({
          source: 'RULE',
          matchedRuleId: rule.id,
        });
      }

      // Historical row and JournalEntry remain untouched
      const reloadedOldTx = await db.bankTransaction.findUniqueOrThrow({ where: { id: oldTx.id } });
      expect(reloadedOldTx.glAccountId).toBe(glDebitA.id);
      expect(reloadedOldTx.journalEntryId).toBe(oldJeId);
    },
  );
});
