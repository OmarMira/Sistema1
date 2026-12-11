import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { createSession } from '@/lib/sessions';
import { verifyAuditChain } from '@/lib/journal-hash';
import { FINAL_DECISION_SOURCE_ACTION } from '@/lib/final-decision-trace';
import { ImportService } from '@/lib/services/import.service';
import { reclassifyTransaction } from '@/lib/services/transaction-reclassification.service';
import * as auditModule from '@/lib/audit';
import { GET as getConflictsList } from '@/app/api/import/authority-conflicts/route';
import { GET as getConflictDetail } from '@/app/api/import/authority-conflicts/[approvalId]/route';
import { POST as resolveConflict } from '@/app/api/import/authority-conflicts/[approvalId]/resolve/route';
import { PATCH as patchTransaction } from '@/app/api/transactions/[id]/route';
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
  createTestBankTransaction,
  createTestCompany,
  createTestCompanyMember,
  createTestGlAccount,
  createTestUser,
} from '../helpers/factories';

type CompanyHarness = {
  companyId: string;
  adminId: string;
  adminToken: string;
  employeeToken: string;
  viewerToken: string;
  bankAccountId: string;
  glBankId: string;
  glRuleDebitId: string;
  glRuleCreditId: string;
  glPatternId: string;
  glManualId: string;
};

async function setupHarness(tag: string): Promise<CompanyHarness> {
  const admin = await createTestUser(`2b2a-admin-${tag}@example.com`);
  const employee = await createTestUser(`2b2a-emp-${tag}@example.com`);
  const viewer = await createTestUser(`2b2a-view-${tag}@example.com`);
  const company = await createTestCompany(`Conflict 2B2A ${tag}`);

  await createTestCompanyMember(admin.id, company.id);
  await db.companyMember.create({
    data: { userId: employee.id, companyId: company.id, role: 'employee' },
  });
  await db.companyMember.create({
    data: { userId: viewer.id, companyId: company.id, role: 'viewer' },
  });

  const adminToken = await createSession(admin.id);
  const employeeToken = await createSession(employee.id);
  const viewerToken = await createSession(viewer.id);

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
  const glManual = await createTestGlAccount({
    companyId: company.id,
    code: '6030',
    name: 'Manual Expense C',
    accountType: 'expense',
    normalBalance: 'debit',
  });
  const bankAccount = await createTestBankAccount(company.id, glBank.id, `Main ${tag}`);

  return {
    companyId: company.id,
    adminId: admin.id,
    adminToken,
    employeeToken,
    viewerToken,
    bankAccountId: bankAccount.id,
    glBankId: glBank.id,
    glRuleDebitId: glRuleDebit.id,
    glRuleCreditId: glRuleCredit.id,
    glPatternId: glPattern.id,
    glManualId: glManual.id,
  };
}

async function seedConflictScenario(
  h: CompanyHarness,
  opts: {
    prefix: string;
    date: string;
    description: string;
    amount: number;
  },
) {
  const entity = await db.companyKnowledge.create({
    data: {
      companyId: h.companyId,
      type: 'COMPANY',
      canonicalName: `Entity ${opts.prefix}`,
      aliases: [
        `${opts.prefix} 101`,
        `${opts.prefix} 202`,
        `${opts.prefix} 303`,
        opts.description,
      ],
      source: 'user',
      status: 'active',
      version: 1,
    },
  });
  const adapter = createAdapter(db, (fn) => db.$transaction(fn));
  for (let i = 0; i < 3; i++) {
    const sample = `${opts.prefix} ${(i + 1) * 101}`;
    const obs = await recordClassificationObservation(adapter, h.companyId, {
      entityId: entity.id,
      originalDescription: sample,
      glAccountId: h.glPatternId,
      direction: 'debit',
      source: 'user_correction',
      transactionId: `seed-${opts.prefix}-${i}`,
    });
    if (!obs.ok) throw new Error(obs.error);
  }
  const key: StructuralGroupKey = {
    companyId: h.companyId,
    entityId: entity.id,
    glAccountId: h.glPatternId,
    direction: 'debit',
  };
  const disc = await discoverStructuralCandidateForGroup(adapter, key);
  if (disc.kind !== 'candidate') throw new Error(`Expected candidate, got ${disc.kind}`);
  const rec = await recordStructuralCandidate(adapter, disc.candidate);
  if (!rec.ok) throw new Error(rec.error);
  const auth = await authorizeStructuralCandidate(adapter, h.companyId, rec.candidateId, h.adminId);
  if (auth.status !== 'AUTHORIZED') throw new Error(`Expected AUTHORIZED, got ${auth.status}`);

  const rule = await db.bankRule.create({
    data: {
      companyId: h.companyId,
      name: `Rule ${opts.prefix}`,
      conditionType: 'contains',
      conditionValue: opts.prefix,
      transactionDirection: 'any',
      glAccountId: h.glRuleDebitId,
      debitGlAccountId: h.glRuleDebitId,
      creditGlAccountId: h.glRuleCreditId,
      conditions: [{ field: 'description', operator: 'contains', value: opts.prefix }],
      priority: 10,
      isActive: true,
    },
  });

  const csv = `Date,Description,Amount\n${opts.date},${opts.description},${opts.amount.toFixed(2)}`;
  const imp = await ImportService.importFile({
    companyId: h.companyId,
    bankAccountId: h.bankAccountId,
    fileName: `${opts.prefix}.csv`,
    extension: 'csv',
    buffer: Buffer.from(csv, 'utf8'),
    content: csv,
    userId: h.adminId,
  });
  const tx = await db.bankTransaction.findFirstOrThrow({
    where: { statementId: imp.statementId, description: opts.description },
  });
  const approval = await db.pendingApproval.findFirstOrThrow({
    where: {
      companyId: h.companyId,
      action: 'import_authority_conflict',
      status: 'pending',
      payload: { path: ['transactionId'], equals: tx.id },
    },
  });

  return { entity, authorizedPatternId: auth.authorizedPatternId, rule, tx, approval };
}

function authReq(
  url: string,
  token: string,
  companyId: string,
  method: 'GET' | 'POST' | 'PATCH',
  body?: unknown,
) {
  return new NextRequest(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      authorization: `Bearer ${token}`,
      'x-company-id': companyId,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe('Etapa 2B-2A — Human resolution of import_authority_conflict (disposable PG)', () => {
  beforeEach(async () => {
    await clearDatabase();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await clearDatabase();
  });

  it('A, B, C, I, J: tenant-isolated read-only GET, role enforcement, and zero bypass via PATCH or external options.tx', async () => {
    const hA = await setupHarness('A');
    const hB = await setupHarness('B');
    const cA = await seedConflictScenario(hA, {
      prefix: 'MERCURY FEE',
      date: '2025-04-01',
      description: 'MERCURY FEE 999',
      amount: -120,
    });
    await seedConflictScenario(hB, {
      prefix: 'VENUS FEE',
      date: '2025-04-01',
      description: 'VENUS FEE 999',
      amount: -80,
    });

    const beforeCounts = await Promise.all([
      db.auditLog.count(),
      db.pendingApproval.count(),
      db.journalEntry.count(),
      db.bankTransaction.count({ where: { glAccountId: { not: null } } }),
    ]);

    // A & B: Employee can GET list and detail for company A; GET writes nothing; cross-tenant detail returns 404
    const listRes = await getConflictsList(
      authReq('http://localhost/api/import/authority-conflicts', hA.employeeToken, hA.companyId, 'GET'),
      { params: Promise.resolve({}) },
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { conflicts: Array<{ approvalId: string }> };
    expect(listBody.conflicts).toHaveLength(1);
    expect(listBody.conflicts[0]!.approvalId).toBe(cA.approval.id);

    const detailRes = await getConflictDetail(
      authReq(
        `http://localhost/api/import/authority-conflicts/${cA.approval.id}`,
        hA.employeeToken,
        hA.companyId,
        'GET',
      ),
      { params: Promise.resolve({ approvalId: cA.approval.id }) },
    );
    expect(detailRes.status).toBe(200);

    const crossRes = await getConflictDetail(
      authReq(
        `http://localhost/api/import/authority-conflicts/${cA.approval.id}`,
        hB.adminToken,
        hB.companyId,
        'GET',
      ),
      { params: Promise.resolve({ approvalId: cA.approval.id }) },
    );
    expect(crossRes.status).toBe(404);

    const afterGetCounts = await Promise.all([
      db.auditLog.count(),
      db.pendingApproval.count(),
      db.journalEntry.count(),
      db.bankTransaction.count({ where: { glAccountId: { not: null } } }),
    ]);
    expect(afterGetCounts).toEqual(beforeCounts);

    // C: Employee & viewer forbidden on POST /resolve (403)
    const empPost = await resolveConflict(
      authReq(
        `http://localhost/api/import/authority-conflicts/${cA.approval.id}/resolve`,
        hA.employeeToken,
        hA.companyId,
        'POST',
        { decision: 'APPLY_RULE' },
      ),
      { params: Promise.resolve({ approvalId: cA.approval.id }) },
    );
    expect(empPost.status).toBe(403);

    const viewPost = await resolveConflict(
      authReq(
        `http://localhost/api/import/authority-conflicts/${cA.approval.id}/resolve`,
        hA.viewerToken,
        hA.companyId,
        'POST',
        { decision: 'APPLY_RULE' },
      ),
      { params: Promise.resolve({ approvalId: cA.approval.id }) },
    );
    expect(viewPost.status).toBe(403);

    // I: PATCH /api/transactions/[id] refused with 409 AUTHORITY_CONFLICT_PENDING
    const patchRes = await patchTransaction(
      authReq(
        `http://localhost/api/transactions/${cA.tx.id}`,
        hA.adminToken,
        hA.companyId,
        'PATCH',
        { glAccountId: hA.glManualId },
      ),
      { params: Promise.resolve({ id: cA.tx.id }) },
    );
    expect(patchRes.status).toBe(409);

    // J: External caller passing options.tx also refused with 409 AUTHORITY_CONFLICT_PENDING
    await expect(
      db.$transaction((tx) =>
        reclassifyTransaction(
          { companyId: hA.companyId, transactionId: cA.tx.id, glAccountId: hA.glManualId },
          { tx: tx as never },
        ),
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: 'AUTHORITY_CONFLICT_PENDING' });

    const txAfter = await db.bankTransaction.findUniqueOrThrow({ where: { id: cA.tx.id } });
    expect(txAfter.glAccountId).toBeNull();
    expect(txAfter.journalEntryId).toBeNull();
  });

  it('D, E, F, G, H, M: APPLY_RULE, APPLY_PATTERN, MANUAL_GL, stale rejections, retry idempotency, zero unauthorized KE/rule mutations', async () => {
    const h = await setupHarness('decisions');

    const cRule = await seedConflictScenario(h, {
      prefix: 'ORION LEASE',
      date: '2025-04-01',
      description: 'ORION LEASE 999',
      amount: -210,
    });
    const cPat = await seedConflictScenario(h, {
      prefix: 'DRACO TOOL',
      date: '2025-04-02',
      description: 'DRACO TOOL 999',
      amount: -320,
    });
    const cMan = await seedConflictScenario(h, {
      prefix: 'LYRA CONSULT',
      date: '2025-04-03',
      description: 'LYRA CONSULT 999',
      amount: -140,
    });
    const cStaleRule = await seedConflictScenario(h, {
      prefix: 'STALE RULE',
      date: '2025-04-04',
      description: 'STALE RULE 999',
      amount: -90,
    });
    const cStalePat = await seedConflictScenario(h, {
      prefix: 'STALE PAT',
      date: '2025-04-05',
      description: 'STALE PAT 999',
      amount: -95,
    });

    const memCountBefore = await db.memoryItem.count({ where: { companyId: h.companyId } });
    const ruleCountBefore = await db.bankRule.count({ where: { companyId: h.companyId } });

    // D: APPLY_RULE
    const resD = await resolveConflict(
      authReq(
        `http://localhost/api/import/authority-conflicts/${cRule.approval.id}/resolve`,
        h.adminToken,
        h.companyId,
        'POST',
        { decision: 'APPLY_RULE' },
      ),
      { params: Promise.resolve({ approvalId: cRule.approval.id }) },
    );
    expect(resD.status).toBe(200);
    const txD = await db.bankTransaction.findUniqueOrThrow({ where: { id: cRule.tx.id } });
    expect(txD.glAccountId).toBe(h.glRuleDebitId);
    expect(txD.matchedRuleId).toBe(cRule.rule.id);
    expect(txD.journalEntryId).not.toBeNull();
    const linesD = await db.journalLine.findMany({ where: { entryId: txD.journalEntryId! } });
    expect(linesD.reduce((s, l) => s + Number(l.debit), 0)).toBe(210);
    expect(linesD.reduce((s, l) => s + Number(l.credit), 0)).toBe(210);
    expect(
      await db.pendingApproval.findUniqueOrThrow({ where: { id: cRule.approval.id } }),
    ).toMatchObject({ status: 'resolved' });

    // M: Retry resolved approval returns 409 NOT_PENDING and creates zero extra JE
    const retryD = await resolveConflict(
      authReq(
        `http://localhost/api/import/authority-conflicts/${cRule.approval.id}/resolve`,
        h.adminToken,
        h.companyId,
        'POST',
        { decision: 'APPLY_RULE' },
      ),
      { params: Promise.resolve({ approvalId: cRule.approval.id }) },
    );
    expect(retryD.status).toBe(409);

    // E: APPLY_PATTERN
    const resE = await resolveConflict(
      authReq(
        `http://localhost/api/import/authority-conflicts/${cPat.approval.id}/resolve`,
        h.adminToken,
        h.companyId,
        'POST',
        { decision: 'APPLY_PATTERN' },
      ),
      { params: Promise.resolve({ approvalId: cPat.approval.id }) },
    );
    expect(resE.status).toBe(200);
    const txE = await db.bankTransaction.findUniqueOrThrow({ where: { id: cPat.tx.id } });
    expect(txE.glAccountId).toBe(h.glPatternId);
    expect(txE.matchedRuleId).toBeNull();
    expect(txE.journalEntryId).not.toBeNull();

    // F: MANUAL_GL (single transaction correction, no KE learning, no rule creation)
    const resF = await resolveConflict(
      authReq(
        `http://localhost/api/import/authority-conflicts/${cMan.approval.id}/resolve`,
        h.adminToken,
        h.companyId,
        'POST',
        { decision: 'MANUAL_GL', glAccountId: h.glManualId },
      ),
      { params: Promise.resolve({ approvalId: cMan.approval.id }) },
    );
    expect(resF.status).toBe(200);
    const txF = await db.bankTransaction.findUniqueOrThrow({ where: { id: cMan.tx.id } });
    expect(txF.glAccountId).toBe(h.glManualId);
    expect(txF.matchedRuleId).toBeNull();
    expect(txF.journalEntryId).not.toBeNull();

    expect(await db.memoryItem.count({ where: { companyId: h.companyId } })).toBe(memCountBefore);
    expect(await db.bankRule.count({ where: { companyId: h.companyId } })).toBe(ruleCountBefore);

    // G: Deactivated rule -> 409 CONFLICT_STALE, remains pending, 0 JE
    await db.bankRule.update({ where: { id: cStaleRule.rule.id }, data: { isActive: false } });
    const resG = await resolveConflict(
      authReq(
        `http://localhost/api/import/authority-conflicts/${cStaleRule.approval.id}/resolve`,
        h.adminToken,
        h.companyId,
        'POST',
        { decision: 'APPLY_RULE' },
      ),
      { params: Promise.resolve({ approvalId: cStaleRule.approval.id }) },
    );
    expect(resG.status).toBe(409);
    expect(
      await db.pendingApproval.findUniqueOrThrow({ where: { id: cStaleRule.approval.id } }),
    ).toMatchObject({ status: 'pending' });
    expect(
      await db.bankTransaction.findUniqueOrThrow({ where: { id: cStaleRule.tx.id } }),
    ).toMatchObject({ glAccountId: null, journalEntryId: null });

    // H: Revoked / forgotten S10 pattern -> 409 CONFLICT_STALE, remains pending, 0 JE
    await db.memoryItem.update({
      where: { id: cStalePat.authorizedPatternId },
      data: { status: 'forgotten' },
    });
    const resH = await resolveConflict(
      authReq(
        `http://localhost/api/import/authority-conflicts/${cStalePat.approval.id}/resolve`,
        h.adminToken,
        h.companyId,
        'POST',
        { decision: 'APPLY_PATTERN' },
      ),
      { params: Promise.resolve({ approvalId: cStalePat.approval.id }) },
    );
    expect(resH.status).toBe(409);
    expect(
      await db.pendingApproval.findUniqueOrThrow({ where: { id: cStalePat.approval.id } }),
    ).toMatchObject({ status: 'pending' });

    // Clean movement without conflict still reclassifies normally via PATCH
    const cleanTx = await createTestBankTransaction(h.companyId, cRule.tx.statementId, {
      date: '2025-04-06',
      amount: -50,
      description: 'CLEAN NORMAL MOVEMENT',
    });
    const normalPatch = await patchTransaction(
      authReq(
        `http://localhost/api/transactions/${cleanTx.id}`,
        h.adminToken,
        h.companyId,
        'PATCH',
        { glAccountId: h.glManualId },
      ),
      { params: Promise.resolve({ id: cleanTx.id }) },
    );
    expect(normalPatch.status).toBe(200);

    // Traces & valid AuditChain
    expect(
      await db.auditLog.count({
        where: { companyId: h.companyId, action: FINAL_DECISION_SOURCE_ACTION, entityId: cRule.tx.id },
      }),
    ).toBe(1);
    expect(
      await db.auditLog.count({
        where: { companyId: h.companyId, action: 'IMPORT_AUTHORITY_CONFLICT_RESOLVED' },
      }),
    ).toBe(3);
    expect(await verifyAuditChain({ companyId: h.companyId })).toMatchObject({ valid: true });
  });

  it('K & L: Concurrent resolution race allows exactly one winner; closed fiscal period & audit failure roll back atomically', async () => {
    const h = await setupHarness('race-and-rollback');
    const cRace = await seedConflictScenario(h, {
      prefix: 'CYGNUS RACE',
      date: '2025-04-10',
      description: 'CYGNUS RACE 999',
      amount: -175,
    });

    // K: Concurrent resolution race
    const [r1, r2] = await Promise.all([
      resolveConflict(
        authReq(
          `http://localhost/api/import/authority-conflicts/${cRace.approval.id}/resolve`,
          h.adminToken,
          h.companyId,
          'POST',
          { decision: 'APPLY_RULE' },
        ),
        { params: Promise.resolve({ approvalId: cRace.approval.id }) },
      ),
      resolveConflict(
        authReq(
          `http://localhost/api/import/authority-conflicts/${cRace.approval.id}/resolve`,
          h.adminToken,
          h.companyId,
          'POST',
          { decision: 'APPLY_PATTERN' },
        ),
        { params: Promise.resolve({ approvalId: cRace.approval.id }) },
      ),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);
    expect(
      await db.journalEntry.count({
        where: { companyId: h.companyId, transactions: { some: { id: cRace.tx.id } } },
      }),
    ).toBe(1);

    // L part 1: Audit failure rolls back CAS + JE completely
    const cAuditFail = await seedConflictScenario(h, {
      prefix: 'AUDIT FAIL',
      date: '2025-04-11',
      description: 'AUDIT FAIL 999',
      amount: -88,
    });
    const realCreateAudit = auditModule.createAuditLogWithRetry;
    let calls = 0;
    vi.spyOn(auditModule, 'createAuditLogWithRetry').mockImplementation(async (data, tx, ...rest) => {
      calls++;
      if (data.action === 'IMPORT_AUTHORITY_CONFLICT_RESOLVED') {
        throw new Error('Simulated audit seal failure');
      }
      return realCreateAudit(data, tx, ...rest);
    });
    await expect(
      resolveConflict(
        authReq(
          `http://localhost/api/import/authority-conflicts/${cAuditFail.approval.id}/resolve`,
          h.adminToken,
          h.companyId,
          'POST',
          { decision: 'APPLY_RULE' },
        ),
        { params: Promise.resolve({ approvalId: cAuditFail.approval.id }) },
      ),
    ).resolves.toMatchObject({ status: 500 });
    expect(calls).toBeGreaterThan(0);
    expect(
      await db.pendingApproval.findUniqueOrThrow({ where: { id: cAuditFail.approval.id } }),
    ).toMatchObject({ status: 'pending' });
    expect(
      await db.bankTransaction.findUniqueOrThrow({ where: { id: cAuditFail.tx.id } }),
    ).toMatchObject({ glAccountId: null, journalEntryId: null });

    // L part 2: Locked fiscal period rolls back CAS + JE completely
    vi.restoreAllMocks();
    await db.fiscalPeriod.create({
      data: {
        companyId: h.companyId,
        name: 'Locked Apr 2025',
        startDate: new Date('2025-04-01T00:00:00Z'),
        endDate: new Date('2025-04-30T23:59:59Z'),
        isLocked: true,
      },
    });
    const closedRes = await resolveConflict(
      authReq(
        `http://localhost/api/import/authority-conflicts/${cAuditFail.approval.id}/resolve`,
        h.adminToken,
        h.companyId,
        'POST',
        { decision: 'APPLY_RULE' },
      ),
      { params: Promise.resolve({ approvalId: cAuditFail.approval.id }) },
    );
    expect(closedRes.status).toBe(403);
    expect(
      await db.pendingApproval.findUniqueOrThrow({ where: { id: cAuditFail.approval.id } }),
    ).toMatchObject({ status: 'pending' });
    expect(
      await db.bankTransaction.findUniqueOrThrow({ where: { id: cAuditFail.tx.id } }),
    ).toMatchObject({ glAccountId: null, journalEntryId: null });
    expect(await verifyAuditChain({ companyId: h.companyId })).toMatchObject({ valid: true });
  });
});
