// TX-REVIEW-UI-001 — Integration tests (T22–T28)
// End-to-end wiring of the certified PATCH /api/transactions/[id] boundary:
// uncategorized transaction in the review queue → classify via the REAL
// handler → accounting + journal + final-decision trace execute per existing
// contract → the transaction leaves the queue.
//
// BR-04 part 3 (implicit learning separation) — CONTRACT UPDATED:
// correcting ONE transaction is NOT an authorization to teach a reusable
// treatment for the whole entity. The boundary passes `learnTreatment: false`,
// so the post-commit Knowledge Engine phase is skipped entirely (treatment,
// promotion, observation, conflict, rule-override evidence). T26/T28 used to
// pin the removed implicit learning; they now pin the new contract on the SAME
// wiring: the authorized accounting correction still applies (GL + audit) and
// nothing reusable is written — no MemoryItem, no promotion, no observation.
//
// Domain semantics are NOT re-tested here (see tests/memory/rehabilitation.test.ts,
// tests/api/transaction-patch-ke-conflict.test.ts). This proves the WIRING.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

type StoredItem = {
  id: string;
  content: string;
  type: string;
  status: string;
  confidence: string;
  companyId: string;
  sourceAuthor: string;
  sourceName: string;
};

function createMockDb() {
  const memStore = new Map<string, StoredItem>();
  let nextId = 1;

  const bankTransactions: Array<Record<string, unknown>> = [];

  const memoryItem = {
    create: vi.fn(async (args: { data: { content: string; type: string; companyId: string; sourceAuthor: string; sourceName: string; confidence?: string } }) => {
      const id = `mem_${nextId++}`;
      const item: StoredItem = {
        id,
        content: args.data.content,
        type: args.data.type,
        status: 'active',
        confidence: typeof args.data.confidence === 'string' ? args.data.confidence : 'tentative',
        companyId: args.data.companyId,
        sourceAuthor: args.data.sourceAuthor,
        sourceName: args.data.sourceName,
      };
      memStore.set(id, item);
      return item;
    }),
    findFirst: vi.fn(async (args?: { where?: { id?: string; companyId?: string; content?: string; status?: string } }) => {
      for (const item of memStore.values()) {
        let match = true;
        if (args?.where?.id && item.id !== args.where.id) match = false;
        if (args?.where?.companyId && item.companyId !== args.where.companyId) match = false;
        if (args?.where?.content && item.content !== args.where.content) match = false;
        if (args?.where?.status && item.status !== args.where.status) match = false;
        if (match) return item;
      }
      return null;
    }),
    findMany: vi.fn(async (args?: { where?: { companyId?: string; type?: string; [key: string]: unknown } }) => {
      let results = Array.from(memStore.values());
      if (args?.where?.companyId) {
        results = results.filter((item) => item.companyId === args.where!.companyId);
      }
      if (args?.where?.type) {
        results = results.filter((item) => item.type === args.where!.type);
      }
      return results;
    }),
    update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      const item = memStore.get(args.where.id);
      if (item) {
        Object.assign(item, args.data);
        return item;
      }
      throw new Error('Not found');
    }),
  };

  const bankTransaction = {
    findFirst: vi.fn(async (args: { where: { id: string; statement: { bankAccount: { companyId: string } } } }) => {
      const id = args.where.id;
      const companyId = args.where.statement.bankAccount.companyId;
      const tx = bankTransactions.find((t) => t.id === id && t.companyId === companyId);
      if (!tx) return null;
      return {
        ...tx,
        statement: {
          bankAccount: {
            id: `bank-${companyId}`,
            glAccountId: 'gl-bank-account',
          },
        },
      };
    }),
    findMany: vi.fn(async (args?: { where?: { statementId?: string; glAccountId?: unknown; isReconciled?: boolean; statement?: { bankAccount?: { companyId?: string } } } }) => {
      const where = args?.where ?? {};
      const statementId = where.statementId;
      let results = bankTransactions;
      if (statementId) results = results.filter((t) => t.statementId === statementId);
      if (where.statement?.bankAccount?.companyId) {
        results = results.filter((t) => t.companyId === where.statement!.bankAccount!.companyId);
      }
      if (where.glAccountId === null) {
        results = results.filter((t) => t.glAccountId === null);
      }
      if (where.isReconciled === false) {
        results = results.filter((t) => t.isReconciled === false);
      }
      return results.map((t) => ({
        ...t,
        statement: {
          bankAccount: {
            id: `bank-${t.companyId}`,
            accountName: `Bank ${t.companyId}`,
          },
        },
      }));
    }),
    update: vi.fn(async (args: { where: { id: string }; data: { glAccountId: string } }) => {
      const tx = bankTransactions.find((t) => t.id === args.where.id);
      if (!tx) throw new Error('Not found');
      Object.assign(tx, args.data);
      return tx;
    }),
  };

  const glAccount = {
    findFirst: vi.fn(async (args: { where: { id: string; companyId: string; isActive?: boolean } }) => {
      return (
        bankTransactions.some(() => true) && { id: args.where.id, companyId: args.where.companyId, isActive: true }
      );
    }),
    findUnique: vi.fn(async (args: { where: { id: string } }) => ({
      id: args.where.id,
      companyId: COMPANY_A,
      normalBalance: 'debit',
    })),
    update: vi.fn(async () => ({})),
    upsert: vi.fn(async () => ({})),
  };

  const journalEntry = {
    create: vi.fn(async (args: { data: Record<string, unknown> }) => ({ id: `je_${nextId++}`, ...args.data })),
    findFirst: vi.fn(async () => null),
  };
  const journalLine = {
    createMany: vi.fn(async () => ({ count: 2 })),
    deleteMany: vi.fn(async () => ({})),
    aggregate: vi.fn(async () => ({ _sum: { debit: 0, credit: 0 } })),
  };
  const glAccountBalance = {
    findMany: vi.fn(async () => []),
    upsert: vi.fn(async () => ({})),
    updateMany: vi.fn(async () => ({})),
  };

  const self = {
    memoryItem,
    companyModuleEntitlement: { findFirst: async () => ({ enabled: true }) },
    memoryVersion: { create: vi.fn(async () => ({})), findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    relationship: { create: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
    contradiction: { create: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
    traceabilityLog: { create: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
    evolutionLink: { create: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
    confidenceLog: { create: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
    bankTransaction,
    glAccount,
    journalEntry,
    journalLine,
    glAccountBalance,
    auditLog: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: 'audit-test-id',
        ...data,
        createdAt: new Date(),
      })),
      // audit.ts seals the inserted row (hash + previousHash) right after create.
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => ({
          id: where.id,
          ...data,
        }),
      ),
    },
    $transaction: async <T,>(fn: (tx: typeof self) => Promise<T>): Promise<T> => fn(self),
    // audit.ts takes a transaction-scoped advisory lock before reading the
    // chain tail; an in-memory harness has no PostgreSQL advisory locks.
    $executeRaw: vi.fn(async () => 1),
    // Two raw readers share this surface:
    //  - audit.ts reads the chain tail (SELECT ... FROM "AuditLog"); no rows in
    //    this in-memory harness means the inserted row starts the chain (head).
    //  - G8-2 lock contract: acquireCompanyLock runs
    //    SELECT id FROM "Company" WHERE id = <companyId> FOR UPDATE through a
    //    Prisma.sql tagged template — the bound companyId travels in .values.
    //    Echo it back as the locked row (non-empty = company found).
    $queryRaw: vi.fn(async (query: unknown) => {
      const text = ((query as { strings?: readonly string[] } | null)?.strings ?? []).join('');
      if (text.includes('AuditLog')) return [];
      const values = (query as { values?: unknown[] } | null)?.values;
      const id = typeof values?.[0] === 'string' ? values[0] : 'company-a';
      return [{ id }];
    }),
    reset: () => {
      memStore.clear();
      bankTransactions.length = 0;
      nextId = 1;
    },
    _store: memStore,
    _bankTransactions: bankTransactions,
  };
  return self;
}

vi.mock('@/lib/db', () => ({ db: createMockDb() }));
// JH2: the PATCH bootstrap now appends to the journal hash chain. This
// harness poses an in-memory db (no abstracted TableClient) and asserts
// classification/learning wiring — NOT the chain boundary, which is fully
// proven against real PostgreSQL by tests/forensic/jh2-*. Isolate the
// primitive here explicitly (structural POST journal integrity unaffected).
vi.mock('@/lib/journal-chain', () => ({ appendEntryToJournalChain: vi.fn() }));
vi.mock('@/lib/api-handler', () => ({
  apiHandler: (handler: (request: NextRequest, context: unknown) => Promise<Response>) => handler,
}));
const harness = vi.hoisted(() => ({
  context: { userId: 'user-1', companyId: 'company-a' } as { userId: string; companyId: string } | null,
}));
vi.mock('@/lib/context-storage', () => ({
  requireCompanyContext: vi.fn(() => {
    if (!harness.context) throw new Error('unauthenticated');
    return harness.context;
  }),
}));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: vi.fn(async () => undefined) }));
vi.mock('@/lib/fiscal-period-guard', () => ({ assertActiveFiscalPeriod: vi.fn() }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Partial KE mock: REAL operations behind spies (wiring proof, not semantics).
vi.mock('@/memory/classification-knowledge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/memory/classification-knowledge')>();
  return {
    ...actual,
    learnEntityTreatment: vi.fn(actual.learnEntityTreatment),
    recordClassificationObservation: vi.fn(actual.recordClassificationObservation),
    detectConflictingPattern: vi.fn(actual.detectConflictingPattern),
    evolveClassificationConfidence: vi.fn(actual.evolveClassificationConfidence),
    degradeKnowledgeOnConflict: vi.fn(actual.degradeKnowledgeOnConflict),
  };
});
vi.mock('@/memory/entity-resolution', () => ({
  resolveEntity: vi.fn(),
}));

import { db } from '@/lib/db';
import { GET as GET_QUEUE } from '@/app/api/transactions/route';
import { PATCH } from '@/app/api/transactions/[id]/route';
import {
  createAdapter,
  learnEntityTreatment,
  recordClassificationObservation,
} from '@/memory/classification-knowledge';
import { resolveEntity } from '@/memory/entity-resolution';
import { logger } from '@/lib/logger';
import type { MemoryPrismaClient } from '@/memory/prisma-types';

const mockDb = db as unknown as ReturnType<typeof createMockDb>;
const COMPANY_A = 'company-a';
const GL_A = 'gl-a';
const GL_B = 'gl-b';
const ACTOR = 'user-1';

function makeAdapter() {
  return createAdapter(mockDb as unknown as MemoryPrismaClient, (fn) => mockDb.$transaction(fn as never));
}

function seedTransaction(opts: { id: string; description: string; amount: number; companyId?: string; glAccountId?: string | null }) {
  mockDb._bankTransactions.push({
    id: opts.id,
    companyId: opts.companyId ?? COMPANY_A,
    statementId: 'stmt-1',
    date: new Date('2026-01-15'),
    description: opts.description,
    amount: opts.amount,
    glAccountId: opts.glAccountId ?? null,
    isReconciled: false,
    journalEntryId: null,
  });
}

async function listQueue() {
  const res = await GET_QUEUE(
    new NextRequest('http://localhost/api/transactions?classificationStatus=uncategorized'),
  );
  return (await res.json()) as { transactions: Array<{ id: string }> };
}

function patchRequest(id: string, glAccountId: string, extra: Record<string, unknown> = {}) {
  return new NextRequest(`http://localhost/api/transactions/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ glAccountId, ...extra }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.reset();
  harness.context = { userId: ACTOR, companyId: COMPANY_A };
  (resolveEntity as ReturnType<typeof vi.fn>).mockReset();
});

describe('TX-REVIEW-UI-001 — review queue → PATCH wiring (accounting applies, no implicit learning)', () => {
  it('T22: an imported transaction without a GL assignment appears in the review queue', async () => {
    seedTransaction({ id: 'tx-1', description: 'ABC 777 ENTITY-1', amount: -500 });
    const body = await listQueue();
    expect(body.transactions.map((t) => t.id)).toContain('tx-1');
  });

  it('T23: the queue only contains transactions of the active company', async () => {
    seedTransaction({ id: 'tx-a', description: 'A', amount: -100 });
    seedTransaction({ id: 'tx-b', description: 'B', amount: -200, companyId: 'company-b' });
    const body = await listQueue();
    expect(body.transactions.map((t) => t.id)).toEqual(['tx-a']);
  });

  it('T24+T25: classifying via the REAL PATCH executes accounting per existing contract', async () => {
    seedTransaction({ id: 'tx-1', description: 'ABC 777 ENTITY-1', amount: -500 });
    (resolveEntity as ReturnType<typeof vi.fn>).mockResolvedValue({ status: 'UNKNOWN' });

    const res = await PATCH(patchRequest('tx-1', GL_A), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(res.status).toBe(200);
    expect(mockDb.bankTransaction.update).toHaveBeenCalled();
    const tx = mockDb._bankTransactions.find((t) => t.id === 'tx-1');
    expect(tx?.glAccountId).toBe(GL_A);
  });

  it('T26: PATCH applies the authorized correction and writes NO reusable knowledge', async () => {
    seedTransaction({ id: 'tx-1', description: 'ABC 777 ENTITY-1', amount: -500 });
    (resolveEntity as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: 'KNOWN',
      entityId: 'entity-1',
    });

    const res = await PATCH(patchRequest('tx-1', GL_A), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(res.status).toBe(200);

    // New contract §3 — the authorized correction is fully applied: GL + audit.
    expect(mockDb.bankTransaction.update).toHaveBeenCalled();
    expect(mockDb._bankTransactions.find((t) => t.id === 'tx-1')?.glAccountId).toBe(GL_A);
    const auditRows = mockDb.auditLog.create.mock.calls.map(([arg]) => arg.data);
    const finalDecision = auditRows.find((data) => data.action === 'FINAL_DECISION_SOURCE');
    expect(finalDecision).toBeDefined();
    expect(finalDecision).toMatchObject({
      entityId: 'tx-1',
      details: JSON.stringify({ source: 'USER_CORRECTION' }),
    });

    // New contract §3 — nothing reusable is learned from a per-transaction
    // correction: no treatment, no promotion, no observation, no counts moved.
    expect(learnEntityTreatment).not.toHaveBeenCalled();
    expect(recordClassificationObservation).not.toHaveBeenCalled();
    expect(mockDb._store.size).toBe(0);
    expect(mockDb.memoryVersion.create).not.toHaveBeenCalled();
    expect(mockDb.confidenceLog.create).not.toHaveBeenCalled();
    expect(mockDb.traceabilityLog.create).not.toHaveBeenCalled();

    // The skip is explicit, never silent: the field is absent, so the boundary
    // resolved `learnTreatment: false` and the phase reported why it stopped.
    const skip = vi
      .mocked(logger.info)
      .mock.calls.find(
        ([, meta]) =>
          (meta as { stage?: string } | undefined)?.stage === 'treatment_learning_authorization',
      );
    expect(skip).toBeDefined();

    // New contract §3 — a client-supplied 'user_correction' is not an
    // authorization either: accounting applies, knowledge still does not.
    seedTransaction({ id: 'tx-2', description: 'ABC 777 ENTITY-1', amount: -300 });
    const claimed = await PATCH(patchRequest('tx-2', GL_A, { source: 'user_correction' }), {
      params: Promise.resolve({ id: 'tx-2' }),
    });
    expect(claimed.status).toBe(200);
    expect(mockDb._bankTransactions.find((t) => t.id === 'tx-2')?.glAccountId).toBe(GL_A);
    expect(learnEntityTreatment).not.toHaveBeenCalled();
    expect(recordClassificationObservation).not.toHaveBeenCalled();
    expect(mockDb._store.size).toBe(0);
  });

  it('T27: a classified transaction leaves the review queue', async () => {
    seedTransaction({ id: 'tx-1', description: 'ABC 777 ENTITY-1', amount: -500 });
    (resolveEntity as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: 'KNOWN',
      entityId: 'entity-1',
    });

    const before = await listQueue();
    expect(before.transactions.map((t) => t.id)).toContain('tx-1');

    const res = await PATCH(patchRequest('tx-1', GL_A), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(res.status).toBe(200);

    const after = await listQueue();
    expect(after.transactions.map((t) => t.id)).not.toContain('tx-1');
  });

  it('T28: a second equivalent transaction inherits no learned treatment (nothing was learned)', async () => {
    // First correction: accounting only — the entity is NOT taught.
    seedTransaction({ id: 'tx-1', description: 'ABC 777 ENTITY-1', amount: -500 });
    (resolveEntity as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: 'KNOWN',
      entityId: 'entity-1',
    });
    const first = await PATCH(patchRequest('tx-1', GL_A), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(first.status).toBe(200);

    // The KE store holds neither a treatment nor an observation for the entity.
    const adapter = makeAdapter();
    expect(await adapter.getByType(COMPANY_A, 'classification')).toHaveLength(0);
    expect(await adapter.getByType(COMPANY_A, 'classification_observation')).toHaveLength(0);

    // Second equivalent occurrence: corrected on its own terms; still nothing
    // is learned and there is no knowledge to benefit from.
    seedTransaction({ id: 'tx-2', description: 'ABC 777 ENTITY-1', amount: -300 });
    const second = await PATCH(patchRequest('tx-2', GL_A), { params: Promise.resolve({ id: 'tx-2' }) });
    expect(second.status).toBe(200);
    expect(mockDb._bankTransactions.find((t) => t.id === 'tx-2')?.glAccountId).toBe(GL_A);

    expect(await adapter.getByType(COMPANY_A, 'classification')).toHaveLength(0);
    expect(await adapter.getByType(COMPANY_A, 'classification_observation')).toHaveLength(0);
    expect(mockDb.memoryItem.create).not.toHaveBeenCalled();
    expect(learnEntityTreatment).not.toHaveBeenCalled();

    // New contract §3 — an explicit learning declaration is REFUSED with the
    // documented message and leaves no side effect (no accounting, no knowledge).
    seedTransaction({ id: 'tx-3', description: 'ABC 777 ENTITY-1', amount: -700 });
    const refused = await PATCH(
      patchRequest('tx-3', GL_A, { confirmTreatmentForEntity: true }),
      { params: Promise.resolve({ id: 'tx-3' }) },
    );
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({
      error: 'Reusable entity knowledge requires a server-validated human authorization',
    });
    expect(mockDb._bankTransactions.find((t) => t.id === 'tx-3')?.glAccountId).toBeNull();
    expect(mockDb.memoryItem.create).not.toHaveBeenCalled();
  });

  it('cross-tenant PATCH is rejected by existing PATCH security (404, no leak)', async () => {
    seedTransaction({ id: 'tx-b', description: 'B', amount: -100, companyId: 'company-b' });
    const res = await PATCH(patchRequest('tx-b', GL_A), { params: Promise.resolve({ id: 'tx-b' }) });
    expect(res.status).toBe(404);
  });
});
