import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { createSession } from '@/lib/sessions';
import { verifyAuditChain } from '@/lib/journal-hash';
import { FINAL_DECISION_SOURCE_ACTION } from '@/lib/final-decision-trace';
import { POST as confirmMeaningRoute } from '@/app/api/company-knowledge/confirm-meaning/route';
import { ImportService } from '@/lib/services/import.service';
import { JournalEntryService } from '@/lib/services/journal-entry.service';
import { executeApplyAll, matchTransactions } from '@/lib/services/apply-all-engine';
import { executeSingleRuleClassificationApply } from '@/lib/services/single-rule-apply.service';
import { submitMovementBreakdown } from '@/lib/services/movement-breakdown';
import { ReconciliationService } from '@/lib/services/reconciliation.service';
import { revalidateAutoMatchCandidate } from '@/app/api/reconciliation/auto/helpers';
import * as transactionInvariants from '@/lib/services/transaction-invariants';
import {
  authorizeStructuralCandidate,
  createAdapter,
  discoverStructuralCandidateForGroup,
  recordClassificationObservation,
  recordStructuralCandidate,
  type StructuralGroupKey,
} from '@/memory/classification-knowledge';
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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Harness = {
  companyId: string;
  userId: string;
  token: string;
  bankAccountId: string;
  glBankId: string;
  glRuleDebitId: string;
  glRuleCreditId: string;
  glPatternId: string;
  glLegacyCertainId: string;
};

async function importCsv(opts: {
  companyId: string;
  bankAccountId: string;
  userId: string;
  fileName: string;
  rows: Array<{ date: string; description: string; amount: number }>;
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

async function seedAuthorizedS10Pattern(opts: {
  companyId: string;
  adminUserId: string;
  entityName: string;
  aliases: string[];
  glAccountId: string;
  samples: string[];
}) {
  const entity = await db.companyKnowledge.create({
    data: {
      companyId: opts.companyId,
      type: 'COMPANY',
      canonicalName: opts.entityName,
      aliases: opts.aliases,
      source: 'user',
      status: 'active',
      version: 1,
    },
  });
  const adapter = createAdapter(db, (fn) => db.$transaction(fn));
  for (let i = 0; i < opts.samples.length; i++) {
    const obs = await recordClassificationObservation(adapter, opts.companyId, {
      entityId: entity.id,
      originalDescription: opts.samples[i]!,
      glAccountId: opts.glAccountId,
      direction: 'debit',
      source: 'user_correction',
      transactionId: `seed-${opts.entityName}-${i}`,
    });
    if (!obs.ok) throw new Error(`Observation failed: ${obs.error}`);
  }
  const groupKey: StructuralGroupKey = {
    companyId: opts.companyId,
    entityId: entity.id,
    glAccountId: opts.glAccountId,
    direction: 'debit',
  };
  const discovery = await discoverStructuralCandidateForGroup(adapter, groupKey);
  if (discovery.kind !== 'candidate') {
    throw new Error(`Expected structural candidate discovery, got ${discovery.kind}`);
  }
  const rec = await recordStructuralCandidate(adapter, discovery.candidate);
  if (!rec.ok) throw new Error(`Candidate record failed: ${rec.error}`);
  const auth = await authorizeStructuralCandidate(adapter, opts.companyId, rec.candidateId, opts.adminUserId);
  if (auth.status !== 'AUTHORIZED') {
    throw new Error(`Expected AUTHORIZED, got ${auth.status}`);
  }
  return { entity, authorizedPatternId: auth.authorizedPatternId };
}

describe('Etapa 2B-1 — Conflict persistence, atomic AuditLog, and concurrency lock protocol (disposable PG)', () => {
  const createdCompanyIds: string[] = [];

  beforeEach(async () => {
    createdCompanyIds.length = 0;
    await clearDatabase();
  });

  afterEach(async () => {
    if (createdCompanyIds.length > 0) {
      const filter = { companyId: { in: createdCompanyIds } };
      await db.pendingApproval.deleteMany({ where: filter }).catch(() => {});
      await db.ruleExecutionAudit.deleteMany({ where: filter }).catch(() => {});
      await db.ruleApplyRecord.deleteMany({ where: filter }).catch(() => {});
      await db.bankTransaction.deleteMany({ where: { statement: filter } }).catch(() => {});
      await db.journalLine.deleteMany({ where: { entry: filter } }).catch(() => {});
      await db.journalEntry.deleteMany({ where: filter }).catch(() => {});
      await db.bankRule.deleteMany({ where: filter }).catch(() => {});
      await db.csvLayoutProfile.deleteMany({ where: filter }).catch(() => {});
      await db.auditLog.deleteMany({ where: filter }).catch(() => {});
      await db.journalChainHead.deleteMany({ where: filter }).catch(() => {});
      await db.memoryVersion.deleteMany({ where: { item: filter } }).catch(() => {});
      await db.confidenceLog.deleteMany({ where: { item: filter } }).catch(() => {});
      await db.traceabilityLog.deleteMany({ where: { item: filter } }).catch(() => {});
      await db.memoryItem.deleteMany({ where: filter }).catch(() => {});
      await db.companyKnowledge.deleteMany({ where: filter }).catch(() => {});
    }
    await clearDatabase();
  });

  async function setupHarness(tag: string): Promise<Harness> {
    const user = await createTestUser(`conflict-2b1-${tag}@example.com`);
    const company = await createTestCompany(`Conflict 2B1 ${tag}`);
    createdCompanyIds.push(company.id);

    await createTestCompanyMember(user.id, company.id);
    const token = await createSession(user.id);

    const glBank = await createTestGlAccount({
      companyId: company.id,
      code: '1010',
      name: 'Bank Cash',
      accountType: 'asset',
      normalBalance: 'debit',
    });
    const glRuleDebit = await createTestGlAccount({
      companyId: company.id,
      code: '6010',
      name: 'Rule Expense A',
      accountType: 'expense',
      normalBalance: 'debit',
    });
    const glRuleCredit = await createTestGlAccount({
      companyId: company.id,
      code: '4010',
      name: 'Rule Income A2',
      accountType: 'revenue',
      normalBalance: 'credit',
    });
    const glPattern = await createTestGlAccount({
      companyId: company.id,
      code: '6020',
      name: 'Pattern Expense B',
      accountType: 'expense',
      normalBalance: 'debit',
    });
    const glLegacyCertain = await createTestGlAccount({
      companyId: company.id,
      code: '6030',
      name: 'Legacy Certain C',
      accountType: 'expense',
      normalBalance: 'debit',
    });
    const bankAccount = await createTestBankAccount(company.id, glBank.id, `Main ${tag}`);

    return {
      companyId: company.id,
      userId: user.id,
      token,
      bankAccountId: bankAccount.id,
      glBankId: glBank.id,
      glRuleDebitId: glRuleDebit.id,
      glRuleCreditId: glRuleCredit.id,
      glPatternId: glPattern.id,
      glLegacyCertainId: glLegacyCertain.id,
    };
  }

  it('A, B, C, D, G, I, J, K, L, M, N: creates idempotent atomic conflict, blocks all 5 auto/assisted paths, preserves S10/BR-04/V2/historical/closed period', async () => {
    const h = await setupHarness('full-matrix');

    // Historical posted tx & JournalEntry (must stay intact — N)
    const oldStmt = await createTestBankStatement(h.companyId, h.bankAccountId);
    const oldTx = await createTestBankTransaction(h.companyId, oldStmt.id, {
      date: '2025-02-01',
      amount: -95,
      description: 'HISTORICAL ENTRY',
    });
    const oldJeId = await db.$transaction(async (tx) => {
      const jeId = await JournalEntryService.createFromBankTransaction(tx as never, {
        bankTxId: oldTx.id,
        bankTxDate: oldTx.date,
        bankTxAmount: -95,
        bankTxDescription: oldTx.description,
        bankGlAccountId: h.glBankId,
        counterpartyGlAccountId: h.glRuleDebitId,
        companyId: h.companyId,
      });
      await tx.bankTransaction.update({ where: { id: oldTx.id }, data: { glAccountId: h.glRuleDebitId } });
      return jeId!;
    });

    // N/M: BR-04 advisory behavior_meaning remains informational only
    const br04Entity = await db.companyKnowledge.create({
      data: {
        companyId: h.companyId,
        type: 'COMPANY',
        canonicalName: 'Toyota',
        aliases: ['TOYOTA LOAN 55'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });
    const br04Res = await confirmMeaningRoute(
      new NextRequest('http://localhost/api/company-knowledge/confirm-meaning', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${h.token}`,
          'x-company-id': h.companyId,
        },
        body: JSON.stringify({
          entityId: br04Entity.id,
          direction: 'debit',
          intent: 'LOAN_PAYMENT',
          scope: { level: 'bank_account', bankAccountId: h.bankAccountId },
          criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA LOAN' }],
          glAccountId: h.glPatternId,
          evidence: { transactionIds: [oldTx.id], observedDescriptions: ['TOYOTA LOAN 55'] },
        }),
      }),
      { params: Promise.resolve({}) },
    );
    expect(br04Res.status).toBe(201);

    // 1) Active V2 bifurcated rule GL-A vs S10 pattern GL-B (CONFLICT!)
    const { authorizedPatternId: conflictPatternId } = await seedAuthorizedS10Pattern({
      companyId: h.companyId,
      adminUserId: h.userId,
      entityName: 'Apex Conflicted',
      aliases: ['APEX LOAN 101', 'APEX LOAN 202', 'APEX LOAN 303', 'APEX LOAN 999'],
      glAccountId: h.glPatternId,
      samples: ['APEX LOAN 101', 'APEX LOAN 202', 'APEX LOAN 303'],
    });
    const conflictRule = await db.bankRule.create({
      data: {
        companyId: h.companyId,
        name: 'Apex Rule A',
        conditionType: 'contains',
        conditionValue: 'APEX LOAN',
        transactionDirection: 'any',
        glAccountId: h.glRuleDebitId,
        debitGlAccountId: h.glRuleDebitId,
        creditGlAccountId: h.glRuleCreditId,
        conditions: [{ field: 'description', operator: 'contains', value: 'APEX LOAN' }],
        priority: 10,
        isActive: true,
      },
    });

    // 2) Non-conflicting rule (for Apply-all + V2 credit check K/L)
    const normalRule = await db.bankRule.create({
      data: {
        companyId: h.companyId,
        name: 'Clean Vendor Rule',
        conditionType: 'contains',
        conditionValue: 'CLEAN VENDOR',
        transactionDirection: 'any',
        glAccountId: h.glRuleDebitId,
        debitGlAccountId: h.glRuleDebitId,
        creditGlAccountId: h.glRuleCreditId,
        conditions: [{ field: 'description', operator: 'contains', value: 'CLEAN VENDOR' }],
        priority: 20,
        isActive: true,
      },
    });

    // Import statement with: conflicting loan row, clean credit row (L), and BR-04 Toyota row (M)
    const csvRows = [
      { date: '2025-04-01', description: 'APEX LOAN 999', amount: -250 },
      { date: '2025-04-02', description: 'CLEAN VENDOR REFUND', amount: 180 },
      { date: '2025-04-03', description: 'TOYOTA LOAN 55', amount: -400 },
    ];
    const imp = await importCsv({
      companyId: h.companyId,
      bankAccountId: h.bankAccountId,
      userId: h.userId,
      fileName: 'conflict-statement.csv',
      rows: csvRows,
    });
    expect(imp.transactionCount).toBe(3);

    // A & G: Conflicting movement is pending with ZERO GL, ZERO matchedRuleId, ZERO JournalEntry, ZERO FINAL_DECISION_SOURCE, ZERO RuleExecutionAudit
    const conflictTx = await db.bankTransaction.findFirstOrThrow({
      where: { statementId: imp.statementId, description: 'APEX LOAN 999' },
    });
    expect(conflictTx.glAccountId).toBeNull();
    expect(conflictTx.matchedRuleId).toBeNull();
    expect(conflictTx.journalEntryId).toBeNull();

    // L & K: Clean V2 credit posted to creditGlAccountId (glRuleCreditId), BR-04 left pending
    const cleanCreditTx = await db.bankTransaction.findFirstOrThrow({
      where: { statementId: imp.statementId, description: 'CLEAN VENDOR REFUND' },
    });
    expect(cleanCreditTx.glAccountId).toBe(h.glRuleCreditId);
    expect(cleanCreditTx.matchedRuleId).toBe(normalRule.id);
    expect(cleanCreditTx.journalEntryId).not.toBeNull();

    const br04Tx = await db.bankTransaction.findFirstOrThrow({
      where: { statementId: imp.statementId, description: 'TOYOTA LOAN 55' },
    });
    expect(br04Tx.glAccountId).toBeNull();
    expect(br04Tx.journalEntryId).toBeNull();

    expect(
      await db.auditLog.count({
        where: { companyId: h.companyId, action: FINAL_DECISION_SOURCE_ACTION, entityId: conflictTx.id },
      }),
    ).toBe(0);
    expect(await db.ruleExecutionAudit.count({ where: { transactionId: conflictTx.id } })).toBe(0);
    expect(
      await db.pendingApproval.count({
        where: { companyId: h.companyId, action: 'ai_classification_proposal' },
      }),
    ).toBe(0);

    const conflictApprovals = await db.pendingApproval.findMany({
      where: { companyId: h.companyId, action: 'import_authority_conflict', status: 'pending' },
    });
    expect(conflictApprovals).toHaveLength(1);
    expect(conflictApprovals[0]!.payload).toMatchObject({
      transactionId: conflictTx.id,
      importHash: conflictTx.importHash,
      conflictReason: 'rule_vs_authorized_pattern',
      ruleCandidate: { matchedRuleId: conflictRule.id, glAccountId: h.glRuleDebitId },
      knowledgeCandidate: {
        kind: 's10_authorized_pattern',
        authorizedPatternId: conflictPatternId,
        glAccountId: h.glPatternId,
      },
    });
    expect(
      await db.auditLog.count({
        where: { companyId: h.companyId, action: 'IMPORT_AUTHORITY_CONFLICT', entityId: conflictTx.id },
      }),
    ).toBe(1);
    expect(await verifyAuditChain({ companyId: h.companyId })).toMatchObject({ valid: true });

    // I: Re-importing exact same CSV creates ZERO duplicate BankTransactions or PendingApprovals
    const retryImp = await importCsv({
      companyId: h.companyId,
      bankAccountId: h.bankAccountId,
      userId: h.userId,
      fileName: 'conflict-statement-retry.csv',
      rows: csvRows,
    });
    expect(retryImp.transactionCount).toBe(0);
    expect(
      await db.pendingApproval.count({
        where: { companyId: h.companyId, action: 'import_authority_conflict' },
      }),
    ).toBe(1);

    // Seed another pending non-conflicting movement to prove apply-all classifies non-conflicting while skipping conflicted (B + K)
    const cleanPendingStmt = await db.bankStatement.create({
      data: {
        companyId: h.companyId,
        bankAccountId: h.bankAccountId,
        startDate: new Date('2025-04-04'),
        endDate: new Date('2025-04-04'),
        openingBalance: 0,
        closingBalance: -60,
        format: 'csv',
        fileName: 'manual-pending.csv',
      },
    });
    const cleanPendingTx = await createTestBankTransaction(h.companyId, cleanPendingStmt.id, {
      date: '2025-04-04',
      amount: -60,
      description: 'CLEAN VENDOR MANUAL PENDING',
    });

    // B: executeApplyAll must skip conflictTx and classify cleanPendingTx
    const matchRes = await matchTransactions(h.companyId);
    const applyRes = await db.$transaction((tx) =>
      executeApplyAll(h.companyId, tx, matchRes, { userId: h.userId, origin: 'batch' }),
    );
    expect(applyRes.appliedCount).toBe(1);
    const conflictAfterApplyAll = await db.bankTransaction.findUniqueOrThrow({ where: { id: conflictTx.id } });
    expect(conflictAfterApplyAll.glAccountId).toBeNull();
    expect(conflictAfterApplyAll.matchedRuleId).toBeNull();
    expect(conflictAfterApplyAll.journalEntryId).toBeNull();
    const cleanPendingAfter = await db.bankTransaction.findUniqueOrThrow({ where: { id: cleanPendingTx.id } });
    expect(cleanPendingAfter.glAccountId).toBe(h.glRuleDebitId);
    expect(cleanPendingAfter.journalEntryId).not.toBeNull();

    // C: executeSingleRuleClassificationApply must also refuse conflictTx
    const singleRes = await db.$transaction((tx) =>
      executeSingleRuleClassificationApply(tx, {
        companyId: h.companyId,
        userId: h.userId,
        rule: {
          id: conflictRule.id,
          name: conflictRule.name,
          glAccountId: conflictRule.glAccountId,
          debitGlAccountId: conflictRule.debitGlAccountId,
          creditGlAccountId: conflictRule.creditGlAccountId,
        },
        debitIds: [conflictTx.id],
        creditIds: [],
      }),
    );
    expect(singleRes.actualMatched).toBe(0);
    expect(singleRes.acquiredIds).toEqual([]);

    // D: submitMovementBreakdown, revalidateAutoMatchCandidate, ReconciliationService.reconcile all refuse conflictTx
    await expect(
      submitMovementBreakdown(h.companyId, conflictTx.id, {
        principal: { glAccountId: h.glRuleDebitId, amount: '200.00' },
        interest: { glAccountId: h.glPatternId, amount: '50.00' },
      }),
    ).rejects.toThrow();

    expect(
      await db.$transaction((tx) => revalidateAutoMatchCandidate(tx as never, conflictTx.id, h.companyId)),
    ).toBe(false);

    const reconRes = await ReconciliationService.reconcile({
      companyId: h.companyId,
      bankAccountId: h.bankAccountId,
      createJournalEntries: true,
      transactions: [{ id: conflictTx.id, glAccountId: h.glRuleDebitId }],
    });
    expect(reconRes.reconciledCount).toBe(0);
    expect(reconRes.journalEntriesCreated).toBe(0);

    const conflictFinal = await db.bankTransaction.findUniqueOrThrow({ where: { id: conflictTx.id } });
    expect(conflictFinal.glAccountId).toBeNull();
    expect(conflictFinal.matchedRuleId).toBeNull();
    expect(conflictFinal.journalEntryId).toBeNull();
    expect(conflictFinal.isReconciled).toBe(false);

    // N: Historical row & JE unchanged
    const reloadedOld = await db.bankTransaction.findUniqueOrThrow({ where: { id: oldTx.id } });
    expect(reloadedOld.glAccountId).toBe(h.glRuleDebitId);
    expect(reloadedOld.journalEntryId).toBe(oldJeId);

    // J: Locked fiscal period aborts import with conflict atomically (0 orphan PendingApprovals, valid AuditChain)
    await db.fiscalPeriod.create({
      data: {
        companyId: h.companyId,
        name: 'Locked May 2025',
        startDate: new Date('2025-05-01T00:00:00Z'),
        endDate: new Date('2025-05-31T23:59:59Z'),
        isLocked: true,
      },
    });
    const countsBeforeLock = await Promise.all([
      db.bankStatement.count({ where: { companyId: h.companyId } }),
      db.bankTransaction.count({ where: { statement: { companyId: h.companyId } } }),
      db.pendingApproval.count({ where: { companyId: h.companyId } }),
      db.auditLog.count({ where: { companyId: h.companyId } }),
    ]);

    await expect(
      importCsv({
        companyId: h.companyId,
        bankAccountId: h.bankAccountId,
        userId: h.userId,
        fileName: 'may-locked-conflict.csv',
        rows: [
          { date: '2025-05-10', description: 'APEX LOAN 999', amount: -300 },
          { date: '2025-05-11', description: 'CLEAN VENDOR MAY', amount: -50 },
        ],
      }),
    ).rejects.toThrow();

    const countsAfterLock = await Promise.all([
      db.bankStatement.count({ where: { companyId: h.companyId } }),
      db.bankTransaction.count({ where: { statement: { companyId: h.companyId } } }),
      db.pendingApproval.count({ where: { companyId: h.companyId } }),
      db.auditLog.count({ where: { companyId: h.companyId } }),
    ]);
    expect(countsAfterLock).toEqual(countsBeforeLock);
    expect(await verifyAuditChain({ companyId: h.companyId })).toMatchObject({ valid: true });
  });

  it('H (same GL) & legacy certain divergence & S10 without rule: attributes same-GL to RULE, rule over legacy certain with divergence log, preserves S10 no-rule', async () => {
    const h = await setupHarness('samegl-and-legacy');

    // S10 pattern GL-A + Active rule GL-A -> RULE with matchedRuleId
    await seedAuthorizedS10Pattern({
      companyId: h.companyId,
      adminUserId: h.userId,
      entityName: 'Agree Vendor',
      aliases: ['AGREE FEE 10', 'AGREE FEE 20', 'AGREE FEE 30', 'AGREE FEE 99'],
      glAccountId: h.glRuleDebitId,
      samples: ['AGREE FEE 10', 'AGREE FEE 20', 'AGREE FEE 30'],
    });
    const agreeRule = await db.bankRule.create({
      data: {
        companyId: h.companyId,
        name: 'Agree Rule',
        conditionType: 'contains',
        conditionValue: 'AGREE FEE',
        transactionDirection: 'debit',
        glAccountId: h.glRuleDebitId,
        debitGlAccountId: h.glRuleDebitId,
        conditions: [{ field: 'description', operator: 'contains', value: 'AGREE FEE' }],
        priority: 10,
        isActive: true,
      },
    });

    // Legacy certain accredited (GL-C) + Active rule (GL-A) -> Rule wins + divergence AuditLog (KE intact)
    const legacyEnt = await db.companyKnowledge.create({
      data: {
        companyId: h.companyId,
        type: 'COMPANY',
        canonicalName: 'Legacy Override Co',
        aliases: ['LEGACY OVERRIDE PAYMENT'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });
    const legacyItem = await db.memoryItem.create({
      data: {
        companyId: h.companyId,
        type: 'classification',
        status: 'active',
        confidence: 'certain',
        sourceAuthor: 'user',
        sourceName: 'correction',
        sourceObservedAt: new Date(),
        content: JSON.stringify({
          pattern: '',
          entityId: legacyEnt.id,
          glAccountId: h.glLegacyCertainId,
          direction: 'debit',
          source: 'user_correction',
        }),
      },
    });
    const overrideRule = await db.bankRule.create({
      data: {
        companyId: h.companyId,
        name: 'Override Rule A',
        conditionType: 'contains',
        conditionValue: 'LEGACY OVERRIDE',
        transactionDirection: 'debit',
        glAccountId: h.glRuleDebitId,
        debitGlAccountId: h.glRuleDebitId,
        conditions: [{ field: 'description', operator: 'contains', value: 'LEGACY OVERRIDE' }],
        priority: 15,
        isActive: true,
      },
    });

    // S10 pattern GL-B with NO active rule -> preserves S10 KNOWLEDGE execution
    await seedAuthorizedS10Pattern({
      companyId: h.companyId,
      adminUserId: h.userId,
      entityName: 'NoRule S10 Co',
      aliases: ['NORULE S10 11', 'NORULE S10 22', 'NORULE S10 33', 'NORULE S10 99'],
      glAccountId: h.glPatternId,
      samples: ['NORULE S10 11', 'NORULE S10 22', 'NORULE S10 33'],
    });

    const imp = await importCsv({
      companyId: h.companyId,
      bankAccountId: h.bankAccountId,
      userId: h.userId,
      fileName: 'authority-precedence.csv',
      rows: [
        { date: '2025-04-05', description: 'AGREE FEE 99', amount: -40 },
        { date: '2025-04-06', description: 'LEGACY OVERRIDE PAYMENT', amount: -55 },
        { date: '2025-04-07', description: 'NORULE S10 99', amount: -70 },
      ],
    });
    expect(imp.transactionCount).toBe(3);

    const agreeTx = await db.bankTransaction.findFirstOrThrow({
      where: { statementId: imp.statementId, description: 'AGREE FEE 99' },
    });
    expect(agreeTx.glAccountId).toBe(h.glRuleDebitId);
    expect(agreeTx.matchedRuleId).toBe(agreeRule.id);

    const overrideTx = await db.bankTransaction.findFirstOrThrow({
      where: { statementId: imp.statementId, description: 'LEGACY OVERRIDE PAYMENT' },
    });
    expect(overrideTx.glAccountId).toBe(h.glRuleDebitId);
    expect(overrideTx.matchedRuleId).toBe(overrideRule.id);
    expect(
      await db.auditLog.count({
        where: {
          companyId: h.companyId,
          action: 'IMPORT_RULE_OVER_LEGACY_KE_DIVERGENCE',
          entityId: overrideTx.id,
        },
      }),
    ).toBe(1);
    const legacyKeStillActive = await db.memoryItem.findUniqueOrThrow({ where: { id: legacyItem.id } });
    expect(legacyKeStillActive.status).toBe('active');

    const s10Tx = await db.bankTransaction.findFirstOrThrow({
      where: { statementId: imp.statementId, description: 'NORULE S10 99' },
    });
    expect(s10Tx.glAccountId).toBe(h.glPatternId);
    expect(s10Tx.matchedRuleId).toBeNull();
    expect(s10Tx.journalEntryId).not.toBeNull();
    expect(await verifyAuditChain({ companyId: h.companyId })).toMatchObject({ valid: true });
  });

  it('E, F, G, H: Real PostgreSQL concurrency — dual apply, Order A (conflict -> apply), Order B (apply -> attempt conflict), and dual resolution race', async () => {
    const h = await setupHarness('concurrency');
    const rule = await db.bankRule.create({
      data: {
        companyId: h.companyId,
        name: 'Concurrent Rule',
        conditionType: 'contains',
        conditionValue: 'RACE VENDOR',
        transactionDirection: 'debit',
        glAccountId: h.glRuleDebitId,
        debitGlAccountId: h.glRuleDebitId,
        conditions: [{ field: 'description', operator: 'contains', value: 'RACE VENDOR' }],
        priority: 10,
        isActive: true,
      },
    });
    const stmt = await createTestBankStatement(h.companyId, h.bankAccountId);

    const txF = await createTestBankTransaction(h.companyId, stmt.id, {
      date: '2025-04-10',
      amount: -110,
      description: 'RACE VENDOR ORDER F',
    });
    await db.bankTransaction.update({ where: { id: txF.id }, data: { importHash: `hash-f-${txF.id}` } });

    const createConflictIfEligible = (transactionInvariants as Record<string, unknown>)
      .createAuthorityConflictIfEligible as (
      tx: unknown,
      input: Record<string, unknown>,
    ) => Promise<{ created: boolean; reason: string; approvalId?: string }>;
    const lockBankTransactionsForDecision = (transactionInvariants as Record<string, unknown>)
      .lockBankTransactionsForDecision as (
      tx: unknown,
      companyId: string,
      transactionIds: string[],
    ) => Promise<unknown[]>;

    expect(typeof createConflictIfEligible).toBe('function');
    expect(typeof lockBankTransactionsForDecision).toBe('function');

    const conflictPayloadF = {
      companyId: h.companyId,
      userId: h.userId,
      transactionId: txF.id,
      importHash: `hash-f-${txF.id}`,
      statementId: stmt.id,
      bankAccountId: h.bankAccountId,
      conflictReason: 'rule_vs_authorized_pattern',
      ruleCandidate: {
        engineMode: 'legacy',
        status: 'matched',
        matchedRuleId: rule.id,
        glAccountId: h.glRuleDebitId,
        candidateRuleIds: [rule.id],
        reason: 'matched',
      },
      knowledgeCandidate: {
        kind: 's10_authorized_pattern',
        entityId: 'ent-f',
        memoryItemId: null,
        authorizedPatternId: 'pat-f',
        glAccountId: h.glPatternId,
      },
    };

    let signalOrderFLockAcquired!: () => void;
    const orderFLockAcquired = new Promise<void>((resolve) => {
      signalOrderFLockAcquired = resolve;
    });

    const orderFConflictPromise = db.$transaction(async (tx) => {
      await lockBankTransactionsForDecision(tx, h.companyId, [txF.id]);
      signalOrderFLockAcquired();
      await sleep(120);
      return createConflictIfEligible(tx, conflictPayloadF);
    });
    await orderFLockAcquired;
    const orderFApplyPromise = db.$transaction((tx) =>
      executeSingleRuleClassificationApply(tx, {
        companyId: h.companyId,
        userId: h.userId,
        rule: {
          id: rule.id,
          name: rule.name,
          glAccountId: rule.glAccountId,
          debitGlAccountId: rule.debitGlAccountId,
          creditGlAccountId: rule.creditGlAccountId,
        },
        debitIds: [txF.id],
        creditIds: [],
      }),
    );

    const [fConflictRes, fApplyRes] = await Promise.all([orderFConflictPromise, orderFApplyPromise]);
    expect(fConflictRes.created).toBe(true);
    expect(fApplyRes.actualMatched).toBe(0);
    const txFAfter = await db.bankTransaction.findUniqueOrThrow({ where: { id: txF.id } });
    expect(txFAfter.glAccountId).toBeNull();
    expect(txFAfter.journalEntryId).toBeNull();

    const txG = await createTestBankTransaction(h.companyId, stmt.id, {
      date: '2025-04-11',
      amount: -120,
      description: 'RACE VENDOR ORDER G',
    });
    await db.bankTransaction.update({ where: { id: txG.id }, data: { importHash: `hash-g-${txG.id}` } });

    let signalOrderGLockAcquired!: () => void;
    const orderGLockAcquired = new Promise<void>((resolve) => {
      signalOrderGLockAcquired = resolve;
    });

    const orderGApplyPromise = db.$transaction(async (tx) => {
      await lockBankTransactionsForDecision(tx, h.companyId, [txG.id]);
      signalOrderGLockAcquired();
      await sleep(120);
      return executeSingleRuleClassificationApply(tx, {
        companyId: h.companyId,
        userId: h.userId,
        rule: {
          id: rule.id,
          name: rule.name,
          glAccountId: rule.glRuleDebitId,
          debitGlAccountId: rule.debitGlAccountId,
          creditGlAccountId: rule.creditGlAccountId,
        },
        debitIds: [txG.id],
        creditIds: [],
      });
    });
    await orderGLockAcquired;
    const orderGConflictPromise = db.$transaction((tx) =>
      createConflictIfEligible(tx, {
        ...conflictPayloadF,
        transactionId: txG.id,
        importHash: `hash-g-${txG.id}`,
      }),
    );

    const [gApplyRes, gConflictRes] = await Promise.all([orderGApplyPromise, orderGConflictPromise]);
    expect(gApplyRes.actualMatched).toBe(1);
    expect(gConflictRes.created).toBe(false);
    expect(gConflictRes.reason).toBe('already_classified');
    expect(
      await db.pendingApproval.count({
        where: {
          companyId: h.companyId,
          action: 'import_authority_conflict',
          status: 'pending',
          payload: { path: ['transactionId'], equals: txG.id },
        },
      }),
    ).toBe(0);

    const txE = await createTestBankTransaction(h.companyId, stmt.id, {
      date: '2025-04-12',
      amount: -130,
      description: 'RACE VENDOR ORDER E',
    });
    const matchResE = await matchTransactions(h.companyId);
    const [applyE1, applyE2] = await Promise.all([
      db.$transaction((tx) => executeApplyAll(h.companyId, tx, matchResE, { userId: h.userId, origin: 'batch' })),
      db.$transaction((tx) => executeApplyAll(h.companyId, tx, matchResE, { userId: h.userId, origin: 'batch' })),
    ]);
    expect(applyE1.appliedCount + applyE2.appliedCount).toBe(1);
    expect(await db.bankTransaction.findUniqueOrThrow({ where: { id: txE.id } })).toMatchObject({
      glAccountId: h.glRuleDebitId,
      matchedRuleId: rule.id,
    });

    const approvalF = await db.pendingApproval.findFirstOrThrow({
      where: {
        companyId: h.companyId,
        action: 'import_authority_conflict',
        status: 'pending',
        payload: { path: ['transactionId'], equals: txF.id },
      },
    });
    const resolveAttempt = () =>
      db.$transaction(async (tx) => {
        await lockBankTransactionsForDecision(tx, h.companyId, [txF.id]);
        const claimed = await tx.pendingApproval.updateMany({
          where: { id: approvalF.id, companyId: h.companyId, action: 'import_authority_conflict', status: 'pending' },
          data: { status: 'resolved' },
        });
        return claimed.count;
      });
    const [resCount1, resCount2] = await Promise.all([resolveAttempt(), resolveAttempt()]);
    expect(resCount1 + resCount2).toBe(1);
  });
});
