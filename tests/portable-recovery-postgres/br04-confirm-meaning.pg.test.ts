import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { createSession } from '@/lib/sessions';
import { POST as confirmMeaningRoute } from '@/app/api/company-knowledge/confirm-meaning/route';
import {
  createAdapter,
  ENTITY_BEHAVIOR_MEANING_TYPE,
  learnEntityTreatment,
  lookupTreatment,
  resolveEntityBehaviorMeaning,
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

function makeRequest(opts: { companyId: string; token?: string | null; body: unknown }): NextRequest {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-company-id': opts.companyId,
  };
  if (opts.token) {
    headers.authorization = `Bearer ${opts.token}`;
  }
  return new NextRequest('http://localhost/api/company-knowledge/confirm-meaning', {
    method: 'POST',
    headers,
    body: JSON.stringify(opts.body),
  });
}

describe('BR-04 Phase 2 — POST /api/company-knowledge/confirm-meaning (Cases A–K on disposable PG)', () => {
  let companyAId: string;
  let companyBId: string;
  let adminAId: string;
  let adminAToken: string;
  let employeeAToken: string;
  let adminBToken: string;
  let entityAConfirmedId: string;
  let entityAUnconfirmedId: string;
  let entityBConfirmedId: string;
  let bankAccountAId: string;
  let bankAccountBId: string;
  let glLoanAId: string;
  let glInsuranceAId: string;
  let glRevenueAId: string;
  let glInactiveAId: string;
  let glLoanBId: string;
  let txDebitAId: string;
  let txCreditAId: string;
  let txDebitBId: string;

  const createdCompanyIds: string[] = [];

  beforeEach(async () => {
    await clearDatabase();

    const adminA = await createTestUser('br04p2-admin-a@example.com');
    const employeeA = await createTestUser('br04p2-emp-a@example.com');
    const adminB = await createTestUser('br04p2-admin-b@example.com');

    const companyA = await createTestCompany('BR04 Phase 2 Corp A');
    const companyB = await createTestCompany('BR04 Phase 2 Corp B');
    createdCompanyIds.length = 0;
    createdCompanyIds.push(companyA.id, companyB.id);

    await createTestCompanyMember(adminA.id, companyA.id);
    await db.companyMember.create({
      data: { userId: employeeA.id, companyId: companyA.id, role: 'employee' },
    });
    await createTestCompanyMember(adminB.id, companyB.id);

    adminAToken = await createSession(adminA.id);
    employeeAToken = await createSession(employeeA.id);
    adminBToken = await createSession(adminB.id);

    const glBankA = await createTestGlAccount({
      companyId: companyA.id,
      code: '1010',
      name: 'Cash A',
      accountType: 'asset',
      normalBalance: 'debit',
    });
    const glLoanA = await createTestGlAccount({
      companyId: companyA.id,
      code: '2040',
      name: 'Auto Loan A',
      accountType: 'liability',
      normalBalance: 'credit',
    });
    const glInsuranceA = await createTestGlAccount({
      companyId: companyA.id,
      code: '6050',
      name: 'Insurance Expense A',
      accountType: 'expense',
      normalBalance: 'debit',
    });
    const glRevenueA = await createTestGlAccount({
      companyId: companyA.id,
      code: '4010',
      name: 'Sales Revenue A',
      accountType: 'revenue',
      normalBalance: 'credit',
    });
    const glInactiveA = await db.glAccount.create({
      data: {
        companyId: companyA.id,
        code: '6099',
        name: 'Archived Expense A',
        accountType: 'expense',
        normalBalance: 'debit',
        isActive: false,
      },
    });

    const glBankB = await createTestGlAccount({
      companyId: companyB.id,
      code: '1010',
      name: 'Cash B',
      accountType: 'asset',
      normalBalance: 'debit',
    });
    const glLoanB = await createTestGlAccount({
      companyId: companyB.id,
      code: '2040',
      name: 'Auto Loan B',
      accountType: 'liability',
      normalBalance: 'credit',
    });

    const bankA = await createTestBankAccount(companyA.id, glBankA.id, 'Bank A');
    const bankB = await createTestBankAccount(companyB.id, glBankB.id, 'Bank B');
    const stmtA = await createTestBankStatement(companyA.id, bankA.id);
    const stmtB = await createTestBankStatement(companyB.id, bankB.id);

    const txDebitA = await createTestBankTransaction(companyA.id, stmtA.id, {
      date: '2025-03-10',
      amount: -450,
      description: 'TOYOTA FINANCIAL LOAN A1',
    });
    const txCreditA = await createTestBankTransaction(companyA.id, stmtA.id, {
      date: '2025-03-11',
      amount: 300,
      description: 'TOYOTA REBATE A1',
    });
    const txDebitB = await createTestBankTransaction(companyB.id, stmtB.id, {
      date: '2025-03-12',
      amount: -500,
      description: 'TOYOTA FINANCIAL LOAN B1',
    });

    const entityAConfirmed = await db.companyKnowledge.create({
      data: {
        companyId: companyA.id,
        type: 'COMPANY',
        canonicalName: 'Toyota',
        aliases: ['TOYOTA FINANCIAL LOAN'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });
    const entityAUnconfirmed = await db.companyKnowledge.create({
      data: {
        companyId: companyA.id,
        type: 'COMPANY',
        canonicalName: 'Unconfirmed Vendor',
        aliases: ['UNCONFIRMED VENDOR'],
        source: 'llm',
        status: 'active',
        version: 1,
      },
    });
    const entityBConfirmed = await db.companyKnowledge.create({
      data: {
        companyId: companyB.id,
        type: 'COMPANY',
        canonicalName: 'Toyota B',
        aliases: ['TOYOTA B'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });

    companyAId = companyA.id;
    companyBId = companyB.id;
    adminAId = adminA.id;
    entityAConfirmedId = entityAConfirmed.id;
    entityAUnconfirmedId = entityAUnconfirmed.id;
    entityBConfirmedId = entityBConfirmed.id;
    bankAccountAId = bankA.id;
    bankAccountBId = bankB.id;
    glLoanAId = glLoanA.id;
    glInsuranceAId = glInsuranceA.id;
    glRevenueAId = glRevenueA.id;
    glInactiveAId = glInactiveA.id;
    glLoanBId = glLoanB.id;
    txDebitAId = txDebitA.id;
    txCreditAId = txCreditA.id;
    txDebitBId = txDebitB.id;
  });

  afterEach(async () => {
    if (createdCompanyIds.length > 0) {
      await db.auditLog.deleteMany({ where: { companyId: { in: createdCompanyIds } } }).catch(() => {});
      await db.memoryItem.deleteMany({ where: { companyId: { in: createdCompanyIds } } }).catch(() => {});
      await db.companyKnowledge.deleteMany({ where: { companyId: { in: createdCompanyIds } } }).catch(() => {});
    }
    await clearDatabase();
  });

  const validPayload = () => ({
    entityId: entityAConfirmedId,
    direction: 'debit' as const,
    intent: 'LOAN_PAYMENT' as const,
    scope: { level: 'bank_account' as const, bankAccountId: bankAccountAId },
    criteria: [{ field: 'description' as const, operator: 'contains' as const, value: 'TOYOTA FINANCIAL LOAN' }],
    glAccountId: glLoanAId,
    evidence: {
      transactionIds: [txDebitAId],
      observedDescriptions: ['TOYOTA FINANCIAL LOAN A1'],
    },
  });

  it('A, F, G, H, J: admin confirms meaning (CREATED -> UNCHANGED -> CONFLICT), concurrent Promise.all deduplicates, zero accounting side effects', async () => {
    const before = await snapshotAccountingSideEffects();

    // H + A + F: 3 concurrent identical POSTs -> 1 CREATED (201) + 2 UNCHANGED (200), same itemId
    const concurrentResponses = await Promise.all([
      confirmMeaningRoute(makeRequest({ companyId: companyAId, token: adminAToken, body: validPayload() }), {
        params: Promise.resolve({}),
      }),
      confirmMeaningRoute(makeRequest({ companyId: companyAId, token: adminAToken, body: validPayload() }), {
        params: Promise.resolve({}),
      }),
      confirmMeaningRoute(makeRequest({ companyId: companyAId, token: adminAToken, body: validPayload() }), {
        params: Promise.resolve({}),
      }),
    ]);

    const statuses = concurrentResponses.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 201]);

    const bodies = await Promise.all(concurrentResponses.map((r) => r.json()));
    const itemIds = new Set(bodies.map((b) => b.data.itemId));
    expect(itemIds.size).toBe(1);
    const [persistedItemId] = [...itemIds];

    // Sequential identical confirmation -> 200 UNCHANGED with same itemId
    const repeatRes = await confirmMeaningRoute(
      makeRequest({ companyId: companyAId, token: adminAToken, body: validPayload() }),
      { params: Promise.resolve({}) },
    );
    expect(repeatRes.status).toBe(200);
    const repeatBody = await repeatRes.json();
    expect(repeatBody.status).toBe('UNCHANGED');
    expect(repeatBody.data.itemId).toBe(persistedItemId);

    // G: same behavior key with different GL -> 409 CONFLICT without overwrite
    const conflictRes = await confirmMeaningRoute(
      makeRequest({
        companyId: companyAId,
        token: adminAToken,
        body: { ...validPayload(), glAccountId: glInsuranceAId },
      }),
      { params: Promise.resolve({}) },
    );
    expect(conflictRes.status).toBe(409);
    const conflictBody = await conflictRes.json();
    expect(conflictBody.status).toBe('CONFLICT');
    expect(conflictBody.conflictingItemIds).toEqual([persistedItemId]);

    // Verify DB state directly
    const items = await db.memoryItem.findMany({
      where: { companyId: companyAId, type: ENTITY_BEHAVIOR_MEANING_TYPE, status: 'active' },
    });
    expect(items).toHaveLength(1);
    expect(items[0].confidence).toBe('certain');
    expect(items[0].sourceAuthor).toBe(adminAId);
    expect(items[0].sourceName).toBe('behavior_meaning_confirmation');
    expect(JSON.parse(items[0].content).glAccountId).toBe(glLoanAId);

    // J: zero accounting/rule changes
    const after = await snapshotAccountingSideEffects();
    expect(after).toEqual(before);
  });

  it('B & I: rejects unauthenticated, non-admin, missing banking entitlement, and body actor/flag spoofing with 0 writes', async () => {
    const beforeItems = await db.memoryItem.count();

    // Unauthenticated
    const unauth = await confirmMeaningRoute(
      makeRequest({ companyId: companyAId, token: null, body: validPayload() }),
      { params: Promise.resolve({}) },
    );
    expect(unauth.status).toBe(401);

    // Employee role (not company_admin)
    const empRes = await confirmMeaningRoute(
      makeRequest({ companyId: companyAId, token: employeeAToken, body: validPayload() }),
      { params: Promise.resolve({}) },
    );
    expect(empRes.status).toBe(403);

    // Banking entitlement disabled
    await db.companyModuleEntitlement.updateMany({
      where: { companyId: companyAId, moduleKey: 'banking' },
      data: { enabled: false },
    });
    const noBankEnt = await confirmMeaningRoute(
      makeRequest({ companyId: companyAId, token: adminAToken, body: validPayload() }),
      { params: Promise.resolve({}) },
    );
    expect(noBankEnt.status).toBe(403);
    await db.companyModuleEntitlement.updateMany({
      where: { companyId: companyAId, moduleKey: 'banking' },
      data: { enabled: true },
    });

    // I: client-supplied actor / confirmedBy / companyId / supersedesItemId / source / confirmedEntity / confirmTreatmentForEntity rejected
    for (const extra of [
      { actor: 'spoofed-actor' },
      { confirmedBy: 'spoofed-user' },
      { userId: 'spoofed-user' },
      { companyId: companyAId },
      { supersedesItemId: 'mem-123' },
      { source: 'user_correction' },
      { confirmedEntity: { canonicalName: 'Toyota', entityType: 'COMPANY' } },
      { confirmTreatmentForEntity: true },
    ]) {
      const spoofRes = await confirmMeaningRoute(
        makeRequest({
          companyId: companyAId,
          token: adminAToken,
          body: { ...validPayload(), ...extra },
        }),
        { params: Promise.resolve({}) },
      );
      expect(spoofRes.status).toBe(400);
    }

    expect(await db.memoryItem.count()).toBe(beforeItems);
  });

  it('C, D, E: enforces two-company isolation, confirmed identity, active/owned/direction-compatible GL, and coherent evidence', async () => {
    // C1: adminA cannot confirm Company B's entity
    const crossEntity = await confirmMeaningRoute(
      makeRequest({
        companyId: companyAId,
        token: adminAToken,
        body: { ...validPayload(), entityId: entityBConfirmedId },
      }),
      { params: Promise.resolve({}) },
    );
    expect(crossEntity.status).toBe(404);

    // C2: adminA cannot scope to Company B's bank account
    const crossBank = await confirmMeaningRoute(
      makeRequest({
        companyId: companyAId,
        token: adminAToken,
        body: {
          ...validPayload(),
          scope: { level: 'bank_account', bankAccountId: bankAccountBId },
        },
      }),
      { params: Promise.resolve({}) },
    );
    expect(crossBank.status).toBe(404);

    // C3: adminA cannot reference Company B's transaction evidence
    const crossTx = await confirmMeaningRoute(
      makeRequest({
        companyId: companyAId,
        token: adminAToken,
        body: {
          ...validPayload(),
          evidence: { transactionIds: [txDebitBId], observedDescriptions: ['CROSS'] },
        },
      }),
      { params: Promise.resolve({}) },
    );
    expect(crossTx.status).toBe(404);

    // C4: Company A confirms its meaning; Company B resolution returns NOT_FOUND, Company B confirms independently
    const okA = await confirmMeaningRoute(
      makeRequest({ companyId: companyAId, token: adminAToken, body: validPayload() }),
      { params: Promise.resolve({}) },
    );
    expect(okA.status).toBe(201);

    const runTx = <R>(fn: Parameters<typeof db.$transaction>[0]) =>
      db.$transaction(fn as never) as unknown as Promise<R>;
    const adapter = createAdapter(db, runTx);

    const readFromB = await resolveEntityBehaviorMeaning(adapter, {
      companyId: companyBId,
      entityId: entityAConfirmedId,
      direction: 'debit',
      bankAccountId: bankAccountAId,
      description: 'TOYOTA FINANCIAL LOAN A1',
    });
    expect(readFromB.status).toBe('NOT_FOUND');

    const okB = await confirmMeaningRoute(
      makeRequest({
        companyId: companyBId,
        token: adminBToken,
        body: {
          entityId: entityBConfirmedId,
          direction: 'debit',
          intent: 'LOAN_PAYMENT',
          scope: { level: 'bank_account', bankAccountId: bankAccountBId },
          criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA B' }],
          glAccountId: glLoanBId,
          evidence: { transactionIds: [txDebitBId], observedDescriptions: ['TOYOTA FINANCIAL LOAN B1'] },
        },
      }),
      { params: Promise.resolve({}) },
    );
    expect(okB.status).toBe(201);

    // D: Unconfirmed identity (source='llm') rejected with 409
    const unconfirmedRes = await confirmMeaningRoute(
      makeRequest({
        companyId: companyAId,
        token: adminAToken,
        body: { ...validPayload(), entityId: entityAUnconfirmedId },
      }),
      { params: Promise.resolve({}) },
    );
    expect(unconfirmedRes.status).toBe(409);

    // E1: Non-existent GL -> 404
    expect(
      (
        await confirmMeaningRoute(
          makeRequest({
            companyId: companyAId,
            token: adminAToken,
            body: { ...validPayload(), glAccountId: 'missing-gl' },
          }),
          { params: Promise.resolve({}) },
        )
      ).status,
    ).toBe(404);

    // E2: Cross-company GL -> 404
    expect(
      (
        await confirmMeaningRoute(
          makeRequest({
            companyId: companyAId,
            token: adminAToken,
            body: { ...validPayload(), glAccountId: glLoanBId },
          }),
          { params: Promise.resolve({}) },
        )
      ).status,
    ).toBe(404);

    // E3: Inactive GL -> 404
    expect(
      (
        await confirmMeaningRoute(
          makeRequest({
            companyId: companyAId,
            token: adminAToken,
            body: { ...validPayload(), glAccountId: glInactiveAId },
          }),
          { params: Promise.resolve({}) },
        )
      ).status,
    ).toBe(404);

    // E4: Incompatible GL direction (revenue 4010 on debit) -> 400
    expect(
      (
        await confirmMeaningRoute(
          makeRequest({
            companyId: companyAId,
            token: adminAToken,
            body: { ...validPayload(), glAccountId: glRevenueAId },
          }),
          { params: Promise.resolve({}) },
        )
      ).status,
    ).toBe(400);

    // E5: Evidence direction contradiction (credit tx for debit behavior) -> 400
    expect(
      (
        await confirmMeaningRoute(
          makeRequest({
            companyId: companyAId,
            token: adminAToken,
            body: {
              ...validPayload(),
              evidence: { transactionIds: [txCreditAId], observedDescriptions: ['WRONG SIGN'] },
            },
          }),
          { params: Promise.resolve({}) },
        )
      ).status,
    ).toBe(400);

    // No extra items written for Company A beyond the 1 valid confirmation
    const countA = await db.memoryItem.count({
      where: { companyId: companyAId, type: ENTITY_BEHAVIOR_MEANING_TYPE },
    });
    expect(countA).toBe(1);
  });

  it('K: preserves BR-04 Phase 1 resolution and legacy learnEntityTreatment / lookupTreatment behavior', async () => {
    const res = await confirmMeaningRoute(
      makeRequest({ companyId: companyAId, token: adminAToken, body: validPayload() }),
      { params: Promise.resolve({}) },
    );
    expect(res.status).toBe(201);

    const runTx = <R>(fn: Parameters<typeof db.$transaction>[0]) =>
      db.$transaction(fn as never) as unknown as Promise<R>;
    const adapter = createAdapter(db, runTx);

    const resolved = await resolveEntityBehaviorMeaning(adapter, {
      companyId: companyAId,
      entityId: entityAConfirmedId,
      direction: 'debit',
      bankAccountId: bankAccountAId,
      description: 'TOYOTA FINANCIAL LOAN A1',
    });
    expect(resolved.status).toBe('FOUND_CONFIRMED');

    const legacyWrite = await learnEntityTreatment(
      adapter,
      companyAId,
      entityAConfirmedId,
      glInsuranceAId,
      'debit',
      'import_correction',
      txDebitAId,
    );
    expect(legacyWrite.status).toBe('CREATED');

    const legacyRead = await lookupTreatment(adapter, companyAId, entityAConfirmedId, 'debit');
    expect(legacyRead.status).toBe('FOUND');
  });
});
