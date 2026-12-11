// BR-04 / risk item 3 — IMPLICIT LEARNING SEPARATION (part 3).
//
// Owner's contract (verbatim intent):
//   1. correcting one transaction MUST NOT authorize learning a treatment for
//      the whole entity;
//   2. `confirmedEntity` keeps meaning IDENTITY and does not authorize learning;
//   3. a client-supplied `source: 'user_correction'` does not authorize learning;
//   4. the optional service input for learning is DERIVED from an explicit
//      `confirmTreatmentForEntity` value and defaults to FALSE in this
//      integration;
//   5. this intervention does NOT enable learning through `true`: a body that
//      carries `true` without a server-validated human authorization is
//      REJECTED (no silence, no learning, never read as a permission flag);
//   6. without independent authorization `learnEntityTreatment` and
//      `promoteConfirmedTreatment` are NEVER called — the whole post-commit KE
//      phase is skipped (learn + promote + observation + conflict + rule
//      evidence) while the individual accounting correction still applies;
//   7. guard G1 is untouched.
//
// WHAT THIS FILE PROVES
//   A. an individual correction applies (glAccountId, journal, FINAL_DECISION
//      trace) and writes NO reusable knowledge
//   B. a repeated correction of the same/another transaction still writes no
//      MemoryItem row of any kind (no classification, no observation)
//   C. pre-existing human knowledge keeps content AND confidence (no promotion)
//   D. the client `source` label alone authorizes nothing
//   E. `confirmedEntity` authorizes nothing (no identity/companyKnowledge row,
//      no treatment)
//   F. `confirmTreatmentForEntity: true` is rejected with a documented 400 and
//      leaves no side effect (transition decision: no server-side validator
//      exists yet)
//   G. G1 keeps its part-2 approved results at the domain entry point (case d
//      included); the PATCH path no longer reaches that decision
//   H. nothing beyond the accounting correction is created: no rule, no
//      rule-apply record, no extra journal, no confidence log
//
// WRITE COVERAGE NOTE: like the part-2 suite, the sensors observe top-level `db`
// writes only (writes inside `db.$transaction` use another client object), so
// the definitive proof is the row-set snapshot, not the spies.
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { createSession } from '@/lib/sessions';
import { requestContext } from '@/lib/context-storage';
import { createAdapter, learnEntityTreatment } from '@/memory/classification-knowledge';
import { PATCH as patchTransaction } from '@/app/api/transactions/[id]/route';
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
 * The documented rejection of an unsupported `true`. Kept as a literal (not an
 * import) so the pre-change RED run reports a behavioural failure instead of an
 * import error.
 */
const LEARN_NOT_AUTHORIZED =
  'Reusable entity knowledge requires a server-validated human authorization';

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
  'auditLog',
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
  // Separation is deterministic: no provider/AI call is allowed anywhere.
  vi.stubGlobal('fetch', () => {
    networkCalls += 1;
    throw new Error('network access is not allowed in the BR-04 separation suite');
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
  const user = await createTestUser(`br04-separation-${tag}@example.test`);
  const company = await createTestCompany(`BR04 SEPARATION ${tag}`);
  await createTestCompanyMember(user.id, company.id);
  const token = await createSession(user.id);
  const bankGl = await createTestGlAccount({ companyId: company.id, code: '9900', name: 'Cash' });
  const glA = await createTestGlAccount({
    companyId: company.id,
    code: '9901',
    name: 'Office Expense',
    accountType: 'expense',
  });
  const glB = await createTestGlAccount({
    companyId: company.id,
    code: '9902',
    name: 'Travel Expense',
    accountType: 'expense',
  });
  const bank = await createTestBankAccount(company.id, bankGl.id, 'BR04 Separation Bank');
  const statement = await createTestBankStatement(company.id, bank.id);
  const movement = (description = IDENTITY_DESCRIPTION, amount = -45.5, date = '2026-04-01') =>
    createTestBankTransaction(company.id, statement.id, { date, amount, description });
  return { user, company, token, bankGl, glA, glB, bank, statement, movement };
};

type Scaffold = Awaited<ReturnType<typeof scaffold>>;

const authHeaders = (token: string) => ({
  'content-type': 'application/json',
  authorization: `Bearer ${token}`,
});

/** REAL PATCH /api/transactions/[id] — the certified reclassification boundary. */
const patchMovement = (ctx: Scaffold, transactionId: string, body: Record<string, unknown>) =>
  patchTransaction(
    new NextRequest(`http://localhost/api/transactions/${transactionId}?companyId=${ctx.company.id}`, {
      method: 'PATCH',
      headers: authHeaders(ctx.token),
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: transactionId }) },
  );

/** Confirmed identity row so the KE phase would resolve the movement to an entity. */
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
  confidence: 'certain' | 'tentative' | 'uncertain' = 'certain',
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

/** Every MemoryItem row of the company (any type), byte-for-byte. */
const memoryBytes = async (companyId: string) =>
  JSON.stringify(
    await db.memoryItem.findMany({ where: { companyId }, orderBy: { id: 'asc' } }),
  );

const treatmentOf = async (companyId: string, entityId: string) => {
  const rows = await db.memoryItem.findMany({
    where: { companyId, type: 'classification' },
    orderBy: { id: 'asc' },
  });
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

const movementRow = (transactionId: string) =>
  db.bankTransaction.findUnique({ where: { id: transactionId } });

const decisionTraces = (companyId: string, transactionId: string) =>
  db.auditLog.findMany({
    where: { companyId, action: 'FINAL_DECISION_SOURCE', entityId: transactionId },
    orderBy: { createdAt: 'asc' },
  });

// ─── A ────────────────────────────────────────────────────────────────
it('(a) an individual correction applies and creates no reusable entity knowledge', async () => {
  const ctx = await scaffold('a');
  const identity = await seedIdentity(ctx.company.id);
  const movement = await ctx.movement();

  const response = await patchMovement(ctx, movement.id, { glAccountId: ctx.glA.id });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { transaction: { id: string; glAccountId: string } };
  expect(body.transaction.glAccountId).toBe(ctx.glA.id);

  // The individual correction is fully applied: transaction, journal, trace.
  const row = await movementRow(movement.id);
  expect(row?.glAccountId).toBe(ctx.glA.id);
  const entries = await db.journalEntry.findMany({
    where: { companyId: ctx.company.id },
    include: { lines: true },
  });
  expect(entries).toHaveLength(1);
  expect(entries[0].status).toBe('posted');
  expect(entries[0].lines).toHaveLength(2);
  expect(entries[0].lines.some((line) => line.glAccountId === ctx.glA.id)).toBe(true);
  const traces = await decisionTraces(ctx.company.id, movement.id);
  expect(traces).toHaveLength(1);
  expect(JSON.parse(traces[0].details ?? '{}')).toMatchObject({ source: 'USER_CORRECTION' });

  // …and it teaches NOTHING for the whole entity.
  expect(await treatmentOf(ctx.company.id, identity.id)).toHaveLength(0);
  expect(await db.memoryItem.count({ where: { companyId: ctx.company.id } })).toBe(0);
  expect(await db.memoryVersion.count({ where: { item: { companyId: ctx.company.id } } })).toBe(0);
  expect(await db.confidenceLog.count({ where: { item: { companyId: ctx.company.id } } })).toBe(0);
  expect(networkCalls).toBe(0);
});

// ─── B ────────────────────────────────────────────────────────────────
it('(b) repeated corrections still write no MemoryItem row of any kind', async () => {
  const ctx = await scaffold('b');
  const identity = await seedIdentity(ctx.company.id);
  const first = await ctx.movement();
  const second = await ctx.movement('PAYMENT TO CAFE LUNA 2');

  expect((await patchMovement(ctx, first.id, { glAccountId: ctx.glA.id })).status).toBe(200);
  const beforeBytes = await memoryBytes(ctx.company.id);
  expect(beforeBytes).toBe('[]');

  expect((await patchMovement(ctx, first.id, { glAccountId: ctx.glB.id })).status).toBe(200);
  expect((await movementRow(first.id))?.glAccountId).toBe(ctx.glB.id);
  expect(await memoryBytes(ctx.company.id)).toBe(beforeBytes);

  expect((await patchMovement(ctx, second.id, { glAccountId: ctx.glB.id })).status).toBe(200);
  expect(await memoryBytes(ctx.company.id)).toBe(beforeBytes);

  // No observation evidence either (contract B: the whole post-commit phase).
  expect(
    await db.memoryItem.count({ where: { companyId: ctx.company.id, type: 'classification_observation' } }),
  ).toBe(0);
  expect(await treatmentOf(ctx.company.id, identity.id)).toHaveLength(0);
});

// ─── C ────────────────────────────────────────────────────────────────
it('(c) existing human knowledge keeps content and confidence (no promotion)', async () => {
  const ctx = await scaffold('c');
  const identity = await seedIdentity(ctx.company.id);
  const row = await seedHumanTreatment(ctx.company.id, identity.id, ctx.glA.id, 'any', 'tentative');
  const movement = await ctx.movement();

  const beforeBytes = await treatmentBytes(ctx.company.id);
  const beforeMemory = await memoryBytes(ctx.company.id);

  expect((await patchMovement(ctx, movement.id, { glAccountId: ctx.glB.id })).status).toBe(200);

  // Books follow the correction…
  expect((await movementRow(movement.id))?.glAccountId).toBe(ctx.glB.id);
  // …the knowledge does not move and is NOT promoted to certain.
  expect(await treatmentBytes(ctx.company.id)).toBe(beforeBytes);
  expect(await memoryBytes(ctx.company.id)).toBe(beforeMemory);
  const [after] = await treatmentOf(ctx.company.id, identity.id);
  expect(after.id).toBe(row.id);
  expect(after.content).toBe(row.content);
  expect(after.confidence).toBe('tentative');
  expect(await db.confidenceLog.count({ where: { itemId: row.id } })).toBe(0);
  expect(await db.memoryVersion.count({ where: { itemId: row.id } })).toBe(0);
});

// ─── D ────────────────────────────────────────────────────────────────
it('(d) a client source label authorizes nothing', async () => {
  const ctx = await scaffold('d');
  const identity = await seedIdentity(ctx.company.id);
  const movement = await ctx.movement();
  const before = await counts(ctx.company.id);
  const beforeMemory = await memoryBytes(ctx.company.id);

  // Both accepted labels, in a real human session: still no learning.
  for (const source of ['user_correction', 'import_correction'] as const) {
    expect((await patchMovement(ctx, movement.id, { glAccountId: ctx.glA.id, source })).status).toBe(200);
    expect(await memoryBytes(ctx.company.id)).toBe(beforeMemory);
  }
  expect(await treatmentOf(ctx.company.id, identity.id)).toHaveLength(0);
  const after = await counts(ctx.company.id);
  expect(after.memoryItem).toBe(before.memoryItem);
  expect(after.memoryVersion).toBe(before.memoryVersion);
  expect(after.confidenceLog).toBe(before.confidenceLog);
  expect(after.companyKnowledge).toBe(before.companyKnowledge);
});

// ─── E ────────────────────────────────────────────────────────────────
it('(e) confirmedEntity keeps meaning identity and authorizes nothing', async () => {
  const ctx = await scaffold('e');
  // No pre-existing identity: the body would create one and learn a treatment.
  const movement = await ctx.movement('PAYMENT TO CAFE LUNA', -45.5, '2026-04-02');
  const before = await counts(ctx.company.id);
  const beforeMemory = await memoryBytes(ctx.company.id);

  const response = await patchMovement(ctx, movement.id, {
    glAccountId: ctx.glA.id,
    confirmedEntity: { canonicalName: 'CAFE LUNA', entityType: 'company' },
  });
  expect(response.status).toBe(200);
  expect((await movementRow(movement.id))?.glAccountId).toBe(ctx.glA.id);

  // No identity row, no treatment, no observation, no promotion.
  expect(await memoryBytes(ctx.company.id)).toBe(beforeMemory);
  const after = await counts(ctx.company.id);
  expect(after.companyKnowledge).toBe(before.companyKnowledge);
  expect(after.memoryItem).toBe(before.memoryItem);
  expect(after.memoryVersion).toBe(before.memoryVersion);
  expect(after.confidenceLog).toBe(before.confidenceLog);
  expect(networkCalls).toBe(0);
});

// ─── F ────────────────────────────────────────────────────────────────
it('(f) confirmTreatmentForEntity:true is rejected with the documented message and no side effect', async () => {
  const ctx = await scaffold('f');
  const identity = await seedIdentity(ctx.company.id);
  const movement = await ctx.movement();
  const before = await counts(ctx.company.id);
  const beforeMemory = await memoryBytes(ctx.company.id);
  const beforeRowJson = JSON.stringify(await movementRow(movement.id));

  const response = await patchMovement(ctx, movement.id, {
    glAccountId: ctx.glA.id,
    confirmTreatmentForEntity: true,
  });
  expect(response.status).toBe(400);
  const body = (await response.json()) as { error: string };
  expect(body.error).toBe(LEARN_NOT_AUTHORIZED);

  // Nothing was written: no accounting, no knowledge, no identity.
  expect(JSON.stringify(await movementRow(movement.id))).toBe(beforeRowJson);
  expect(await counts(ctx.company.id)).toEqual(before);
  expect(await memoryBytes(ctx.company.id)).toBe(beforeMemory);
  expect(await treatmentOf(ctx.company.id, identity.id)).toHaveLength(0);

  // A non-boolean value is not silently accepted either.
  const invalid = await patchMovement(ctx, movement.id, {
    glAccountId: ctx.glA.id,
    confirmTreatmentForEntity: 'yes',
  });
  expect(invalid.status).toBe(400);
  expect(await counts(ctx.company.id)).toEqual(before);
});

// ─── F2 ───────────────────────────────────────────────────────────────
it('(f2) the service never reads a declared true as permission (deny by default)', async () => {
  const ctx = await scaffold('f2');
  const identity = await seedIdentity(ctx.company.id);
  const movement = await ctx.movement();
  const beforeMemory = await memoryBytes(ctx.company.id);

  // Direct domain call (no HTTP boundary): the declared intent alone must not
  // open the learning phase — there is no server-validated authorization.
  const outcome = await reclassifyTransaction({
    companyId: ctx.company.id,
    transactionId: movement.id,
    glAccountId: ctx.glA.id,
    learnTreatment: true,
  } as unknown as Parameters<typeof reclassifyTransaction>[0]);
  expect(outcome.status).toBe('OK');
  expect((await movementRow(movement.id))?.glAccountId).toBe(ctx.glA.id);
  expect(await memoryBytes(ctx.company.id)).toBe(beforeMemory);
  expect(await treatmentOf(ctx.company.id, identity.id)).toHaveLength(0);
});

// ─── G ────────────────────────────────────────────────────────────────
it('(g) G1 keeps its part-2 approved results at the domain entry point', async () => {
  const ctx = await scaffold('g');
  const identity = await seedIdentity(ctx.company.id);
  const row = await seedHumanTreatment(ctx.company.id, identity.id, ctx.glA.id, 'any', 'tentative');
  const beforeBytes = await treatmentBytes(ctx.company.id);
  const PROTECTED = 'Human-confirmed treatment requires a new human decision';

  // (i) non-human provenance inside a human session → refused, nothing written.
  const refused = await requestContext.run(
    { userId: ctx.user.id, companyId: ctx.company.id },
    () => learnEntityTreatment(adapter(), ctx.company.id, identity.id, ctx.glB.id, 'any', 'import_correction', 'tx-g'),
  );
  expect(refused).toEqual({ status: 'ERROR', reason: PROTECTED });
  expect(await treatmentBytes(ctx.company.id)).toBe(beforeBytes);

  // (ii) part-2 case (d) semantics preserved verbatim: a human-session write
  //     with human provenance still replaces the treatment.
  const human = await requestContext.run(
    { userId: ctx.user.id, companyId: ctx.company.id },
    () => learnEntityTreatment(adapter(), ctx.company.id, identity.id, ctx.glB.id, 'any', 'user_correction', 'tx-g-human'),
  );
  expect(human.status).toBe('UPDATED');
  const [afterHuman] = await treatmentOf(ctx.company.id, identity.id);
  expect(afterHuman.id).toBe(row.id);
  expect(JSON.parse(afterHuman.content)).toMatchObject({ glAccountId: ctx.glB.id, source: 'user_correction' });
  expect(afterHuman.confidence).toBe('tentative');

  // (iii) no human session → no authority, exactly as part 2.
  const anonymous = await requestContext.run(
    { userId: 'anonymous', companyId: ctx.company.id },
    () => learnEntityTreatment(adapter(), ctx.company.id, identity.id, ctx.glA.id, 'any', 'user_correction', 'tx-g-anon'),
  );
  expect(anonymous).toEqual({ status: 'ERROR', reason: PROTECTED });

  // (iv) TRANSITION DECISION: the PATCH path no longer reaches that decision —
  //      a human-session correction now changes no knowledge at all.
  const afterDomainBytes = await treatmentBytes(ctx.company.id);
  const movement = await ctx.movement();
  expect((await patchMovement(ctx, movement.id, { glAccountId: ctx.glA.id })).status).toBe(200);
  expect(await treatmentBytes(ctx.company.id)).toBe(afterDomainBytes);
});

// ─── H ────────────────────────────────────────────────────────────────
it('(h) learning creates zero rules, rule applications and zero extra journals', async () => {
  const ctx = await scaffold('h');
  const identity = await seedIdentity(ctx.company.id);
  const movement = await ctx.movement();
  const before = await counts(ctx.company.id);

  expect((await patchMovement(ctx, movement.id, { glAccountId: ctx.glA.id })).status).toBe(200);

  const after = await counts(ctx.company.id);
  // Accounting only: one entry with two lines, one trace.
  expect(after.journalEntry - before.journalEntry).toBe(1);
  expect(after.journalLine - before.journalLine).toBe(2);
  // Nothing reusable, no competing authorities, no side channels.
  expect(after.bankRule).toBe(before.bankRule);
  expect(after.ruleApplyRecord).toBe(before.ruleApplyRecord);
  expect(after.glAccount).toBe(before.glAccount);
  expect(after.entityContext).toBe(before.entityContext);
  expect(after.memoryItem).toBe(before.memoryItem);
  expect(after.memoryVersion).toBe(before.memoryVersion);
  expect(after.confidenceLog).toBe(before.confidenceLog);
  expect(after.companyKnowledge).toBe(before.companyKnowledge);
  expect(after.bankTransaction).toBe(before.bankTransaction);
  expect(await treatmentOf(ctx.company.id, identity.id)).toHaveLength(0);
  expect(networkCalls).toBe(0);

  // The sensors do observe a real write when one happens (self-check).
  await db.memoryItem.create({
    data: {
      companyId: ctx.company.id,
      type: 'classification',
      status: 'active',
      confidence: 'tentative',
      sourceAuthor: 'user',
      sourceName: 'sensor-self-check',
      sourceObservedAt: new Date(),
      content: JSON.stringify({ pattern: '', glAccountId: ctx.glA.id, direction: 'any', source: 'user_correction' }),
    },
  });
  expect(writeCalls).toContain('memoryItem.create');
});
