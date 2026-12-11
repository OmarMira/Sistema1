// BR-04 / risk item 3 — LIMITED INTEGRITY INTERVENTION (treatment protection).
//
// Owner's order: stop SILENT overwrites of a HUMAN-CONFIRMED accounting
// treatment by ordinary import / AI / reclassification paths. No confirm-meaning
// endpoint, no schema/migration, no behavior-key change, no new authz policy —
// those are deferred interventions.
//
// WHAT "HUMAN-CONFIRMED" MEANS HERE (conservative, no invented history)
// ---------------------------------------------------------------
//   An ACTIVE MemoryItem of type 'classification' whose content.source is
//   'user_correction'. No actor is persisted per item today, so the stored
//   provenance IS the historical signal.
//   A WRITE is human-authorized only when BOTH hold:
//     1. its declared provenance is 'user_correction', and
//     2. it executes inside an authenticated server request context for the
//        same company (context-storage AsyncLocalStorage, written by the HTTP
//        boundary — never by a request body).
//   No request context at all ⇒ not human-authorized (default deny).
//
// SCOPE OF THIS FILE (what it proves) — BR-04 part 3 RE-EXERCISED AT THE
// WRITE LAYER. The G1 refusal used to be reached through PATCH
// /api/transactions/[id]. Since part 3 that boundary passes
// `learnTreatment: false`, and the service returns from
// executeKnowledgeEnginePhase BEFORE the learning block
// (src/lib/services/transaction-reclassification.service.ts:528-540), so the
// refusal is no longer reachable through the HTTP hop. G1's semantics do not
// depend on that hop, so the guarantees below are preserved (never deleted,
// skipped or weakened) and re-exercised on the REAL writers against the
// disposable database: `reclassifyTransaction` for the accounting/consumer
// path and `learnEntityTreatment` for the reusable-knowledge write — no mocks,
// no network:
//   A. an import correction cannot overwrite a human-confirmed treatment
//      (accounting applies, treatment bytes byte-identical, refusal explicit)
//   B. a 'user_correction' claim without a human session carries no authority
//   C. an identical repetition is still UNCHANGED and writes nothing
//   D. a different value from a non-human path never rewrites a human treatment
//   E. the consumer degrades gracefully: accounting stands, no crash, the skip
//      is logged with its exact stage and the refusal carries its exact reason
//      (no silent pass)
//   F. the protection itself writes no journal / rule / movement / memory row
////
// WRITERS OUTSIDE THIS GUARD (enumerated, deferred — never presented as
// protected by this suite): entity merge (applyEntityMergeKnowledge rewrites
// entityId in place), backup restore (src/lib/backup.ts:1571 createMany), the
// UNCHANGED confidence promotion, and the service default provenance of
// callers that omit `source` (AI proposal approval).
//
// WRITE COVERAGE NOTE: the sensors below observe top-level `db` writes only.
// Writes issued inside `db.$transaction` use a different client object, so the
// definitive proof is the row-set snapshot, not the spies (same convention as
// br03-inactive-creation.pg.test.ts and br04-identity-meaning.pg.test.ts).
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { logger } from '@/lib/logger';
import { requestContext } from '@/lib/context-storage';
import { createAdapter, learnEntityTreatment } from '@/memory/classification-knowledge';
import { reclassifyTransaction } from '@/lib/services/transaction-reclassification.service';
import {
  createTestBankAccount,
  createTestBankStatement,
  createTestBankTransaction,
  createTestCompany,
  createTestCompanyMember,
  createTestGlAccount,
  createTestUser,
} from '../helpers/factories';

/**
 * The exact refusal reason required by the order. Kept as a literal (not an
 * import) so the pre-change RED run reports a behavioural failure instead of an
 * import error.
 */
const PROTECTED = 'Human-confirmed treatment requires a new human decision';

const IDENTITY_DESCRIPTION = 'PAYMENT TO CAFE LUNA';

// ─── write sensors (top-level db writes only, see coverage note) ──────
const GUARDED_MODELS = [
  'bankRule',
  'bankTransaction',
  'journalEntry',
  'journalLine',
  'ruleApplyRecord',
  'glAccount',
  'entityContext',
  'memoryItem',
  'memoryVersion',
  'confidenceLog',
  'traceabilityLog',
  'companyKnowledge',
] as const;
const GUARDED_WRITE_METHODS = [
  'create',
  'createMany',
  'createManyAndReturn',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
] as const;

const writeCalls: string[] = [];
let networkCalls = 0;

function installWriteSensors() {
  for (const model of GUARDED_MODELS) {
    const delegate = (db as unknown as Record<string, Record<string, unknown>>)[model];
    for (const method of GUARDED_WRITE_METHODS) {
      const original = delegate?.[method];
      if (typeof original !== 'function') continue;
      const bound = (original as (...args: unknown[]) => Promise<unknown>).bind(delegate);
      vi.spyOn(delegate as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>, method)
        .mockImplementation(async (...args: unknown[]) => {
          writeCalls.push(`${model}.${method}`);
          return bound(...args);
        });
    }
  }
}

beforeEach(() => {
  writeCalls.length = 0;
  networkCalls = 0;
  installWriteSensors();
  // The protection is deterministic: no provider/AI call is allowed anywhere.
  vi.stubGlobal('fetch', () => {
    networkCalls += 1;
    throw new Error('network access is not allowed in the BR-04 protection suite');
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  writeCalls.length = 0;
  networkCalls = 0;
});

// ─── scaffold ────────────────────────────────────────────────────────
const scaffold = async (tag: string) => {
  const user = await createTestUser(`br04-protect-${tag}@example.test`);
  const company = await createTestCompany(`BR04 PROTECT ${tag}`);
  await createTestCompanyMember(user.id, company.id);
  const bankGl = await createTestGlAccount({ companyId: company.id, code: '9800', name: 'Cash' });
  const glA = await createTestGlAccount({
    companyId: company.id,
    code: '9801',
    name: 'Office Expense',
    accountType: 'expense',
  });
  const glB = await createTestGlAccount({
    companyId: company.id,
    code: '9802',
    name: 'Travel Expense',
    accountType: 'expense',
  });
  const bank = await createTestBankAccount(company.id, bankGl.id, 'BR04 Protect Bank');
  const statement = await createTestBankStatement(company.id, bank.id);
  const movement = (description = IDENTITY_DESCRIPTION, amount = -45.5, date = '2026-03-01') =>
    createTestBankTransaction(company.id, statement.id, { date, amount, description });
  return { user, company, bankGl, glA, glB, bank, statement, movement };
};

/** Confirmed identity row so the KE phase resolves the movement to an entity. */
const seedIdentity = (companyId: string, canonicalName = 'CAFE LUNA') =>
  db.companyKnowledge.create({
    data: {
      companyId,
      type: 'COMPANY',
      canonicalName,
      aliases: [IDENTITY_DESCRIPTION],
      source: 'company_knowledge',
      status: 'active',
      version: 1,
    },
  });

/** One existing HUMAN-declared treatment row (the historical signal). */
const seedHumanTreatment = (
  companyId: string,
  entityId: string,
  glAccountId: string,
  direction: 'debit' | 'credit' | 'any' = 'any',
  confidence: 'certain' | 'tentative' | 'uncertain' = 'tentative',
) =>
  db.memoryItem.create({
    data: {
      companyId,
      type: 'classification',
      status: 'active',
      confidence,
      sourceAuthor: 'user',
      sourceName: 'correction',
      sourceObservedAt: new Date(),
      content: JSON.stringify({
        pattern: '',
        glAccountId,
        direction,
        source: 'user_correction',
        entityId,
      }),
    },
  });

const adapter = () => createAdapter(db, (fn) => db.$transaction(fn));

/** Every classification row of the company, byte-for-byte. */
const treatmentBytes = async (companyId: string) =>
  JSON.stringify(
    await db.memoryItem.findMany({
      where: { companyId, type: 'classification' },
      orderBy: { id: 'asc' },
    }),
  );

const treatmentOf = async (companyId: string, entityId: string) => {
  const rows = await db.memoryItem.findMany({ where: { companyId, type: 'classification' }, orderBy: { id: 'asc' } });
  return rows.filter((row) => {
    try {
      return (JSON.parse(row.content) as { entityId?: string }).entityId === entityId;
    } catch {
      return false;
    }
  });
};

const counts = async (companyId: string) => ({
  journalEntry: await db.journalEntry.count({ where: { companyId } }),
  journalLine: await db.journalLine.count({ where: { entry: { companyId } } }),
  bankRule: await db.bankRule.count({ where: { companyId } }),
  ruleApplyRecord: await db.ruleApplyRecord.count({ where: { companyId } }),
  glAccount: await db.glAccount.count({ where: { companyId } }),
  entityContext: await db.entityContext.count({ where: { companyId } }),
  memoryItem: await db.memoryItem.count({ where: { companyId } }),
  memoryVersion: await db.memoryVersion.count({ where: { item: { companyId } } }),
  confidenceLog: await db.confidenceLog.count({ where: { item: { companyId } } }),
  companyKnowledge: await db.companyKnowledge.count({ where: { companyId } }),
  bankTransaction: await db.bankTransaction.count({
    where: { statement: { bankAccount: { companyId } } },
  }),
});

/** Collect `logger.warn` calls without echoing them to the test output. */
const captureWarnings = () => {
  const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  vi.spyOn(logger, 'warn').mockImplementation((message: string, meta?: Record<string, unknown>) => {
    warnings.push({ message, meta });
  });
  return warnings;
};

/** Collect `logger.info` calls without echoing them to the test output. */
const captureInfos = () => {
  const infos: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  vi.spyOn(logger, 'info').mockImplementation((message: string, meta?: Record<string, unknown>) => {
    infos.push({ message, meta });
  });
  return infos;
};

// ─── A ────────────────────────────────────────────────────────────────
it('(a) an import correction cannot overwrite a human-confirmed treatment', async () => {
  const ctx = await scaffold('a');
  const identity = await seedIdentity(ctx.company.id);
  const humanTx = await ctx.movement();
  const importTx = await ctx.movement();

  // 1. The human decision, written through the REAL domain writer inside an
  //    authenticated human session — the only authority G1 accepts. No HTTP
  //    hop: that boundary no longer reaches this write (BR-04 part 3).
  const human = await requestContext.run(
    { userId: ctx.user.id, companyId: ctx.company.id },
    () => learnEntityTreatment(adapter(), ctx.company.id, identity.id, ctx.glA.id, 'any', 'user_correction', humanTx.id),
  );
  expect(human.status).toBe('CREATED');
  const [humanRow] = await treatmentOf(ctx.company.id, identity.id);
  expect(humanRow).toBeDefined();
  expect(JSON.parse(humanRow.content)).toEqual({
    pattern: '',
    glAccountId: ctx.glA.id,
    direction: 'any',
    source: 'user_correction',
    transactionId: humanTx.id,
    entityId: identity.id,
  });
  // Promotion to 'certain' lives INSIDE the skipped KE phase, so it no longer
  // happens for a per-transaction correction: the human write stays tentative.
  expect(humanRow.confidence).toBe('tentative');
  expect(await db.confidenceLog.count({ where: { itemId: humanRow.id } })).toBe(0);

  const beforeBytes = await treatmentBytes(ctx.company.id);
  const beforeConfidenceLogs = await db.confidenceLog.count({ where: { itemId: humanRow.id } });
  const beforeVersions = await db.memoryVersion.count({ where: { itemId: humanRow.id } });
  const beforeCounts = await counts(ctx.company.id);

  // 2. An ordinary import correction, through the REAL accounting writer.
  const imported = await reclassifyTransaction({
    companyId: ctx.company.id,
    transactionId: importTx.id,
    glAccountId: ctx.glB.id,
    source: 'import_correction',
  });
  expect(imported.status).toBe('OK');

  // 3. The books follow the correction; the human knowledge does not move.
  expect((await db.bankTransaction.findUnique({ where: { id: importTx.id } }))?.glAccountId).toBe(ctx.glB.id);
  const traces = await db.auditLog.findMany({
    where: { companyId: ctx.company.id, action: 'FINAL_DECISION_SOURCE', entityId: importTx.id },
  });
  expect(traces).toHaveLength(1);
  expect(JSON.parse(traces[0].details ?? '{}')).toMatchObject({ source: 'IMPORT_CORRECTION' });
  expect(await treatmentBytes(ctx.company.id)).toBe(beforeBytes);
  expect((await counts(ctx.company.id)).memoryItem).toBe(beforeCounts.memoryItem);

  // 4. The reusable-knowledge write of that same import path is REFUSED with
  //    the exact reason — nothing rewritten, nothing promoted.
  const refused = await requestContext.run(
    { userId: ctx.user.id, companyId: ctx.company.id },
    () => learnEntityTreatment(adapter(), ctx.company.id, identity.id, ctx.glB.id, 'any', 'import_correction', importTx.id),
  );
  expect(refused).toEqual({ status: 'ERROR', reason: PROTECTED });

  expect(await treatmentBytes(ctx.company.id)).toBe(beforeBytes);
  expect(await db.confidenceLog.count({ where: { itemId: humanRow.id } })).toBe(beforeConfidenceLogs);
  expect(await db.memoryVersion.count({ where: { itemId: humanRow.id } })).toBe(beforeVersions);
  expect(await treatmentOf(ctx.company.id, identity.id)).toHaveLength(1);
  expect((await treatmentOf(ctx.company.id, identity.id))[0].confidence).toBe('tentative');
  expect(networkCalls).toBe(0);
});

// ─── A (confidence raise) ─────────────────────────────────────────────
it('(a2) a tentative human-declared treatment is neither rewritten nor promoted by an import correction', async () => {
  const ctx = await scaffold('a2');
  const identity = await seedIdentity(ctx.company.id);
  const row = await seedHumanTreatment(ctx.company.id, identity.id, ctx.glA.id, 'any', 'tentative');
  const importTx = await ctx.movement();

  const beforeBytes = await treatmentBytes(ctx.company.id);

  // The accounting writer applies the import correction…
  const imported = await reclassifyTransaction({
    companyId: ctx.company.id,
    transactionId: importTx.id,
    glAccountId: ctx.glB.id,
    source: 'import_correction',
  });
  expect(imported.status).toBe('OK');
  expect((await db.bankTransaction.findUnique({ where: { id: importTx.id } }))?.glAccountId).toBe(ctx.glB.id);
  expect(await treatmentBytes(ctx.company.id)).toBe(beforeBytes);

  // …and its reusable-knowledge write is refused at the domain writer.
  const refused = await requestContext.run(
    { userId: ctx.user.id, companyId: ctx.company.id },
    () => learnEntityTreatment(adapter(), ctx.company.id, identity.id, ctx.glB.id, 'any', 'import_correction', importTx.id),
  );
  expect(refused).toEqual({ status: 'ERROR', reason: PROTECTED });

  // Byte-identical content AND confidence: no write, no promotion.
  expect(await treatmentBytes(ctx.company.id)).toBe(beforeBytes);
  const [after] = await treatmentOf(ctx.company.id, identity.id);
  expect(after.id).toBe(row.id);
  expect(after.confidence).toBe('tentative');
  expect(JSON.parse(after.content).glAccountId).toBe(ctx.glA.id);
  expect(await db.confidenceLog.count({ where: { itemId: row.id } })).toBe(0);
  expect(await db.memoryVersion.count({ where: { itemId: row.id } })).toBe(0);
  expect(networkCalls).toBe(0);
});

// ─── B ────────────────────────────────────────────────────────────────
it('(b) a user_correction claim without a human session carries no authority', async () => {
  const ctx = await scaffold('b');
  const identity = await seedIdentity(ctx.company.id);
  const row = await seedHumanTreatment(ctx.company.id, identity.id, ctx.glA.id, 'any', 'tentative');
  const beforeBytes = await treatmentBytes(ctx.company.id);
  const before = await counts(ctx.company.id);
  writeCalls.length = 0;

  // An AI/import proposal that declares 'user_correction' but runs without a
  // human session (the HTTP boundary's anonymous sentinel).
  const anonymous = await requestContext.run(
    { userId: 'anonymous', companyId: ctx.company.id },
    () => learnEntityTreatment(adapter(), ctx.company.id, identity.id, ctx.glB.id, 'any', 'user_correction', 'ai-tx'),
  );
  expect(anonymous).toEqual({ status: 'ERROR', reason: PROTECTED });

  // Default deny: no request context at all is not human authority either.
  const outside = await learnEntityTreatment(
    adapter(),
    ctx.company.id,
    identity.id,
    ctx.glB.id,
    'any',
    'user_correction',
    'ai-tx',
  );
  expect(outside).toEqual({ status: 'ERROR', reason: PROTECTED });

  expect(await treatmentBytes(ctx.company.id)).toBe(beforeBytes);
  expect(await db.memoryVersion.count({ where: { itemId: row.id } })).toBe(0);
  expect(await db.confidenceLog.count({ where: { itemId: row.id } })).toBe(0);
  expect(await counts(ctx.company.id)).toEqual(before);
  expect(writeCalls).toEqual([]);
  expect(networkCalls).toBe(0);
});

// ─── C ────────────────────────────────────────────────────────────────
it('(c) an identical repetition is still UNCHANGED and writes nothing', async () => {
  const ctx = await scaffold('c');
  const identity = await seedIdentity(ctx.company.id);
  const humanTx = await ctx.movement();
  const sameTx = await ctx.movement();

  // The human decision at the real domain writer (human session = authority).
  const human = await requestContext.run(
    { userId: ctx.user.id, companyId: ctx.company.id },
    () => learnEntityTreatment(adapter(), ctx.company.id, identity.id, ctx.glA.id, 'any', 'user_correction', humanTx.id),
  );
  expect(human.status).toBe('CREATED');
  const [row] = await treatmentOf(ctx.company.id, identity.id);
  expect(row).toBeDefined();

  const beforeBytes = await treatmentBytes(ctx.company.id);
  const beforeVersions = await db.memoryVersion.count({ where: { itemId: row.id } });
  const beforeConfidenceLogs = await db.confidenceLog.count({ where: { itemId: row.id } });
  const warnings = captureWarnings();

  // Same treatment with non-human provenance: UNCHANGED (idempotence), which is
  // decided BEFORE the G1 guard — an identical repetition is not a rewrite and
  // must not be reported as a refusal.
  const repeated = await requestContext.run(
    { userId: ctx.user.id, companyId: ctx.company.id },
    () => learnEntityTreatment(adapter(), ctx.company.id, identity.id, ctx.glA.id, 'any', 'import_correction', sameTx.id),
  );
  expect(repeated.status).toBe('UNCHANGED');
  expect(await treatmentBytes(ctx.company.id)).toBe(beforeBytes);
  expect(await db.memoryVersion.count({ where: { itemId: row.id } })).toBe(beforeVersions);
  expect(await db.confidenceLog.count({ where: { itemId: row.id } })).toBe(beforeConfidenceLogs);
  expect(warnings.find((warning) => warning.meta?.error === PROTECTED)).toBeUndefined();

  // The accounting writer leaves the treatment untouched as well.
  const accounting = await reclassifyTransaction({
    companyId: ctx.company.id,
    transactionId: sameTx.id,
    glAccountId: ctx.glA.id,
    source: 'import_correction',
  });
  expect(accounting.status).toBe('OK');
  expect((await db.bankTransaction.findUnique({ where: { id: sameTx.id } }))?.glAccountId).toBe(ctx.glA.id);
  expect(await treatmentBytes(ctx.company.id)).toBe(beforeBytes);

  // And the domain agrees, on a human session too.
  const unchanged = await requestContext.run(
    { userId: ctx.user.id, companyId: ctx.company.id },
    () => learnEntityTreatment(adapter(), ctx.company.id, identity.id, ctx.glA.id, 'any', 'user_correction', 'tx-repeat'),
  );
  expect(unchanged.status).toBe('UNCHANGED');
  expect(await treatmentBytes(ctx.company.id)).toBe(beforeBytes);
});

// ─── D ────────────────────────────────────────────────────────────────
it('(d) a different value from a non-human path never rewrites a human treatment', async () => {
  const ctx = await scaffold('d');
  const identity = await seedIdentity(ctx.company.id);
  const row = await seedHumanTreatment(ctx.company.id, identity.id, ctx.glB.id, 'credit', 'tentative');
  const beforeBytes = await treatmentBytes(ctx.company.id);

  // A real human session is NOT enough: the declared provenance must be human
  // too, and here it is the import path. The direction differs (credit → debit).
  const refused = await requestContext.run(
    { userId: ctx.user.id, companyId: ctx.company.id },
    () => learnEntityTreatment(adapter(), ctx.company.id, identity.id, ctx.glB.id, 'debit', 'import_correction', 'tx-d'),
  );
  expect(refused).toEqual({ status: 'ERROR', reason: PROTECTED });
  expect(await treatmentBytes(ctx.company.id)).toBe(beforeBytes);

  // PRESERVE — the human correction path keeps its existing capability: the
  // newest human decision wins. Blocking that as well requires the deferred
  // confirm-meaning endpoint (no replacement exists today).
  const human = await requestContext.run(
    { userId: ctx.user.id, companyId: ctx.company.id },
    () => learnEntityTreatment(adapter(), ctx.company.id, identity.id, ctx.glB.id, 'debit', 'user_correction', 'tx-d-human'),
  );
  expect(human.status).toBe('UPDATED');
  const [after] = await treatmentOf(ctx.company.id, identity.id);
  expect(after.id).toBe(row.id);
  expect(JSON.parse(after.content)).toMatchObject({ glAccountId: ctx.glB.id, direction: 'debit', source: 'user_correction' });
  expect(after.confidence).toBe('tentative');
});

// ─── E ────────────────────────────────────────────────────────────────
it('(e) the consumer degrades gracefully: accounting stands, the skip is explicit, nothing crashes', async () => {
  const ctx = await scaffold('e');
  const identity = await seedIdentity(ctx.company.id);
  const row = await seedHumanTreatment(ctx.company.id, identity.id, ctx.glA.id, 'any', 'tentative');
  const recurring = await ctx.movement();
  const beforeBytes = await treatmentBytes(ctx.company.id);
  const beforeCounts = await counts(ctx.company.id);
  const infos = captureInfos();

  // The consumer (real service writer) applies the correction and stops the
  // knowledge phase instead of crashing or passing silently.
  const response = await reclassifyTransaction({
    companyId: ctx.company.id,
    transactionId: recurring.id,
    glAccountId: ctx.glB.id,
    source: 'import_correction',
  });
  expect(response.status).toBe('OK');
  const movement = await db.bankTransaction.findUnique({ where: { id: recurring.id } });
  expect(movement?.glAccountId).toBe(ctx.glB.id);
  const entries = await db.journalEntry.findMany({ where: { companyId: ctx.company.id }, include: { lines: true } });
  expect(entries).toHaveLength(1);
  expect(entries[0].status).toBe('posted');
  expect(entries[0].lines.some((line) => line.glAccountId === ctx.glB.id)).toBe(true);

  // No silent pass: the stopped phase reports its own stage.
  const skip = infos.find((info) => info.meta?.stage === 'treatment_learning_authorization');
  expect(skip).toBeDefined();

  // The treatment is not rewritten and NOT promoted; no observation is written
  // (observation belongs to the skipped phase).
  expect(await treatmentBytes(ctx.company.id)).toBe(beforeBytes);
  const treatments = await treatmentOf(ctx.company.id, identity.id);
  expect(treatments.map((item) => item.id)).toEqual([row.id]);
  expect(treatments[0].confidence).toBe('tentative');
  expect(await db.confidenceLog.count({ where: { itemId: row.id } })).toBe(0);
  expect(
    await db.memoryItem.count({ where: { companyId: ctx.company.id, type: 'classification_observation' } }),
  ).toBe(0);
  expect((await counts(ctx.company.id)).memoryItem).toBe(beforeCounts.memoryItem);

  // The refusal itself is explicit, with its exact reason, and writes nothing.
  const refused = await requestContext.run(
    { userId: ctx.user.id, companyId: ctx.company.id },
    () => learnEntityTreatment(adapter(), ctx.company.id, identity.id, ctx.glB.id, 'any', 'import_correction', recurring.id),
  );
  expect(refused).toEqual({ status: 'ERROR', reason: PROTECTED });
  expect(await treatmentBytes(ctx.company.id)).toBe(beforeBytes);
});

// ─── F ────────────────────────────────────────────────────────────────
it('(f) the protection itself writes no journal, rule, movement or memory row', async () => {
  const ctx = await scaffold('f');
  const identity = await seedIdentity(ctx.company.id);
  const row = await seedHumanTreatment(ctx.company.id, identity.id, ctx.glA.id, 'any', 'tentative');
  const beforeBytes = await treatmentBytes(ctx.company.id);
  const before = await counts(ctx.company.id);
  const movementsBefore = await db.bankTransaction.findMany({
    where: { statement: { bankAccount: { companyId: ctx.company.id } } },
    orderBy: { id: 'asc' },
  });
  writeCalls.length = 0;

  for (const [source, userId] of [
    ['import_correction', ctx.user.id],
    ['user_correction', 'anonymous'],
  ] as const) {
    const refused = await requestContext.run(
      { userId, companyId: ctx.company.id },
      () => learnEntityTreatment(adapter(), ctx.company.id, identity.id, ctx.glB.id, 'any', source, 'tx-f'),
    );
    expect(refused).toEqual({ status: 'ERROR', reason: PROTECTED });
  }

  expect(await counts(ctx.company.id)).toEqual(before);
  expect(await treatmentBytes(ctx.company.id)).toBe(beforeBytes);
  expect(await db.memoryVersion.count({ where: { itemId: row.id } })).toBe(0);
  expect(writeCalls).toEqual([]);
  expect(await db.bankTransaction.findMany({
    where: { statement: { bankAccount: { companyId: ctx.company.id } } },
    orderBy: { id: 'asc' },
  })).toEqual(movementsBefore);
  expect(networkCalls).toBe(0);

  // The sensors do observe a real write when one happens (self-check).
  await db.memoryItem.update({ where: { id: row.id }, data: { sourceName: 'sensor-self-check' } });
  expect(writeCalls).toContain('memoryItem.update');
});
