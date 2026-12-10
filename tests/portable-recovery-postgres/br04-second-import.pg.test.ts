import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { createSession } from '@/lib/sessions';
import { ImportService } from '@/lib/services/import.service';
import { FINAL_DECISION_SOURCE_ACTION } from '@/lib/final-decision-trace';
import { POST as confirmMeaningRoute } from '@/app/api/company-knowledge/confirm-meaning/route';
import { GET as smartClassifyRoute } from '@/app/api/learning/smart-classify/route';
import { readEntityBehaviorMeaning } from '@/lib/services/entity-classifier';
import {
  createAdapter,
  ENTITY_BEHAVIOR_MEANING_TYPE,
  learnEntityTreatment,
  lookupTreatment,
} from '@/memory/classification-knowledge';
import {
  clearDatabase,
  createTestBankAccount,
  createTestCompany,
  createTestCompanyMember,
  createTestGlAccount,
  createTestUser,
} from '../helpers/factories';

type SyntheticRow = {
  date: string;
  description: string;
  amount: number;
};

type FinancialSnapshot = {
  transactions: Array<{
    description: string;
    amount: number;
    glAccountId: string | null;
    matchedRuleId: string | null;
    hasJournalEntry: boolean;
    journalLines: Array<{ glAccountId: string; debit: number; credit: number }>;
    decisionSource: string | null;
    isReconciled: boolean;
  }>;
  bankRulesState: Array<{ name: string; isActive: boolean }>;
  journalEntryCount: number;
  journalLineCount: number;
  decisionTraceCount: number;
};

type CompanyHarness = {
  companyId: string;
  userId: string;
  token: string;
  bankAccountId: string;
  glBankId: string;
  glLoanId: string;
  glInsuranceId: string;
  glOtherId: string;
};

async function importSyntheticCsv(opts: {
  companyId: string;
  bankAccountId: string;
  userId: string;
  fileName: string;
  rows: SyntheticRow[];
}) {
  const csv = [
    'Date,Description,Amount',
    ...opts.rows.map((r) => `${r.date},${r.description},${r.amount.toFixed(2)}`),
  ].join('\n');

  return ImportService.importFile({
    companyId: opts.companyId,
    bankAccountId: opts.bankAccountId,
    fileName: opts.fileName,
    extension: 'csv',
    buffer: Buffer.from(csv, 'utf8'),
    content: csv,
    userId: opts.userId,
  });
}

async function confirmMeaningHttp(opts: {
  companyId: string;
  token: string;
  body: Record<string, unknown>;
}) {
  return confirmMeaningRoute(
    new NextRequest('http://localhost/api/company-knowledge/confirm-meaning', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${opts.token}`,
        'x-company-id': opts.companyId,
      },
      body: JSON.stringify(opts.body),
    }),
    { params: Promise.resolve({}) },
  );
}

async function getSmartClassifyHttp(companyId: string, token: string, query = '') {
  const res = await smartClassifyRoute(
    new NextRequest(
      `http://localhost/api/learning/smart-classify?companyId=${companyId}${query}`,
      {
        method: 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          'x-company-id': companyId,
        },
      },
    ),
    { params: Promise.resolve({}) },
  );
  expect(res.status).toBe(200);
  return (await res.json()) as {
    data: Array<{
      canonicalName: string;
      resolvedEntityId?: string;
      behaviorMeaning?: {
        status: string;
        meaning?: {
          itemId: string;
          behaviorId: string;
          glAccountId: string;
          intent: string;
          confidence: string;
          evidence?: { transactionIds: string[]; observedDescriptions: string[] };
        };
        candidates?: Array<{
          itemId: string;
          behaviorId: string;
          glAccountId: string;
          intent: string;
        }>;
        conflictingItemIds?: string[];
      };
    }>;
  };
}

async function snapshotAccountingCounters(companyId: string) {
  const [bankRule, bankTransaction, journalEntry, journalLine, ruleApplyRecord, auditTrace] =
    await Promise.all([
      db.bankRule.count({ where: { companyId } }),
      db.bankTransaction.count({ where: { statement: { companyId } } }),
      db.journalEntry.count({ where: { companyId } }),
      db.journalLine.count({ where: { entry: { companyId } } }),
      db.ruleApplyRecord.count({ where: { companyId } }),
      db.auditLog.count({ where: { companyId, action: FINAL_DECISION_SOURCE_ACTION } }),
    ]);
  return { bankRule, bankTransaction, journalEntry, journalLine, ruleApplyRecord, auditTrace };
}

async function captureFinancialSnapshot(
  companyId: string,
  statementId: string,
): Promise<FinancialSnapshot> {
  const txns = await db.bankTransaction.findMany({
    where: { statementId },
    orderBy: [{ date: 'asc' }, { description: 'asc' }],
    include: {
      journalEntry: {
        include: {
          lines: {
            orderBy: [{ glAccountId: 'asc' }, { debit: 'asc' }, { credit: 'asc' }],
            select: { glAccountId: true, debit: true, credit: true },
          },
        },
      },
    },
  });

  const traces = await db.auditLog.findMany({
    where: {
      companyId,
      action: FINAL_DECISION_SOURCE_ACTION,
      entity: 'BankTransaction',
      entityId: { in: txns.map((t) => t.id) },
    },
    select: { entityId: true, details: true },
  });
  const traceByTxId = new Map<string, string | null>();
  for (const trace of traces) {
    try {
      const parsed = JSON.parse(trace.details ?? '{}') as { source?: string };
      traceByTxId.set(trace.entityId ?? '', parsed.source ?? null);
    } catch {
      traceByTxId.set(trace.entityId ?? '', null);
    }
  }

  const rules = await db.bankRule.findMany({
    where: { companyId },
    orderBy: [{ priority: 'asc' }, { name: 'asc' }],
    select: { name: true, isActive: true },
  });

  const [journalEntryCount, journalLineCount] = await Promise.all([
    db.journalEntry.count({ where: { companyId } }),
    db.journalLine.count({ where: { entry: { companyId } } }),
  ]);

  return {
    transactions: txns.map((tx) => ({
      description: tx.description,
      amount: Number(tx.amount),
      glAccountId: tx.glAccountId,
      matchedRuleId: tx.matchedRuleId,
      hasJournalEntry: tx.journalEntryId !== null,
      journalLines: (tx.journalEntry?.lines ?? []).map((l) => ({
        glAccountId: l.glAccountId,
        debit: Number(l.debit),
        credit: Number(l.credit),
      })),
      decisionSource: traceByTxId.get(tx.id) ?? null,
      isReconciled: tx.isReconciled,
    })),
    bankRulesState: rules,
    journalEntryCount,
    journalLineCount,
    decisionTraceCount: traces.length,
  };
}

describe('BR-04 Phase 3B — Second real import contract on disposable PostgreSQL (Scenarios A–J)', () => {
  const createdCompanyIds: string[] = [];

  async function setupCompanyHarness(tag: string, suffix = '1'): Promise<CompanyHarness> {
    const user = await createTestUser(`br04p3b-${tag}-${suffix}@example.com`);
    const company = await createTestCompany(`BR04 P3B ${tag} ${suffix}`);
    createdCompanyIds.push(company.id);

    await createTestCompanyMember(user.id, company.id);
    const token = await createSession(user.id);

    const glBank = await createTestGlAccount({
      companyId: company.id,
      code: '1010',
      name: 'Operating Bank',
      accountType: 'asset',
      normalBalance: 'debit',
    });
    const glLoan = await createTestGlAccount({
      companyId: company.id,
      code: '2040',
      name: 'Auto Loan',
      accountType: 'liability',
      normalBalance: 'credit',
    });
    const glInsurance = await createTestGlAccount({
      companyId: company.id,
      code: '6050',
      name: 'Insurance Expense',
      accountType: 'expense',
      normalBalance: 'debit',
    });
    const glOther = await createTestGlAccount({
      companyId: company.id,
      code: '6090',
      name: 'Other Expense',
      accountType: 'expense',
      normalBalance: 'debit',
    });

    const bankAccount = await createTestBankAccount(company.id, glBank.id, `Bank ${tag}`);

    return {
      companyId: company.id,
      userId: user.id,
      token,
      bankAccountId: bankAccount.id,
      glBankId: glBank.id,
      glLoanId: glLoan.id,
      glInsuranceId: glInsurance.id,
      glOtherId: glOther.id,
    };
  }

  beforeEach(async () => {
    createdCompanyIds.length = 0;
    await clearDatabase();
  });

  afterEach(async () => {
    if (createdCompanyIds.length > 0) {
      const filter = { companyId: { in: createdCompanyIds } };
      await db.ruleExecutionAudit.deleteMany({ where: filter }).catch(() => {});
      await db.ruleApplyRecord.deleteMany({ where: filter }).catch(() => {});
      await db.bankTransaction.deleteMany({ where: { statement: filter } }).catch(() => {});
      await db.journalLine.deleteMany({ where: { entry: filter } }).catch(() => {});
      await db.journalEntry.deleteMany({ where: filter }).catch(() => {});
      await db.bankRule.deleteMany({ where: filter }).catch(() => {});
      await db.csvLayoutProfile.deleteMany({ where: filter }).catch(() => {});
      await db.auditLog.deleteMany({ where: filter }).catch(() => {});
      await db.memoryItem.deleteMany({ where: filter }).catch(() => {});
      await db.companyKnowledge.deleteMany({ where: filter }).catch(() => {});
    }
    await clearDatabase();
  });

  it('A, B, C, E: two real imports confirm meaning without creating rules/GL/JE, and recover FOUND_CONFIRMED & FOUND_TENTATIVE via smart-classify', async () => {
    const h = await setupCompanyHarness('abc');

    // Scenario A — 1st import with no active rules and no prior knowledge
    const firstImport = await importSyntheticCsv({
      companyId: h.companyId,
      bankAccountId: h.bankAccountId,
      userId: h.userId,
      fileName: 'stmt-2025-03.csv',
      rows: [{ date: '2025-03-10', description: 'PAYMENT TO TOYOTA LOAN 101', amount: -450 }],
    });
    expect(firstImport.transactionCount).toBe(1);
    expect(firstImport.autoCategorizedCount).toBe(0);

    const txFirst = await db.bankTransaction.findFirstOrThrow({
      where: { statementId: firstImport.statementId },
    });
    expect(txFirst.glAccountId).toBeNull();
    expect(txFirst.matchedRuleId).toBeNull();
    expect(txFirst.journalEntryId).toBeNull();
    expect(await db.journalEntry.count({ where: { companyId: h.companyId } })).toBe(0);
    expect(
      await db.auditLog.count({
        where: { companyId: h.companyId, action: FINAL_DECISION_SOURCE_ACTION },
      }),
    ).toBe(0);

    // Scenario B — Confirm entity identity + human meaning via real confirm-meaning endpoint
    const toyotaEntity = await db.companyKnowledge.create({
      data: {
        companyId: h.companyId,
        type: 'COMPANY',
        canonicalName: 'Toyota',
        aliases: [
          'TOYOTA LOAN',
          'PAYMENT TO TOYOTA LOAN 101',
          'PAYMENT TO TOYOTA LOAN 102',
        ],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });

    const confirmRes = await confirmMeaningHttp({
      companyId: h.companyId,
      token: h.token,
      body: {
        entityId: toyotaEntity.id,
        direction: 'debit',
        intent: 'LOAN_PAYMENT',
        scope: { level: 'bank_account', bankAccountId: h.bankAccountId },
        criteria: [{ field: 'description', operator: 'contains', value: 'LOAN' }],
        glAccountId: h.glLoanId,
        evidence: {
          transactionIds: [txFirst.id],
          observedDescriptions: [txFirst.description],
        },
      },
    });
    expect(confirmRes.status).toBe(201);
    const confirmJson = (await confirmRes.json()) as {
      status: string;
      data: { itemId: string; behaviorId: string };
    };
    expect(confirmJson.status).toBe('CREATED');
    expect(await db.bankRule.count({ where: { companyId: h.companyId } })).toBe(0);
    expect(await db.journalEntry.count({ where: { companyId: h.companyId } })).toBe(0);

    // Scenario C — 2nd real import of a different movement matching the confirmed criteria
    const secondImport = await importSyntheticCsv({
      companyId: h.companyId,
      bankAccountId: h.bankAccountId,
      userId: h.userId,
      fileName: 'stmt-2025-04.csv',
      rows: [{ date: '2025-04-10', description: 'PAYMENT TO TOYOTA LOAN 102', amount: -465 }],
    });
    expect(secondImport.transactionCount).toBe(1);
    expect(secondImport.autoCategorizedCount).toBe(0);

    const txSecond = await db.bankTransaction.findFirstOrThrow({
      where: { statementId: secondImport.statementId },
    });
    expect(txSecond.id).not.toBe(txFirst.id);
    expect(txSecond.description).toBe('PAYMENT TO TOYOTA LOAN 102');
    expect(txSecond.glAccountId).toBeNull();
    expect(txSecond.matchedRuleId).toBeNull();
    expect(txSecond.journalEntryId).toBeNull();
    expect(await db.journalEntry.count({ where: { companyId: h.companyId } })).toBe(0);
    expect(
      await db.auditLog.count({
        where: { companyId: h.companyId, action: FINAL_DECISION_SOURCE_ACTION },
      }),
    ).toBe(0);

    const beforeRead = await snapshotAccountingCounters(h.companyId);
    const smartRes = await getSmartClassifyHttp(h.companyId, h.token, '&direction=debit');
    const candidate = smartRes.data.find((c) => c.resolvedEntityId === toyotaEntity.id);
    expect(candidate).toBeTruthy();
    expect(candidate!.behaviorMeaning?.status).toBe('FOUND_CONFIRMED');
    expect(candidate!.behaviorMeaning?.meaning?.glAccountId).toBe(h.glLoanId);
    expect(candidate!.behaviorMeaning?.meaning?.behaviorId).toBe(confirmJson.data.behaviorId);
    expect(candidate!.behaviorMeaning?.meaning?.intent).toBe('LOAN_PAYMENT');
    expect(candidate!.behaviorMeaning?.meaning?.evidence?.transactionIds).toContain(txFirst.id);
    expect(candidate!.behaviorMeaning?.meaning?.evidence?.observedDescriptions).toContain(
      'PAYMENT TO TOYOTA LOAN 101',
    );
    expect(await snapshotAccountingCounters(h.companyId)).toEqual(beforeRead);

    // Scenario E — Provisional (tentative) behavior meaning stays FOUND_TENTATIVE and has zero accounting effects
    const provEntity = await db.companyKnowledge.create({
      data: {
        companyId: h.companyId,
        type: 'COMPANY',
        canonicalName: 'Acme Cloud',
        aliases: ['ACME CLOUD', 'PAYMENT TO ACME CLOUD'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });
    const provConfirm = await confirmMeaningHttp({
      companyId: h.companyId,
      token: h.token,
      body: {
        entityId: provEntity.id,
        direction: 'debit',
        intent: 'OPERATING_EXPENSE',
        scope: { level: 'company', bankAccountId: null },
        criteria: [{ field: 'description', operator: 'contains', value: 'ACME CLOUD' }],
        glAccountId: h.glOtherId,
        evidence: {
          transactionIds: [txFirst.id],
          observedDescriptions: ['PAYMENT TO ACME CLOUD'],
        },
      },
    });
    expect(provConfirm.status).toBe(201);
    const provJson = (await provConfirm.json()) as {
      status: string;
      data: { itemId: string };
    };
    await db.memoryItem.update({
      where: { id: provJson.data.itemId },
      data: { confidence: 'tentative' },
    });

    const thirdImport = await importSyntheticCsv({
      companyId: h.companyId,
      bankAccountId: h.bankAccountId,
      userId: h.userId,
      fileName: 'stmt-2025-05.csv',
      rows: [{ date: '2025-05-12', description: 'PAYMENT TO ACME CLOUD', amount: -99 }],
    });
    const txProv = await db.bankTransaction.findFirstOrThrow({
      where: { statementId: thirdImport.statementId },
    });
    expect(txProv.glAccountId).toBeNull();
    expect(txProv.matchedRuleId).toBeNull();
    expect(txProv.journalEntryId).toBeNull();
    expect(await db.journalEntry.count({ where: { companyId: h.companyId } })).toBe(0);

    const smartProv = await getSmartClassifyHttp(h.companyId, h.token, '&direction=debit');
    const provCandidate = smartProv.data.find((c) => c.resolvedEntityId === provEntity.id);
    expect(provCandidate?.behaviorMeaning?.status).toBe('FOUND_TENTATIVE');
    expect(provCandidate?.behaviorMeaning?.meaning?.confidence).toBe('tentative');
  });

  it('D: distinguishes single-match FOUND_CONFIRMED vs multi-match MULTIPLE_CANDIDATES across 2 behaviors without mutating transactions', async () => {
    const h = await setupCompanyHarness('multi');

    const toyotaEntity = await db.companyKnowledge.create({
      data: {
        companyId: h.companyId,
        type: 'COMPANY',
        canonicalName: 'Toyota',
        aliases: [
          'TOYOTA LOAN',
          'TOYOTA INSURANCE',
          'TOYOTA LOAN INSURANCE',
          'PAYMENT TO TOYOTA LOAN',
          'PAYMENT TO TOYOTA INSURANCE',
          'PAYMENT TO TOYOTA LOAN INSURANCE',
        ],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });

    // Confirm LOAN and INSURANCE behaviors using evidence from initial statement
    const seedStmt = await importSyntheticCsv({
      companyId: h.companyId,
      bankAccountId: h.bankAccountId,
      userId: h.userId,
      fileName: 'multi-seed.csv',
      rows: [
        { date: '2025-03-01', description: 'PAYMENT TO TOYOTA LOAN', amount: -400 },
        { date: '2025-03-02', description: 'PAYMENT TO TOYOTA INSURANCE', amount: -180 },
      ],
    });
    const seedTxs = await db.bankTransaction.findMany({ where: { statementId: seedStmt.statementId } });
    expect(seedTxs).toHaveLength(2);

    const loanConfirm = await confirmMeaningHttp({
      companyId: h.companyId,
      token: h.token,
      body: {
        entityId: toyotaEntity.id,
        direction: 'debit',
        intent: 'LOAN_PAYMENT',
        scope: { level: 'bank_account', bankAccountId: h.bankAccountId },
        criteria: [{ field: 'description', operator: 'contains', value: 'LOAN' }],
        glAccountId: h.glLoanId,
        evidence: { transactionIds: [seedTxs[0]!.id], observedDescriptions: ['PAYMENT TO TOYOTA LOAN'] },
      },
    });
    expect(loanConfirm.status).toBe(201);

    const insConfirm = await confirmMeaningHttp({
      companyId: h.companyId,
      token: h.token,
      body: {
        entityId: toyotaEntity.id,
        direction: 'debit',
        intent: 'OPERATING_EXPENSE',
        scope: { level: 'bank_account', bankAccountId: h.bankAccountId },
        criteria: [{ field: 'description', operator: 'contains', value: 'INSURANCE' }],
        glAccountId: h.glInsuranceId,
        evidence: { transactionIds: [seedTxs[1]!.id], observedDescriptions: ['PAYMENT TO TOYOTA INSURANCE'] },
      },
    });
    expect(insConfirm.status).toBe(201);

    // 2nd import with a single-criterion match (LOAN only) and an overlapping match (LOAN + INSURANCE)
    const secondStmt = await importSyntheticCsv({
      companyId: h.companyId,
      bankAccountId: h.bankAccountId,
      userId: h.userId,
      fileName: 'multi-second.csv',
      rows: [
        { date: '2025-04-05', description: 'PAYMENT TO TOYOTA LOAN', amount: -410 },
        { date: '2025-04-06', description: 'PAYMENT TO TOYOTA LOAN INSURANCE', amount: -590 },
      ],
    });
    const secondTxs = await db.bankTransaction.findMany({
      where: { statementId: secondStmt.statementId },
      orderBy: { date: 'asc' },
    });
    expect(secondTxs).toHaveLength(2);
    for (const tx of secondTxs) {
      expect(tx.glAccountId).toBeNull();
      expect(tx.matchedRuleId).toBeNull();
      expect(tx.journalEntryId).toBeNull();
    }

    const beforeQueries = await snapshotAccountingCounters(h.companyId);

    // Per-movement resolution: single matching criterion -> FOUND_CONFIRMED
    const singleLoan = await readEntityBehaviorMeaning(h.companyId, {
      entityId: toyotaEntity.id,
      direction: 'debit',
      bankAccountId: h.bankAccountId,
      description: secondTxs[0]!.description,
    });
    expect(singleLoan.status).toBe('FOUND_CONFIRMED');
    if (singleLoan.status === 'FOUND_CONFIRMED') {
      expect(singleLoan.meaning.glAccountId).toBe(h.glLoanId);
      expect(singleLoan.meaning.intent).toBe('LOAN_PAYMENT');
    }

    // Per-movement resolution: overlapping criteria -> MULTIPLE_CANDIDATES (no arbitrary winner)
    const overlapRes = await readEntityBehaviorMeaning(h.companyId, {
      entityId: toyotaEntity.id,
      direction: 'debit',
      bankAccountId: h.bankAccountId,
      description: secondTxs[1]!.description,
    });
    expect(overlapRes.status).toBe('MULTIPLE_CANDIDATES');
    if (overlapRes.status === 'MULTIPLE_CANDIDATES') {
      expect(overlapRes.candidates).toHaveLength(2);
      expect(overlapRes.candidates.map((c) => c.glAccountId).sort()).toEqual(
        [h.glLoanId, h.glInsuranceId].sort(),
      );
    }

    // smart-classify across overlapping/multiple behaviors for Toyota also reports MULTIPLE_CANDIDATES without modifying transactions
    const smartRes = await getSmartClassifyHttp(h.companyId, h.token, '&direction=debit');
    const toyotaCandidate = smartRes.data.find((c) => c.resolvedEntityId === toyotaEntity.id);
    expect(toyotaCandidate?.behaviorMeaning?.status).toBe('MULTIPLE_CANDIDATES');
    expect(toyotaCandidate?.behaviorMeaning?.candidates).toHaveLength(2);

    expect(await snapshotAccountingCounters(h.companyId)).toEqual(beforeQueries);
  });

  it('F, G, H + Differential Invariant: inactive rule stays inactive, active rule wins over entity_behavior_meaning (GL-A vs GL-B), and CON vs SIN produce identical financial output', async () => {
    // Compare two symmetric pairs:
    // Pair 1 (No active rule, only inactive rule): H_SIN vs H_CON -> identical null GL, null matchedRuleId, 0 JE, inactive rule stays false
    // Pair 2 (Active rule GL-A): R_SIN vs R_CON (where R_CON also has confirmed behavior GL-B) -> identical GL-A, matchedRuleId, JE with GL-A, decisionSource = RULE
    const noRuleWithout = await setupCompanyHarness('norule-sin', 'a');
    const noRuleWith = await setupCompanyHarness('norule-con', 'b');

    const activeRuleWithout = await setupCompanyHarness('rule-sin', 'c');
    const activeRuleWith = await setupCompanyHarness('rule-con', 'd');

    // Scenario F: Create inactive rule in both noRule companies
    await db.bankRule.create({
      data: {
        companyId: noRuleWithout.companyId,
        name: 'Inactive Toyota Rule',
        conditionType: 'contains',
        conditionValue: 'TOYOTA',
        transactionDirection: 'debit',
        glAccountId: noRuleWithout.glLoanId,
        debitGlAccountId: noRuleWithout.glLoanId,
        conditions: [{ field: 'description', operator: 'contains', value: 'TOYOTA' }],
        priority: 10,
        isActive: false,
      },
    });
    await db.bankRule.create({
      data: {
        companyId: noRuleWith.companyId,
        name: 'Inactive Toyota Rule',
        conditionType: 'contains',
        conditionValue: 'TOYOTA',
        transactionDirection: 'debit',
        glAccountId: noRuleWith.glLoanId,
        debitGlAccountId: noRuleWith.glLoanId,
        conditions: [{ field: 'description', operator: 'contains', value: 'TOYOTA' }],
        priority: 10,
        isActive: false,
      },
    });

    // Seed identity + confirm behavior ONLY in noRuleWith
    const nr1 = await importSyntheticCsv({
      companyId: noRuleWith.companyId,
      bankAccountId: noRuleWith.bankAccountId,
      userId: noRuleWith.userId,
      fileName: 'nr-1.csv',
      rows: [{ date: '2025-03-01', description: 'PAYMENT TO TOYOTA LOAN 101', amount: -300 }],
    });
    const nr1Tx = await db.bankTransaction.findFirstOrThrow({ where: { statementId: nr1.statementId } });
    const nrEntity = await db.companyKnowledge.create({
      data: {
        companyId: noRuleWith.companyId,
        type: 'COMPANY',
        canonicalName: 'Toyota',
        aliases: ['TOYOTA LOAN', 'PAYMENT TO TOYOTA LOAN 101', 'PAYMENT TO TOYOTA LOAN 102'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });
    const nrConfirm = await confirmMeaningHttp({
      companyId: noRuleWith.companyId,
      token: noRuleWith.token,
      body: {
        entityId: nrEntity.id,
        direction: 'debit',
        intent: 'LOAN_PAYMENT',
        scope: { level: 'company', bankAccountId: null },
        criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA' }],
        glAccountId: noRuleWith.glLoanId,
        evidence: { transactionIds: [nr1Tx.id], observedDescriptions: [nr1Tx.description] },
      },
    });
    expect(nrConfirm.status).toBe(201);

    // Seed matching first import in noRuleWithout so entity state (KNOWN) is symmetric if needed
    await importSyntheticCsv({
      companyId: noRuleWithout.companyId,
      bankAccountId: noRuleWithout.bankAccountId,
      userId: noRuleWithout.userId,
      fileName: 'nr-1.csv',
      rows: [{ date: '2025-03-01', description: 'PAYMENT TO TOYOTA LOAN 101', amount: -300 }],
    });
    await db.companyKnowledge.create({
      data: {
        companyId: noRuleWithout.companyId,
        type: 'COMPANY',
        canonicalName: 'Toyota',
        aliases: ['TOYOTA LOAN', 'PAYMENT TO TOYOTA LOAN 101', 'PAYMENT TO TOYOTA LOAN 102'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });

    // Execute equivalent 2nd imports for Pair 1 (inactive rule, CON vs SIN)
    const nr2Without = await importSyntheticCsv({
      companyId: noRuleWithout.companyId,
      bankAccountId: noRuleWithout.bankAccountId,
      userId: noRuleWithout.userId,
      fileName: 'nr-2.csv',
      rows: [{ date: '2025-04-01', description: 'PAYMENT TO TOYOTA LOAN 102', amount: -325 }],
    });
    const nr2With = await importSyntheticCsv({
      companyId: noRuleWith.companyId,
      bankAccountId: noRuleWith.bankAccountId,
      userId: noRuleWith.userId,
      fileName: 'nr-2.csv',
      rows: [{ date: '2025-04-01', description: 'PAYMENT TO TOYOTA LOAN 102', amount: -325 }],
    });

    const snapNrWithout = await captureFinancialSnapshot(noRuleWithout.companyId, nr2Without.statementId);
    const snapNrWith = await captureFinancialSnapshot(noRuleWith.companyId, nr2With.statementId);

    // Differential invariant for Pair 1: exact financial parity + inactive rule remains inactive
    expect(snapNrWith).toEqual(snapNrWithout);
    expect(snapNrWith.transactions[0]).toMatchObject({
      glAccountId: null,
      matchedRuleId: null,
      hasJournalEntry: false,
      decisionSource: null,
    });
    expect(snapNrWith.bankRulesState).toEqual([{ name: 'Inactive Toyota Rule', isActive: false }]);
    expect(snapNrWith.journalEntryCount).toBe(0);

    // Informative difference appears ONLY in recovery
    const smartNrWithout = await getSmartClassifyHttp(noRuleWithout.companyId, noRuleWithout.token, '&direction=debit');
    const smartNrWith = await getSmartClassifyHttp(noRuleWith.companyId, noRuleWith.token, '&direction=debit');
    expect(smartNrWithout.data[0]?.behaviorMeaning?.status).toBe('NOT_FOUND');
    expect(smartNrWith.data[0]?.behaviorMeaning?.status).toBe('FOUND_CONFIRMED');

    // Scenario G & H + Pair 2: Active rule targeting GL-A (glLoanId) in both, plus confirmed entity_behavior_meaning targeting GL-B (glInsuranceId) in activeRuleWith
    const ruleSin = await db.bankRule.create({
      data: {
        companyId: activeRuleWithout.companyId,
        name: 'Active Toyota GL-A',
        conditionType: 'contains',
        conditionValue: 'TOYOTA',
        transactionDirection: 'debit',
        glAccountId: activeRuleWithout.glLoanId,
        debitGlAccountId: activeRuleWithout.glLoanId,
        conditions: [{ field: 'description', operator: 'contains', value: 'TOYOTA' }],
        priority: 10,
        isActive: true,
      },
    });
    const ruleCon = await db.bankRule.create({
      data: {
        companyId: activeRuleWith.companyId,
        name: 'Active Toyota GL-A',
        conditionType: 'contains',
        conditionValue: 'TOYOTA',
        transactionDirection: 'debit',
        glAccountId: activeRuleWith.glLoanId,
        debitGlAccountId: activeRuleWith.glLoanId,
        conditions: [{ field: 'description', operator: 'contains', value: 'TOYOTA' }],
        priority: 10,
        isActive: true,
      },
    });

    const entityArSin = await db.companyKnowledge.create({
      data: {
        companyId: activeRuleWithout.companyId,
        type: 'COMPANY',
        canonicalName: 'Toyota',
        aliases: ['TOYOTA', 'PAYMENT TO TOYOTA CLUB'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });
    const entityArCon = await db.companyKnowledge.create({
      data: {
        companyId: activeRuleWith.companyId,
        type: 'COMPANY',
        canonicalName: 'Toyota',
        aliases: ['TOYOTA', 'PAYMENT TO TOYOTA CLUB'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });
    expect(entityArSin.id).toBeTruthy();

    // Seed confirm-meaning with GL-B (glInsuranceId) in activeRuleWith ONLY
    const arSeedStmt = await importSyntheticCsv({
      companyId: activeRuleWith.companyId,
      bankAccountId: activeRuleWith.bankAccountId,
      userId: activeRuleWith.userId,
      fileName: 'ar-seed.csv',
      rows: [{ date: '2025-03-01', description: 'PAYMENT TO TOYOTA INITIAL', amount: -100 }],
    });
    const arSeedTx = await db.bankTransaction.findFirstOrThrow({ where: { statementId: arSeedStmt.statementId } });
    const arConfirm = await confirmMeaningHttp({
      companyId: activeRuleWith.companyId,
      token: activeRuleWith.token,
      body: {
        entityId: entityArCon.id,
        direction: 'debit',
        intent: 'OPERATING_EXPENSE',
        scope: { level: 'bank_account', bankAccountId: activeRuleWith.bankAccountId },
        criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA' }],
        glAccountId: activeRuleWith.glInsuranceId, // GL-B (different from active rule's GL-A!)
        evidence: { transactionIds: [arSeedTx.id], observedDescriptions: ['PAYMENT TO TOYOTA CLUB'] },
      },
    });
    expect(arConfirm.status).toBe(201);

    // Also run matching initial import in activeRuleWithout so journalEntryCount baselines match!
    await importSyntheticCsv({
      companyId: activeRuleWithout.companyId,
      bankAccountId: activeRuleWithout.bankAccountId,
      userId: activeRuleWithout.userId,
      fileName: 'ar-seed.csv',
      rows: [{ date: '2025-03-01', description: 'PAYMENT TO TOYOTA INITIAL', amount: -100 }],
    });

    // Execute 2nd real import for Pair 2
    const ar2Without = await importSyntheticCsv({
      companyId: activeRuleWithout.companyId,
      bankAccountId: activeRuleWithout.bankAccountId,
      userId: activeRuleWithout.userId,
      fileName: 'ar-second.csv',
      rows: [{ date: '2025-04-15', description: 'PAYMENT TO TOYOTA CLUB', amount: -275 }],
    });
    const ar2With = await importSyntheticCsv({
      companyId: activeRuleWith.companyId,
      bankAccountId: activeRuleWith.bankAccountId,
      userId: activeRuleWith.userId,
      fileName: 'ar-second.csv',
      rows: [{ date: '2025-04-15', description: 'PAYMENT TO TOYOTA CLUB', amount: -275 }],
    });

    const txArWithout = await db.bankTransaction.findFirstOrThrow({ where: { statementId: ar2Without.statementId } });
    const txArWith = await db.bankTransaction.findFirstOrThrow({ where: { statementId: ar2With.statementId } });

    expect(txArWithout.glAccountId).toBe(activeRuleWithout.glLoanId);
    expect(txArWithout.matchedRuleId).toBe(ruleSin.id);
    expect(txArWithout.journalEntryId).not.toBeNull();

    // Scenario H: active rule wins with GL-A, behaviorMeaning GL-B does NOT override or block it
    expect(txArWith.glAccountId).toBe(activeRuleWith.glLoanId);
    expect(txArWith.matchedRuleId).toBe(ruleCon.id);
    expect(txArWith.journalEntryId).not.toBeNull();

    const snapArWithout = await captureFinancialSnapshot(activeRuleWithout.companyId, ar2Without.statementId);
    const snapArWith = await captureFinancialSnapshot(activeRuleWith.companyId, ar2With.statementId);

    // Normalize company-scoped IDs (matchedRuleId & glAccountId) to assert structural & financial equality
    expect(snapArWith.transactions[0]?.decisionSource).toBe('RULE');
    expect(snapArWithout.transactions[0]?.decisionSource).toBe('RULE');
    expect(snapArWith.journalEntryCount).toBe(snapArWithout.journalEntryCount);
    expect(snapArWith.journalLineCount).toBe(snapArWithout.journalLineCount);
    expect(snapArWith.decisionTraceCount).toBe(snapArWithout.decisionTraceCount);
    expect(snapArWith.bankRulesState).toEqual(snapArWithout.bankRulesState);
    expect(snapArWith.transactions[0]?.journalLines.map((l) => ({ debit: l.debit, credit: l.credit }))).toEqual(
      snapArWithout.transactions[0]?.journalLines.map((l) => ({ debit: l.debit, credit: l.credit })),
    );

    // Meanwhile informative query in activeRuleWith still recalls GL-B (without altering txArWith)
    const advisoryGlB = await readEntityBehaviorMeaning(activeRuleWith.companyId, {
      entityId: entityArCon.id,
      direction: 'debit',
      bankAccountId: activeRuleWith.bankAccountId,
      description: 'PAYMENT TO TOYOTA CLUB',
    });
    expect(advisoryGlB.status).toBe('FOUND_CONFIRMED');
    if (advisoryGlB.status === 'FOUND_CONFIRMED') {
      expect(advisoryGlB.meaning.glAccountId).toBe(activeRuleWith.glInsuranceId);
    }
    const txArWithReloaded = await db.bankTransaction.findUniqueOrThrow({ where: { id: txArWith.id } });
    expect(txArWithReloaded.glAccountId).toBe(activeRuleWith.glLoanId);
    expect(txArWithReloaded.matchedRuleId).toBe(ruleCon.id);
  });

  it('I: characterizes legacy classification across no-rule certain (I-1), active-rule vs certain (I-2), and active-rule vs tentative (I-3)', async () => {
    const h = await setupCompanyHarness('legacy');

    const certainNoRuleEntity = await db.companyKnowledge.create({
      data: {
        companyId: h.companyId,
        type: 'COMPANY',
        canonicalName: 'Legacy Certain NoRule Co',
        aliases: ['PAYMENT TO LEGACY CERTAIN NORULE CO'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });
    const certainEntity = await db.companyKnowledge.create({
      data: {
        companyId: h.companyId,
        type: 'COMPANY',
        canonicalName: 'Legacy Certain Co',
        aliases: ['PAYMENT TO LEGACY CERTAIN CO'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });
    const tentativeEntity = await db.companyKnowledge.create({
      data: {
        companyId: h.companyId,
        type: 'COMPANY',
        canonicalName: 'Legacy Tentative Co',
        aliases: ['PAYMENT TO LEGACY TENTATIVE CO'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });

    // Active rules exist targeting glLoanId for I-2 & I-3, while I-1 has NO matching active rule
    const activeRuleCertain = await db.bankRule.create({
      data: {
        companyId: h.companyId,
        name: 'Active Rule Legacy Certain',
        conditionType: 'contains',
        conditionValue: 'LEGACY CERTAIN CO',
        transactionDirection: 'debit',
        glAccountId: h.glLoanId,
        debitGlAccountId: h.glLoanId,
        conditions: [{ field: 'description', operator: 'contains', value: 'LEGACY CERTAIN CO' }],
        priority: 10,
        isActive: true,
      },
    });
    const activeRuleTentative = await db.bankRule.create({
      data: {
        companyId: h.companyId,
        name: 'Active Rule Legacy Tentative',
        conditionType: 'contains',
        conditionValue: 'LEGACY TENTATIVE CO',
        transactionDirection: 'debit',
        glAccountId: h.glLoanId,
        debitGlAccountId: h.glLoanId,
        conditions: [{ field: 'description', operator: 'contains', value: 'LEGACY TENTATIVE CO' }],
        priority: 20,
        isActive: true,
      },
    });

    const adapter = createAdapter(db, (fn) => db.$transaction(fn));
    const certainNoRuleCreated = await learnEntityTreatment(
      adapter,
      h.companyId,
      certainNoRuleEntity.id,
      h.glInsuranceId,
      'debit',
      'user_correction',
    );
    expect(certainNoRuleCreated.status).toBe('CREATED');
    if (certainNoRuleCreated.status === 'CREATED') {
      await db.memoryItem.update({
        where: { id: certainNoRuleCreated.itemId },
        data: { confidence: 'certain' },
      });
    }

    const certainCreated = await learnEntityTreatment(
      adapter,
      h.companyId,
      certainEntity.id,
      h.glInsuranceId,
      'debit',
      'user_correction',
    );
    expect(certainCreated.status).toBe('CREATED');
    if (certainCreated.status === 'CREATED') {
      await db.memoryItem.update({
        where: { id: certainCreated.itemId },
        data: { confidence: 'certain' },
      });
    }

    const tentativeCreated = await learnEntityTreatment(
      adapter,
      h.companyId,
      tentativeEntity.id,
      h.glInsuranceId,
      'debit',
      'user_correction',
    );
    expect(tentativeCreated.status).toBe('CREATED');

    const certainNoRuleLookup = await lookupTreatment(adapter, h.companyId, certainNoRuleEntity.id, 'debit');
    const certainLookup = await lookupTreatment(adapter, h.companyId, certainEntity.id, 'debit');
    const tentativeLookup = await lookupTreatment(adapter, h.companyId, tentativeEntity.id, 'debit');
    expect(certainNoRuleLookup.status).toBe('FOUND');
    expect(certainLookup.status).toBe('FOUND');
    expect(tentativeLookup.status).toBe('FOUND');

    const legacyImport = await importSyntheticCsv({
      companyId: h.companyId,
      bankAccountId: h.bankAccountId,
      userId: h.userId,
      fileName: 'legacy-import.csv',
      rows: [
        { date: '2025-04-01', description: 'PAYMENT TO LEGACY CERTAIN NORULE CO', amount: -180 },
        { date: '2025-04-02', description: 'PAYMENT TO LEGACY CERTAIN CO', amount: -150 },
        { date: '2025-04-03', description: 'PAYMENT TO LEGACY TENTATIVE CO', amount: -220 },
      ],
    });
    expect(legacyImport.transactionCount).toBe(3);

    const legacyTxs = await db.bankTransaction.findMany({
      where: { statementId: legacyImport.statementId },
      orderBy: { date: 'asc' },
    });
    const traces = await db.auditLog.findMany({
      where: {
        companyId: h.companyId,
        action: FINAL_DECISION_SOURCE_ACTION,
        entityId: { in: legacyTxs.map((t) => t.id) },
      },
    });

    const assertBalancedEntry = async (journalEntryId: string | null, expectedAmount: number) => {
      expect(journalEntryId).not.toBeNull();
      const lines = await db.journalLine.findMany({
        where: { entryId: journalEntryId! },
      });
      expect(lines.length).toBe(2);
      const totalDebit = lines.reduce((sum, l) => sum + Number(l.debit), 0);
      const totalCredit = lines.reduce((sum, l) => sum + Number(l.credit), 0);
      expect(totalDebit).toBe(expectedAmount);
      expect(totalCredit).toBe(expectedAmount);
    };

    // Case I-1 — Accredited legacy certain WITHOUT active matching BankRule → KNOWLEDGE preserves historical execution
    const txCertainNoRule = legacyTxs.find((t) => t.description === 'PAYMENT TO LEGACY CERTAIN NORULE CO')!;
    expect(txCertainNoRule.glAccountId).toBe(h.glInsuranceId);
    expect(txCertainNoRule.matchedRuleId).toBeNull();
    await assertBalancedEntry(txCertainNoRule.journalEntryId, 180);
    const certainNoRuleTrace = traces.find((t) => t.entityId === txCertainNoRule.id);
    expect(certainNoRuleTrace).toBeTruthy();
    expect(JSON.parse(certainNoRuleTrace!.details ?? '{}').source).toBe('KNOWLEDGE');

    // Case I-2 — Accredited legacy certain VS competing active BankRule (Option A) → BankRule wins + divergence logged + legacy item preserved
    const txCertain = legacyTxs.find((t) => t.description === 'PAYMENT TO LEGACY CERTAIN CO')!;
    expect(txCertain.glAccountId).toBe(h.glLoanId);
    expect(txCertain.matchedRuleId).toBe(activeRuleCertain.id);
    await assertBalancedEntry(txCertain.journalEntryId, 150);
    const certainTrace = traces.find((t) => t.entityId === txCertain.id);
    expect(certainTrace).toBeTruthy();
    expect(JSON.parse(certainTrace!.details ?? '{}').source).toBe('RULE');
    const divergenceLogs = await db.auditLog.findMany({
      where: {
        companyId: h.companyId,
        action: 'IMPORT_RULE_OVER_LEGACY_KE_DIVERGENCE',
        entityId: txCertain.id,
      },
    });
    expect(divergenceLogs).toHaveLength(1);
    if (certainCreated.status === 'CREATED') {
      const intactCertainItem = await db.memoryItem.findUniqueOrThrow({
        where: { id: certainCreated.itemId },
      });
      expect(intactCertainItem.status).toBe('active');
      expect(intactCertainItem.confidence).toBe('certain');
    }

    // Case I-3 — Legacy tentative VS active BankRule → tentative gets zero authority; active BankRule wins
    const txTentative = legacyTxs.find((t) => t.description === 'PAYMENT TO LEGACY TENTATIVE CO')!;
    expect(txTentative.glAccountId).toBe(h.glLoanId);
    expect(txTentative.matchedRuleId).toBe(activeRuleTentative.id);
    await assertBalancedEntry(txTentative.journalEntryId, 220);
    const tentativeTrace = traces.find((t) => t.entityId === txTentative.id);
    expect(tentativeTrace).toBeTruthy();
    expect(JSON.parse(tentativeTrace!.details ?? '{}').source).toBe('RULE');
  });

  it('J: isolates tenants across two synthetic companies and prevents CONFLICT in entity_behavior_meaning from blocking import or creating financial rows', async () => {
    const companyA = await setupCompanyHarness('isoA', '1');
    const companyB = await setupCompanyHarness('isoB', '2');

    // Confirm Toyota behavior in Company A ONLY
    const seedA = await importSyntheticCsv({
      companyId: companyA.companyId,
      bankAccountId: companyA.bankAccountId,
      userId: companyA.userId,
      fileName: 'iso-a-1.csv',
      rows: [{ date: '2025-03-05', description: 'PAYMENT TO TOYOTA FLEET', amount: -500 }],
    });
    const seedATx = await db.bankTransaction.findFirstOrThrow({ where: { statementId: seedA.statementId } });
    const toyotaA = await db.companyKnowledge.create({
      data: {
        companyId: companyA.companyId,
        type: 'COMPANY',
        canonicalName: 'Toyota Fleet',
        aliases: ['TOYOTA FLEET', 'PAYMENT TO TOYOTA FLEET 101', 'PAYMENT TO TOYOTA FLEET 102'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });

    const resConfirmA = await confirmMeaningHttp({
      companyId: companyA.companyId,
      token: companyA.token,
      body: {
        entityId: toyotaA.id,
        direction: 'debit',
        intent: 'LOAN_PAYMENT',
        scope: { level: 'company', bankAccountId: null },
        criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA FLEET' }],
        glAccountId: companyA.glLoanId,
        evidence: { transactionIds: [seedATx.id], observedDescriptions: ['PAYMENT TO TOYOTA FLEET'] },
      },
    });
    expect(resConfirmA.status).toBe(201);

    // Company B has a similarly named entity and imports a movement: must NEVER read Company A's meaning
    const toyotaB = await db.companyKnowledge.create({
      data: {
        companyId: companyB.companyId,
        type: 'COMPANY',
        canonicalName: 'Toyota Fleet',
        aliases: ['TOYOTA FLEET', 'PAYMENT TO TOYOTA FLEET 101', 'PAYMENT TO TOYOTA FLEET 102'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });
    const importB = await importSyntheticCsv({
      companyId: companyB.companyId,
      bankAccountId: companyB.bankAccountId,
      userId: companyB.userId,
      fileName: 'iso-b-1.csv',
      rows: [{ date: '2025-04-05', description: 'PAYMENT TO TOYOTA FLEET 102', amount: -500 }],
    });
    const txB = await db.bankTransaction.findFirstOrThrow({ where: { statementId: importB.statementId } });
    expect(txB.glAccountId).toBeNull();
    expect(txB.matchedRuleId).toBeNull();
    expect(txB.journalEntryId).toBeNull();

    const beforeBRead = await snapshotAccountingCounters(companyB.companyId);
    const smartB = await getSmartClassifyHttp(companyB.companyId, companyB.token, '&direction=debit');
    const bCand = smartB.data.find((c) => c.resolvedEntityId === toyotaB.id);
    expect(bCand?.behaviorMeaning?.status).toBe('NOT_FOUND');
    expect(
      (
        await readEntityBehaviorMeaning(companyB.companyId, {
          entityId: toyotaA.id,
          direction: 'debit',
          description: 'PAYMENT TO TOYOTA FLEET TWO',
        })
      ).status,
    ).toBe('NOT_FOUND');
    expect(await snapshotAccountingCounters(companyB.companyId)).toEqual(beforeBRead);

    // Duplicate active MemoryItem with same behaviorId in Company A -> real storage CONFLICT
    const existingItem = await db.memoryItem.findFirstOrThrow({
      where: { companyId: companyA.companyId, type: ENTITY_BEHAVIOR_MEANING_TYPE, status: 'active' },
    });
    await db.memoryItem.create({
      data: {
        companyId: companyA.companyId,
        type: ENTITY_BEHAVIOR_MEANING_TYPE,
        status: 'active',
        confidence: 'certain',
        sourceAuthor: existingItem.sourceAuthor,
        sourceName: existingItem.sourceName,
        sourceObservedAt: new Date(),
        content: existingItem.content,
      },
    });

    // 2nd import in Company A with active CONFLICT in entity_behavior_meaning must NOT quarantine or assign GL
    const conflictImport = await importSyntheticCsv({
      companyId: companyA.companyId,
      bankAccountId: companyA.bankAccountId,
      userId: companyA.userId,
      fileName: 'iso-a-conflict.csv',
      rows: [{ date: '2025-04-20', description: 'PAYMENT TO TOYOTA FLEET 102', amount: -525 }],
    });
    expect(conflictImport.transactionCount).toBe(1);
    expect(conflictImport.rejectedRows).toBeUndefined();

    const txConflict = await db.bankTransaction.findFirstOrThrow({
      where: { statementId: conflictImport.statementId },
    });
    expect(txConflict.glAccountId).toBeNull();
    expect(txConflict.matchedRuleId).toBeNull();
    expect(txConflict.journalEntryId).toBeNull();

    const beforeConflictRead = await snapshotAccountingCounters(companyA.companyId);
    const smartConflict = await getSmartClassifyHttp(companyA.companyId, companyA.token, '&direction=debit');
    const aCand = smartConflict.data.find((c) => c.resolvedEntityId === toyotaA.id);
    expect(aCand?.behaviorMeaning?.status).toBe('CONFLICT');
    expect(aCand?.behaviorMeaning?.conflictingItemIds).toHaveLength(2);
    expect(await snapshotAccountingCounters(companyA.companyId)).toEqual(beforeConflictRead);
  });
});
