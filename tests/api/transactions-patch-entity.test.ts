// BLOQUE3-105 — PATCH endpoint confirmedEntity boundary contract
//
// This file used to pin the implicit knowledge learning that PATCH used to
// perform for `confirmedEntity`. BR-04 part 3 removed it deliberately: the
// boundary passes `learnTreatment: false`, so `isTreatmentLearningAuthorized`
// denies and `executeKnowledgeEnginePhase` returns BEFORE resolving or
// confirming any identity (transaction-reclassification.service.ts).
//
// The KE domain behaviour is covered where it is still reachable
// (tests/memory/*, tests/portable-recovery-postgres/br04-*.pg.test.ts,
// tests/api/confirm-entity-identity.test.ts). What is pinned here is the
// BOUNDARY: the correction is accepted and applied, and nothing reusable is
// learned — the skip is always explicit, never silent.
//
// Each test keeps its original scenario and asserts the specific consequence
// that scenario now has.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

// ─── Mock db ─────────────────────────────────────────────────────────────────

const mockBankTransactionFindFirst = vi.fn();
const mockGlAccountFindFirst = vi.fn();
const mockTransactionFn = vi.fn();
const mockJournalLineFindMany = vi.fn().mockResolvedValue([]);
const mockJournalEntryUpdate = vi.fn().mockResolvedValue({});
const mockBankTransactionUpdate = vi.fn().mockResolvedValue({});

vi.mock('@/lib/db', () => ({
  db: {
    bankTransaction: {
      findFirst: (...args: unknown[]) => mockBankTransactionFindFirst(...args),
      update: (...args: unknown[]) => mockBankTransactionUpdate(...args),
    },
    glAccount: {
      findFirst: (...args: unknown[]) => mockGlAccountFindFirst(...args),
    },
    user: {
      findUnique: vi.fn().mockResolvedValue({ id: 'user-1', platformRole: 'company_admin' }),
    },
    companyModuleEntitlement: { findFirst: async () => ({ enabled: true }) },
    $transaction: (...args: unknown[]) => mockTransactionFn(...args),
  },
}));

// ─── Mock sessions (apiHandler auth) ──────────────────────────────────────────

vi.mock('@/lib/sessions', () => ({
  getSessionUserId: vi.fn().mockResolvedValue('user-1'),
}));

// ─── Mock rbac (apiHandler + route) ───────────────────────────────────────────

vi.mock('@/lib/rbac', () => ({
  requireCompanyRole: vi.fn().mockResolvedValue(undefined),
  requireActiveTenantAccess: vi.fn().mockResolvedValue(undefined),
}));

// ─── Mock rate limiter + client IP (apiHandler) ───────────────────────────────

vi.mock('@/lib/security/rate-limiter', () => ({
  checkRateLimit: vi.fn().mockReturnValue({
    allowed: true,
    limit: 100,
    remaining: 99,
    resetAt: new Date(Date.now() + 60000),
  }),
}));

vi.mock('@/lib/security/client-ip', () => ({
  getClientIp: vi.fn().mockReturnValue('127.0.0.1'),
}));

// ─── Mock context storage (requestContext + requireCompanyContext) ────────────

vi.mock('@/lib/context-storage', () => {
  const { AsyncLocalStorage } = require('async_hooks') as typeof import('async_hooks');
  const storage = new AsyncLocalStorage<{ userId: string; companyId: string }>();
  return {
    requestContext: storage,
    requireCompanyContext: () => {
      const ctx = storage.getStore();
      if (!ctx?.companyId) {
        throw new Error('Company context required');
      }
      return ctx;
    },
    requireCurrentUserId: () => {
      const ctx = storage.getStore();
      if (!ctx?.userId) throw new Error('Auth required');
      return ctx.userId;
    },
  };
});

// ─── Mock fiscal period ───────────────────────────────────────────────────────

vi.mock('@/lib/fiscal-period-guard', () => ({
  assertActiveFiscalPeriod: vi.fn().mockResolvedValue(undefined),
}));

// ─── Mock JournalEntryService ─────────────────────────────────────────────────

const mockRecalculateBalance = vi.fn().mockResolvedValue(undefined);
const mockCreateFromBankTransaction = vi.fn().mockResolvedValue('je-1');

vi.mock('@/lib/services/journal-entry.service', () => ({
  JournalEntryService: {
    createFromBankTransaction: (...args: unknown[]) => mockCreateFromBankTransaction(...args),
    recalculateBalance: (...args: unknown[]) => mockRecalculateBalance(...args),
  },
}));

// ─── Mock entity resolution + KE ──────────────────────────────────────────────

const mockResolveEntity = vi.fn();
const mockConfirmEntityIdentity = vi.fn();
const mockLearnEntityTreatment = vi.fn();
const mockCreateAdapter = vi.fn();
const mockRecordClassificationObservation = vi.fn();
const mockDetectConflictingPattern = vi.fn();
const mockEvolveClassificationConfidence = vi.fn();
const mockDegradeKnowledgeOnConflict = vi.fn();
const mockIsKnowledgeImplicatedByPendingConflict = vi.fn();
const mockIsConflictResolved = vi.fn();

vi.mock('@/memory/entity-resolution', () => ({
  resolveEntity: (...args: unknown[]) => mockResolveEntity(...args),
}));

vi.mock('@/internal/company-knowledge/entity/service', () => ({
  confirmEntityIdentity: (...args: unknown[]) => mockConfirmEntityIdentity(...args),
}));

vi.mock('@/memory/classification-knowledge', () => ({
  createAdapter: (...args: unknown[]) => mockCreateAdapter(...args),
  learnEntityTreatment: (...args: unknown[]) => mockLearnEntityTreatment(...args),
  recordClassificationObservation: (...args: unknown[]) =>
    mockRecordClassificationObservation(...args),
  detectConflictingPattern: (...args: unknown[]) =>
    mockDetectConflictingPattern(...args),
  evolveClassificationConfidence: (...args: unknown[]) =>
    mockEvolveClassificationConfidence(...args),
  degradeKnowledgeOnConflict: (...args: unknown[]) =>
    mockDegradeKnowledgeOnConflict(...args),
  // KE-EVOL-005 read-only gating helpers (same read ops family; default:
  // no pending conflict implicates the item, no resolved conflict present)
  isKnowledgeImplicatedByPendingConflict: (...args: unknown[]) =>
    mockIsKnowledgeImplicatedByPendingConflict(...args),
  isConflictResolved: (...args: unknown[]) =>
    mockIsConflictResolved(...args),
}));

// ─── Mock logger ──────────────────────────────────────────────────────────────

vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// ─── Import after mocks ───────────────────────────────────────────────────────

import { PATCH } from '../../../src/app/api/transactions/[id]/route';
import { logger } from '@/lib/logger';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeRequest(body: Record<string, unknown>) {
  return new NextRequest(`http://localhost/api/transactions/tx-1?companyId=${COMPANY_ID}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const TX_ID = 'tx-1';
const GL_ACCOUNT_ID = 'gl-1';
const COMPANY_ID = 'company-1';

const MOCK_TRANSACTION = {
  id: TX_ID,
  date: new Date('2026-01-15'),
  amount: -100,
  description: 'AMAZON MARKETPLACE',
  glAccountId: null,
  journalEntryId: null,
  statement: {
    bankAccount: {
      id: 'bank-1',
      glAccountId: 'bank-gl-1',
    },
  },
};

const MOCK_GL_ACCOUNT = {
  id: GL_ACCOUNT_ID,
  companyId: COMPANY_ID,
  code: '5000',
  name: 'Cost of Goods Sold',
  isActive: true,
};

function setupMocks(overrides: {
  entityResolution?: { status: string; entityId?: string; reason?: string };
  confirmResult?: { id: string; companyId: string; canonicalName: string; aliases: string[]; status: string };
  learnResult?: { status: string; itemId?: string; reason?: string };
  transaction?: typeof MOCK_TRANSACTION;
} = {}) {
  const tx = overrides.transaction ?? MOCK_TRANSACTION;
  const entityRes = overrides.entityResolution ?? { status: 'UNKNOWN' };

  mockBankTransactionFindFirst.mockResolvedValue(tx);
  mockGlAccountFindFirst.mockResolvedValue(MOCK_GL_ACCOUNT);
  mockResolveEntity.mockResolvedValue(entityRes);
  mockConfirmEntityIdentity.mockResolvedValue(
    overrides.confirmResult ?? {
      id: 'entity-1',
      companyId: COMPANY_ID,
      canonicalName: 'Amazon',
      aliases: ['AMAZON MARKETPLACE'],
      status: 'active',
    },
  );
  mockLearnEntityTreatment.mockResolvedValue(
    overrides.learnResult ?? { status: 'CREATED', itemId: 'mem-1' },
  );
  mockCreateAdapter.mockReturnValue({ getByType: vi.fn() });
  // Default success per real contract: { ok: true, observationId: string }
  mockRecordClassificationObservation.mockResolvedValue({ ok: true, observationId: 'obs-1' });
  // Real contract defaults for the KE-EVOL-001/002 sekundary KE operations
  mockDetectConflictingPattern.mockResolvedValue({ status: 'NO_CONFLICT' });
  mockEvolveClassificationConfidence.mockResolvedValue({
    status: 'UNCHANGED',
    itemId: 'mem-1',
    confidence: 'tentative',
  });
  mockDegradeKnowledgeOnConflict.mockResolvedValue({ status: 'UNCHANGED' });
  mockIsKnowledgeImplicatedByPendingConflict.mockResolvedValue({ implicated: false });
  mockIsConflictResolved.mockResolvedValue({ resolved: false });

  // $transaction executes the callback with a mock tx
  mockTransactionFn.mockImplementation(
    async (fn: (tx: Record<string, unknown>) => Promise<unknown>) => {
      const tx = {
        bankTransaction: {
          update: mockBankTransactionUpdate.mockResolvedValue({
            id: TX_ID,
            date: new Date('2026-01-15'),
            amount: -100,
            description: 'AMAZON MARKETPLACE',
            glAccountId: GL_ACCOUNT_ID,
            journalEntryId: 'je-1',
          }),
        },
        journalLine: { findMany: mockJournalLineFindMany },
        journalEntry: { update: mockJournalEntryUpdate },
        // S12 — the accounting phase seals its final-decision trace into the
        // audit hash chain, which needs the advisory lock, the chain-tail read
        // and the post-insert seal update.
        $executeRaw: vi.fn(async () => 0),
        $queryRaw: vi.fn(async () => []),
        auditLog: {
          create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
            id: 'audit-test-id',
            ...data,
            createdAt: new Date(),
          })),
          update: vi.fn(
            async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => ({
              id: where.id,
              ...data,
            }),
          ),
        },
      };
      return fn(tx);
    },
  );
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('PATCH /api/transactions/[id] — confirmedEntity KE wiring (BLOQUE3-105)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // T4: UNKNOWN + confirmedEntity → identity is NOT confirmed by PATCH
  it('T4: UNKNOWN + confirmedEntity → no identity resolution/confirmation, explicit skip', async () => {
    setupMocks({
      entityResolution: { status: 'UNKNOWN' },
      confirmResult: {
        id: 'entity-new',
        companyId: COMPANY_ID,
        canonicalName: 'Amazon',
        aliases: ['AMAZON MARKETPLACE'],
        status: 'active',
      },
    });

    const req = makeRequest({
      glAccountId: GL_ACCOUNT_ID,
      confirmedEntity: { canonicalName: 'Amazon', entityType: 'company' },
    });

    const res = await PATCH(req, { params: Promise.resolve({ id: TX_ID }) });
    expect(res.status).toBe(200);

    // The phase returns before resolving or confirming any identity.
    expect(mockResolveEntity).not.toHaveBeenCalled();
    expect(mockConfirmEntityIdentity).not.toHaveBeenCalled();

    // The refusal is explicit: exact stage + the correction it refused.
    expect(logger.info).toHaveBeenCalledWith(
      '[KE] Post-commit learning skipped — no server-validated treatment-learning authorization',
      expect.objectContaining({
        transactionId: TX_ID,
        companyId: COMPANY_ID,
        stage: 'treatment_learning_authorization',
        source: 'user_correction',
      }),
    );
  });

  // T5: UNKNOWN + confirmedEntity → no treatment, no evidence, no adapter
  it('T5: UNKNOWN + confirmedEntity → learnEntityTreatment/observation NOT called', async () => {
    setupMocks({
      entityResolution: { status: 'UNKNOWN' },
      confirmResult: {
        id: 'entity-new',
        companyId: COMPANY_ID,
        canonicalName: 'Amazon',
        aliases: ['AMAZON MARKETPLACE'],
        status: 'active',
      },
      learnResult: { status: 'CREATED', itemId: 'mem-1' },
    });

    const req = makeRequest({
      glAccountId: GL_ACCOUNT_ID,
      confirmedEntity: { canonicalName: 'Amazon', entityType: 'company' },
    });

    const res = await PATCH(req, { params: Promise.resolve({ id: TX_ID }) });
    expect(res.status).toBe(200);

    // No treatment and no observation evidence: the KE writes never start.
    expect(mockLearnEntityTreatment).not.toHaveBeenCalled();
    expect(mockRecordClassificationObservation).not.toHaveBeenCalled();
    // Not even a knowledge adapter is built for this request.
    expect(mockCreateAdapter).not.toHaveBeenCalled();
  });

  // T6: UNKNOWN without confirmedEntity → identity NOT persisted
  it('T6: UNKNOWN without confirmedEntity → confirmEntityIdentity NOT called', async () => {
    setupMocks({
      entityResolution: { status: 'UNKNOWN' },
    });

    const req = makeRequest({
      glAccountId: GL_ACCOUNT_ID,
      // no confirmedEntity
    });

    const res = await PATCH(req, { params: Promise.resolve({ id: TX_ID }) });
    expect(res.status).toBe(200);

    // confirmEntityIdentity was NOT called
    expect(mockConfirmEntityIdentity).not.toHaveBeenCalled();

    // learnEntityTreatment was NOT called (UNKNOWN without confirmation = skip)
    expect(mockLearnEntityTreatment).not.toHaveBeenCalled();

    // No valid identity → no observation evidence may be attached
    expect(mockRecordClassificationObservation).not.toHaveBeenCalled();
  });

  // T7: KNOWN + confirmedEntity → accounting only, no treatment update
  it('T7: KNOWN + confirmedEntity → GL applied, NO learnEntityTreatment/observation', async () => {
    setupMocks({
      entityResolution: { status: 'KNOWN', entityId: 'entity-existing' },
      learnResult: { status: 'UPDATED', itemId: 'mem-2' },
    });

    const req = makeRequest({
      glAccountId: GL_ACCOUNT_ID,
      confirmedEntity: { canonicalName: 'Amazon', entityType: 'company' },
    });

    const res = await PATCH(req, { params: Promise.resolve({ id: TX_ID }) });
    expect(res.status).toBe(200);

    // The authorized correction is applied: one GL write inside accounting.
    expect(mockBankTransactionUpdate).toHaveBeenCalledTimes(1);
    expect(mockBankTransactionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: TX_ID },
        data: expect.objectContaining({ glAccountId: GL_ACCOUNT_ID }),
      }),
    );

    // A KNOWN entity is not even resolved any more inside this boundary.
    expect(mockResolveEntity).not.toHaveBeenCalled();
    expect(mockLearnEntityTreatment).not.toHaveBeenCalled();
    expect(mockRecordClassificationObservation).not.toHaveBeenCalled();
  });

  // T9: an alias conflict can no longer corrupt the correction, because the
  // boundary never confirms identity (the armed rejection never runs).
  it('T9: armed alias-conflict rejection never runs → HTTP 200, accounting stands', async () => {
    setupMocks({
      entityResolution: { status: 'UNKNOWN' },
    });

    // confirmEntityIdentity would throw on alias conflict — never reached.
    mockConfirmEntityIdentity.mockRejectedValue(
      new Error('Alias conflict: "AMAZON MARKETPLACE" is already assigned to entity "Different Entity"'),
    );

    const req = makeRequest({
      glAccountId: GL_ACCOUNT_ID,
      confirmedEntity: { canonicalName: 'Amazon', entityType: 'company' },
    });

    const res = await PATCH(req, { params: Promise.resolve({ id: TX_ID }) });
    expect(res.status).toBe(200);

    // No identity work, therefore no conflict and no partial knowledge write.
    expect(mockConfirmEntityIdentity).not.toHaveBeenCalled();
    expect(mockLearnEntityTreatment).not.toHaveBeenCalled();

    const body = (await res.json()) as { transaction: { id: string } };
    expect(body.transaction.id).toBe(TX_ID);
  });

  // T1: accounting failure → no identity persistence attempt
  it('T1: accounting $transaction throws → HTTP 500, no KE learning attempted', async () => {
    setupMocks();
    mockTransactionFn.mockRejectedValue(new Error('Accounting failure'));

    const req = makeRequest({
      glAccountId: GL_ACCOUNT_ID,
      confirmedEntity: { canonicalName: 'Amazon', entityType: 'company' },
    });

    const res = await PATCH(req, { params: Promise.resolve({ id: TX_ID }) });
    expect(res.status).toBe(500);

    // No KE learning attempted when accounting fails
    expect(mockResolveEntity).not.toHaveBeenCalled();
    expect(mockConfirmEntityIdentity).not.toHaveBeenCalled();
    expect(mockLearnEntityTreatment).not.toHaveBeenCalled();

    // No observation evidence when accounting failed
    expect(mockRecordClassificationObservation).not.toHaveBeenCalled();
  });

  // T2: accounting success + identity success → accounting applied exactly
  // once, and nothing reusable is written for the entity.
  it('T2: accounting success → one accounting write, no identity/treatment write', async () => {
    setupMocks({
      entityResolution: { status: 'UNKNOWN' },
      confirmResult: {
        id: 'entity-new',
        companyId: COMPANY_ID,
        canonicalName: 'Amazon',
        aliases: ['AMAZON MARKETPLACE'],
        status: 'active',
      },
      learnResult: { status: 'CREATED', itemId: 'mem-1' },
    });

    const req = makeRequest({
      glAccountId: GL_ACCOUNT_ID,
      confirmedEntity: { canonicalName: 'Amazon', entityType: 'company' },
    });

    const res = await PATCH(req, { params: Promise.resolve({ id: TX_ID }) });
    expect(res.status).toBe(200);

    // Accounting committed exactly once: one GL write, one journal entry.
    expect(mockBankTransactionUpdate).toHaveBeenCalledTimes(1);
    expect(mockCreateFromBankTransaction).toHaveBeenCalledTimes(1);

    // Knowledge is untouched.
    expect(mockConfirmEntityIdentity).not.toHaveBeenCalled();
    expect(mockLearnEntityTreatment).not.toHaveBeenCalled();
    expect(mockRecordClassificationObservation).not.toHaveBeenCalled();
  });

  // T3: an identity-confirmation failure cannot participate in the accounting
  // transaction, because the boundary performs no identity confirmation.
  it('T3: armed identity-confirmation failure → HTTP 200, journal written once', async () => {
    setupMocks({
      entityResolution: { status: 'UNKNOWN' },
    });
    mockConfirmEntityIdentity.mockRejectedValue(new Error('Alias conflict'));

    const req = makeRequest({
      glAccountId: GL_ACCOUNT_ID,
      confirmedEntity: { canonicalName: 'Amazon', entityType: 'company' },
    });

    const res = await PATCH(req, { params: Promise.resolve({ id: TX_ID }) });
    // Accounting succeeded → HTTP 200
    expect(res.status).toBe(200);

    // No identity attempt, so no failure path exists inside the request.
    expect(mockConfirmEntityIdentity).not.toHaveBeenCalled();
    expect(mockLearnEntityTreatment).not.toHaveBeenCalled();

    // The books were written exactly once (nothing to void, one new entry).
    expect(mockJournalEntryUpdate).not.toHaveBeenCalled();
    expect(mockCreateFromBankTransaction).toHaveBeenCalledTimes(1);
  });

  // T4b: accounting success + resolveEntity ERROR → the resolution is never
  // consulted, so an ERROR cannot become evidence.
  it('T4b: armed resolveEntity ERROR → HTTP 200, resolution NOT consulted', async () => {
    setupMocks({
      entityResolution: { status: 'ERROR', reason: 'Ambiguous entity' },
    });

    const req = makeRequest({
      glAccountId: GL_ACCOUNT_ID,
      confirmedEntity: { canonicalName: 'Amazon', entityType: 'company' },
    });

    const res = await PATCH(req, { params: Promise.resolve({ id: TX_ID }) });
    expect(res.status).toBe(200);

    expect(mockResolveEntity).not.toHaveBeenCalled();
    expect(mockConfirmEntityIdentity).not.toHaveBeenCalled();
    expect(mockLearnEntityTreatment).not.toHaveBeenCalled();
    expect(mockRecordClassificationObservation).not.toHaveBeenCalled();
  });

  // T5b: a forced treatment-learning failure cannot surface, not even at
  // error severity: the learning call never happens.
  it('T5b: armed learnEntityTreatment ERROR → HTTP 200, no learn call, no error log', async () => {
    setupMocks({
      entityResolution: { status: 'KNOWN', entityId: 'entity-existing' },
      learnResult: { status: 'ERROR', reason: 'DB connection lost' },
    });

    const req = makeRequest({
      glAccountId: GL_ACCOUNT_ID,
    });

    const res = await PATCH(req, { params: Promise.resolve({ id: TX_ID }) });
    expect(res.status).toBe(200);

    expect(mockLearnEntityTreatment).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  // T10: an evidence-write failure cannot reach the response, because no
  // evidence write is attempted: the correction stands untouched.
  it('T10: armed recordClassificationObservation failure → HTTP 200, no warn, accounting result stands', async () => {
    setupMocks({
      entityResolution: { status: 'KNOWN', entityId: 'entity-existing' },
    });
    mockRecordClassificationObservation.mockResolvedValue({
      ok: false,
      error: 'Evidence write failed',
    });

    const req = makeRequest({
      glAccountId: GL_ACCOUNT_ID,
    });

    const res = await PATCH(req, { params: Promise.resolve({ id: TX_ID }) });
    expect(res.status).toBe(200);

    // Accounting correction result stands in the response
    const body = (await res.json()) as { transaction: { id: string } };
    expect(body.transaction.id).toBe(TX_ID);

    // No evidence write, therefore no observation-stage warning either.
    expect(mockRecordClassificationObservation).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
