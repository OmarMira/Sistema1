// KE-WRITE-001 — Promotion NOT_FOUND observability (BR-04 part 3 gate)
//
// The promotion anomaly contract below used to be observable through
// PATCH /api/transactions/[id]: when evolveClassificationConfidence returned
// NOT_FOUND inside promoteConfirmedTreatment, the anomaly was logged at error
// severity with stage='confidence_promotion', error='item_not_found'.
//
// BR-04 part 3 (implicit learning separation) made that phase unreachable from
// this boundary: the route passes `learnTreatment: false`, so
// `isTreatmentLearningAuthorized` denies and `executeKnowledgeEnginePhase`
// returns before learn/promote/observe/detect/degrade. The promotion-anomaly
// code path therefore cannot run here any more, and this file no longer claims
// it does. What it pins instead, on the same real-accounting wiring:
//   - the accounting correction still commits exactly once (no throw, no retry)
//   - NO promotion attempt is made, so no confidence-stage log is emitted and
//     no ConfidenceLog / confidence_changed TraceabilityLog / MemoryItem row
//     is fabricated
//   - the skip itself is explicit (stage='treatment_learning_authorization')
//   - a pending conflict implicating the learned treatment changes nothing,
//     because nothing is learned here
// The NOT_FOUND/fail-closed mapping inside promoteConfirmedTreatment is still
// implemented (transaction-reclassification.service.ts) and must be re-pinned
// here if a server-validated treatment-learning authorization is ever added.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// ─── Single mock db shared by the route and the real KE module ────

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
  const confidenceLogs: Record<string, unknown>[] = [];
  const traceabilityLogs: Record<string, unknown>[] = [];
  let nextId = 1;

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
    findFirst: vi.fn(),
    update: vi.fn(async (args: { where: { id: string }; data: { glAccountId?: string; journalEntryId?: string | null } }) => ({
      id: args.where.id,
      date: new Date('2025-06-15'),
      amount: 500,
      description: 'ABC 777 ENTITY-1',
      glAccountId: args.data.glAccountId ?? null,
      journalEntryId: args.data.journalEntryId ?? null,
    })),
  };

  const glAccount = {
    findFirst: vi.fn(async () => ({ id: 'gl-b', companyId: 'company-a', isActive: true })),
  };

  const self = {
    memoryItem,
    companyModuleEntitlement: { findFirst: async () => ({ enabled: true }) },
    memoryVersion: { create: vi.fn(async () => ({})), findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    relationship: { create: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
    contradiction: { create: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
    traceabilityLog: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        traceabilityLogs.push(args.data);
        return {};
      }),
      findMany: vi.fn(async () => []),
    },
    evolutionLink: { create: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
    confidenceLog: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        confidenceLogs.push(args.data);
        return {};
      }),
      findMany: vi.fn(async () => []),
    },
    bankTransaction,
    glAccount,
    auditLog: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: 'audit-test-id',
        ...data,
        createdAt: new Date(),
      })),
      // src/lib/audit.ts seals the row it just inserted (hash + previousHash).
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: 'audit-test-id',
        ...data,
        createdAt: new Date(),
      })),
    },
    // src/lib/audit.ts writes the FINAL_DECISION_SOURCE trace on this same tx:
    // it takes a transaction-scoped advisory lock ($executeRaw) and reads the
    // chain tail ($queryRaw) before sealing the row. No tail = chain head.
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => [] as Array<{ hash: string }>),
    $transaction: async <T>(fn: (tx: typeof self) => Promise<T>): Promise<T> => fn(self),
    reset: () => {
      memStore.clear();
      confidenceLogs.length = 0;
      traceabilityLogs.length = 0;
      nextId = 1;
    },
    store: memStore,
    confidenceLogs,
    traceabilityLogs,
  };
  return self;
}

vi.mock('@/lib/db', () => {
  const db = createMockDb();
  return {
    db,
    // Same signature as the real client (src/lib/db.ts): callers that admit a
    // company backup transaction must still reach this test's single client.
    withCompanyBackupTransaction: async (
      callback: (tx: typeof db) => unknown,
      _options?: unknown,
    ) => callback(db),
  };
});
vi.mock('@/lib/api-handler', () => ({
  apiHandler: (handler: (request: NextRequest, context: unknown) => Promise<Response>) => handler,
}));
vi.mock('@/lib/context-storage', () => ({
  requireCompanyContext: vi.fn(() => ({ userId: 'user-1', companyId: 'company-a' })),
}));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: vi.fn() }));
vi.mock('@/lib/fiscal-period-guard', () => ({ assertActiveFiscalPeriod: vi.fn() }));
vi.mock('@/lib/services/journal-entry.service', () => ({ JournalEntryService: class {} }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/memory/entity-resolution', () => ({
  resolveEntity: vi.fn(),
}));
vi.mock('@/internal/company-knowledge/entity/service', () => ({
  confirmEntityIdentity: vi.fn(),
}));

// Partial KE mock: REAL operations behind call-through spies (repo precedent
// from transaction-patch-ke-conflict.test.ts) so persistence behavior is real.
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

// ─── Imports after mocks ─────────────────────────────────────────

import { db } from '@/lib/db';
import { logger } from '@/lib/logger';
import type { MemoryPrismaClient, TransactionRunner } from '@/memory/prisma-types';
import {
  createAdapter,
  learnEntityTreatment,
  evolveClassificationConfidence,
} from '@/memory/classification-knowledge';
import { resolveEntity } from '@/memory/entity-resolution';

const COMPANY = 'company-a';
const ENTITY = 'entity-1';
const TX_ID = 'tx-1';

function makeAdapter() {
  const runTx: TransactionRunner = async (fn) => db.$transaction(fn as never);
  return createAdapter(db as unknown as MemoryPrismaClient, runTx);
}

// ─── PATCH harness ────────────────────────────────────────────────

function makeRequest(): NextRequest {
  return new NextRequest(`http://localhost/api/transactions/${TX_ID}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ glAccountId: 'gl-b' }),
  });
}

function patchContext() {
  return { params: Promise.resolve({ id: TX_ID }) };
}

async function runPatch(): Promise<Response> {
  const { PATCH } = await import('@/app/api/transactions/[id]/route');
  return PATCH(makeRequest(), patchContext());
}

describe('KE-WRITE-001 — promotion NOT_FOUND observability (gated at the boundary)', () => {
  beforeEach(() => {
    db.reset();
    vi.clearAllMocks();

    // Accounting-success DB state by default
    vi.mocked(db.bankTransaction.findFirst).mockResolvedValue({
      id: TX_ID,
      statement: { bankAccount: { glAccountId: null } },
      journalEntryId: null,
      description: 'ABC 777 ENTITY-1',
      date: new Date('2025-06-15'),
      amount: 500,
    });
    vi.mocked(resolveEntity).mockResolvedValue({
      status: 'KNOWN',
      entityId: ENTITY,
    } as never);
  });

  function expectLearningGated(): void {
    expect(evolveClassificationConfidence).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      '[KE] Post-commit learning skipped — no server-validated treatment-learning authorization',
      expect.objectContaining({
        transactionId: TX_ID,
        companyId: COMPANY,
        stage: 'treatment_learning_authorization',
      }),
    );
  }

  // A NOT_FOUND promotion can never be produced: promotion never runs, so no
  // confidence_promotion / item_not_found log can be emitted either.
  it('armed NOT_FOUND → no promotion attempt, no stage=confidence_promotion log', async () => {
    (evolveClassificationConfidence as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: 'NOT_FOUND',
    });

    const res = await runPatch();

    expect(res.status).toBe(200);
    expectLearningGated();
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('Confidence promotion failed'),
      expect.anything(),
    );
  });

  // Accounting stands: 200 + corrected transaction, committed once, no retry.
  it('armed NOT_FOUND → HTTP 200, accounting committed once, no throw, no retry', async () => {
    (evolveClassificationConfidence as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: 'NOT_FOUND',
    });

    const res = await runPatch();

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.transaction.glaccountId ?? body.transaction.glAccountId).toBe('gl-b');
    // The only GL write is the accounting one, and there is exactly one.
    expect(db.bankTransaction.update).toHaveBeenCalledTimes(1);
    // No fabricated HTTP error / contract change
    expect(body.error).toBeUndefined();
  });

  // No fabricated C11 evidence for a promotion that never happened.
  it('armed NOT_FOUND → no ConfidenceLog, no confidence_changed TraceabilityLog', async () => {
    (evolveClassificationConfidence as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: 'NOT_FOUND',
    });

    await runPatch();

    expect(db.confidenceLog.create).not.toHaveBeenCalled();
    expect(db.confidenceLogs).toHaveLength(0);
    const confidenceChanged = db.traceabilityLogs.filter(
      (row) => (row.action as string | undefined) === 'confidence_changed',
    );
    expect(confidenceChanged).toHaveLength(0);
    // Not even an observation traceability row: the whole phase is skipped.
    expect(db.traceabilityLogs).toHaveLength(0);
  });

  // No knowledge item is mutated by this boundary at all.
  it('armed NOT_FOUND → no knowledge item mutation', async () => {
    (evolveClassificationConfidence as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: 'NOT_FOUND',
    });

    await runPatch();

    expect(db.memoryItem.update).not.toHaveBeenCalled();
    expect(db.store.size).toBe(0);
  });

  // UNCHANGED remains a legitimate silent no-op (no error log).
  it('UNCHANGED → silent no-op, no error-level log', async () => {
    (evolveClassificationConfidence as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: 'UNCHANGED',
      itemId: 'mem-1',
      confidence: 'tentative',
    });

    const res = await runPatch();

    expect(res.status).toBe(200);
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('Confidence promotion failed'),
      expect.anything(),
    );
    expect(db.confidenceLog.create).not.toHaveBeenCalled();
  });

  // An ERROR promotion is equally unreachable — no warn, no error.
  it('armed ERROR → neither warn nor error level promotion log', async () => {
    (evolveClassificationConfidence as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: 'ERROR',
      error: 'PROMOTION_DOWN_FORCED',
    });

    const res = await runPatch();

    expect(res.status).toBe(200);
    expect(evolveClassificationConfidence).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  // A genuinely implicated pending conflict cannot change the outcome here:
  // the promotion gate is never consulted because promotion never starts.
  it('pending conflict implicated → nothing is promoted and no gate log is emitted', async () => {
    const implicatedItemId = await seedPendingConflictImplication();

    const res = await runPatch();

    expect(res.status).toBe(200);
    expectKnowledgeImplicatedTrue(implicatedItemId);
    expect(evolveClassificationConfidence).not.toHaveBeenCalled();
    expectLearningGated();
    expect(logger.error).not.toHaveBeenCalled();
  });

  // Real gate wiring: even when NOT implicated, this boundary never reaches
  // evolve — the authorization gate sits before the KE-EVOL-005 gate.
  it('real gate not implicated → evolve still not called (authorization gate first)', async () => {
    await runPatch();

    expect(evolveClassificationConfidence).not.toHaveBeenCalled();
    expectLearningGated();
    expect(logger.error).not.toHaveBeenCalled();
  });
});

/**
 * The seeded conflict really implicates the learned exact treatment, so the
 * assertion above cannot pass for the wrong reason (a seed that quietly failed
 * to create the knowledge state).
 */
function expectKnowledgeImplicatedTrue(implicated: boolean): void {
  if (!implicated) {
    throw new Error('seed failed: the pending conflict no longer implicates the learned treatment');
  }
}

/**
 * Seed a persisted pending conflict implicating the exact treatment, using
 * the REAL KE pipeline (observation + authorization + detection) so the
 * KE-EVOL-005 gate genuinely fires through production logic.
 */
async function seedPendingConflictImplication(): Promise<string> {
  const {
    createAdapter,
    recordClassificationObservation,
    discoverStructuralCandidateForGroup,
    recordStructuralCandidate,
    authorizeStructuralCandidate,
    detectConflictingPattern,
  } = await import('@/memory/classification-knowledge');
  const adapter = createAdapter(db as unknown as MemoryPrismaClient, async (fn) => db.$transaction(fn as never));

  for (let i = 1; i <= 2; i++) {
    const obs = await recordClassificationObservation(adapter, COMPANY, {
      entityId: ENTITY,
      originalDescription: `ABC ${i * 111} ${ENTITY}`,
      glAccountId: 'gl-a',
      direction: 'any',
      source: 'user_correction',
      transactionId: `tx-seed-${i}`,
    });
    if (!obs.ok) throw new Error('seed observation failed');
  }

  const groupKey = { companyId: COMPANY, entityId: ENTITY, glAccountId: 'gl-a', direction: 'any' };
  const disc = await discoverStructuralCandidateForGroup(adapter, groupKey);
  if (disc.kind !== 'candidate') throw new Error(`seed discovery failed: ${disc.reason}`);
  const rec = await recordStructuralCandidate(adapter, disc.candidate);
  if (!rec.ok) throw new Error('seed candidate failed');
  const auth = await authorizeStructuralCandidate(adapter, COMPANY, rec.candidateId, 'admin');
  if (auth.status !== 'AUTHORIZED' && auth.status !== 'ALREADY_AUTHORIZED') {
    throw new Error(`seed authorize failed: ${auth.status}`);
  }

  // Real detection persists an AUTHORIZED_VS_EXACT conflict implicating the
  // exact treatment (learned gl-b vs authorized gl-a).
  const learn = await learnEntityTreatment(adapter, COMPANY, ENTITY, 'gl-b', 'any', 'user_correction', 'tx-seed-3');
  if (learn.status === 'ERROR') throw new Error(`seed learn failed: ${learn.reason}`);
  const exactItemId = learn.itemId;
  const det = await detectConflictingPattern(adapter, COMPANY, ENTITY, 'any');
  if (det.status !== 'RECORDED' && det.status !== 'ALREADY_RECORDED') {
    throw new Error(`seed detection failed: ${det.status}`);
  }

  // The gate must genuinely implicate the learned exact treatment now.
  const { isKnowledgeImplicatedByPendingConflict } = await import('@/memory/classification-knowledge');
  const implicated = await isKnowledgeImplicatedByPendingConflict(adapter, COMPANY, exactItemId);
  return implicated.implicated;
}
