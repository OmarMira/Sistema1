import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  context: vi.fn(),
  entitlement: vi.fn(),
  transactions: vi.fn(),
  contexts: vi.fn(),
  knowledge: vi.fn(),
  cluster: vi.fn(),
  readEnvelopes: vi.fn(),
  readBehaviorMeanings: vi.fn(),
  write: vi.fn(),
}));

vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: mocks.context }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: mocks.entitlement }));
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/services/entity-detector', () => ({
  loadConfig: () => ({ validation: { minOccurrences: 2 } }),
  clusterCandidates: mocks.cluster,
}));
vi.mock('@/lib/services/entity-classifier', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/entity-classifier')>();
  return {
    ...actual,
    readIdentityMeaningEnvelopes: mocks.readEnvelopes,
    readEntityBehaviorMeanings: mocks.readBehaviorMeanings,
  };
});
vi.mock('@/lib/db', () => ({
  db: {
    bankTransaction: { findMany: mocks.transactions, update: mocks.write, updateMany: mocks.write },
    entityContext: { findMany: mocks.contexts, upsert: mocks.write },
    companyKnowledge: { findMany: mocks.knowledge, create: mocks.write },
    $transaction: mocks.write,
  },
}));

import { GET } from '@/app/api/learning/smart-classify/route';

const request = () =>
  GET(new NextRequest('http://localhost/api/learning/smart-classify'), {
    params: Promise.resolve({}),
  });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.context.mockReturnValue({ userId: 'actor-1', companyId: 'company-1' });
  mocks.contexts.mockResolvedValue([]);
  mocks.readEnvelopes.mockResolvedValue([]);
  mocks.readBehaviorMeanings.mockImplementation(async (_companyId: string, subjects: unknown[]) =>
    subjects.map(() => ({ status: 'NOT_FOUND' as const })),
  );
  mocks.cluster.mockImplementation(
    (txns: Array<{ id?: string; description: string; amount: number }>, _cfg: unknown, opts?: { includeMatchedTransactionIds?: boolean }) => {
      if (txns.length === 0) return [];
      const firstDesc = txns[0]!.description;
      const canonicalName = firstDesc.includes('SYNTHETIC ALPHA')
        ? 'SYNTHETIC ALPHA'
        : firstDesc.includes('SYNTHETIC NOCURR')
          ? 'SYNTHETIC NOCURR'
          : 'PENDING VENDOR';
      return [
        {
          id: `cand-${canonicalName}`,
          canonicalName,
          occurrences: txns.length,
          directionProfile: { creditPct: 0, debitPct: 1 },
          sampleDescriptions: txns.slice(0, 3).map((t) => t.description),
          ...(opts?.includeMatchedTransactionIds
            ? { matchedTransactionIds: txns.map((t) => t.id).filter(Boolean) }
            : {}),
        },
      ];
    },
  );
});

describe('GET /api/learning/smart-classify — read-only movementPatterns integration', () => {
  it('returns movementPatterns for a confirmed entity with groups without altering original movementGroups or writing to DB', async () => {
    mocks.knowledge.mockResolvedValue([
      {
        id: 'ent-confirmed-1',
        canonicalName: 'SYNTHETIC ALPHA',
        aliases: [],
        source: 'company_knowledge',
        relationship: null,
        mergedIntoId: null,
      },
    ]);
    mocks.transactions.mockResolvedValue([
      {
        id: 'tx-1',
        statement: { bankAccountId: 'ba-1', bankAccount: { currency: 'USD' } },
        description: 'ACH PAYMENT SYNTHETIC ALPHA REF#901245',
        reference: null,
        amount: -500,
        date: new Date('2025-01-10T00:00:00.000Z'),
      },
      {
        id: 'tx-2',
        statement: { bankAccountId: 'ba-1', bankAccount: { currency: 'USD' } },
        description: 'ACH PAYMENT SYNTHETIC ALPHA REF#984312',
        reference: null,
        amount: -500,
        date: new Date('2025-02-10T00:00:00.000Z'),
      },
      {
        id: 'tx-3',
        statement: { bankAccountId: 'ba-1', bankAccount: { currency: 'USD' } },
        description: 'ACH PAYMENT SYNTHETIC ALPHA REF#771009',
        reference: null,
        amount: -500,
        date: new Date('2025-03-10T00:00:00.000Z'),
      },
    ]);

    const res = await request();
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.data).toHaveLength(1);
    const candidate = body.data[0];
    expect(candidate.identityStatus).toBe('KNOWN');
    expect(candidate.resolvedEntityId).toBe('ent-confirmed-1');

    // Original movementGroups preserved intact (3 separate groups with original IDs and descriptions)
    expect(candidate.movementGroups).toHaveLength(3);
    const expectedIds = [
      JSON.stringify(['ent-confirmed-1', 'ba-1', 'debit', 'ACH PAYMENT SYNTHETIC ALPHA REF#771009']),
      JSON.stringify(['ent-confirmed-1', 'ba-1', 'debit', 'ACH PAYMENT SYNTHETIC ALPHA REF#901245']),
      JSON.stringify(['ent-confirmed-1', 'ba-1', 'debit', 'ACH PAYMENT SYNTHETIC ALPHA REF#984312']),
    ];
    expect(candidate.movementGroups.map((g: { id: string }) => g.id)).toEqual(expectedIds);

    // Read-only movementPatterns attached with exact original groupIds
    expect(candidate.movementPatterns).toBeDefined();
    expect(candidate.movementPatterns.patterns).toHaveLength(1);
    expect(candidate.movementPatterns.patterns[0]).toMatchObject({
      groupIds: expectedIds,
      confirmsMeaning: false,
      propagatesConfirmedKnowledge: false,
      evidence: {
        sharedBoundary: {
          entityId: 'ent-confirmed-1',
          bankAccountId: 'ba-1',
          direction: 'debit',
          currency: 'USD',
        },
        cadence: 'monthly',
        totalOccurrences: 3,
      },
    });
    expect(candidate.movementPatterns.unmatchedGroups).toEqual([]);
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('does not attach movementPatterns to pending (unconfirmed) entities', async () => {
    mocks.knowledge.mockResolvedValue([]);
    mocks.transactions.mockResolvedValue([
      {
        id: 'tx-p1',
        statement: { bankAccountId: 'ba-1', bankAccount: { currency: 'USD' } },
        description: 'ACH PAYMENT PENDING VENDOR REF#100001',
        reference: null,
        amount: -250,
        date: new Date('2025-01-10T00:00:00.000Z'),
      },
      {
        id: 'tx-p2',
        statement: { bankAccountId: 'ba-1', bankAccount: { currency: 'USD' } },
        description: 'ACH PAYMENT PENDING VENDOR REF#100002',
        reference: null,
        amount: -250,
        date: new Date('2025-02-10T00:00:00.000Z'),
      },
    ]);

    const res = await request();
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.data.length).toBeGreaterThanOrEqual(1);
    for (const candidate of body.data) {
      expect(candidate.identityStatus).toBeUndefined();
      expect(candidate.movementGroups).toBeUndefined();
      expect(candidate.movementPatterns).toBeUndefined();
    }
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('does not default missing bankAccount currency to USD and proposes no pattern when currency is absent', async () => {
    mocks.knowledge.mockResolvedValue([
      {
        id: 'ent-no-curr',
        canonicalName: 'SYNTHETIC NOCURR',
        aliases: [],
        source: 'company_knowledge',
        relationship: null,
        mergedIntoId: null,
      },
    ]);
    mocks.transactions.mockResolvedValue([
      {
        id: 'tx-nc1',
        statement: { bankAccountId: 'ba-nc', bankAccount: { currency: null } },
        description: 'ACH PAYMENT SYNTHETIC NOCURR REF#200001',
        reference: null,
        amount: -300,
        date: new Date('2025-01-10T00:00:00.000Z'),
      },
      {
        id: 'tx-nc2',
        statement: { bankAccountId: 'ba-nc', bankAccount: { currency: null } },
        description: 'ACH PAYMENT SYNTHETIC NOCURR REF#200002',
        reference: null,
        amount: -300,
        date: new Date('2025-02-10T00:00:00.000Z'),
      },
    ]);

    const res = await request();
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.data).toHaveLength(1);
    expect(body.data[0].movementPatterns.patterns).toEqual([]);
    expect(body.data[0].movementPatterns.unmatchedGroups).toHaveLength(2);
    expect(
      body.data[0].movementPatterns.unmatchedGroups.every(
        (u: { reason: string }) => u.reason === 'missing_boundary_metadata',
      ),
    ).toBe(true);
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('returns the full dated operations list on demand for a pending candidateId without expanding global sampleDescriptions or writing', async () => {
    mocks.knowledge.mockResolvedValue([]);
    mocks.transactions.mockResolvedValue([
      {
        id: 'tx-p5',
        statement: { bankAccountId: 'ba-1', bankAccount: { currency: 'USD' } },
        description: 'PENDING VENDOR MONTHLY PAYMENT',
        reference: 'REF-5',
        amount: -320,
        date: new Date('2025-05-10T00:00:00.000Z'),
      },
      {
        id: 'tx-p1',
        statement: { bankAccountId: 'ba-1', bankAccount: { currency: 'USD' } },
        description: 'PENDING VENDOR MONTHLY PAYMENT',
        reference: 'REF-1',
        amount: -320,
        date: new Date('2025-01-10T00:00:00.000Z'),
      },
      {
        id: 'tx-p2',
        statement: { bankAccountId: 'ba-1', bankAccount: { currency: 'USD' } },
        description: 'PENDING VENDOR MONTHLY PAYMENT',
        reference: 'REF-2',
        amount: -320,
        date: new Date('2025-02-10T00:00:00.000Z'),
      },
      {
        id: 'tx-p3',
        statement: { bankAccountId: 'ba-1', bankAccount: { currency: 'USD' } },
        description: 'PENDING VENDOR FEE',
        reference: null,
        amount: -45,
        date: new Date('2025-03-10T00:00:00.000Z'),
      },
      {
        id: 'tx-p4',
        statement: { bankAccountId: 'ba-1', bankAccount: { currency: 'USD' } },
        description: 'PENDING VENDOR ADJUSTMENT',
        reference: 'REF-4',
        amount: -120,
        date: new Date('2025-04-10T00:00:00.000Z'),
      },
    ]);

    const res = await GET(
      new NextRequest('http://localhost/api/learning/smart-classify?candidateId=cand-PENDING%20VENDOR'),
      { params: Promise.resolve({}) },
    );
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.candidateId).toBe('cand-PENDING VENDOR');
    expect(body.totalCount).toBe(5);
    expect(body.operations).toHaveLength(5);
    expect(body.operations.map((op: { transactionId: string }) => op.transactionId)).toEqual([
      'tx-p1',
      'tx-p2',
      'tx-p3',
      'tx-p4',
      'tx-p5',
    ]);
    expect(body.operations[0]).toMatchObject({
      date: '2025-01-10T00:00:00.000Z',
      description: 'PENDING VENDOR MONTHLY PAYMENT',
      amountCents: -32000,
      direction: 'debit',
      currency: 'USD',
    });
    expect(mocks.write).not.toHaveBeenCalled();
  });
});
