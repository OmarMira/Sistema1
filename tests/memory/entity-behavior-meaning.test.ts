import { describe, it, expect, beforeEach } from 'vitest';
import { requestContext } from '@/lib/context-storage';
import {
  createAdapter,
  ENTITY_BEHAVIOR_MEANING_TYPE,
  buildEntityBehaviorIdentity,
  recordEntityBehaviorMeaning,
  resolveEntityBehaviorMeaning,
  learnEntityTreatment,
  lookupTreatment,
} from '@/memory/classification-knowledge';
import type { MemoryPrismaClient, TransactionClient, TransactionRunner } from '@/memory/prisma-types';

interface Row {
  id: string;
  companyId: string;
  content: string;
  type: string;
  confidence: 'tentative' | 'certain' | 'uncertain';
  status: 'active' | 'forgotten';
  forgetReason: string | null;
  sourceAuthor: string;
  sourceName: string;
  sourceObservedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

function createInMemoryHarness() {
  const items: Row[] = [];
  let seq = 1;
  let lockChain = Promise.resolve();

  const txClient = {
    $queryRaw: async () => [{ pg_advisory_xact_lock: '' }],
    memoryItem: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const now = new Date();
        const row: Row = {
          id: `mem_${seq++}`,
          companyId: String(data.companyId),
          content: String(data.content),
          type: String(data.type),
          confidence: (data.confidence as Row['confidence']) ?? 'tentative',
          status: 'active',
          forgetReason: null,
          sourceAuthor: String(data.sourceAuthor),
          sourceName: String(data.sourceName),
          sourceObservedAt: (data.sourceObservedAt as Date) ?? null,
          createdAt: now,
          updatedAt: now,
        };
        items.push(row);
        return row;
      },
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        return (
          items.find(
            (i) =>
              (!where.id || i.id === where.id) &&
              (!where.companyId || i.companyId === where.companyId) &&
              (!where.type || i.type === where.type) &&
              (!where.content || i.content === where.content),
          ) ?? null
        );
      },
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        return items.filter(
          (i) =>
            (!where.companyId || i.companyId === where.companyId) &&
            (!where.type || i.type === where.type),
        );
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = items.find((i) => i.id === where.id);
        if (!row) throw new Error('Not found');
        Object.assign(row, data);
        return row;
      },
    },
    memoryVersion: {
      create: async () => ({}),
      findFirst: async () => null,
      findMany: async () => [],
    },
    traceabilityLog: {
      create: async () => ({}),
      findMany: async () => [],
    },
    confidenceLog: {
      create: async () => ({}),
      findMany: async () => [],
    },
  } as unknown as TransactionClient;

  const runTx: TransactionRunner = async (fn) => {
    const run = lockChain.then(() => fn(txClient));
    lockChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const adapter = createAdapter(txClient as unknown as MemoryPrismaClient, runTx);
  return { items, runTx, adapter };
}

describe('Entity Behavior Meaning — canonical identity & domain contract (Cases A–J)', () => {
  let h: ReturnType<typeof createInMemoryHarness>;

  beforeEach(() => {
    h = createInMemoryHarness();
  });

  const authed = <T>(fn: () => Promise<T>, companyId = 'co-1', userId = 'user-admin-1') =>
    requestContext.run({ companyId, userId }, fn);

  it('structured identity prevents delimiter injection, ignores GL & order, and rejects any/empty criteria', () => {
    const idA = buildEntityBehaviorIdentity({
      companyId: 'co-1',
      entityId: 'ent-toyota',
      direction: 'debit',
      intent: 'LOAN_PAYMENT',
      scope: { level: 'company', bankAccountId: null },
      criteria: [
        { field: 'description', operator: 'contains', value: '  toyota   loan|seguro:1 ' },
        { field: 'reference', operator: 'equals', value: 'REF-10' },
      ],
    });
    const idReordered = buildEntityBehaviorIdentity({
      companyId: 'co-1',
      entityId: 'ent-toyota',
      direction: 'debit',
      intent: 'LOAN_PAYMENT',
      scope: { level: 'company', bankAccountId: null },
      criteria: [
        { field: 'reference', operator: 'equals', value: '  ref-10  ' },
        { field: 'description', operator: 'contains', value: 'TOYOTA LOANSEGURO1' },
      ],
    });
    expect(idA.ok).toBe(true);
    expect(idReordered.ok).toBe(true);
    if (idA.ok && idReordered.ok) {
      expect(idA.behaviorId).toMatch(/^bhv_v1_[a-f0-9]{32}$/);
      expect(idA.behaviorId).toBe(idReordered.behaviorId);
    }

    // Delimiter injection cannot make two distinct values collide
    const inj1 = buildEntityBehaviorIdentity({
      companyId: 'co-1',
      entityId: 'ent|a',
      direction: 'debit',
      intent: 'OPERATING_EXPENSE',
      scope: { level: 'company', bankAccountId: null },
      criteria: [{ field: 'description', operator: 'contains', value: 'b' }],
    });
    const inj2 = buildEntityBehaviorIdentity({
      companyId: 'co-1',
      entityId: 'ent',
      direction: 'debit',
      intent: 'OPERATING_EXPENSE',
      scope: { level: 'company', bankAccountId: null },
      criteria: [{ field: 'description', operator: 'contains', value: 'a|b' }],
    });
    expect(inj1.ok && inj2.ok).toBe(true);
    if (inj1.ok && inj2.ok) expect(inj1.behaviorId).not.toBe(inj2.behaviorId);

    // Rejects 'any' direction, empty criteria, invalid intent, missing bankAccountId
    expect(
      buildEntityBehaviorIdentity({
        companyId: 'co-1',
        entityId: 'ent-1',
        direction: 'any' as never,
        intent: 'LOAN_PAYMENT',
        scope: { level: 'company', bankAccountId: null },
        criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA' }],
      }).ok,
    ).toBe(false);

    expect(
      buildEntityBehaviorIdentity({
        companyId: 'co-1',
        entityId: 'ent-1',
        direction: 'debit',
        intent: 'LOAN_PAYMENT',
        scope: { level: 'company', bankAccountId: null },
        criteria: [],
      }).ok,
    ).toBe(false);

    expect(
      buildEntityBehaviorIdentity({
        companyId: 'co-1',
        entityId: 'ent-1',
        direction: 'debit',
        intent: 'FREE_TEXT' as never,
        scope: { level: 'company', bankAccountId: null },
        criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA' }],
      }).ok,
    ).toBe(false);

    expect(
      buildEntityBehaviorIdentity({
        companyId: 'co-1',
        entityId: 'ent-1',
        direction: 'debit',
        intent: 'LOAN_PAYMENT',
        scope: { level: 'bank_account', bankAccountId: '' },
        criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA' }],
      }).ok,
    ).toBe(false);
  });

  it('Cases A, B, C: coexists loan & insurance in same direction, debit & credit, and same intent with different criteria', async () => {
    const rLoan = await authed(() =>
      recordEntityBehaviorMeaning(h.runTx, {
        companyId: 'co-1',
        entityId: 'ent-toyota',
        direction: 'debit',
        intent: 'LOAN_PAYMENT',
        scope: { level: 'company', bankAccountId: null },
        criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA FINANCIAL LOAN' }],
        glAccountId: 'gl-loan',
        evidence: { transactionIds: ['tx-1'], observedDescriptions: ['TOYOTA FINANCIAL LOAN'] },
      }),
    );
    const rInsurance = await authed(() =>
      recordEntityBehaviorMeaning(h.runTx, {
        companyId: 'co-1',
        entityId: 'ent-toyota',
        direction: 'debit',
        intent: 'OPERATING_EXPENSE',
        scope: { level: 'company', bankAccountId: null },
        criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA INSURANCE' }],
        glAccountId: 'gl-ins',
        evidence: { transactionIds: ['tx-2'], observedDescriptions: ['TOYOTA INSURANCE'] },
      }),
    );
    const rCredit = await authed(() =>
      recordEntityBehaviorMeaning(h.runTx, {
        companyId: 'co-1',
        entityId: 'ent-toyota',
        direction: 'credit',
        intent: 'CUSTOMER_PAYMENT',
        scope: { level: 'company', bankAccountId: null },
        criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA REBATE' }],
        glAccountId: 'gl-rebate',
        evidence: { transactionIds: ['tx-3'], observedDescriptions: ['TOYOTA REBATE'] },
      }),
    );
    const rLoan2 = await authed(() =>
      recordEntityBehaviorMeaning(h.runTx, {
        companyId: 'co-1',
        entityId: 'ent-toyota',
        direction: 'debit',
        intent: 'LOAN_PAYMENT',
        scope: { level: 'bank_account', bankAccountId: 'ba-2' },
        criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA LEASE' }],
        glAccountId: 'gl-lease',
        evidence: { transactionIds: ['tx-4'], observedDescriptions: ['TOYOTA LEASE'] },
      }),
    );

    expect(rLoan.status).toBe('CREATED');
    expect(rInsurance.status).toBe('CREATED');
    expect(rCredit.status).toBe('CREATED');
    expect(rLoan2.status).toBe('CREATED');
    expect(h.items).toHaveLength(4);

    const resLoan = await resolveEntityBehaviorMeaning(h.adapter, {
      companyId: 'co-1',
      entityId: 'ent-toyota',
      direction: 'debit',
      description: 'ACH TOYOTA FINANCIAL LOAN 04',
    });
    expect(resLoan.status).toBe('FOUND_CONFIRMED');
    if (resLoan.status === 'FOUND_CONFIRMED') {
      expect(resLoan.meaning.glAccountId).toBe('gl-loan');
    }

    const resIns = await resolveEntityBehaviorMeaning(h.adapter, {
      companyId: 'co-1',
      entityId: 'ent-toyota',
      direction: 'debit',
      description: 'TOYOTA INSURANCE PREMIUM',
    });
    expect(resIns.status).toBe('FOUND_CONFIRMED');
    if (resIns.status === 'FOUND_CONFIRMED') {
      expect(resIns.meaning.glAccountId).toBe('gl-ins');
    }
  });

  it('Cases D, E, F, G, H: idempotency, concurrency, conflict, MULTIPLE_CANDIDATES, tentative vs certain, and session auth', async () => {
    // Missing session auth rejected with 0 writes
    const noAuth = await recordEntityBehaviorMeaning(h.runTx, {
      companyId: 'co-1',
      entityId: 'ent-toyota',
      direction: 'debit',
      intent: 'LOAN_PAYMENT',
      scope: { level: 'company', bankAccountId: null },
      criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA AUTO' }],
      glAccountId: 'gl-loan',
      evidence: { transactionIds: ['tx-1'], observedDescriptions: ['TOYOTA AUTO'] },
    });
    expect(noAuth.status).toBe('UNAUTHORIZED');
    expect(h.items).toHaveLength(0);

    // Concurrent identical confirmations (E) -> 1 created, rest unchanged, single row
    const results = await authed(() =>
      Promise.all([
        recordEntityBehaviorMeaning(h.runTx, {
          companyId: 'co-1',
          entityId: 'ent-toyota',
          direction: 'debit',
          intent: 'LOAN_PAYMENT',
          scope: { level: 'company', bankAccountId: null },
          criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA' }],
          glAccountId: 'gl-loan',
          evidence: { transactionIds: ['tx-1'], observedDescriptions: ['TOYOTA AUTO'] },
        }),
        recordEntityBehaviorMeaning(h.runTx, {
          companyId: 'co-1',
          entityId: 'ent-toyota',
          direction: 'debit',
          intent: 'LOAN_PAYMENT',
          scope: { level: 'company', bankAccountId: null },
          criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA' }],
          glAccountId: 'gl-loan',
          evidence: { transactionIds: ['tx-2'], observedDescriptions: ['TOYOTA AUTO'] },
        }),
      ]),
    );
    expect(results.filter((r) => r.status === 'CREATED')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'UNCHANGED')).toHaveLength(1);
    expect(h.items).toHaveLength(1);

    // Different GL on same behavior key (F) -> CONFLICT, zero overwrite
    const conflict = await authed(() =>
      recordEntityBehaviorMeaning(h.runTx, {
        companyId: 'co-1',
        entityId: 'ent-toyota',
        direction: 'debit',
        intent: 'LOAN_PAYMENT',
        scope: { level: 'company', bankAccountId: null },
        criteria: [{ field: 'description', operator: 'contains', value: 'TOYOTA' }],
        glAccountId: 'gl-other',
        evidence: { transactionIds: ['tx-3'], observedDescriptions: ['TOYOTA AUTO'] },
      }),
    );
    expect(conflict.status).toBe('CONFLICT');
    expect(h.items).toHaveLength(1);
    expect(JSON.parse(h.items[0].content).glAccountId).toBe('gl-loan');

    // Second compatible behavior matching broader/overlapping description (G) -> MULTIPLE_CANDIDATES
    await authed(() =>
      recordEntityBehaviorMeaning(h.runTx, {
        companyId: 'co-1',
        entityId: 'ent-toyota',
        direction: 'debit',
        intent: 'OPERATING_EXPENSE',
        scope: { level: 'company', bankAccountId: null },
        criteria: [{ field: 'description', operator: 'contains', value: 'SERVICE' }],
        glAccountId: 'gl-service',
        evidence: { transactionIds: ['tx-4'], observedDescriptions: ['TOYOTA SERVICE'] },
      }),
    );
    const multi = await resolveEntityBehaviorMeaning(h.adapter, {
      companyId: 'co-1',
      entityId: 'ent-toyota',
      direction: 'debit',
      description: 'TOYOTA SERVICE PAYMENT',
    });
    expect(multi.status).toBe('MULTIPLE_CANDIDATES');
    if (multi.status === 'MULTIPLE_CANDIDATES') {
      expect(multi.candidates).toHaveLength(2);
    }

    // Tentative record (H) never returns FOUND_CONFIRMED
    h.items[0].confidence = 'tentative';
    const tentativeRes = await resolveEntityBehaviorMeaning(h.adapter, {
      companyId: 'co-1',
      entityId: 'ent-toyota',
      direction: 'debit',
      description: 'TOYOTA LOAN ONLY',
    });
    expect(tentativeRes.status).toBe('FOUND_TENTATIVE');

    // Legacy classification contract (J) untouched
    await learnEntityTreatment(h.adapter, 'co-1', 'ent-legacy', 'gl-old', 'debit', 'import_correction', 'tx-9');
    const legacyLookup = await lookupTreatment(h.adapter, 'co-1', 'ent-legacy', 'debit');
    expect(legacyLookup.status).toBe('FOUND');
    expect(ENTITY_BEHAVIOR_MEANING_TYPE).toBe('entity_behavior_meaning');
  });
});
