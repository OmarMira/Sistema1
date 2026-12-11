// S10 1B.2A — extracted reclassification authority.
// Demonstrates that PATCH /api/transactions/[id] and any future consumer
// share ONE server authority: the route delegates to `reclassifyTransaction`
// (no second implementation of the domain sequence remains in the route),
// and the authority itself enforces tenant semantics without HTTP.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { PATCH } from '../../src/app/api/transactions/[id]/route';
import { reclassifyTransaction } from '../../src/lib/services/transaction-reclassification.service';
import {
  createTestUser,
  createTestCompany,
  createTestCompanyMember,
  createTestGlAccount,
  createTestBankAccount,
  createTestBankStatement,
  createTestBankTransaction,
  clearDatabase,
} from '../helpers/factories';
import { createSession } from '@/lib/sessions';
import type { Prisma } from '@prisma/client';
import { JournalEntryService } from '@/lib/services/journal-entry.service';
import { resolveEntity } from '@/memory/entity-resolution';

vi.mock('../../src/lib/services/transaction-reclassification.service', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/lib/services/transaction-reclassification.service')>();
  return {
    ...actual,
    reclassifyTransaction: vi.fn(actual.reclassifyTransaction),
  };
});

import * as authorityModule from '../../src/lib/services/transaction-reclassification.service';

const reclassifySpy = vi.mocked(authorityModule.reclassifyTransaction);

// S10 1B.2B.1: observe KE entry (resolveEntity) without changing behavior —
// passthrough keeps the certified learning semantics intact.
vi.mock('@/memory/entity-resolution', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/memory/entity-resolution')>();
  return { ...actual, resolveEntity: vi.fn(actual.resolveEntity) };
});

const resolveEntitySpy = vi.mocked(resolveEntity);

// §GAP8-2A: observe the learning writes (source propagation) without
// changing behavior — passthrough keeps the certified KE semantics intact.
vi.mock('@/memory/classification-knowledge', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/memory/classification-knowledge')>();
  return {
    ...actual,
    learnEntityTreatment: vi.fn(actual.learnEntityTreatment),
    recordClassificationObservation: vi.fn(actual.recordClassificationObservation),
    evolveClassificationConfidence: vi.fn(actual.evolveClassificationConfidence),
  };
});

import {
  learnEntityTreatment,
  recordClassificationObservation,
  evolveClassificationConfidence,
  getRuleExecutionEvidence,
  createAdapter,
  RULE_EVIDENCE_TYPE,
} from '@/memory/classification-knowledge';

const learnSpy = vi.mocked(learnEntityTreatment);
const observationSpy = vi.mocked(recordClassificationObservation);
const evolveSpy = vi.mocked(evolveClassificationConfidence);

async function setupCompanyWithTransaction(overrides?: {
  companyEmail?: string;
  companyName?: string;
  glCode?: string;
}) {
  const user = await createTestUser(overrides?.companyEmail ?? 'reclass-authority@example.com');
  const company = await createTestCompany(overrides?.companyName ?? 'Reclass Authority Co');
  await createTestCompanyMember(user.id, company.id);
  const token = await createSession(user.id);

  const glAccount = await createTestGlAccount({
    companyId: company.id,
    code: overrides?.glCode ?? '1000',
    name: 'Bank Account',
  });
  const counterpartyGl = await createTestGlAccount({
    companyId: company.id,
    code: '2000',
    name: 'Counterparty',
    normalBalance: 'credit',
  });
  const bankAccount = await createTestBankAccount(company.id, glAccount.id);
  const statement = await createTestBankStatement(company.id, bankAccount.id);
  const tx = await createTestBankTransaction(company.id, statement.id, {
    date: '2025-05-15',
    amount: 100.0,
    description: 'Authority extraction test',
  });

  return { user, company, token, glAccount, counterpartyGl, bankAccount, statement, tx };
}

describe('S10 1B.2A — route delegates to the single reclassification authority', () => {
  beforeEach(async () => {
    await clearDatabase();
    reclassifySpy.mockClear();
  });

  afterEach(async () => {
    await clearDatabase();
    reclassifySpy.mockClear();
  });

  it('PATCH /api/transactions/[id] invokes reclassifyTransaction exactly once with the domain inputs', async () => {
    const { company, token, counterpartyGl, tx } = await setupCompanyWithTransaction();

    const req = new NextRequest(
      `http://localhost/api/transactions/${tx.id}?companyId=${company.id}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ glAccountId: counterpartyGl.id }),
      },
    );

    const res = await PATCH(req, { params: Promise.resolve({ id: tx.id }) });
    expect(res.status).toBe(200);

    // The route must not re-implement the sequence: every request crosses
    // the authority exactly once with companyId/transactionId/glAccountId.
    expect(reclassifySpy).toHaveBeenCalledTimes(1);
    // BR-04 part 3 — the route never authorizes reusable entity knowledge:
    // `learnTreatment: false` is the declared intent it forwards
    // (src/app/api/transactions/[id]/route.ts:138).
    expect(reclassifySpy).toHaveBeenCalledWith({
      companyId: company.id,
      transactionId: tx.id,
      glAccountId: counterpartyGl.id,
      confirmedEntity: undefined,
      source: 'user_correction',
      learnTreatment: false,
    });

    const body = await res.json();
    expect(body.transaction.glAccountId).toBe(counterpartyGl.id);
    expect(body.transaction.journalEntryId).not.toBeNull();
  });

  it('PATCH forwards confirmedEntity to the authority unchanged', async () => {
    const { company, token, counterpartyGl, tx } = await setupCompanyWithTransaction({
      companyEmail: 'reclass-authority-ce@example.com',
      companyName: 'Reclass Authority CE Co',
      glCode: '1100',
    });

    const req = new NextRequest(
      `http://localhost/api/transactions/${tx.id}?companyId=${company.id}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          glAccountId: counterpartyGl.id,
          confirmedEntity: { canonicalName: 'ACME SRL', entityType: 'company' },
        }),
      },
    );

    const res = await PATCH(req, { params: Promise.resolve({ id: tx.id }) });
    expect(res.status).toBe(200);

    expect(reclassifySpy).toHaveBeenCalledTimes(1);
    expect(reclassifySpy).toHaveBeenCalledWith({
      companyId: company.id,
      transactionId: tx.id,
      glAccountId: counterpartyGl.id,
      confirmedEntity: { canonicalName: 'ACME SRL', entityType: 'company' },
      source: 'user_correction',
      learnTreatment: false,
    });
  });
});

describe('S10 1B.2A — authority enforces tenant semantics without HTTP', () => {
  beforeEach(async () => {
    await clearDatabase();
    reclassifySpy.mockClear();
  });

  afterEach(async () => {
    await clearDatabase();
    reclassifySpy.mockClear();
  });

  it('transaction of another company → TRANSACTION_NOT_FOUND (no mutation)', async () => {
    const a = await setupCompanyWithTransaction({
      companyEmail: 'tenant-a@example.com',
      companyName: 'Tenant A Co',
      glCode: '1200',
    });
    const bUser = await createTestUser('tenant-b@example.com');
    const bCompany = await createTestCompany('Tenant B Co');
    await createTestCompanyMember(bUser.id, bCompany.id);

    const outcome = await reclassifyTransaction({
      companyId: bCompany.id,
      transactionId: a.tx.id,
      glAccountId: a.counterpartyGl.id,
    });
    expect(outcome.status).toBe('TRANSACTION_NOT_FOUND');

    const unchanged = await db.bankTransaction.findUnique({
      where: { id: a.tx.id },
      select: { glAccountId: true, journalEntryId: true },
    });
    expect(unchanged?.glAccountId).toBeNull();
    expect(unchanged?.journalEntryId).toBeNull();
  });

  it('GL account of another company → GL_ACCOUNT_NOT_FOUND (no mutation)', async () => {
    const a = await setupCompanyWithTransaction({
      companyEmail: 'tenant-a-gl@example.com',
      companyName: 'Tenant A GL Co',
      glCode: '1300',
    });
    const bUser = await createTestUser('tenant-b-gl@example.com');
    const bCompany = await createTestCompany('Tenant B GL Co');
    await createTestCompanyMember(bUser.id, bCompany.id);
    const foreignGl = await createTestGlAccount({
      companyId: bCompany.id,
      code: '7000',
      name: 'Foreign GL',
    });

    const outcome = await reclassifyTransaction({
      companyId: a.company.id,
      transactionId: a.tx.id,
      glAccountId: foreignGl.id,
    });
    expect(outcome.status).toBe('GL_ACCOUNT_NOT_FOUND');

    const unchanged = await db.bankTransaction.findUnique({
      where: { id: a.tx.id },
      select: { glAccountId: true, journalEntryId: true },
    });
    expect(unchanged?.glAccountId).toBeNull();
    expect(unchanged?.journalEntryId).toBeNull();
  });

  it('same-scope call performs accounting + journal directly (reusable authority, no HTTP)', async () => {
    const { company, counterpartyGl, tx, glAccount } = await setupCompanyWithTransaction({
      companyEmail: 'authority-direct@example.com',
      companyName: 'Authority Direct Co',
      glCode: '1400',
    });

    const outcome = await reclassifyTransaction({
      companyId: company.id,
      transactionId: tx.id,
      glAccountId: counterpartyGl.id,
    });

    expect(outcome.status).toBe('OK');
    if (outcome.status !== 'OK') return;
    expect(outcome.transaction.glAccountId).toBe(counterpartyGl.id);
    expect(outcome.transaction.journalEntryId).not.toBeNull();

    const bankGl = await db.glAccount.findUnique({ where: { id: glAccount.id } });
    const counterparty = await db.glAccount.findUnique({ where: { id: counterpartyGl.id } });
    expect(Number(bankGl?.balance)).toBe(100);
    expect(Number(counterparty?.balance)).toBe(100);
  });
});

// ─── S10 1B.2B.1 — transactional authority extension ─────────────────────
// Two modes: autonomous (db.$transaction; KE runs before return — the
// certified 1B.2A behavior) and external-tx (accounting joins the caller's
// open transaction; KE is deferred to runPostCommitLearning, which latches
// so it executes exactly once and never rejects).

function buildFakeCallerTx(opts: {
  row: Record<string, unknown>;
  companyId: string;
  glAccountId: string;
}) {
  const bankTransactionFindFirst = vi.fn().mockResolvedValue(opts.row);
  const bankTransactionUpdate = vi.fn().mockResolvedValue({
    id: opts.row.id,
    date: opts.row.date,
    amount: 100,
    description: opts.row.description,
    glAccountId: opts.glAccountId,
    journalEntryId: null,
  });
  const glAccountFindFirst = vi.fn().mockResolvedValue({
    id: opts.glAccountId,
    companyId: opts.companyId,
    isActive: true,
  });
  const fiscalPeriodFindFirst = vi.fn().mockResolvedValue(null);

  const fake = {
    bankTransaction: { findFirst: bankTransactionFindFirst, update: bankTransactionUpdate },
    glAccount: { findFirst: glAccountFindFirst },
    fiscalPeriod: { findFirst: fiscalPeriodFindFirst },
    // §GAP8-2E — the accounting phase writes the FINAL_DECISION_SOURCE
    // trace through the caller's tx; the fake must expose auditLog.
    auditLog: {
      create: vi.fn().mockResolvedValue({ id: 'audit-fake' }),
      // audit.ts seals the inserted row (hash + previousHash) after the create.
      update: vi.fn().mockResolvedValue({ id: 'audit-fake' }),
    },
    // Same raw surface a real transaction client exposes: audit.ts takes a
    // transaction-scoped advisory lock then reads the chain tail. No tail = head.
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn().mockResolvedValue([]),
  } as unknown as Prisma.TransactionClient;

  return {
    fake,
    bankTransactionFindFirst,
    bankTransactionUpdate,
    glAccountFindFirst,
    fiscalPeriodFindFirst,
  };
}

describe('S10 1B.2B.1 — autonomous mode (no options.tx) preserves certified behavior', () => {
  beforeEach(async () => {
    await clearDatabase();
    reclassifySpy.mockClear();
    resolveEntitySpy.mockClear();
  });

  afterEach(async () => {
    await clearDatabase();
    reclassifySpy.mockClear();
    resolveEntitySpy.mockClear();
  });

  it('TEST A: commits books on the real client; the KE phase is denied, hook replays are no-ops', async () => {
    const { company, counterpartyGl, tx } = await setupCompanyWithTransaction({
      companyEmail: 'step1b2b1-autonomous@example.com',
      companyName: 'Step1B2B1 Autonomous Co',
      glCode: '1700',
    });

    const outcome = await reclassifyTransaction({
      companyId: company.id,
      transactionId: tx.id,
      glAccountId: counterpartyGl.id,
    });

    expect(outcome.status).toBe('OK');
    // BR-04 part 3 — the declared intent never authorizes learning:
    // `isTreatmentLearningAuthorized` returns false for every declaration
    // (src/lib/services/transaction-reclassification.service.ts:302-308), so
    // `executeKnowledgeEnginePhase` returns before resolving any identity
    // (:785-796). The books are committed; nothing reusable is taught.
    expect(resolveEntitySpy).not.toHaveBeenCalled();

    const realRow = await db.bankTransaction.findUnique({
      where: { id: tx.id },
      select: { glAccountId: true, journalEntryId: true },
    });
    expect(realRow?.glAccountId).toBe(counterpartyGl.id);
    expect(realRow?.journalEntryId).not.toBeNull();

    if (outcome.status !== 'OK') return;
    // once-guard: replaying the hook never re-runs the (denied) KE phase
    await outcome.runPostCommitLearning();
    expect(resolveEntitySpy).not.toHaveBeenCalled();
  });
});

describe('S10 1B.2B.1 — external-tx mode (options.tx joins caller transaction)', () => {
  beforeEach(async () => {
    await clearDatabase();
    reclassifySpy.mockClear();
    resolveEntitySpy.mockClear();
  });

  afterEach(async () => {
    await clearDatabase();
    reclassifySpy.mockClear();
    resolveEntitySpy.mockClear();
  });

  it('TEST B: accounting joins caller tx; real books untouched; KE not run yet', async () => {
    const { company, counterpartyGl, tx, bankAccount } = await setupCompanyWithTransaction({
      companyEmail: 'ext-tx-b@example.com',
      companyName: 'External Tx B Co',
      glCode: '1500',
    });
    const row = {
      ...tx,
      statement: { bankAccount: { id: bankAccount.id, glAccountId: null } },
    };
    const { fake, bankTransactionUpdate } = buildFakeCallerTx({
      row,
      companyId: company.id,
      glAccountId: counterpartyGl.id,
    });

    const outcome = await reclassifyTransaction(
      { companyId: company.id, transactionId: tx.id, glAccountId: counterpartyGl.id },
      { tx: fake },
    );

    expect(outcome.status).toBe('OK');
    // Accounting ran on the caller-provided tx — not on the real client
    expect(bankTransactionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: { glAccountId: counterpartyGl.id } }),
    );
    const realRow = await db.bankTransaction.findUnique({
      where: { id: tx.id },
      select: { glAccountId: true, journalEntryId: true },
    });
    expect(realRow?.glAccountId).toBeNull();
    expect(realRow?.journalEntryId).toBeNull();
    // KE must NOT run inside the still-open caller transaction
    expect(resolveEntitySpy).not.toHaveBeenCalled();
  });

  it('TEST C: KE deferred — awaiting runPostCommitLearning after commit still teaches nothing', async () => {
    const { company, counterpartyGl, tx, bankAccount } = await setupCompanyWithTransaction({
      companyEmail: 'ext-tx-c@example.com',
      companyName: 'External Tx C Co',
      glCode: '1510',
    });
    const row = {
      ...tx,
      statement: { bankAccount: { id: bankAccount.id, glAccountId: null } },
    };
    const { fake } = buildFakeCallerTx({
      row,
      companyId: company.id,
      glAccountId: counterpartyGl.id,
    });

    const outcome = await reclassifyTransaction(
      { companyId: company.id, transactionId: tx.id, glAccountId: counterpartyGl.id },
      { tx: fake },
    );
    if (outcome.status !== 'OK') throw new Error(`expected OK, got ${outcome.status}`);

    expect(resolveEntitySpy).not.toHaveBeenCalled();
    // BR-04 part 3 — the hook is consumed exactly once and the whole KE phase
    // stays skipped, because no server-validated authorization exists
    // (transaction-reclassification.service.ts:785-796).
    await outcome.runPostCommitLearning();
    expect(resolveEntitySpy).not.toHaveBeenCalled();
  });

  it('TEST D: once-guard — awaiting runPostCommitLearning twice never runs the KE phase', async () => {
    const { company, counterpartyGl, tx, bankAccount } = await setupCompanyWithTransaction({
      companyEmail: 'ext-tx-d@example.com',
      companyName: 'External Tx D Co',
      glCode: '1520',
    });
    const row = {
      ...tx,
      statement: { bankAccount: { id: bankAccount.id, glAccountId: null } },
    };
    const { fake } = buildFakeCallerTx({
      row,
      companyId: company.id,
      glAccountId: counterpartyGl.id,
    });

    const outcome = await reclassifyTransaction(
      { companyId: company.id, transactionId: tx.id, glAccountId: counterpartyGl.id },
      { tx: fake },
    );
    if (outcome.status !== 'OK') throw new Error(`expected OK, got ${outcome.status}`);

    await outcome.runPostCommitLearning();
    await outcome.runPostCommitLearning();
    expect(resolveEntitySpy).not.toHaveBeenCalled();
  });

  it('TEST E: reads, fiscal guard and journal creation all receive the caller tx', async () => {
    const { company, counterpartyGl, tx, glAccount, bankAccount } =
      await setupCompanyWithTransaction({
        companyEmail: 'ext-tx-e@example.com',
        companyName: 'External Tx E Co',
        glCode: '1530',
      });
    const row = {
      ...tx,
      statement: { bankAccount: { id: bankAccount.id, glAccountId: glAccount.id } },
    };
    const parts = buildFakeCallerTx({
      row,
      companyId: company.id,
      glAccountId: counterpartyGl.id,
    });
    const journalSpy = vi
      .spyOn(JournalEntryService, 'createFromBankTransaction')
      .mockResolvedValue('je-fake-entry');

    try {
      const outcome = await reclassifyTransaction(
        { companyId: company.id, transactionId: tx.id, glAccountId: counterpartyGl.id },
        { tx: parts.fake },
      );

      expect(outcome.status).toBe('OK');
      if (outcome.status !== 'OK') return;

      expect(outcome.transaction.journalEntryId).toBe('je-fake-entry');
      // Tenant read, fiscal guard, GL update — all on the caller's tx
      expect(parts.bankTransactionFindFirst).toHaveBeenCalledTimes(1);
      expect(parts.fiscalPeriodFindFirst).toHaveBeenCalledTimes(1);
      expect(parts.bankTransactionUpdate).toHaveBeenCalledTimes(1);
      expect(journalSpy).toHaveBeenCalledWith(
        parts.fake,
        expect.objectContaining({
          companyId: company.id,
          bankGlAccountId: glAccount.id,
          counterpartyGlAccountId: counterpartyGl.id,
        }),
      );

      const realRow = await db.bankTransaction.findUnique({
        where: { id: tx.id },
        select: { glAccountId: true, journalEntryId: true },
      });
      expect(realRow?.glAccountId).toBeNull();
      expect(realRow?.journalEntryId).toBeNull();
      // Still deferred: KE has no business inside the open transaction
      expect(resolveEntitySpy).not.toHaveBeenCalled();
    } finally {
      journalSpy.mockRestore();
    }
  });

  it('TEST F: the post-commit hook never rejects even when the KE dependency would throw', async () => {
    const { company, counterpartyGl, tx, bankAccount } = await setupCompanyWithTransaction({
      companyEmail: 'ext-tx-f@example.com',
      companyName: 'External Tx F Co',
      glCode: '1540',
    });
    const row = {
      ...tx,
      statement: { bankAccount: { id: bankAccount.id, glAccountId: null } },
    };
    const { fake } = buildFakeCallerTx({
      row,
      companyId: company.id,
      glAccountId: counterpartyGl.id,
    });

    resolveEntitySpy.mockRejectedValueOnce(new Error('KE phase exploded'));

    const outcome = await reclassifyTransaction(
      { companyId: company.id, transactionId: tx.id, glAccountId: counterpartyGl.id },
      { tx: fake },
    );
    if (outcome.status !== 'OK') throw new Error(`expected OK, got ${outcome.status}`);

    await expect(outcome.runPostCommitLearning()).resolves.toBeUndefined();
    // Latch already consumed — replay returns the same settled promise
    await expect(outcome.runPostCommitLearning()).resolves.toBeUndefined();
    // BR-04 part 3: the phase returns before touching identity resolution, so
    // the injected failure is never even reached (transaction-reclassification
    // .service.ts:785-796).
    expect(resolveEntitySpy).not.toHaveBeenCalled();
  });
});

// ─── §GAP8-2A — correction provenance in the KE circuit ───────────────────
// A correction's `source` is pure provenance: it never reaches
// learnEntityTreatment / recordClassificationObservation on this boundary,
// because BR-04 part 3 denies the whole post-commit learning phase. These
// cases pin the denial for BOTH provenance values, keep post-commit ordering,
// stay company-scoped, and prove that no repetition-driven confidence change
// becomes reachable (C11 policy untouched).

describe('§GAP8-2A — correction provenance never opens the KE circuit', () => {
  beforeEach(async () => {
    await clearDatabase();
    reclassifySpy.mockClear();
    resolveEntitySpy.mockClear();
    learnSpy.mockClear();
    observationSpy.mockClear();
    evolveSpy.mockClear();
  });

  afterEach(async () => {
    await clearDatabase();
    reclassifySpy.mockClear();
    resolveEntitySpy.mockClear();
    learnSpy.mockClear();
    observationSpy.mockClear();
    evolveSpy.mockClear();
  });

  // Seed an active identity whose canonicalName normalizes to the factory
  // transaction description ('Authority extraction test') so resolveEntity
  // returns KNOWN and the KE phase learns without any session-dependent
  // identity confirmation.
  async function seedKnownEntity(companyId: string) {
    return db.companyKnowledge.create({
      data: {
        companyId,
        type: 'COMPANY',
        canonicalName: 'Authority Extraction Test',
        aliases: [],
        metadata: {},
        source: 'company_knowledge',
        status: 'active',
      },
    });
  }

  it('T1: a normal correction writes no treatment and no observation by default', async () => {
    const { company, counterpartyGl, tx } = await setupCompanyWithTransaction({
      companyEmail: 'gap82a-default-source@example.com',
      companyName: 'Gap82A Default Source Co',
      glCode: '2100',
    });
    await seedKnownEntity(company.id);

    const outcome = await reclassifyTransaction({
      companyId: company.id,
      transactionId: tx.id,
      glAccountId: counterpartyGl.id,
    });
    expect(outcome.status).toBe('OK');

    // BR-04 part 3: `isTreatmentLearningAuthorized` denies by default and
    // rejects even a declared `true` (transaction-reclassification.service.ts:302
    // -308), so `executeKnowledgeEnginePhase` returns before any write (:785-796)
    // even though the entity above is already KNOWN.
    expect(learnSpy).not.toHaveBeenCalled();
    expect(observationSpy).not.toHaveBeenCalled();
    expect(evolveSpy).not.toHaveBeenCalled();
    const adapter = createAdapter(db, (fn) => db.$transaction(fn));
    expect(await adapter.getByType(company.id, 'classification')).toHaveLength(0);
  });

  it('T3+T4: source import_correction is declined exactly like user_correction', async () => {
    const { company, counterpartyGl, tx } = await setupCompanyWithTransaction({
      companyEmail: 'gap82a-import-source@example.com',
      companyName: 'Gap82A Import Source Co',
      glCode: '2200',
    });
    await seedKnownEntity(company.id);

    const outcome = await reclassifyTransaction({
      companyId: company.id,
      transactionId: tx.id,
      glAccountId: counterpartyGl.id,
      source: 'import_correction',
    });
    expect(outcome.status).toBe('OK');

    // Provenance is never authorization: the same denial holds for both values.
    expect(learnSpy).not.toHaveBeenCalled();
    expect(observationSpy).not.toHaveBeenCalled();
    // T6: nothing is written in ANY scope, so no tenant leak is possible.
    const adapter = createAdapter(db, (fn) => db.$transaction(fn));
    expect(await adapter.getByType(company.id, 'classification')).toHaveLength(0);
  });

  it('T5: import_correction learning stays denied after the deferred post-commit hook runs', async () => {
    const { company, counterpartyGl, tx, bankAccount } = await setupCompanyWithTransaction({
      companyEmail: 'gap82a-post-commit@example.com',
      companyName: 'Gap82A Post Commit Co',
      glCode: '2300',
    });
    await seedKnownEntity(company.id);
    const row = {
      ...tx,
      statement: { bankAccount: { id: bankAccount.id, glAccountId: null } },
    };
    const { fake } = buildFakeCallerTx({
      row,
      companyId: company.id,
      glAccountId: counterpartyGl.id,
    });

    const outcome = await reclassifyTransaction(
      {
        companyId: company.id,
        transactionId: tx.id,
        glAccountId: counterpartyGl.id,
        source: 'import_correction',
      },
      { tx: fake },
    );
    if (outcome.status !== 'OK') throw new Error(`expected OK, got ${outcome.status}`);

    // KE (and its import_correction writes) must not run inside the open tx
    expect(learnSpy).not.toHaveBeenCalled();
    expect(observationSpy).not.toHaveBeenCalled();

    await outcome.runPostCommitLearning();
    expect(learnSpy).not.toHaveBeenCalled();
    expect(observationSpy).not.toHaveBeenCalled();
    const adapter = createAdapter(db, (fn) => db.$transaction(fn));
    expect(await adapter.getByType(company.id, 'classification')).toHaveLength(0);
  });

  it('T7: repetition never changes confidence — no observation and no evolution is reachable', async () => {
    const { company, counterpartyGl, tx } = await setupCompanyWithTransaction({
      companyEmail: 'gap82a-no-repetition@example.com',
      companyName: 'Gap82A No Repetition Co',
      glCode: '2400',
    });
    await seedKnownEntity(company.id);
    const input = {
      companyId: company.id,
      transactionId: tx.id,
      glAccountId: counterpartyGl.id,
      source: 'import_correction' as const,
    };

    const first = await reclassifyTransaction(input);
    expect(first.status).toBe('OK');
    const second = await reclassifyTransaction(input);
    expect(second.status).toBe('OK');

    // Nothing accumulated on either run, yet confidence never evolved through
    // the repetition path (BR-04 part 3 denies the phase entirely): the ONLY
    // channel that may evolve confidence stays `human_confirmation`.
    expect(observationSpy).not.toHaveBeenCalled();
    expect(evolveSpy).not.toHaveBeenCalled();
    for (const call of evolveSpy.mock.calls) {
      expect(call[3]).toBe('certain');
      expect(call[4]).toBe('human_confirmation');
    }
    const adapter = createAdapter(db, (fn) => db.$transaction(fn));
    expect(await adapter.getByType(company.id, 'classification')).toHaveLength(0);
  });

  it('T2(server): PATCH forwards a typed source and rejects unknown values', async () => {
    const { company, token, counterpartyGl, tx } = await setupCompanyWithTransaction({
      companyEmail: 'gap82a-route-source@example.com',
      companyName: 'Gap82A Route Source Co',
      glCode: '2500',
    });

    // Valid propagation → authority receives the typed source unchanged
    const okReq = new NextRequest(
      `http://localhost/api/transactions/${tx.id}?companyId=${company.id}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          glAccountId: counterpartyGl.id,
          source: 'import_correction',
        }),
      },
    );
    const okRes = await PATCH(okReq, { params: Promise.resolve({ id: tx.id }) });
    expect(okRes.status).toBe(200);
    expect(reclassifySpy).toHaveBeenCalledTimes(1);
    expect(reclassifySpy).toHaveBeenCalledWith({
      companyId: company.id,
      transactionId: tx.id,
      glAccountId: counterpartyGl.id,
      confirmedEntity: undefined,
      source: 'import_correction',
      // BR-04 part 3 — provenance never authorizes learning either.
      learnTreatment: false,
    });

    // Unknown provenance → 400, authority never invoked
    reclassifySpy.mockClear();
    const badReq = new NextRequest(
      `http://localhost/api/transactions/${tx.id}?companyId=${company.id}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          glAccountId: counterpartyGl.id,
          source: 'banana',
        }),
      },
    );
    const badRes = await PATCH(badReq, { params: Promise.resolve({ id: tx.id }) });
    expect(badRes.status).toBe(400);
    expect(reclassifySpy).not.toHaveBeenCalled();
  });
});

// ─── §GAP8-2B — human override of a rule-attributed classification ───────
// Rule history stays as evidence; the human correction goes through the
// normal reclassify authority and wins. BR-04 part 3 denies the WHOLE
// post-commit phase — "learn, promote, observation, conflict detection and
// rule-override evidence" (transaction-reclassification.service.ts:783-796) —
// so the override reaches the books and writes no advisory evidence at all.
describe('§GAP8-2B — rule override stays advisory-free on this boundary', () => {
  beforeEach(async () => {
    await clearDatabase();
  });

  afterEach(async () => {
    await clearDatabase();
    learnSpy.mockClear();
    observationSpy.mockClear();
    evolveSpy.mockClear();
    reclassifySpy.mockClear();
    resolveEntitySpy.mockClear();
  });

  async function setupRuleAttributedTransaction(tag: string) {
    const { company, counterpartyGl, tx } = await setupCompanyWithTransaction({
      companyEmail: `gap82b-${tag}@example.com`,
      companyName: `Gap82B ${tag} Co`,
      glCode: '2500',
    });
    const priorGl = await db.glAccount.create({
      data: {
        companyId: company.id,
        code: '7300',
        name: `Rule Prior ${tag}`,
        accountType: 'expense',
        normalBalance: 'debit',
        isActive: true,
      },
    });
    const rule = await db.bankRule.create({
      data: {
        companyId: company.id,
        name: `${tag} rule`,
        conditionType: 'contains',
        conditionValue: 'AUTHORITY EXTRACTION',
        transactionDirection: 'any',
        glAccountId: priorGl.id,
        priority: 10,
        isActive: true,
      },
    });
    // The transaction carries the prior rule attribution (rule-classified).
    await db.bankTransaction.update({
      where: { id: tx.id },
      data: { glAccountId: priorGl.id, matchedRuleId: rule.id },
    });
    return { company, counterpartyGl, tx, priorGl, rule };
  }

  it('T5: a human override reaches the normal correction authority and writes no override evidence', async () => {
    const { company, counterpartyGl, tx } = await setupRuleAttributedTransaction('override');

    const outcome = await reclassifyTransaction({
      companyId: company.id,
      transactionId: tx.id,
      glAccountId: counterpartyGl.id,
    });
    expect(outcome.status).toBe('OK');

    // Normal correction authority applied: accounting posted the human target.
    const updated = await db.bankTransaction.findUnique({ where: { id: tx.id } });
    expect(updated?.glAccountId).toBe(counterpartyGl.id);
    expect(updated?.journalEntryId).toBeTruthy();

    // BR-04 part 3: the post-commit phase returns before the override evidence
    // block, so no RULE_OVERRIDDEN item exists — not even advisory.
    const a = createAdapter(db, (fn) => db.$transaction(fn));
    const evidence = await getRuleExecutionEvidence(a, company.id, { kind: 'RULE_OVERRIDDEN' });
    expect(evidence).toHaveLength(0);

    // Nothing was written: no evidence item exists in this tenant, so no
    // confidence evolution could follow from one.
    const scoped = await db.memoryItem.findMany({
      where: { type: RULE_EVIDENCE_TYPE, companyId: company.id },
    });
    expect(scoped).toHaveLength(0);
  });

  it('T6: the prior rule execution audit survives and no evidence row is added', async () => {
    const { company, counterpartyGl, tx, rule } = await setupRuleAttributedTransaction('audit');

    // Prior rule execution history for this exact decision.
    await db.ruleExecutionAudit.create({
      data: {
        engineVersion: 'test-engine-v1',
        transactionId: tx.id,
        companyId: company.id,
        result: 'MATCHED',
        winnerRuleId: rule.id,
        candidateCount: 1,
        candidateList: '[]',
        trace: '{}',
      },
    });

    const outcome = await reclassifyTransaction({
      companyId: company.id,
      transactionId: tx.id,
      glAccountId: counterpartyGl.id,
    });
    expect(outcome.status).toBe('OK');

    // RULE_OVERRIDE_DOES_NOT_ERASE_PRIOR_AUDIT — the audit row still stands.
    expect(
      await db.ruleExecutionAudit.count({ where: { companyId: company.id, winnerRuleId: rule.id } }),
    ).toBe(1);

    // Both records would coexist if evidence existed; because the KE phase is
    // skipped, the prior audit is simply the ONLY record — nothing erased, and
    // nothing new written either.
    const a = createAdapter(db, (fn) => db.$transaction(fn));
    const evidence = await getRuleExecutionEvidence(a, company.id, { ruleId: rule.id });
    expect(evidence).toHaveLength(0);
  });

  it('T7b: evidence never leaks across tenants on override', async () => {
    const { company, counterpartyGl, tx } = await setupRuleAttributedTransaction('tenant');
    const otherCompany = await createTestCompany('Gap82B Other Co');

    const outcome = await reclassifyTransaction({
      companyId: company.id,
      transactionId: tx.id,
      glAccountId: counterpartyGl.id,
    });
    expect(outcome.status).toBe('OK');

    const a = createAdapter(db, (fn) => db.$transaction(fn));
    const seenByOther = await getRuleExecutionEvidence(a, otherCompany.id, {
      kind: 'RULE_OVERRIDDEN',
    });
    expect(seenByOther).toHaveLength(0);

    const scoped = await db.memoryItem.findMany({
      where: { type: RULE_EVIDENCE_TYPE, companyId: otherCompany.id },
    });
    expect(scoped).toHaveLength(0);
  });
});
