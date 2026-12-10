import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { requestContext } from '@/lib/context-storage';
import {
  createAdapter,
  ENTITY_BEHAVIOR_MEANING_TYPE,
  recordEntityBehaviorMeaning,
  resolveEntityBehaviorMeaning,
  learnEntityTreatment,
  lookupTreatment,
} from '@/memory/classification-knowledge';
import {
  createTestBankAccount,
  createTestBankStatement,
  createTestBankTransaction,
  createTestCompany,
  createTestCompanyMember,
  createTestGlAccount,
  createTestUser,
} from '../helpers/factories';
import { clearDatabase } from '../helpers/factories';

async function snapshotAccountingSideEffects() {
  const [bankRule, bankTransaction, journalEntry, journalLine, ruleApplyRecord] = await Promise.all([
    db.bankRule.count(),
    db.bankTransaction.count(),
    db.journalEntry.count(),
    db.journalLine.count(),
    db.ruleApplyRecord.count(),
  ]);
  return { bankRule, bankTransaction, journalEntry, journalLine, ruleApplyRecord };
}

describe('BR-04 Phase 1 — Entity Behavior Meaning on disposable PostgreSQL (Cases A–J)', () => {
  let companyId: string;
  let userId: string;
  let entityId: string;
  let glLoanId: string;
  let glInsuranceId: string;
  let glCreditId: string;
  let glLeaseId: string;
  let bankAccountAId: string;
  let bankAccountBId: string;

  const runTx = <R>(fn: Parameters<typeof db.$transaction>[0]) =>
    db.$transaction(fn as never) as unknown as Promise<R>;

  beforeEach(async () => {
    await clearDatabase();
    const user = await createTestUser('br04-phase1@example.com');
    const company = await createTestCompany('BR04 Phase 1 Corp');
    await createTestCompanyMember(user.id, company.id);

    const glBank = await createTestGlAccount({
      companyId: company.id,
      code: '1010',
      name: 'Checking Bank',
      accountType: 'asset',
      normalBalance: 'debit',
    });
    const glLoan = await createTestGlAccount({
      companyId: company.id,
      code: '2040',
      name: 'Auto Loan Payable',
      accountType: 'liability',
      normalBalance: 'credit',
    });
    const glInsurance = await createTestGlAccount({
      companyId: company.id,
      code: '6050',
      name: 'Auto Insurance Expense',
      accountType: 'expense',
      normalBalance: 'debit',
    });
    const glCredit = await createTestGlAccount({
      companyId: company.id,
      code: '4010',
      name: 'Vendor Rebates Revenue',
      accountType: 'revenue',
      normalBalance: 'credit',
    });
    const glLease = await createTestGlAccount({
      companyId: company.id,
      code: '6060',
      name: 'Vehicle Lease Expense',
      accountType: 'expense',
      normalBalance: 'debit',
    });

    const bankA = await createTestBankAccount(company.id, glBank.id, 'Bank A');
    const bankB = await createTestBankAccount(company.id, glBank.id, 'Bank B');
    const stmt = await createTestBankStatement(company.id, bankA.id);
    await createTestBankTransaction(company.id, stmt.id, {
      date: '2025-03-10',
      amount: -450,
      description: 'TOYOTA FINANCIAL LOAN 001',
    });

    const entity = await db.companyKnowledge.create({
      data: {
        companyId: company.id,
        type: 'COMPANY',
        canonicalName: 'Toyota',
        aliases: ['TOYOTA FINANCIAL LOAN', 'TOYOTA INSURANCE'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });

    companyId = company.id;
    userId = user.id;
    entityId = entity.id;
    glLoanId = glLoan.id;
    glInsuranceId = glInsurance.id;
    glCreditId = glCredit.id;
    glLeaseId = glLease.id;
    bankAccountAId = bankA.id;
    bankAccountBId = bankB.id;
  });

  afterEach(async () => {
    await clearDatabase();
  });

  const withHumanSession = <T>(fn: () => Promise<T>) =>
    requestContext.run({ companyId, userId }, fn);

  it('A–I: coexists multi-behavior, serializes concurrent confirmations with pg_advisory_xact_lock, blocks conflicts, separates tentative, and produces zero accounting side effects', async () => {
    const beforeSnapshot = await snapshotAccountingSideEffects();

    // E + D: 3 concurrent identical confirmations create exactly ONE row via pg_advisory_xact_lock
    const concurrent = await withHumanSession(() =>
      Promise.all([
        recordEntityBehaviorMeaning(runTx, {
          companyId,
          entityId,
          direction: 'debit',
          intent: 'LOAN_PAYMENT',
          scope: { level: 'company', bankAccountId: null },
          criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA FINANCIAL LOAN' }],
          glAccountId: glLoanId,
          evidence: { transactionIds: ['tx-1'], observedDescriptions: ['TOYOTA FINANCIAL LOAN 001'] },
        }),
        recordEntityBehaviorMeaning(runTx, {
          companyId,
          entityId,
          direction: 'debit',
          intent: 'LOAN_PAYMENT',
          scope: { level: 'company', bankAccountId: null },
          criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA FINANCIAL LOAN' }],
          glAccountId: glLoanId,
          evidence: { transactionIds: ['tx-2'], observedDescriptions: ['TOYOTA FINANCIAL LOAN 002'] },
        }),
        recordEntityBehaviorMeaning(runTx, {
          companyId,
          entityId,
          direction: 'debit',
          intent: 'LOAN_PAYMENT',
          scope: { level: 'company', bankAccountId: null },
          criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA FINANCIAL LOAN' }],
          glAccountId: glLoanId,
          evidence: { transactionIds: ['tx-3'], observedDescriptions: ['TOYOTA FINANCIAL LOAN 003'] },
        }),
      ]),
    );

    const created = concurrent.filter((r) => r.status === 'CREATED');
    const unchanged = concurrent.filter((r) => r.status === 'UNCHANGED');
    expect(created).toHaveLength(1);
    expect(unchanged).toHaveLength(2);
    const ids = new Set(concurrent.map((r) => ('itemId' in r ? r.itemId : '')));
    expect(ids.size).toBe(1);

    // D: subsequent identical repeat also UNCHANGED, same itemId, zero new versions
    const repeat = await withHumanSession(() =>
      recordEntityBehaviorMeaning(runTx, {
        companyId,
        entityId,
        direction: 'debit',
        intent: 'LOAN_PAYMENT',
        scope: { level: 'company', bankAccountId: null },
        criteria: [{ field: 'description', operator: 'contains', value: 'toyota financial loan' }],
        glAccountId: glLoanId,
        evidence: { transactionIds: ['tx-1'], observedDescriptions: ['TOYOTA FINANCIAL LOAN 001'] },
      }),
    );
    expect(repeat.status).toBe('UNCHANGED');
    if (repeat.status === 'UNCHANGED' && created[0].status === 'CREATED') {
      expect(repeat.itemId).toBe(created[0].itemId);
    }

    // F: different GL on exact same behavior key returns CONFLICT without overwrite
    const conflict = await withHumanSession(() =>
      recordEntityBehaviorMeaning(runTx, {
        companyId,
        entityId,
        direction: 'debit',
        intent: 'LOAN_PAYMENT',
        scope: { level: 'company', bankAccountId: null },
        criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA FINANCIAL LOAN' }],
        glAccountId: glInsuranceId,
        evidence: { transactionIds: ['tx-9'], observedDescriptions: ['TOYOTA FINANCIAL LOAN 009'] },
      }),
    );
    expect(conflict.status).toBe('CONFLICT');

    // A: insurance behavior in same entity + direction (debit) coexists cleanly
    const insurance = await withHumanSession(() =>
      recordEntityBehaviorMeaning(runTx, {
        companyId,
        entityId,
        direction: 'debit',
        intent: 'OPERATING_EXPENSE',
        scope: { level: 'company', bankAccountId: null },
        criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA INSURANCE' }],
        glAccountId: glInsuranceId,
        evidence: { transactionIds: ['tx-10'], observedDescriptions: ['TOYOTA INSURANCE'] },
      }),
    );
    expect(insurance.status).toBe('CREATED');

    // B: credit behavior on same entity coexists cleanly
    const creditBehavior = await withHumanSession(() =>
      recordEntityBehaviorMeaning(runTx, {
        companyId,
        entityId,
        direction: 'credit',
        intent: 'CUSTOMER_PAYMENT',
        scope: { level: 'company', bankAccountId: null },
        criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA REBATE' }],
        glAccountId: glCreditId,
        evidence: { transactionIds: ['tx-11'], observedDescriptions: ['TOYOTA REBATE'] },
      }),
    );
    expect(creditBehavior.status).toBe('CREATED');

    // C: same intent (LOAN_PAYMENT) on another bank account + distinct criteria coexists
    const lease = await withHumanSession(() =>
      recordEntityBehaviorMeaning(runTx, {
        companyId,
        entityId,
        direction: 'debit',
        intent: 'LOAN_PAYMENT',
        scope: { level: 'bank_account', bankAccountId: bankAccountBId },
        criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA' }],
        glAccountId: glLeaseId,
        evidence: { transactionIds: ['tx-12'], observedDescriptions: ['TOYOTA LEASE'] },
      }),
    );
    expect(lease.status).toBe('CREATED');

    // Verify real persisted MemoryItems in PostgreSQL
    const persisted = await db.memoryItem.findMany({
      where: { companyId, type: ENTITY_BEHAVIOR_MEANING_TYPE, status: 'active' },
    });
    expect(persisted).toHaveLength(4);
    for (const row of persisted) {
      expect(row.confidence).toBe('certain');
      expect(row.sourceAuthor).toBe(userId);
      expect(row.sourceName).toBe('behavior_meaning_confirmation');
    }

    // Verify independent resolution in bankAccountA vs MULTIPLE_CANDIDATES in bankAccountB
    const adapter = createAdapter(db, runTx);
    const resolvedLoanA = await resolveEntityBehaviorMeaning(adapter, {
      companyId,
      entityId,
      direction: 'debit',
      bankAccountId: bankAccountAId,
      description: 'ACH TOYOTA FINANCIAL LOAN PMT',
    });
    expect(resolvedLoanA.status).toBe('FOUND_CONFIRMED');
    if (resolvedLoanA.status === 'FOUND_CONFIRMED') {
      expect(resolvedLoanA.meaning.glAccountId).toBe(glLoanId);
    }

    // G: bankAccountB matches both company-wide LOAN_PAYMENT ('TOYOTA FINANCIAL LOAN') & bankAccountB ('TOYOTA')
    const multiB = await resolveEntityBehaviorMeaning(adapter, {
      companyId,
      entityId,
      direction: 'debit',
      bankAccountId: bankAccountBId,
      description: 'TOYOTA FINANCIAL LOAN PMT',
    });
    expect(multiB.status).toBe('MULTIPLE_CANDIDATES');

    // H: downgrade one item to tentative in DB -> reader returns FOUND_TENTATIVE, never FOUND_CONFIRMED
    if (insurance.status === 'CREATED') {
      await db.memoryItem.update({
        where: { id: insurance.itemId },
        data: { confidence: 'tentative' },
      });
      const tentativeRes = await resolveEntityBehaviorMeaning(adapter, {
        companyId,
        entityId,
        direction: 'debit',
        bankAccountId: bankAccountAId,
        description: 'TOYOTA INSURANCE PREMIUM',
      });
      expect(tentativeRes.status).toBe('FOUND_TENTATIVE');
    }

    // I: Zero side effects on accounting/rule tables
    const afterSnapshot = await snapshotAccountingSideEffects();
    expect(afterSnapshot).toEqual(beforeSnapshot);
  });

  it('J: preserves legacy learnEntityTreatment and lookupTreatment contracts unchanged', async () => {
    const adapter = createAdapter(db, runTx);
    const res = await learnEntityTreatment(
      adapter,
      companyId,
      entityId,
      glLoanId,
      'debit',
      'import_correction',
      'tx-legacy-1',
    );
    expect(res.status).toBe('CREATED');

    const looked = await lookupTreatment(adapter, companyId, entityId, 'debit');
    expect(looked.status).toBe('FOUND');
    if (looked.status === 'FOUND') {
      expect(looked.glAccountId).toBe(glLoanId);
    }
  });
});
