import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { createSession } from '@/lib/sessions';
import { GET as smartClassifyRoute } from '@/app/api/learning/smart-classify/route';
import { POST as confirmMeaningRoute } from '@/app/api/company-knowledge/confirm-meaning/route';
import {
  readIdentityMeaningEnvelope,
  readEntityBehaviorMeaning,
} from '@/lib/services/entity-classifier';
import { ENTITY_BEHAVIOR_MEANING_TYPE } from '@/memory/classification-knowledge';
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

async function snapshotSideEffects() {
  const [bankRule, bankTransaction, journalEntry, journalLine, ruleApplyRecord, memoryItem] =
    await Promise.all([
      db.bankRule.count(),
      db.bankTransaction.count(),
      db.journalEntry.count(),
      db.journalLine.count(),
      db.ruleApplyRecord.count(),
      db.memoryItem.count(),
    ]);
  return { bankRule, bankTransaction, journalEntry, journalLine, ruleApplyRecord, memoryItem };
}

describe('BR-04 Phase 3A — Option B semantic reading & behaviorMeaning parity (Cases A–J on disposable PG)', () => {
  let companyAId: string;
  let companyBId: string;
  let adminAToken: string;
  let adminBToken: string;
  let bankAccountAId: string;
  let stmtAId: string;
  let glLoanAId: string;
  let glInsuranceAId: string;

  const createdCompanyIds: string[] = [];

  beforeEach(async () => {
    await clearDatabase();
    const adminA = await createTestUser('br04p3a-admin-a@example.com');
    const adminB = await createTestUser('br04p3a-admin-b@example.com');
    const companyA = await createTestCompany('BR04 Phase 3A Corp A');
    const companyB = await createTestCompany('BR04 Phase 3A Corp B');
    createdCompanyIds.length = 0;
    createdCompanyIds.push(companyA.id, companyB.id);

    await createTestCompanyMember(adminA.id, companyA.id);
    await createTestCompanyMember(adminB.id, companyB.id);
    adminAToken = await createSession(adminA.id);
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

    const bankA = await createTestBankAccount(companyA.id, glBankA.id, 'Bank A');
    const stmtA = await createTestBankStatement(companyA.id, bankA.id);

    companyAId = companyA.id;
    companyBId = companyB.id;
    bankAccountAId = bankA.id;
    stmtAId = stmtA.id;
    glLoanAId = glLoanA.id;
    glInsuranceAId = glInsuranceA.id;
  });

  afterEach(async () => {
    if (createdCompanyIds.length > 0) {
      await db.auditLog.deleteMany({ where: { companyId: { in: createdCompanyIds } } }).catch(() => {});
      await db.memoryItem.deleteMany({ where: { companyId: { in: createdCompanyIds } } }).catch(() => {});
      await db.companyKnowledge.deleteMany({ where: { companyId: { in: createdCompanyIds } } }).catch(() => {});
    }
    await clearDatabase();
  });

  const getSmartClassify = async (companyId: string, token: string, query = '') => {
    const res = await smartClassifyRoute(
      new NextRequest(
        `http://localhost/api/learning/smart-classify?companyId=${companyId}${query}`,
        { method: 'GET', headers: { authorization: `Bearer ${token}` } },
      ),
      { params: Promise.resolve({}) },
    );
    expect(res.status).toBe(200);
    return (await res.json()) as {
      data: Array<{
        canonicalName: string;
        resolvedEntityId?: string;
        identityMeaning?: {
          identity: { status: string; entityId: string | null; source: string | null };
          meaning: { status: string; glAccountId: string | null; direction: string | null; confidence: string | null; itemId: string | null };
        };
        behaviorMeaning?: {
          status: string;
          meaning?: { behaviorId: string; glAccountId: string; intent: string };
          candidates?: Array<{ behaviorId: string; glAccountId: string; intent: string }>;
          conflictingItemIds?: string[];
        };
      }>;
    };
  };

  it('A, B, C: separates provisional tentative AND unaccredited certain from human-accredited CONFIRMED', async () => {
    const entTentative = await db.companyKnowledge.create({
      data: { companyId: companyAId, type: 'COMPANY', canonicalName: 'VENDOR TENT', aliases: ['VENDOR TENT'], source: 'user', status: 'active', version: 1 },
    });
    const entUnaccreditedCertain = await db.companyKnowledge.create({
      data: { companyId: companyAId, type: 'COMPANY', canonicalName: 'VENDOR SYS', aliases: ['VENDOR SYS'], source: 'user', status: 'active', version: 1 },
    });
    const entAccreditedCertain = await db.companyKnowledge.create({
      data: { companyId: companyAId, type: 'COMPANY', canonicalName: 'VENDOR HUM', aliases: ['VENDOR HUM'], source: 'user', status: 'active', version: 1 },
    });

    // A: tentative legacy treatment -> identity CONFIRMED, meaning PENDING (never CONFIRMED)
    await db.memoryItem.create({
      data: {
        companyId: companyAId,
        type: 'classification',
        status: 'active',
        confidence: 'tentative',
        sourceAuthor: 'user',
        sourceName: 'correction',
        sourceObservedAt: new Date(),
        content: JSON.stringify({ pattern: '', glAccountId: glInsuranceAId, direction: 'debit', source: 'user_correction', entityId: entTentative.id }),
      },
    });

    // C: certain without accredited human provenance (import_correction / system) -> meaning PENDING
    await db.memoryItem.create({
      data: {
        companyId: companyAId,
        type: 'classification',
        status: 'active',
        confidence: 'certain',
        sourceAuthor: 'system',
        sourceName: 'import',
        sourceObservedAt: new Date(),
        content: JSON.stringify({ pattern: '', glAccountId: glInsuranceAId, direction: 'debit', source: 'import_correction', entityId: entUnaccreditedCertain.id }),
      },
    });

    // B: certain with accredited human provenance -> meaning CONFIRMED
    await db.memoryItem.create({
      data: {
        companyId: companyAId,
        type: 'classification',
        status: 'active',
        confidence: 'certain',
        sourceAuthor: 'user',
        sourceName: 'correction',
        sourceObservedAt: new Date(),
        content: JSON.stringify({ pattern: '', glAccountId: glInsuranceAId, direction: 'debit', source: 'user_correction', entityId: entAccreditedCertain.id }),
      },
    });

    const envTent = await readIdentityMeaningEnvelope(companyAId, { entityId: entTentative.id, direction: 'debit' });
    expect(envTent.identity.status).toBe('CONFIRMED');
    expect(envTent.meaning.status).toBe('PENDING');
    expect(envTent.meaning.glAccountId).toBe(glInsuranceAId);
    expect(envTent.meaning.confidence).toBe('tentative');

    const envUnacc = await readIdentityMeaningEnvelope(companyAId, { entityId: entUnaccreditedCertain.id, direction: 'debit' });
    expect(envUnacc.identity.status).toBe('CONFIRMED');
    expect(envUnacc.meaning.status).toBe('PENDING');

    const envAcc = await readIdentityMeaningEnvelope(companyAId, { entityId: entAccreditedCertain.id, direction: 'debit' });
    expect(envAcc.identity.status).toBe('CONFIRMED');
    expect(envAcc.meaning.status).toBe('CONFIRMED');
    expect(envAcc.meaning.glAccountId).toBe(glInsuranceAId);
  });

  it('D, E, F, G, H, I, J: resolves distinct behaviors, surfaces MULTIPLE_CANDIDATES & CONFLICT, handles missing context & tenant isolation with zero writes', async () => {
    const toyotaConfirmed = await db.companyKnowledge.create({
      data: {
        companyId: companyAId,
        type: 'COMPANY',
        canonicalName: 'Toyota',
        aliases: ['TOYOTA LOAN', 'TOYOTA INSURANCE', 'TOYOTA SHARED LOAN INSURANCE'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });
    const unconfirmedLlm = await db.companyKnowledge.create({
      data: {
        companyId: companyAId,
        type: 'COMPANY',
        canonicalName: 'Unconfirmed Org',
        aliases: ['UNCONFIRMED ORG'],
        source: 'llm',
        status: 'active',
        version: 1,
      },
    });

    const txLoan = await createTestBankTransaction(companyAId, stmtAId, {
      date: '2025-03-10',
      amount: -450,
      description: 'PAYMENT TO TOYOTA LOAN',
    });
    const txInsurance = await createTestBankTransaction(companyAId, stmtAId, {
      date: '2025-03-11',
      amount: -210,
      description: 'PAYMENT TO TOYOTA INSURANCE',
    });

    // Confirm two mutually-exclusive behaviors for Toyota via real confirm-meaning endpoint
    const r1 = await confirmMeaningRoute(
      new NextRequest('http://localhost/api/company-knowledge/confirm-meaning', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminAToken}`, 'x-company-id': companyAId },
        body: JSON.stringify({
          entityId: toyotaConfirmed.id,
          direction: 'debit',
          intent: 'LOAN_PAYMENT',
          scope: { level: 'bank_account', bankAccountId: bankAccountAId },
          criteria: [{ field: 'description', operator: 'contains', value: 'LOAN' }],
          glAccountId: glLoanAId,
          evidence: { transactionIds: [txLoan.id], observedDescriptions: ['PAYMENT TO TOYOTA LOAN'] },
        }),
      }),
      { params: Promise.resolve({}) },
    );
    expect(r1.status).toBe(201);

    const r2 = await confirmMeaningRoute(
      new NextRequest('http://localhost/api/company-knowledge/confirm-meaning', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminAToken}`, 'x-company-id': companyAId },
        body: JSON.stringify({
          entityId: toyotaConfirmed.id,
          direction: 'debit',
          intent: 'OPERATING_EXPENSE',
          scope: { level: 'bank_account', bankAccountId: bankAccountAId },
          criteria: [{ field: 'description', operator: 'contains', value: 'INSURANCE' }],
          glAccountId: glInsuranceAId,
          evidence: { transactionIds: [txInsurance.id], observedDescriptions: ['PAYMENT TO TOYOTA INSURANCE'] },
        }),
      }),
      { params: Promise.resolve({}) },
    );
    expect(r2.status).toBe(201);

    const beforeReads = await snapshotSideEffects();

    // E: Exclusive criteria match -> FOUND_CONFIRMED
    const loanOnly = await readEntityBehaviorMeaning(companyAId, {
      entityId: toyotaConfirmed.id,
      direction: 'debit',
      bankAccountId: bankAccountAId,
      description: 'TOYOTA FINANCIAL LOAN',
    });
    expect(loanOnly.status).toBe('FOUND_CONFIRMED');
    if (loanOnly.status === 'FOUND_CONFIRMED') {
      expect(loanOnly.meaning.glAccountId).toBe(glLoanAId);
    }

    // D: Movement matching both LOAN and INSURANCE -> MULTIPLE_CANDIDATES (not CONFLICT)
    const multiMatch = await readEntityBehaviorMeaning(companyAId, {
      entityId: toyotaConfirmed.id,
      direction: 'debit',
      bankAccountId: bankAccountAId,
      description: 'TOYOTA SHARED LOAN INSURANCE',
    });
    expect(multiMatch.status).toBe('MULTIPLE_CANDIDATES');
    if (multiMatch.status === 'MULTIPLE_CANDIDATES') {
      expect(multiMatch.candidates).toHaveLength(2);
    }

    // F: Missing context (no direction or no observable description/reference/amount) -> NOT_FOUND (never guesses)
    expect(
      (await readEntityBehaviorMeaning(companyAId, { entityId: toyotaConfirmed.id, description: 'TOYOTA FINANCIAL LOAN' })).status,
    ).toBe('NOT_FOUND');
    expect(
      (await readEntityBehaviorMeaning(companyAId, { entityId: toyotaConfirmed.id, direction: 'debit' })).status,
    ).toBe('NOT_FOUND');

    // H (unconfirmed identity): returns NOT_FOUND
    expect(
      (await readEntityBehaviorMeaning(companyAId, { entityId: unconfirmedLlm.id, direction: 'debit', description: 'UNCONFIRMED ORG' })).status,
    ).toBe('NOT_FOUND');

    // J: Two-company isolation -> Company B gets NOT_FOUND
    expect(
      (await readEntityBehaviorMeaning(companyBId, { entityId: toyotaConfirmed.id, direction: 'debit', bankAccountId: bankAccountAId, description: 'TOYOTA FINANCIAL LOAN' })).status,
    ).toBe('NOT_FOUND');

    // I + D via smart-classify: both Toyota movements grouped under Toyota -> behaviorMeaning sibling field reports MULTIPLE_CANDIDATES while keeping identityMeaning intact
    const smartRes = await getSmartClassify(companyAId, adminAToken, '&direction=debit');
    const toyotaCandidate = smartRes.data.find((c) => c.resolvedEntityId === toyotaConfirmed.id);
    expect(toyotaCandidate).toBeTruthy();
    expect(toyotaCandidate!.identityMeaning).toEqual({
      identity: { status: 'CONFIRMED', entityId: toyotaConfirmed.id, source: 'user' },
      meaning: { status: 'PENDING', glAccountId: null, direction: null, confidence: null, itemId: null },
    });
    expect(toyotaCandidate!.behaviorMeaning?.status).toBe('MULTIPLE_CANDIDATES');
    expect(toyotaCandidate!.behaviorMeaning?.candidates).toHaveLength(2);
    expect((toyotaCandidate!.identityMeaning as Record<string, unknown>).behaviorMeaning).toBeUndefined();

    // Also Company B smart-classify sees nothing from Company A
    const smartB = await getSmartClassify(companyBId, adminBToken, '&direction=debit');
    expect(smartB.data).toEqual([]);

    // G: Zero writes on any read
    expect(await snapshotSideEffects()).toEqual(beforeReads);

    // H (real storage conflict): duplicate the very behavior the queried description
    // resolves to -> CONFLICT. The duplicated row must be the LOAN behavior, not
    // whatever active row Postgres happens to return first.
    const activeBehaviorItems = await db.memoryItem.findMany({
      where: { companyId: companyAId, type: ENTITY_BEHAVIOR_MEANING_TYPE, status: 'active' },
      orderBy: [{ sourceObservedAt: 'desc' }, { id: 'asc' }],
    });
    const behaviorUnderTest = activeBehaviorItems.find((item) => {
      let parsed: {
        companyId?: string;
        entityId?: string;
        direction?: string;
        intent?: string;
        scope?: { level?: string; bankAccountId?: string | null };
      };
      try {
        parsed = JSON.parse(item.content);
      } catch {
        return false;
      }
      return (
        parsed.companyId === companyAId &&
        parsed.entityId === toyotaConfirmed.id &&
        parsed.direction === 'debit' &&
        parsed.intent === 'LOAN_PAYMENT' &&
        parsed.scope?.level === 'bank_account' &&
        parsed.scope?.bankAccountId === bankAccountAId
      );
    });
    expect(
      behaviorUnderTest,
      'expected an active LOAN_PAYMENT behavior for Toyota scoped to Bank A with direction debit',
    ).toBeTruthy();
    await db.memoryItem.create({
      data: {
        companyId: companyAId,
        type: ENTITY_BEHAVIOR_MEANING_TYPE,
        status: 'active',
        confidence: 'certain',
        sourceAuthor: behaviorUnderTest!.sourceAuthor,
        sourceName: behaviorUnderTest!.sourceName,
        sourceObservedAt: new Date(),
        content: behaviorUnderTest!.content,
      },
    });
    const conflictRes = await readEntityBehaviorMeaning(companyAId, {
      entityId: toyotaConfirmed.id,
      direction: 'debit',
      bankAccountId: bankAccountAId,
      description: 'TOYOTA FINANCIAL LOAN',
    });
    expect(conflictRes.status).toBe('CONFLICT');
  });

  it('BR-04 Phase 3C: exposes additive behaviorMeaningByGroupId keyed by exact movementGroups[i].id while preserving aggregate behaviorMeaning compatibility', async () => {
    const toyotaConfirmed = await db.companyKnowledge.create({
      data: {
        companyId: companyAId,
        type: 'COMPANY',
        canonicalName: 'Toyota',
        aliases: ['TOYOTA LOAN', 'TOYOTA INSURANCE', 'TOYOTA PARTS'],
        source: 'user',
        status: 'active',
        version: 1,
      },
    });

    const txLoan = await createTestBankTransaction(companyAId, stmtAId, {
      date: '2025-03-10',
      amount: -450,
      description: 'PAYMENT TO TOYOTA LOAN',
    });
    const txInsurance = await createTestBankTransaction(companyAId, stmtAId, {
      date: '2025-03-11',
      amount: -210,
      description: 'PAYMENT TO TOYOTA INSURANCE',
    });
    await createTestBankTransaction(companyAId, stmtAId, {
      date: '2025-03-12',
      amount: -85,
      description: 'PAYMENT TO TOYOTA PARTS',
    });

    const r1 = await confirmMeaningRoute(
      new NextRequest('http://localhost/api/company-knowledge/confirm-meaning', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminAToken}`, 'x-company-id': companyAId },
        body: JSON.stringify({
          entityId: toyotaConfirmed.id,
          direction: 'debit',
          intent: 'LOAN_PAYMENT',
          scope: { level: 'bank_account', bankAccountId: bankAccountAId },
          criteria: [{ field: 'description', operator: 'contains', value: 'LOAN' }],
          glAccountId: glLoanAId,
          evidence: { transactionIds: [txLoan.id], observedDescriptions: ['PAYMENT TO TOYOTA LOAN'] },
        }),
      }),
      { params: Promise.resolve({}) },
    );
    expect(r1.status).toBe(201);

    const r2 = await confirmMeaningRoute(
      new NextRequest('http://localhost/api/company-knowledge/confirm-meaning', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminAToken}`, 'x-company-id': companyAId },
        body: JSON.stringify({
          entityId: toyotaConfirmed.id,
          direction: 'debit',
          intent: 'OPERATING_EXPENSE',
          scope: { level: 'bank_account', bankAccountId: bankAccountAId },
          criteria: [{ field: 'description', operator: 'contains', value: 'INSURANCE' }],
          glAccountId: glInsuranceAId,
          evidence: { transactionIds: [txInsurance.id], observedDescriptions: ['PAYMENT TO TOYOTA INSURANCE'] },
        }),
      }),
      { params: Promise.resolve({}) },
    );
    expect(r2.status).toBe(201);

    const beforeReads = await snapshotSideEffects();
    const res = await smartClassifyRoute(
      new NextRequest(
        `http://localhost/api/learning/smart-classify?companyId=${companyAId}&direction=debit`,
        { method: 'GET', headers: { authorization: `Bearer ${adminAToken}` } },
      ),
      { params: Promise.resolve({}) },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Array<{
        resolvedEntityId?: string;
        movementGroups?: Array<{ id: string; description: string }>;
        behaviorMeaning?: { status: string; candidates?: unknown[] };
        behaviorMeaningByGroupId?: Record<string, { status: string; meaning?: { glAccountId: string } }>;
      }>;
    };

    const toyota = body.data.find((c) => c.resolvedEntityId === toyotaConfirmed.id)!;
    expect(toyota).toBeTruthy();
    expect(toyota.behaviorMeaning?.status).toBe('MULTIPLE_CANDIDATES');
    expect(toyota.movementGroups).toHaveLength(3);
    expect(Object.keys(toyota.behaviorMeaningByGroupId ?? {}).sort()).toEqual(
      toyota.movementGroups!.map((g) => g.id).sort(),
    );

    const loanGroup = toyota.movementGroups!.find((g) => g.description.includes('LOAN'))!;
    const insGroup = toyota.movementGroups!.find((g) => g.description.includes('INSURANCE'))!;
    const partsGroup = toyota.movementGroups!.find((g) => g.description.includes('PARTS'))!;

    expect(toyota.behaviorMeaningByGroupId![loanGroup.id]?.status).toBe('FOUND_CONFIRMED');
    expect(toyota.behaviorMeaningByGroupId![loanGroup.id]?.meaning?.glAccountId).toBe(glLoanAId);
    expect(toyota.behaviorMeaningByGroupId![insGroup.id]?.status).toBe('FOUND_CONFIRMED');
    expect(toyota.behaviorMeaningByGroupId![insGroup.id]?.meaning?.glAccountId).toBe(glInsuranceAId);
    expect(toyota.behaviorMeaningByGroupId![partsGroup.id]?.status).toBe('NOT_FOUND');

    expect(await snapshotSideEffects()).toEqual(beforeReads);
  });
});
