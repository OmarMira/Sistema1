// TX-RECLASSIFY-UI-001 — Integration tests (T24–T36)
// Real PATCH /api/transactions/[id] re-classification of a CATEGORIZED
// transaction: void of the previous journal entry, re-post to the new GL,
// balance handling — all per the EXISTING published contract.
// Plus protection of the published TX-REVIEW-UI-001 uncategorized queue.
//
// BR-04 part 3 (implicit learning separation) — CONTRACT UPDATED: the boundary
// passes `learnTreatment: false`, `isTreatmentLearningAuthorized` denies and
// `executeKnowledgeEnginePhase` returns before resolving/confirming any
// identity or writing any knowledge. The S10 block below used to pin the
// implicit learning loop through PATCH; it now pins the opposite guarantee on
// the same wiring: a per-transaction correction applies the books and teaches
// NOTHING reusable. The explicit learning channels are covered separately
// (tests/api/company-knowledge/*, tests/portable-recovery-postgres/br04-*).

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
  const journalEntries: Array<Record<string, unknown>> = [];
  const companyKnowledgeRows: Array<Record<string, unknown>> = [];
  const memoryVersions: Array<Record<string, unknown>> = [];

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
      let results = bankTransactions;
      if (where.statementId) results = results.filter((t) => t.statementId === where.statementId);
      if (where.statement?.bankAccount?.companyId) {
        results = results.filter((t) => t.companyId === where.statement!.bankAccount!.companyId);
      }
      if (where.glAccountId === null) results = results.filter((t) => t.glAccountId === null);
      if (where.isReconciled === false) results = results.filter((t) => t.isReconciled === false);
      return results.map((t) => ({
        ...t,
        statement: { bankAccount: { id: `bank-${t.companyId}`, accountName: `Bank ${t.companyId}` } },
      }));
    }),
    update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      const tx = bankTransactions.find((t) => t.id === args.where.id);
      if (!tx) throw new Error('Not found');
      Object.assign(tx, args.data);
      return tx;
    }),
  };

  const glAccount = {
    findFirst: vi.fn(async (args: { where: { id: string; companyId: string; isActive?: boolean } }) => ({
      id: args.where.id,
      companyId: args.where.companyId,
      isActive: true,
    })),
    findUnique: vi.fn(async (args: { where: { id: string } }) => ({
      id: args.where.id,
      companyId: 'company-a',
      normalBalance: 'debit',
    })),
    update: vi.fn(async () => ({})),
    upsert: vi.fn(async () => ({})),
  };

  const journalEntry = {
    create: vi.fn(async (args: { data: Record<string, unknown> }) => {
      const entry = { id: `je_${nextId++}`, ...args.data };
      journalEntries.push(entry);
      return entry;
    }),
    update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      const entry = journalEntries.find((e) => e.id === args.where.id);
      if (entry) Object.assign(entry, args.data);
      return entry;
    }),
    findFirst: vi.fn(async () => null),
  };
  const journalLine = {
    createMany: vi.fn(async (args: { data: Array<{ glAccountId: string; debit: unknown; credit: unknown }> }) => ({
      count: args.data.length,
    })),
    deleteMany: vi.fn(async () => ({})),
    findMany: vi.fn(async (args?: { where?: { entryId?: string } }) => {
      // Return lines only for non-voided entries (voided entries have no active lines).
      const activeEntries = new Set(journalEntries.filter((e) => e.status !== 'void').map((e) => e.id));
      if (args?.where?.entryId) {
        return activeEntries.has(args.where.entryId)
          ? [{ glAccountId: 'gl-a', debit: 500, credit: 0 }]
          : [];
      }
      return [];
    }),
    aggregate: vi.fn(async () => ({ _sum: { debit: 0, credit: 0 } })),
  };
  const glAccountBalance = {
    findMany: vi.fn(async () => []),
    upsert: vi.fn(async () => ({})),
    updateMany: vi.fn(async () => ({})),
  };

  // CompanyKnowledge — in-memory store for resolveEntity + confirmEntityIdentity.
  // findMany tolerates `select` by returning full rows; create fills defaults
  // so toCompanyKnowledgeRecord(row) always finds relationship/mergedIntoId/dates.
  const companyKnowledge = {
    findMany: vi.fn(async (args?: { where?: { companyId?: string; status?: string } }) => {
      let results = companyKnowledgeRows;
      if (args?.where?.companyId) {
        results = results.filter((r) => r.companyId === args.where!.companyId);
      }
      if (args?.where?.status) {
        results = results.filter((r) => r.status === args.where!.status);
      }
      return results.map((r) => ({ ...r }));
    }),
    create: vi.fn(async (args: { data: Record<string, unknown> }) => {
      const now = new Date();
      const row = {
        id: `ck_${nextId++}`,
        relationship: null,
        mergedIntoId: null,
        createdAt: now,
        updatedAt: now,
        ...args.data,
      };
      companyKnowledgeRows.push(row);
      return { ...row };
    }),
    update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      const row = companyKnowledgeRows.find((r) => r.id === args.where.id);
      if (!row) throw new Error('CompanyKnowledge not found');
      Object.assign(row, args.data, { updatedAt: new Date() });
      return { ...row };
    }),
    findUnique: vi.fn(async (args: { where: { id: string } }) => {
      const row = companyKnowledgeRows.find((r) => r.id === args.where.id);
      return row ? { ...row } : null;
    }),
    count: vi.fn(async (args?: { where?: { companyId?: string; status?: string } }) => {
      let results = companyKnowledgeRows;
      if (args?.where?.companyId) {
        results = results.filter((r) => r.companyId === args.where!.companyId);
      }
      if (args?.where?.status) {
        results = results.filter((r) => r.status === args.where!.status);
      }
      return results.length;
    }),
  };

  const knowledgeAudit = {
    create: vi.fn(async (args?: { data?: Record<string, unknown> }) => ({
      id: `ka_${nextId++}`,
      ...(args?.data ?? {}),
    })),
    findMany: vi.fn(async () => []),
  };

  // memoryVersion — track rows so repo.update can compute the next
  // versionNumber (orderBy versionNumber desc) and tests can assert
  // version increases on treatment updates.
  const memoryVersion = {
    create: vi.fn(async (args: { data: Record<string, unknown> }) => {
      const row = { id: `mv_${nextId++}`, ...args.data };
      memoryVersions.push(row);
      return row;
    }),
    findFirst: vi.fn(async (args?: { where?: { itemId?: string } }) => {
      const rows = args?.where?.itemId
        ? memoryVersions.filter((v) => v.itemId === args.where!.itemId)
        : memoryVersions;
      if (rows.length === 0) return null;
      return rows.reduce((max, r) =>
        (r.versionNumber as number) > (max.versionNumber as number) ? r : max,
      );
    }),
    findMany: vi.fn(async () => [...memoryVersions]),
  };

  const self = {
    memoryItem,
    companyModuleEntitlement: { findFirst: async () => ({ enabled: true }) },
    memoryVersion,
    relationship: { create: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
    contradiction: { create: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
    traceabilityLog: { create: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
    evolutionLink: { create: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
    confidenceLog: { create: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
    companyKnowledge,
    knowledgeAudit,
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
      journalEntries.length = 0;
      companyKnowledgeRows.length = 0;
      memoryVersions.length = 0;
      nextId = 1;
    },
    _store: memStore,
    _bankTransactions: bankTransactions,
    _journalEntries: journalEntries,
    _companyKnowledge: companyKnowledgeRows,
    _memoryVersions: memoryVersions,
  };
  return self;
}

vi.mock('@/lib/db', () => ({ db: createMockDb() }));
// JH2: isolate the chain primitive (in-memory harness; chain boundary is
// proven against real PostgreSQL by tests/forensic/jh2-*).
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
  requireCurrentUserId: () => 'user-1',
}));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: vi.fn(async () => undefined) }));
vi.mock('@/lib/fiscal-period-guard', () => ({ assertActiveFiscalPeriod: vi.fn() }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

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
// Actual-passthrough: the REAL resolveEntity (alias matching) runs against the
// in-memory companyKnowledge store. Existing tests can still mockResolvedValue
// to force KNOWN/UNKNOWN; Vitest 4 mockReset restores vi.fn(impl) → impl, so
// after beforeEach's mockReset the original implementation is available again.
vi.mock('@/memory/entity-resolution', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/memory/entity-resolution')>();
  return {
    ...actual,
    resolveEntity: vi.fn(actual.resolveEntity),
  };
});

import { db } from '@/lib/db';
import { GET as GET_QUEUE } from '@/app/api/transactions/route';
import { PATCH, GET } from '@/app/api/transactions/[id]/route';
import { createAdapter, learnEntityTreatment, lookupTreatment } from '@/memory/classification-knowledge';
import { resolveEntity } from '@/memory/entity-resolution';
import type { MemoryPrismaClient } from '@/memory/prisma-types';

const mockDb = db as unknown as ReturnType<typeof createMockDb>;
const COMPANY_A = 'company-a';
const COMPANY_B = 'company-b';
const GL_A = 'gl-a';
const GL_B = 'gl-b';
const ACTOR = 'user-1';

function makeAdapter() {
  return createAdapter(mockDb as unknown as MemoryPrismaClient, (fn) => mockDb.$transaction(fn as never));
}

function seedTransaction(opts: {
  id: string;
  description: string;
  amount: number;
  companyId?: string;
  glAccountId?: string | null;
  withJournal?: boolean;
}) {
  const tx: Record<string, unknown> = {
    id: opts.id,
    companyId: opts.companyId ?? COMPANY_A,
    statementId: 'stmt-1',
    date: new Date('2026-01-15'),
    description: opts.description,
    amount: opts.amount,
    glAccountId: opts.glAccountId ?? null,
    isReconciled: false,
    journalEntryId: null,
  };
  mockDb._bankTransactions.push(tx);
  if (opts.withJournal) {
    const entry = {
      id: `je_${opts.id}`,
      transactionId: opts.id,
      status: 'posted',
      companyId: tx.companyId,
    };
    mockDb._journalEntries.push(entry);
    tx.journalEntryId = entry.id;
  }
  return tx;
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

function getRequest(id: string) {
  return new NextRequest(`http://localhost/api/transactions/${id}`, { method: 'GET' });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.reset();
  harness.context = { userId: ACTOR, companyId: COMPANY_A };
  (resolveEntity as ReturnType<typeof vi.fn>).mockReset();
});

describe('TX-RECLASSIFY-UI-001 — real PATCH re-classification wiring (T24–T33)', () => {
  it('T24–T30: categorized transaction re-classified via the REAL PATCH — old entry voided, new GL reflected', async () => {
    // T24: transaction initially categorized in GL-A with an active journal
    // entry for GL-A (T25).
    seedTransaction({ id: 'tx-1', description: 'ABC 777 ENTITY-1', amount: -500, glAccountId: GL_A, withJournal: true });
    (resolveEntity as ReturnType<typeof vi.fn>).mockResolvedValue({ status: 'UNKNOWN' });

    // T26: human correction via the EXISTING PATCH changes to GL-B.
    const res = await PATCH(patchRequest('tx-1', GL_B), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(res.status).toBe(200);

    // T30: bankTransaction.glAccountId reflects GL-B.
    const stored = mockDb._bankTransactions.find((t) => t.id === 'tx-1');
    expect(stored?.glAccountId).toBe(GL_B);

    // T27: the previous journal entry was voided per existing semantics
    // (PATCH :227-230 sets status 'void' when a journalEntryId exists).
    expect(mockDb.journalEntry.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: `je_tx-1` },
        data: { status: 'void' },
      }),
    );

    // T28: a new posting was created and its lines correspond to GL-B per the
    // real JournalEntryService contract (negative amount → counterparty GL is
    // the DEBIT side: journal-entry.service.ts:40-41, :53-54).
    expect(mockDb.journalEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'posted',
          lines: {
            create: expect.arrayContaining([
              expect.objectContaining({ glAccountId: GL_B, debit: 500, credit: 0 }),
              expect.objectContaining({ glAccountId: 'gl-bank-account', debit: 0, credit: 500 }),
            ]),
          },
        }),
      }),
    );

    // T29: balance recalculation wiring — the real JournalEntryService
    // recalculates BOTH affected GL accounts (journal-entry.service.ts:70-71,
    // :86 glAccount.findUnique per account). The old GL-A and the new GL-B
    // must both have been recalculated.
    expect(mockDb.glAccount.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: GL_B } }),
    );
    expect(mockDb.glAccount.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: GL_A } }),
    );
  });

  it('T31+T32: no treatment is learned from a per-transaction correction (KNOWN entity)', async () => {
    seedTransaction({ id: 'tx-1', description: 'ABC 777 ENTITY-1', amount: -500, glAccountId: GL_A, withJournal: true });
    (resolveEntity as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: 'KNOWN',
      entityId: 'entity-1',
    });

    const res = await PATCH(patchRequest('tx-1', GL_B), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(res.status).toBe(200);

    // BR-04 part 3: the correction is applied (T24–T30 above) and the
    // knowledge phase never starts — not even entity resolution.
    expect(resolveEntity).not.toHaveBeenCalled();
    expect(learnEntityTreatment).not.toHaveBeenCalled();

    // T32: resulting knowledge is unchanged — no classification item carries
    // the corrected GL, because nothing was written.
    const adapter = makeAdapter();
    const items = await adapter.getByType(COMPANY_A, 'classification');
    expect(items).toHaveLength(0);
  });

  it('T33: no reusable knowledge results from PATCH, so no later occurrence can inherit it', async () => {
    seedTransaction({ id: 'tx-1', description: 'ABC 777 ENTITY-1', amount: -500, glAccountId: GL_A, withJournal: true });
    (resolveEntity as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: 'KNOWN',
      entityId: 'entity-1',
    });
    const first = await PATCH(patchRequest('tx-1', GL_B), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(first.status).toBe(200);

    // The KE read contract proves the absence: there is no treatment to serve,
    // so a later equivalent movement inherits nothing from this correction.
    const adapter = makeAdapter();
    const lookup = await lookupTreatment(adapter, COMPANY_A, 'entity-1');
    expect(lookup.status).toBe('NOT_FOUND');
    expect(mockDb._memoryVersions).toHaveLength(0);
  });

  it('T22: cross-tenant transaction cannot be re-classified (404, no leak)', async () => {
    seedTransaction({ id: 'tx-b', description: 'B', amount: -100, companyId: COMPANY_B, glAccountId: GL_A, withJournal: true });
    const res = await PATCH(patchRequest('tx-b', GL_B), { params: Promise.resolve({ id: 'tx-b' }) });
    expect(res.status).toBe(404);
  });

  it('T23: cross-tenant GL cannot be used (PATCH validates GL ownership, 404)', async () => {
    seedTransaction({ id: 'tx-1', description: 'A', amount: -100, glAccountId: GL_A, withJournal: true });
    // glAccount.findFirst is company-scoped; simulate a foreign GL by returning null.
    mockDb.glAccount.findFirst.mockResolvedValueOnce(null);
    const res = await PATCH(patchRequest('tx-1', 'gl-foreign'), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(res.status).toBe(404);
  });
});

describe('TX-RECLASSIFY-UI-001 — TX-REVIEW-UI-001 queue protection (T34–T36)', () => {
  it('T34: glAccountId=null transactions still appear in the review queue', async () => {
    seedTransaction({ id: 'tx-null', description: 'Uncategorized', amount: -100 });
    const body = await listQueue();
    expect(body.transactions.map((t) => t.id)).toContain('tx-null');
  });

  it('T35: glAccountId!=null transactions remain excluded from that queue', async () => {
    seedTransaction({ id: 'tx-cat', description: 'Categorized', amount: -100, glAccountId: GL_A });
    const body = await listQueue();
    expect(body.transactions.map((t) => t.id)).not.toContain('tx-cat');
  });
});

// ─── S10/PASO 1A — explicit identity confirmation no longer learns via PATCH ──
// BR-04 part 3: a per-transaction correction is NOT an authorization to teach
// reusable entity knowledge. `confirmedEntity` is still accepted and validated
// at the boundary (400 on malformed input), but the post-commit phase returns
// before confirming identity or learning a treatment, so no CompanyKnowledge,
// treatment, observation or memoryVersion is ever written from this route.
// Cases 1 and 1b (GL-only) keep their original meaning and stay green.

describe('S10/PASO 1A — explicit identity confirmation is gated at the boundary (BR-04 part 3)', () => {
  const DESCRIPTION = 'ACME INV 2026-001';

  function confirmRequest(id: string, glAccountId: string) {
    return patchRequest(id, glAccountId, {
      confirmedEntity: { canonicalName: 'ACME Corp', entityType: 'company' },
    });
  }

  it('1. GL-only negative: UNKNOWN + no confirmedEntity → no companyKnowledge, no learning', async () => {
    // Real resolveEntity (actual-passthrough after mockReset) against the
    // empty store → UNKNOWN → learning skipped, identity never created.
    seedTransaction({ id: 'tx-1', description: DESCRIPTION, amount: -100, glAccountId: GL_A, withJournal: true });

    const res = await PATCH(patchRequest('tx-1', GL_B), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(res.status).toBe(200);

    expect(mockDb._companyKnowledge).toHaveLength(0);
    expect(learnEntityTreatment).not.toHaveBeenCalled();

    // Normal accounting success stands.
    const body = (await res.json()) as { transaction: { glAccountId: string } };
    expect(body.transaction.glAccountId).toBe(GL_B);
  });

  it('1b. GL-only PATCH after reset never creates companyKnowledge for a no-match description', async () => {
    seedTransaction({ id: 'tx-1', description: 'NEVER SEEN DESCRIPTION', amount: -50, glAccountId: GL_A });
    const res = await PATCH(patchRequest('tx-1', GL_B), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(res.status).toBe(200);
    expect(mockDb._companyKnowledge).toHaveLength(0);
  });

  it('2. UNKNOWN + confirmedEntity → NO identity, NO treatment, NO observation, NO audit', async () => {
    seedTransaction({ id: 'tx-1', description: DESCRIPTION, amount: -100, glAccountId: GL_A, withJournal: true });

    const res = await PATCH(confirmRequest('tx-1', GL_B), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(res.status).toBe(200);

    // Nothing reusable is written for the entity.
    expect(mockDb._companyKnowledge).toHaveLength(0);
    expect(mockDb.companyKnowledge.create).not.toHaveBeenCalled();
    expect(mockDb.knowledgeAudit.create).not.toHaveBeenCalled();
    expect(learnEntityTreatment).not.toHaveBeenCalled();

    const adapter = makeAdapter();
    expect(await adapter.getByType(COMPANY_A, 'classification')).toHaveLength(0);
    expect(await adapter.getByType(COMPANY_A, 'classification_observation')).toHaveLength(0);
    expect(await adapter.getByType(COMPANY_A, 'classification_conflicting_pattern')).toHaveLength(0);

    // The authorized correction itself stands.
    const body = (await res.json()) as { transaction: { glAccountId: string } };
    expect(body.transaction.glAccountId).toBe(GL_B);
  });

  it("3. No second-appearance loop exists: the description still resolves UNKNOWN after confirmation", async () => {
    seedTransaction({ id: 'tx-1', description: DESCRIPTION, amount: -100, glAccountId: GL_A, withJournal: true });
    const first = await PATCH(confirmRequest('tx-1', GL_B), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(first.status).toBe(200);
    expect(mockDb._companyKnowledge).toHaveLength(0);

    // knowledge_reused is impossible: the identity was never persisted, so the
    // real resolver reports UNKNOWN for the very description that was sent.
    const resolution = await resolveEntity(COMPANY_A, DESCRIPTION);
    expect(resolution.status).toBe('UNKNOWN');

    // A second occurrence follows the same path (KNOWN learning never starts)
    // and still creates no identity — no silent half-learning either.
    seedTransaction({ id: 'tx-2', description: DESCRIPTION, amount: -80, glAccountId: null });
    const second = await PATCH(patchRequest('tx-2', GL_B), { params: Promise.resolve({ id: 'tx-2' }) });
    expect(second.status).toBe(200);
    expect(learnEntityTreatment).not.toHaveBeenCalled();
    expect(mockDb._companyKnowledge).toHaveLength(0);
  });

  it('5. Company isolation: the confirmation writes nothing for company A or company B', async () => {
    seedTransaction({ id: 'tx-1', description: DESCRIPTION, amount: -100, glAccountId: GL_A, withJournal: true });
    const res = await PATCH(confirmRequest('tx-1', GL_B), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(res.status).toBe(200);

    // The confirmation is invisible everywhere because it was never persisted.
    expect(await resolveEntity(COMPANY_B, DESCRIPTION)).toMatchObject({ status: 'UNKNOWN' });
    expect(await resolveEntity(COMPANY_A, DESCRIPTION)).toMatchObject({ status: 'UNKNOWN' });

    expect(mockDb._companyKnowledge.filter((r) => r.companyId === COMPANY_A)).toHaveLength(0);
    expect(mockDb._companyKnowledge.filter((r) => r.companyId === COMPANY_B)).toHaveLength(0);

    const adapter = makeAdapter();
    expect(await adapter.getByType(COMPANY_B, 'classification')).toHaveLength(0);
  });

  it('6. Later GL correction: no MEMORY version write, no parallel knowledge, accounting applied', async () => {
    seedTransaction({ id: 'tx-1', description: DESCRIPTION, amount: -100, glAccountId: GL_A, withJournal: true });
    const first = await PATCH(confirmRequest('tx-1', GL_B), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(first.status).toBe(200);

    const adapter = makeAdapter();
    const before = await lookupTreatment(adapter, COMPANY_A, 'entity-1');
    expect(before.status).toBe('NOT_FOUND');

    // Same movement, corrected again to gl-c.
    const second = await PATCH(patchRequest('tx-1', 'gl-c'), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(second.status).toBe(200);

    // The books follow the latest correction...
    expect(mockDb._bankTransactions.find((t) => t.id === 'tx-1')?.glAccountId).toBe('gl-c');

    // ...and no knowledge versioning happened for anyone.
    expect(mockDb.memoryVersion.create).not.toHaveBeenCalled();
    expect(mockDb._memoryVersions).toHaveLength(0);
    expect(await adapter.getByType(COMPANY_A, 'classification')).toHaveLength(0);
  });

  it('7. GET status endpoint: UNKNOWN before AND after a PATCH carrying confirmedEntity', async () => {
    seedTransaction({ id: 'tx-1', description: DESCRIPTION, amount: -100, glAccountId: GL_A, withJournal: true });

    const before = await GET(getRequest('tx-1'), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(before.status).toBe(200);
    const beforeBody = (await before.json()) as {
      entityStatus: string;
      transaction: { id: string; description: string };
    };
    expect(beforeBody.entityStatus).toBe('UNKNOWN');
    expect(beforeBody.transaction).toEqual({ id: 'tx-1', description: DESCRIPTION });

    const patch = await PATCH(confirmRequest('tx-1', GL_B), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(patch.status).toBe(200);

    // The identity was never confirmed, so the status endpoint still says
    // UNKNOWN and reports no entityId — the honest answer.
    const after = await GET(getRequest('tx-1'), { params: Promise.resolve({ id: 'tx-1' }) });
    expect(after.status).toBe(200);
    const afterBody = (await after.json()) as { entityStatus: string; entityId?: string };
    expect(afterBody.entityStatus).toBe('UNKNOWN');
    expect(afterBody.entityId).toBeUndefined();
  });
});
