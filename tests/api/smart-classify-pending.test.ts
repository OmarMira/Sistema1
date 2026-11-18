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
      { ...candidate, existingRelationship: { role: 'INQUILINO', source: 'user' } }, unknown,
    ] });
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('keeps CompanyKnowledge canonical and alias matches as advisory context, not confirmed identities', async () => {
    mocks.contexts.mockResolvedValue([]);
    mocks.knowledge.mockResolvedValue([{ canonicalName: 'NUBE FICTICIA', aliases: ['OTRA FICTICIA'], relationship: 'CLIENTE', source: 'ai' }]);
    const res = await request();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [candidate, unknown].map((c) => ({
      ...c, existingRelationship: { role: 'CLIENTE', source: 'ai' },
    })) });
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('groups confirmed alias singletons before cutoff while preserving tenant authority and original samples', async () => {
    mocks.contexts.mockResolvedValue([]);
    mocks.knowledge.mockResolvedValue([{ id: 'confirmed-1', canonicalName: 'Confirmed Example', aliases: ['NUBE FICTICIA', 'OTRA FICTICIA'], source: 'company_knowledge', relationship: 'CLIENTE', mergedIntoId: null }]);
    mocks.cluster.mockReturnValue([{ ...candidate, occurrences: 1 }, { ...unknown, occurrences: 1 }]);
    const res = await request();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [{ ...candidate, id: 'confirmed-1', resolvedEntityId: 'confirmed-1', identityStatus: 'KNOWN', canonicalName: 'Confirmed Example', existingRelationship: { role: 'CLIENTE', source: 'company_knowledge' }, movementGroups: [{ id: JSON.stringify(['confirmed-1','bank-1','credit','Security deposit']), bankAccountId: 'bank-1', direction: 'credit', description: 'Security deposit', concept: null, occurrences: 1, amountCents: 5000, complete: false, members: [{ transactionId: 'transaction-1', description: 'Security deposit', date: '2026-01-01T00:00:00.000Z', amountCents: 5000 }] }] }] });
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
      ] }, select: { id: true, statement: { select: { bankAccountId: true } }, description: true, amount: true, date: true },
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
    expect(await res.json()).toEqual({ data: [candidate, unknown] });
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it.each(['context', 'entitlement'] as const)('preserves the %s guard before reading data', async (guard) => {
    mocks[guard].mockImplementation(() => { throw new Error('Denied'); });
    await expect(request()).rejects.toThrow('Denied');
    expect(mocks.transactions).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });
});
