import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  context: vi.fn(), entitlement: vi.fn(), transactions: vi.fn(), contexts: vi.fn(), knowledge: vi.fn(),
  cluster: vi.fn(), write: vi.fn(),
}));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: mocks.context }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: mocks.entitlement }));
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/services/entity-detector', () => ({ loadConfig: () => ({ validation: { minOccurrences: 2 } }), clusterByBehavior: mocks.cluster, clusterCandidates: mocks.cluster }));
vi.mock('@/lib/db', () => ({ db: {
  bankTransaction: { findMany: mocks.transactions, update: mocks.write, updateMany: mocks.write },
  entityContext: { findMany: mocks.contexts, upsert: mocks.write },
  companyKnowledge: { findMany: mocks.knowledge, create: mocks.write },
  $transaction: mocks.write,
} }));
import { GET } from '@/app/api/learning/smart-classify/route';

const candidate = { id: 'fictitious-1', canonicalName: 'NUBE FICTICIA', occurrences: 2,
  directionProfile: { creditPct: 0.5, debitPct: 0.5 }, sampleDescriptions: ['Security deposit', 'Repair reimbursement'] };
const unknown = { ...candidate, id: 'fictitious-2', canonicalName: 'OTRA FICTICIA' };
const request = () => GET(new NextRequest('http://localhost/api/learning/smart-classify?companyId=other-tenant'), { params: Promise.resolve({}) });

// BR-04 advisory envelope (route: `...(identityMeaning ? { identityMeaning } : {})`).
// No confirmed identity for these candidates → PENDING with every field null;
// a treatment is never invented from a pattern or an account.
const PENDING_IDENTITY_MEANING = {
  identity: { entityId: null, source: null, status: 'PENDING' },
  meaning: { confidence: null, direction: null, glAccountId: null, itemId: null, status: 'PENDING' },
};

// The route always emits `behaviorMeaning` + `behaviorMeaningByGroupId`
// (smart-classify route: `behaviorMeaning, behaviorMeaningByGroupId: groupMap`).
// These candidates have no confirmed identity, so no group subject is read.
const NO_BEHAVIOR_MEANING = { status: 'NOT_FOUND' };

const advisoryNothing = {
  identityMeaning: PENDING_IDENTITY_MEANING,
  behaviorMeaning: NO_BEHAVIOR_MEANING,
  behaviorMeaningByGroupId: {},
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.context.mockReturnValue({ userId: 'actor', companyId: 'active-company' });
  mocks.transactions.mockResolvedValue([{ id: 'transaction-1', statement: { bankAccountId: 'bank-1' }, description: 'Security deposit', amount: 50, date: new Date('2026-01-01') }]);
  mocks.contexts.mockResolvedValue([{ pattern: ' nube ficticia ', role: 'INQUILINO', source: 'user' }]);
  mocks.knowledge.mockResolvedValue([]);
  mocks.cluster.mockReturnValue([candidate, unknown]);
});

describe('smart-classify eligible accounting queue', () => {
  it('keeps known relationships with new concepts pending and unknown candidates unchanged', async () => {
    const res = await request();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [
      {
        ...candidate,
        ...advisoryNothing,
        existingRelationship: { role: 'INQUILINO', source: 'user' },
      },
      { ...unknown, ...advisoryNothing },
    ] });
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('keeps CompanyKnowledge canonical and alias matches as advisory context, not confirmed identities', async () => {
    mocks.contexts.mockResolvedValue([]);
    mocks.knowledge.mockResolvedValue([{ canonicalName: 'NUBE FICTICIA', aliases: ['OTRA FICTICIA'], relationship: 'CLIENTE', source: 'ai' }]);
    const res = await request();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [candidate, unknown].map((c) => ({
      ...c, ...advisoryNothing, existingRelationship: { role: 'CLIENTE', source: 'ai' },
    })) });
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('groups confirmed alias singletons before cutoff while preserving tenant authority and original samples', async () => {
    mocks.contexts.mockResolvedValue([]);
    mocks.knowledge.mockResolvedValue([{ id: 'confirmed-1', canonicalName: 'Confirmed Example', aliases: ['NUBE FICTICIA', 'OTRA FICTICIA'], source: 'company_knowledge', relationship: 'CLIENTE', mergedIntoId: null }]);
    mocks.cluster.mockReturnValue([{ ...candidate, occurrences: 1 }, { ...unknown, occurrences: 1 }]);
    const res = await request();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [{ ...candidate, id: 'confirmed-1', resolvedEntityId: 'confirmed-1', identityStatus: 'KNOWN', canonicalName: 'Confirmed Example', existingRelationship: { role: 'CLIENTE', source: 'company_knowledge' }, movementGroups: [{ id: JSON.stringify(['confirmed-1','bank-1','credit','Security deposit']), bankAccountId: 'bank-1', direction: 'credit', description: 'Security deposit', concept: null, occurrences: 1, amountCents: 5000, complete: false, members: [{ transactionId: 'transaction-1', description: 'Security deposit', date: '2026-01-01T00:00:00.000Z', amountCents: 5000 }] }],
      // Confirmed identity reads its meaning envelope. The treatment read fails
      // closed (no MemoryItem store in this mock) and is reported as
      // CONTRADICTORY, never guessed: "Ambiguous treatment is a human decision,
      // never a guess: expose no GL" (entity-classifier.ts:571-573).
      identityMeaning: {
        identity: { entityId: 'confirmed-1', source: 'company_knowledge', status: 'CONFIRMED' },
        meaning: { confidence: null, direction: null, glAccountId: null, itemId: null, status: 'CONTRADICTORY' },
      },
      behaviorMeaning: NO_BEHAVIOR_MEANING,
      behaviorMeaningByGroupId: {
        [JSON.stringify(['confirmed-1','bank-1','credit','Security deposit'])]: NO_BEHAVIOR_MEANING,
      },
      // The group cannot be bound to a currency (unknown here), so it is kept
      // separate instead of being silently unified: "Keep accounts separate
      // because currency equivalence not established; no invented currency".
      movementPatterns: {
        patterns: [],
        unmatchedGroups: [{
          groupId: JSON.stringify(['confirmed-1','bank-1','credit','Security deposit']),
          reason: 'missing_boundary_metadata',
          detail: 'Cannot verify entityId, bankAccountId, and currency boundary; kept separate.',
          hasConfirmedMeaning: false,
        }],
      },
    }] });
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('uses tenant authority and every eligibility invariant without any writes', async () => {
    const res = await request();
    expect(res.status).toBe(200);
    expect(mocks.entitlement).toHaveBeenCalledWith('banking');
    expect(mocks.transactions).toHaveBeenCalledWith({
      where: { AND: [
        { isReconciled: false, isIgnored: false, journalEntryId: null, matchedRuleId: null, glAccountId: null },
        { statement: { bankAccount: { companyId: 'active-company' } } },
      ] }, select: { id: true, statement: { select: { bankAccountId: true, bankAccount: { select: { currency: true } } } }, description: true, reference: true, amount: true, date: true },
    });
    expect(mocks.contexts).toHaveBeenCalledWith(expect.objectContaining({ where: { companyId: 'active-company' } }));
    expect(mocks.knowledge).toHaveBeenCalledWith(expect.objectContaining({ where: { companyId: 'active-company', status: 'active' } }));
    expect(mocks.cluster).toHaveBeenCalledWith([{ id: 'transaction-1', bankAccountId: 'bank-1', amountCents: 5000, description: 'Security deposit', amount: 50, date: '2026-01-01T00:00:00.000Z' }], { validation: { minOccurrences: 2 } }, { mode: 'exact', extraNumberStrip: true, smartFrequency: true, minOccurrences: 1 });
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('returns an empty queue only when there are no eligible candidates', async () => {
    mocks.transactions.mockResolvedValue([]);
    mocks.cluster.mockReturnValue([]);
    const res = await request();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [] });
    expect(mocks.cluster).toHaveBeenCalledWith([], { validation: { minOccurrences: 2 } }, { mode: 'exact', extraNumberStrip: true, smartFrequency: true });
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('does not lose pending candidates if relationship storage is unavailable', async () => {
    mocks.contexts.mockRejectedValue(new Error('Unavailable'));
    const res = await request();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [
      { ...candidate, ...advisoryNothing },
      { ...unknown, ...advisoryNothing },
    ] });
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it.each(['context', 'entitlement'] as const)('preserves the %s guard before reading data', async (guard) => {
    mocks[guard].mockImplementation(() => { throw new Error('Denied'); });
    await expect(request()).rejects.toThrow('Denied');
    expect(mocks.transactions).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });
});
