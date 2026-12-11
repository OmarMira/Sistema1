import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { createSession } from '@/lib/sessions';
import { ImportService } from '@/lib/services/import.service';
import { FINAL_DECISION_SOURCE_ACTION } from '@/lib/final-decision-trace';
import { POST as confirmMeaningRoute } from '@/app/api/company-knowledge/confirm-meaning/route';
import { GET as smartClassifyRoute } from '@/app/api/learning/smart-classify/route';
import { JournalEntryService } from '@/lib/services/journal-entry.service';
import {
  AUTHORIZED_PATTERN_TYPE,
  authorizeStructuralCandidate,
  createAdapter,
  discoverStructuralCandidateForGroup,
  getClassificationObservationRecords,
  learnEntityTreatment,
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

type CompanyHarness = {
  companyId: string;
  userId: string;
  token: string;
  bankAccountId: string;
  glBankId: string;
  glKnowledgeId: string;
  glRuleId: string;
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

describe('Legacy KE accounting authority integrity (Alternative 1 — disposable PG)', () => {
  const createdCompanyIds: string[] = [];

  async function setupHarness(tag: string): Promise<CompanyHarness> {
    const user = await createTestUser(`legacy-ke-${tag}@example.com`);
    const company = await createTestCompany(`Legacy KE Authority ${tag}`);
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
    const glKnowledge = await createTestGlAccount({
      companyId: company.id,
      code: '6050',
      name: 'KE Expense',
      accountType: 'expense',
      normalBalance: 'debit',
    });
    const glRule = await createTestGlAccount({
      companyId: company.id,
      code: '6080',
      name: 'Rule Expense',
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
      glKnowledgeId: glKnowledge.id,
      glRuleId: glRule.id,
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
      await db.journalChainHead.deleteMany({ where: filter }).catch(() => {});
      await db.memoryVersion.deleteMany({ where: { item: filter } }).catch(() => {});
      await db.confidenceLog.deleteMany({ where: { item: filter } }).catch(() => {});
      await db.traceabilityLog.deleteMany({ where: { item: filter } }).catch(() => {});
      await db.memoryItem.deleteMany({ where: filter }).catch(() => {});
      await db.companyKnowledge.deleteMany({ where: filter }).catch(() => {});
    }
    await clearDatabase();
  });

  it('1 & 2: blocks legacy tentative treatment without active rule (stays pending) and delegates to active rule when present', async () => {
    // 1) Legacy tentative WITHOUT active rule -> pending, 0 JE, 0 KNOWLEDGE trace
    const hNoRule = await setupHarness('tent-norule');
    const entNoRule = await db.companyKnowledge.create({
      data: {
        companyId: hNoRule.companyId,
        type: 'COMPANY',
        canonicalName: 'Tentative NoRule Vendor',
        aliases: ['PAYMENT TO TENTATIVE NORULE'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });
    const adapter1 = createAdapter(db, (fn) => db.$transaction(fn));
    const learned1 = await learnEntityTreatment(
      adapter1,
      hNoRule.companyId,
      entNoRule.id,
      hNoRule.glKnowledgeId,
      'debit',
      'user_correction',
    );
    expect(learned1.status).toBe('CREATED');

    const res1 = await importCsv({
      companyId: hNoRule.companyId,
      bankAccountId: hNoRule.bankAccountId,
      userId: hNoRule.userId,
      fileName: 'tent-norule.csv',
      rows: [{ date: '2025-04-01', description: 'PAYMENT TO TENTATIVE NORULE', amount: -120 }],
    });
    const tx1 = await db.bankTransaction.findFirstOrThrow({ where: { statementId: res1.statementId } });
    expect(tx1.glAccountId).toBeNull();
    expect(tx1.matchedRuleId).toBeNull();
    expect(tx1.journalEntryId).toBeNull();
    expect(await db.journalEntry.count({ where: { companyId: hNoRule.companyId } })).toBe(0);
    expect(
      await db.auditLog.count({ where: { companyId: hNoRule.companyId, action: FINAL_DECISION_SOURCE_ACTION } }),
    ).toBe(0);

    // 2) Legacy tentative WITH active rule -> active rule executes with RULE provenance
    const hWithRule = await setupHarness('tent-withrule');
    const entWithRule = await db.companyKnowledge.create({
      data: {
        companyId: hWithRule.companyId,
        type: 'COMPANY',
        canonicalName: 'Tentative WithRule Vendor',
        aliases: ['PAYMENT TO TENTATIVE WITHRULE'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });
    const rule = await db.bankRule.create({
      data: {
        companyId: hWithRule.companyId,
        name: 'Active Rule',
        conditionType: 'contains',
        conditionValue: 'TENTATIVE WITHRULE',
        transactionDirection: 'debit',
        glAccountId: hWithRule.glRuleId,
        debitGlAccountId: hWithRule.glRuleId,
        conditions: [{ field: 'description', operator: 'contains', value: 'TENTATIVE WITHRULE' }],
        priority: 10,
        isActive: true,
      },
    });
    const adapter2 = createAdapter(db, (fn) => db.$transaction(fn));
    await learnEntityTreatment(
      adapter2,
      hWithRule.companyId,
      entWithRule.id,
      hWithRule.glKnowledgeId,
      'debit',
      'user_correction',
    );

    const res2 = await importCsv({
      companyId: hWithRule.companyId,
      bankAccountId: hWithRule.bankAccountId,
      userId: hWithRule.userId,
      fileName: 'tent-withrule.csv',
      rows: [{ date: '2025-04-02', description: 'PAYMENT TO TENTATIVE WITHRULE', amount: -240 }],
    });
    const tx2 = await db.bankTransaction.findFirstOrThrow({ where: { statementId: res2.statementId } });
    expect(tx2.glAccountId).toBe(hWithRule.glRuleId);
    expect(tx2.matchedRuleId).toBe(rule.id);
    expect(tx2.journalEntryId).not.toBeNull();
    const trace2 = await db.auditLog.findFirstOrThrow({
      where: { companyId: hWithRule.companyId, action: FINAL_DECISION_SOURCE_ACTION, entityId: tx2.id },
    });
    expect(JSON.parse(trace2.details ?? '{}').source).toBe('RULE');
  });

  it('3: blocks legacy certain treatments lacking multi-factor human accreditation (including isolated single-field cases)', async () => {
    const h = await setupHarness('certain-unaccredited');

    const eSystem = await db.companyKnowledge.create({
      data: {
        companyId: h.companyId,
        type: 'COMPANY',
        canonicalName: 'Certain System Co',
        aliases: ['PAYMENT TO CERTAIN SYSTEM CO'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });
    const eUserAuthorOnly = await db.companyKnowledge.create({
      data: {
        companyId: h.companyId,
        type: 'COMPANY',
        canonicalName: 'Certain AuthorOnly Co',
        aliases: ['PAYMENT TO CERTAIN AUTHORONLY CO'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });
    const eSourceNameOnly = await db.companyKnowledge.create({
      data: {
        companyId: h.companyId,
        type: 'COMPANY',
        canonicalName: 'Certain SourceNameOnly Co',
        aliases: ['PAYMENT TO CERTAIN SOURCENAMEONLY CO'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });

    // All three have confidence: 'certain', each missing full multi-factor human accreditation
    await db.memoryItem.create({
      data: {
        companyId: h.companyId,
        type: 'classification',
        status: 'active',
        confidence: 'certain',
        sourceAuthor: 'system',
        sourceName: 'import',
        sourceObservedAt: new Date(),
        content: JSON.stringify({
          pattern: '',
          glAccountId: h.glKnowledgeId,
          direction: 'debit',
          source: 'import_correction',
          entityId: eSystem.id,
        }),
      },
    });
    await db.memoryItem.create({
      data: {
        companyId: h.companyId,
        type: 'classification',
        status: 'active',
        confidence: 'certain',
        sourceAuthor: 'user_123',
        sourceName: 'import',
        sourceObservedAt: new Date(),
        content: JSON.stringify({
          pattern: '',
          glAccountId: h.glKnowledgeId,
          direction: 'debit',
          source: 'user_correction',
          entityId: eUserAuthorOnly.id,
        }),
      },
    });
    await db.memoryItem.create({
      data: {
        companyId: h.companyId,
        type: 'classification',
        status: 'active',
        confidence: 'certain',
        sourceAuthor: 'system',
        sourceName: 'correction',
        sourceObservedAt: new Date(),
        content: JSON.stringify({
          pattern: '',
          glAccountId: h.glKnowledgeId,
          direction: 'debit',
          source: 'user_correction',
          entityId: eSourceNameOnly.id,
        }),
      },
    });

    const res = await importCsv({
      companyId: h.companyId,
      bankAccountId: h.bankAccountId,
      userId: h.userId,
      fileName: 'unaccredited-certain.csv',
      rows: [
        { date: '2025-04-01', description: 'PAYMENT TO CERTAIN SYSTEM CO', amount: -100 },
        { date: '2025-04-02', description: 'PAYMENT TO CERTAIN AUTHORONLY CO', amount: -200 },
        { date: '2025-04-03', description: 'PAYMENT TO CERTAIN SOURCENAMEONLY CO', amount: -300 },
      ],
    });
    expect(res.transactionCount).toBe(3);

    const txns = await db.bankTransaction.findMany({ where: { statementId: res.statementId } });
    expect(txns).toHaveLength(3);
    for (const tx of txns) {
      expect(tx.glAccountId).toBeNull();
      expect(tx.matchedRuleId).toBeNull();
      expect(tx.journalEntryId).toBeNull();
    }
    expect(await db.journalEntry.count({ where: { companyId: h.companyId } })).toBe(0);
    expect(
      await db.auditLog.count({ where: { companyId: h.companyId, action: FINAL_DECISION_SOURCE_ACTION } }),
    ).toBe(0);
  });

  it('4 & 5: preserves verified S10 authorizeStructuralCandidate behavior while blocking unverified structural patterns', async () => {
    const h = await setupHarness('s10-structural');

    const eVerified = await db.companyKnowledge.create({
      data: {
        companyId: h.companyId,
        type: 'COMPANY',
        canonicalName: 'Verified Pattern Vendor',
        aliases: ['ALPHA 100 BETA', 'ALPHA 200 BETA', 'ALPHA 300 BETA', 'ALPHA 999 BETA'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });
    const eForged = await db.companyKnowledge.create({
      data: {
        companyId: h.companyId,
        type: 'COMPANY',
        canonicalName: 'Forged Pattern Vendor',
        aliases: ['OMEGA 999 DELTA'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });

    // 4) Real S10 structural authorization flow
    const adapter = createAdapter(db, (fn) => db.$transaction(fn));
    for (const [idx, desc] of ['ALPHA 100 BETA', 'ALPHA 200 BETA', 'ALPHA 300 BETA'].entries()) {
      const obs = await recordClassificationObservation(adapter, h.companyId, {
        entityId: eVerified.id,
        originalDescription: desc,
        glAccountId: h.glKnowledgeId,
        direction: 'debit',
        source: 'user_correction',
        transactionId: `tx_obs_${idx}`,
      });
      expect(obs.ok).toBe(true);
    }
    const key: StructuralGroupKey = {
      companyId: h.companyId,
      entityId: eVerified.id,
      glAccountId: h.glKnowledgeId,
      direction: 'debit',
    };
    const discovery = await discoverStructuralCandidateForGroup(adapter, key);
    expect(discovery.kind).toBe('candidate');
    if (discovery.kind !== 'candidate') throw new Error('Expected candidate');

    const rec = await recordStructuralCandidate(adapter, discovery.candidate);
    expect(rec.ok).toBe(true);
    if (!rec.ok) throw new Error('Expected candidate recorded');

    const auth = await authorizeStructuralCandidate(adapter, h.companyId, rec.candidateId, h.userId);
    expect(auth.status).toBe('AUTHORIZED');

    // 5) Forged/unverified authorized_pattern items: (a) tentative confidence, (b) missing pattern_authorization / mismatched actor
    await db.memoryItem.create({
      data: {
        companyId: h.companyId,
        type: AUTHORIZED_PATTERN_TYPE,
        status: 'active',
        confidence: 'tentative',
        sourceAuthor: h.userId,
        sourceName: 'pattern_authorization',
        sourceObservedAt: new Date(),
        content: JSON.stringify({
          companyId: h.companyId,
          entityId: eForged.id,
          glAccountId: h.glKnowledgeId,
          direction: 'debit',
          segments: [{ kind: 'stable', value: 'omega' }, { kind: 'variable', evidence: ['100'] }, { kind: 'stable', value: 'delta' }],
          sourceCandidateId: 'cand_forged_1',
          observationIds: ['obs_1', 'obs_2', 'obs_3'],
          authorizedBy: h.userId,
          authorizedAt: new Date().toISOString(),
        }),
      },
    });
    const eMismatch = await db.companyKnowledge.create({
      data: {
        companyId: h.companyId,
        type: 'COMPANY',
        canonicalName: 'Mismatch Pattern Vendor',
        aliases: ['SIGMA 999 KAPPA'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });
    await db.memoryItem.create({
      data: {
        companyId: h.companyId,
        type: AUTHORIZED_PATTERN_TYPE,
        status: 'active',
        confidence: 'certain',
        sourceAuthor: 'system',
        sourceName: 'import',
        sourceObservedAt: new Date(),
        content: JSON.stringify({
          companyId: h.companyId,
          entityId: eMismatch.id,
          glAccountId: h.glKnowledgeId,
          direction: 'debit',
          segments: [{ kind: 'stable', value: 'sigma' }, { kind: 'variable', evidence: ['100'] }, { kind: 'stable', value: 'kappa' }],
          sourceCandidateId: 'cand_forged_2',
          observationIds: ['obs_4', 'obs_5', 'obs_6'],
          authorizedBy: h.userId,
          authorizedAt: new Date().toISOString(),
        }),
      },
    });

    const imp = await importCsv({
      companyId: h.companyId,
      bankAccountId: h.bankAccountId,
      userId: h.userId,
      fileName: 's10-import.csv',
      rows: [
        { date: '2025-04-05', description: 'ALPHA 999 BETA', amount: -500 },
        { date: '2025-04-06', description: 'OMEGA 999 DELTA', amount: -600 },
        { date: '2025-04-07', description: 'SIGMA 999 KAPPA', amount: -700 },
      ],
    });
    expect(imp.transactionCount).toBe(3);

    const txVerified = await db.bankTransaction.findFirstOrThrow({
      where: { statementId: imp.statementId, description: 'ALPHA 999 BETA' },
    });
    expect(txVerified.glAccountId).toBe(h.glKnowledgeId);
    expect(txVerified.journalEntryId).not.toBeNull();
    const traceVerified = await db.auditLog.findFirstOrThrow({
      where: { companyId: h.companyId, action: FINAL_DECISION_SOURCE_ACTION, entityId: txVerified.id },
    });
    expect(JSON.parse(traceVerified.details ?? '{}').source).toBe('KNOWLEDGE');

    for (const unverifiedDesc of ['OMEGA 999 DELTA', 'SIGMA 999 KAPPA']) {
      const txUnverified = await db.bankTransaction.findFirstOrThrow({
        where: { statementId: imp.statementId, description: unverifiedDesc },
      });
      expect(txUnverified.glAccountId).toBeNull();
      expect(txUnverified.matchedRuleId).toBeNull();
      expect(txUnverified.journalEntryId).toBeNull();
    }
    expect(await db.journalEntry.count({ where: { companyId: h.companyId } })).toBe(1);
  });

  it('6, 7, 8, 9, 10: active rules work, historical KNOWLEDGE entries stay immutable, locked fiscal period rolls back with zero partial writes, and BR-04 remains advisory', async () => {
    const h = await setupHarness('invariants');

    // 7) Pre-existing historical KNOWLEDGE transaction & hash-chained posted JournalEntry
    const oldStmt = await createTestBankStatement(h.companyId, h.bankAccountId);
    const oldTx = await createTestBankTransaction(h.companyId, oldStmt.id, {
      date: '2025-03-15',
      amount: -150,
      description: 'HISTORICAL KE TX',
    });
    const oldJeId = await db.$transaction(async (tx) => {
      const jeId = await JournalEntryService.createFromBankTransaction(tx, {
        bankTxId: oldTx.id,
        bankTxDate: oldTx.date,
        bankTxAmount: -150,
        bankTxDescription: oldTx.description,
        bankGlAccountId: h.glBankId,
        counterpartyGlAccountId: h.glKnowledgeId,
        companyId: h.companyId,
      });
      await tx.bankTransaction.update({
        where: { id: oldTx.id },
        data: { glAccountId: h.glKnowledgeId },
      });
      return jeId!;
    });
    await db.auditLog.create({
      data: {
        companyId: h.companyId,
        userId: h.userId,
        action: FINAL_DECISION_SOURCE_ACTION,
        entity: 'BankTransaction',
        entityId: oldTx.id,
        details: JSON.stringify({ source: 'KNOWLEDGE' }),
      },
    });

    // 9) BR-04 entity_behavior_meaning confirmed for another entity
    const br04Entity = await db.companyKnowledge.create({
      data: {
        companyId: h.companyId,
        type: 'COMPANY',
        canonicalName: 'Toyota',
        aliases: ['TOYOTA LOAN', 'PAYMENT TO TOYOTA LOAN'],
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
          criteria: [{ field: 'description', operator: 'contains', value: 'LOAN' }],
          glAccountId: h.glKnowledgeId,
          evidence: { transactionIds: [oldTx.id], observedDescriptions: ['PAYMENT TO TOYOTA LOAN'] },
        }),
      }),
      { params: Promise.resolve({}) },
    );
    expect(br04Res.status).toBe(201);

    // 6) Active rule with NO legacy knowledge -> classifies and posts normally
    const rule = await db.bankRule.create({
      data: {
        companyId: h.companyId,
        name: 'Utilities Active Rule',
        conditionType: 'contains',
        conditionValue: 'ELECTRIC UTILITY',
        transactionDirection: 'debit',
        glAccountId: h.glRuleId,
        debitGlAccountId: h.glRuleId,
        conditions: [{ field: 'description', operator: 'contains', value: 'ELECTRIC UTILITY' }],
        priority: 10,
        isActive: true,
      },
    });

    const newImp = await importCsv({
      companyId: h.companyId,
      bankAccountId: h.bankAccountId,
      userId: h.userId,
      fileName: 'april-import.csv',
      rows: [
        { date: '2025-04-10', description: 'ELECTRIC UTILITY CO', amount: -310 },
        { date: '2025-04-11', description: 'PAYMENT TO TOYOTA LOAN', amount: -450 },
      ],
    });
    expect(newImp.transactionCount).toBe(2);

    const txRule = await db.bankTransaction.findFirstOrThrow({
      where: { statementId: newImp.statementId, description: 'ELECTRIC UTILITY CO' },
    });
    expect(txRule.glAccountId).toBe(h.glRuleId);
    expect(txRule.matchedRuleId).toBe(rule.id);
    expect(txRule.journalEntryId).not.toBeNull();

    // BR-04 row stays unclassified while smart-classify still recalls it
    const txBr04 = await db.bankTransaction.findFirstOrThrow({
      where: { statementId: newImp.statementId, description: 'PAYMENT TO TOYOTA LOAN' },
    });
    expect(txBr04.glAccountId).toBeNull();
    expect(txBr04.journalEntryId).toBeNull();

    const smartRes = await smartClassifyRoute(
      new NextRequest(
        `http://localhost/api/learning/smart-classify?companyId=${h.companyId}&direction=debit`,
        { method: 'GET', headers: { authorization: `Bearer ${h.token}`, 'x-company-id': h.companyId } },
      ),
      { params: Promise.resolve({}) },
    );
    expect(smartRes.status).toBe(200);
    const smartJson = (await smartRes.json()) as {
      data: Array<{ resolvedEntityId?: string; behaviorMeaning?: { status: string } }>;
    };
    expect(smartJson.data.find((c) => c.resolvedEntityId === br04Entity.id)?.behaviorMeaning?.status).toBe(
      'FOUND_CONFIRMED',
    );

    // 7) Historical KNOWLEDGE row & JournalEntry untouched
    const reloadedOldTx = await db.bankTransaction.findUniqueOrThrow({ where: { id: oldTx.id } });
    expect(reloadedOldTx.glAccountId).toBe(h.glKnowledgeId);
    expect(reloadedOldTx.journalEntryId).toBe(oldJeId);
    const reloadedOldJe = await db.journalEntry.findUniqueOrThrow({
      where: { id: oldJeId },
      include: { lines: true },
    });
    expect(reloadedOldJe.status).toBe('posted');
    expect(reloadedOldJe.lines).toHaveLength(2);

    // 8 & 10) Locked fiscal period aborts atomically with ZERO partial writes (not even uncategorized rows, statements, JE, or AuditLog)
    await db.fiscalPeriod.create({
      data: {
        companyId: h.companyId,
        name: 'May 2025 Locked',
        startDate: new Date('2025-05-01T00:00:00Z'),
        endDate: new Date('2025-05-31T23:59:59Z'),
        isLocked: true,
      },
    });
    const countsBeforeLocked = await Promise.all([
      db.bankStatement.count({ where: { companyId: h.companyId } }),
      db.bankTransaction.count({ where: { statement: { companyId: h.companyId } } }),
      db.journalEntry.count({ where: { companyId: h.companyId } }),
      db.journalLine.count({ where: { entry: { companyId: h.companyId } } }),
      db.auditLog.count({ where: { companyId: h.companyId, action: FINAL_DECISION_SOURCE_ACTION } }),
    ]);

    await expect(
      importCsv({
        companyId: h.companyId,
        bankAccountId: h.bankAccountId,
        userId: h.userId,
        fileName: 'may-locked.csv',
        rows: [
          { date: '2025-05-10', description: 'UNMATCHED PENDING', amount: -50 },
          { date: '2025-05-11', description: 'ELECTRIC UTILITY CO', amount: -320 },
        ],
      }),
    ).rejects.toThrow();

    const countsAfterLocked = await Promise.all([
      db.bankStatement.count({ where: { companyId: h.companyId } }),
      db.bankTransaction.count({ where: { statement: { companyId: h.companyId } } }),
      db.journalEntry.count({ where: { companyId: h.companyId } }),
      db.journalLine.count({ where: { entry: { companyId: h.companyId } } }),
      db.auditLog.count({ where: { companyId: h.companyId, action: FINAL_DECISION_SOURCE_ACTION } }),
    ]);
    expect(countsAfterLocked).toEqual(countsBeforeLocked);
  });
});
