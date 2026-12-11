// BR-04 part 1 — identity + REMEMBERED meaning, READ ONLY (owner decision:
// "OPTION C — READ-ONLY SCOPE ONLY").
//
// The suite runs only inside the disposable PostgreSQL cluster provisioned by
// tests/portable-recovery-postgres/run.mjs and calls the REAL route handlers —
// nothing is reimplemented here. All data is synthetic and destroyed with the
// container.
//
// SCOPE OF THIS FILE (what it proves):
//   A. identity confirmed + meaning PENDING  → no invented treatment
//   B. meaning CONFIRMED                     → read back from the database
//   C. same entity/direction recovered, a different direction NOT extended
//   D. no extrapolation: another pattern, or pattern-only knowledge, never
//      becomes entity meaning
//   E. a textual match without confirmed identity confirms nothing
//   F. two active treatments for one entity+direction → CONTRADICTORY, blocked
//   G. zero rule create/activation/apply/journal write in every case
//
// DELIBERATELY NOT IMPLEMENTED HERE (deferred by the owner, files untouched):
//   - EntityContext glAccountId bugfix:
//     src/lib/services/entity-context-crud-service.ts:75-81 (updateEntityContext
//     ignores input.glAccountId) and src/app/api/entity-context/[id]/route.ts:23-33
//     (PATCH does not accept glAccountId).
//   - The explicit human-confirmed meaning WRITE path (no confirm-meaning route
//     and no PUT in confirm-identity in this order).
//
// WRITE COVERAGE NOTE: the delegates spied below only observe top-level `db`
// writes; the routes write inside `db.$transaction`, whose client is a different
// object. The definitive proof is therefore the row-set/count snapshot, not the
// spies (same convention as br03-inactive-creation.pg.test.ts).
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { createSession } from '@/lib/sessions';
import { GET as smartClassifyRoute } from '@/app/api/learning/smart-classify/route';
import { POST as confirmIdentityRoute } from '@/app/api/company-knowledge/confirm-identity/route';
import {
  createTestBankAccount,
  createTestBankStatement,
  createTestBankTransaction,
  createTestCompany,
  createTestCompanyMember,
  createTestGlAccount,
  createTestUser,
} from '../helpers/factories';

// ─── write sensors (top-level db writes only, see coverage note) ──────
const GUARDED_MODELS = [
  'bankRule',
  'bankTransaction',
  'journalEntry',
  'ruleApplyRecord',
  'glAccount',
  'entityContext',
  'memoryItem',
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
const GUARDED_RAW_METHODS = ['$executeRaw', '$executeRawUnsafe'] as const;

const writeCalls: string[] = [];
const rawCalls: Array<{ method: string; sql: string }> = [];
let networkCalls = 0;

/** Best-effort SQL text of a tagged-template call for evidence, never to parse it. */
function sqlText(value: unknown): string {
  if (typeof value === 'string') return value;
  const candidate = value as { sql?: unknown; strings?: unknown };
  if (typeof candidate?.sql === 'string') return candidate.sql;
  if (Array.isArray(candidate?.strings)) return candidate.strings.join('?');
  return String(value);
}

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
  for (const method of GUARDED_RAW_METHODS) {
    const original = (db as unknown as Record<string, unknown>)[method];
    if (typeof original !== 'function') continue;
    const bound = (original as (...args: unknown[]) => Promise<unknown>).bind(db);
    vi.spyOn(db as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>, method)
      .mockImplementation(async (...args: unknown[]) => {
        rawCalls.push({ method: `db.${method}`, sql: sqlText(args[0]) });
        return bound(...args);
      });
  }
}

beforeEach(() => {
  writeCalls.length = 0;
  rawCalls.length = 0;
  networkCalls = 0;
  installWriteSensors();
  // The envelope is a pure read of local structures: no provider/AI call is allowed.
  vi.stubGlobal('fetch', () => {
    networkCalls += 1;
    throw new Error('network access is not allowed in the BR-04 suite');
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  writeCalls.length = 0;
  rawCalls.length = 0;
  networkCalls = 0;
});

// ─── envelope / candidate types as observed on the wire ──────────────
type Envelope = {
  identity: { status: string; entityId: string | null; source: string | null };
  meaning: {
    status: string;
    glAccountId: string | null;
    direction: string | null;
    confidence: string | null;
    itemId: string | null;
  };
};
type Candidate = {
  canonicalName: string;
  resolvedEntityId?: string;
  identityStatus?: string;
  identityMeaning?: Envelope;
  existingRelationship?: { role: string; source: string };
};

/** The one PENDING envelope: identity unknown with no invented meaning. */
const PENDING_ENVELOPE: Envelope = {
  identity: { status: 'PENDING', entityId: null, source: null },
  meaning: { status: 'PENDING', glAccountId: null, direction: null, confidence: null, itemId: null },
};

const scaffold = async (tag: string) => {
  const user = await createTestUser(`br04-${tag}@example.test`);
  const company = await createTestCompany(`BR04 ${tag}`);
  await createTestCompanyMember(user.id, company.id);
  const token = await createSession(user.id);
  const bankGl = await createTestGlAccount({ companyId: company.id, code: '9400', name: 'BR04 Cash' });
  const expenseGl = await createTestGlAccount({
    companyId: company.id,
    code: '9401',
    name: 'BR04 Office Expense',
    accountType: 'expense',
  });
  const otherGl = await createTestGlAccount({
    companyId: company.id,
    code: '9402',
    name: 'BR04 Travel',
    accountType: 'expense',
  });
  const bank = await createTestBankAccount(company.id, bankGl.id, 'BR04 Bank');
  const statement = await createTestBankStatement(company.id, bank.id);
  const movement = (description: string, amount = -45.5, date = '2026-03-01') =>
    createTestBankTransaction(company.id, statement.id, { date, amount, description });
  return { user, company, token, bankGl, expenseGl, otherGl, bank, statement, movement };
};

type Scaffold = Awaited<ReturnType<typeof scaffold>>;

const authHeaders = (token: string) =>
  ({ 'content-type': 'application/json', authorization: `Bearer ${token}` });

/** REAL POST /api/company-knowledge/confirm-identity */
const confirmIdentity = (ctx: Scaffold, body: Record<string, unknown>, query = '') =>
  confirmIdentityRoute(
    new NextRequest(
      `http://localhost/api/company-knowledge/confirm-identity?companyId=${ctx.company.id}${query}`,
      { method: 'POST', headers: authHeaders(ctx.token), body: JSON.stringify(body) },
    ),
    { params: Promise.resolve({}) },
  );

/** REAL GET /api/learning/smart-classify */
const smartClassify = (ctx: Scaffold, query = '') =>
  smartClassifyRoute(
    new NextRequest(
      `http://localhost/api/learning/smart-classify?companyId=${ctx.company.id}${query}`,
      { method: 'GET', headers: authHeaders(ctx.token) },
    ),
    { params: Promise.resolve({}) },
  );

/** Confirmed identity row, written directly so provenance is explicit. */
const seedIdentity = (
  companyId: string,
  canonicalName: string,
  aliases: string[] = [],
  source: 'company_knowledge' | 'user' | 'llm' = 'company_knowledge',
) =>
  db.companyKnowledge.create({
    data: { companyId, type: 'COMPANY', canonicalName, aliases, source, status: 'active', version: 1 },
  });

/** One remembered treatment (MemoryItem type 'classification') for an entity. */
const seedTreatment = (
  companyId: string,
  entityId: string,
  glAccountId: string,
  direction: 'debit' | 'credit' | 'any',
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
      content: JSON.stringify({ pattern: '', glAccountId, direction, source: 'user_correction', entityId }),
    },
  });

/** Legacy textual knowledge: a pattern with no entity id (NOT entity meaning). */
const seedPatternKnowledge = (
  companyId: string,
  pattern: string,
  glAccountId: string,
  direction: 'debit' | 'credit' | 'any' = 'debit',
) =>
  db.memoryItem.create({
    data: {
      companyId,
      type: 'classification',
      status: 'active',
      confidence: 'tentative',
      sourceAuthor: 'user',
      sourceName: 'correction',
      sourceObservedAt: new Date(),
      content: JSON.stringify({ pattern, glAccountId, direction, source: 'user_correction' }),
    },
  });

const candidates = async (ctx: Scaffold, query = ''): Promise<Candidate[]> => {
  const response = await smartClassify(ctx, query);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { data: Candidate[] };
  return body.data;
};

/** Find one advisory candidate by its exact cluster name (fails loudly with the list). */
const candidateNamed = (list: Candidate[], name: string): Candidate => {
  const found = list.find((candidate) => candidate.canonicalName.toUpperCase() === name.toUpperCase());
  if (!found) {
    throw new Error(
      `BR-04: candidate "${name}" not found. Observed: [${list.map((c) => c.canonicalName).join(' | ')}]`,
    );
  }
  return found;
};

const memoryItemSnapshot = async (companyId: string) =>
  JSON.stringify(await db.memoryItem.findMany({ where: { companyId }, orderBy: { id: 'asc' } }));

// ─── A ────────────────────────────────────────────────────────────────
it('(a) a confirmed identity with nothing remembered reports meaning PENDING and invents no treatment', async () => {
  const ctx = await scaffold('a');
  await ctx.movement('PAYMENT TO CAFE LUNA');

  const response = await confirmIdentity(ctx, {
    canonicalName: 'CAFE LUNA',
    observedAlias: 'PAYMENT TO CAFE LUNA',
    entityType: 'company',
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    data: { id: string; identityStatus: string; identityMeaning?: Envelope };
  };
  expect(body.data.identityStatus).toBe('KNOWN');
  expect(body.data.identityMeaning).toEqual({
    identity: { status: 'CONFIRMED', entityId: body.data.id, source: 'company_knowledge' },
    meaning: { status: 'PENDING', glAccountId: null, direction: null, confidence: null, itemId: null },
  });

  // Nothing was remembered, projected or invented by looking.
  expect(await db.memoryItem.count({ where: { companyId: ctx.company.id } })).toBe(0);
  expect(await db.entityContext.count({ where: { companyId: ctx.company.id } })).toBe(0);
  expect(await db.bankRule.count({ where: { companyId: ctx.company.id } })).toBe(0);
  expect(await db.glAccount.count({ where: { companyId: ctx.company.id } })).toBe(3);

  // The same state is discoverable from the advisory list without confirming anything.
  const advisory = await candidates(ctx);
  const candidate = candidateNamed(advisory, 'CAFE LUNA');
  expect(candidate.resolvedEntityId).toBe(body.data.id);
  expect(candidate.identityStatus).toBe('KNOWN');
  expect(candidate.identityMeaning).toEqual(body.data.identityMeaning);
  expect(await db.memoryItem.count({ where: { companyId: ctx.company.id } })).toBe(0);
  expect(networkCalls).toBe(0);
});

// ─── B ────────────────────────────────────────────────────────────────
it('(b) a confirmed meaning is recovered after reload with its stored GL, direction, confidence and item', async () => {
  const ctx = await scaffold('b');
  await ctx.movement('PAYMENT TO CAFE LUNA');
  const identity = await seedIdentity(ctx.company.id, 'CAFE LUNA', ['PAYMENT TO CAFE LUNA']);
  const item = await seedTreatment(ctx.company.id, identity.id, ctx.expenseGl.id, 'debit', 'certain');

  const expected: Envelope = {
    identity: { status: 'CONFIRMED', entityId: identity.id, source: 'company_knowledge' },
    meaning: {
      status: 'CONFIRMED',
      glAccountId: ctx.expenseGl.id,
      direction: 'debit',
      confidence: 'certain',
      itemId: item.id,
    },
  };

  expect(candidateNamed(await candidates(ctx, '&direction=debit'), 'CAFE LUNA').identityMeaning)
    .toEqual(expected);

  // The reported evidence is the persisted row, not request-scoped state.
  const stored = await db.memoryItem.findUnique({ where: { id: item.id } });
  expect(stored?.status).toBe('active');
  expect(stored?.confidence).toBe('certain');
  expect(JSON.parse(stored!.content) as Record<string, unknown>).toMatchObject({
    entityId: identity.id,
    glAccountId: ctx.expenseGl.id,
    direction: 'debit',
  });

  // A second, independent read returns the same envelope and writes nothing new.
  const before = await memoryItemSnapshot(ctx.company.id);
  expect(candidateNamed(await candidates(ctx, '&direction=debit'), 'CAFE LUNA').identityMeaning)
    .toEqual(expected);
  expect(await memoryItemSnapshot(ctx.company.id)).toBe(before);
  expect(await db.memoryItem.count({ where: { companyId: ctx.company.id } })).toBe(1);

  // The identity window reports the same remembered meaning.
  const confirmation = await confirmIdentity(
    ctx,
    { canonicalName: 'CAFE LUNA', observedAlias: 'PAYMENT TO CAFE LUNA', entityType: 'company' },
    '&direction=debit',
  );
  expect(confirmation.status).toBe(200);
  const confirmed = (await confirmation.json()) as { data: { identityMeaning?: Envelope } };
  expect(confirmed.data.identityMeaning).toEqual(expected);
});

// ─── C ────────────────────────────────────────────────────────────────
it('(c) applicable knowledge is recovered for its own direction and never extended to another direction', async () => {
  const ctx = await scaffold('c');
  await ctx.movement('PAYMENT TO CAFE LUNA');
  await ctx.movement('PAYMENT TO TIENDA SOL');
  const debitOnly = await seedIdentity(ctx.company.id, 'CAFE LUNA', ['PAYMENT TO CAFE LUNA']);
  await seedTreatment(ctx.company.id, debitOnly.id, ctx.expenseGl.id, 'debit');
  const anyDirection = await seedIdentity(ctx.company.id, 'TIENDA SOL', ['PAYMENT TO TIENDA SOL']);
  await seedTreatment(ctx.company.id, anyDirection.id, ctx.otherGl.id, 'any');

  // Same direction: recovered with its GL, direction and confidence,
  // but tentative (unaccredited) treatments never project as CONFIRMED.
  const debitView = candidateNamed(await candidates(ctx, '&direction=debit'), 'CAFE LUNA');
  expect(debitView.identityMeaning).toEqual({
    identity: { status: 'CONFIRMED', entityId: debitOnly.id, source: 'company_knowledge' },
    meaning: {
      status: 'PENDING',
      glAccountId: ctx.expenseGl.id,
      direction: 'debit',
      confidence: 'tentative',
      itemId: expect.any(String),
    },
  });

  // Opposite direction: NOT auto-extended (directionsCompatible preserved).
  const creditView = candidateNamed(await candidates(ctx, '&direction=credit'), 'CAFE LUNA');
  expect(creditView.identityMeaning).toEqual({
    identity: { status: 'CONFIRMED', entityId: debitOnly.id, source: 'company_knowledge' },
    meaning: { status: 'PENDING', glAccountId: null, direction: null, confidence: null, itemId: null },
  });

  // An intentional 'any' treatment is compatible with either side (tentative stays PENDING).
  const anyView = candidateNamed(await candidates(ctx, '&direction=credit'), 'TIENDA SOL');
  expect(anyView.identityMeaning?.meaning).toMatchObject({
    status: 'PENDING',
    glAccountId: ctx.otherGl.id,
    direction: 'any',
    confidence: 'tentative',
  });

  // The identity window does not extend it either.
  const confirmation = await confirmIdentity(
    ctx,
    { canonicalName: 'CAFE LUNA', observedAlias: 'PAYMENT TO CAFE LUNA', entityType: 'company' },
    '&direction=credit',
  );
  expect(confirmation.status).toBe(200);
  const confirmed = (await confirmation.json()) as { data: { identityMeaning?: Envelope } };
  expect(confirmed.data.identityMeaning?.meaning).toEqual({
    status: 'PENDING',
    glAccountId: null,
    direction: null,
    confidence: null,
    itemId: null,
  });
  expect(await db.memoryItem.count({ where: { companyId: ctx.company.id } })).toBe(2);

  // PRESERVE: the relationship field this advisory route already exposed is unchanged.
  await db.entityContext.create({
    data: { companyId: ctx.company.id, pattern: 'CAFE LUNA', role: 'PROVEEDOR', source: 'user' },
  });
  const withRelationship = candidateNamed(await candidates(ctx, '&direction=debit'), 'CAFE LUNA');
  expect(withRelationship.identityMeaning?.meaning.status).toBe('PENDING');
  expect(withRelationship.identityMeaning?.meaning.glAccountId).toBe(ctx.expenseGl.id);
  expect(withRelationship.existingRelationship).toEqual({ role: 'PROVEEDOR', source: 'user' });
  expect(await db.bankRule.count({ where: { companyId: ctx.company.id } })).toBe(0);
});

// ─── D ────────────────────────────────────────────────────────────────
it('(d) no extrapolation: another pattern, or pattern-only knowledge, never becomes entity meaning', async () => {
  const ctx = await scaffold('d');
  await ctx.movement('PAYMENT TO CAFE LUNA');
  await ctx.movement('PAYMENT TO CAFE MUEBLES');
  const luna = await seedIdentity(ctx.company.id, 'CAFE LUNA', ['PAYMENT TO CAFE LUNA']);
  await seedTreatment(ctx.company.id, luna.id, ctx.expenseGl.id, 'debit');
  const muebles = await seedIdentity(ctx.company.id, 'CAFE MUEBLES', ['PAYMENT TO CAFE MUEBLES']);
  // Legacy textual knowledge for the second pattern: a pattern is not a treatment.
  await seedPatternKnowledge(ctx.company.id, 'CAFE MUEBLES', ctx.otherGl.id, 'debit');
  const before = await memoryItemSnapshot(ctx.company.id);

  const list = await candidates(ctx, '&direction=debit');
  expect(candidateNamed(list, 'CAFE LUNA').identityMeaning?.meaning).toMatchObject({
    status: 'PENDING',
    confidence: 'tentative',
    glAccountId: ctx.expenseGl.id,
  });
  // The other operation of the same company is treated separately: PENDING, no borrowed GL.
  expect(candidateNamed(list, 'CAFE MUEBLES').identityMeaning).toEqual({
    identity: { status: 'CONFIRMED', entityId: muebles.id, source: 'company_knowledge' },
    meaning: { status: 'PENDING', glAccountId: null, direction: null, confidence: null, itemId: null },
  });

  // Nothing was promoted from pattern knowledge into entity meaning.
  expect(await memoryItemSnapshot(ctx.company.id)).toBe(before);
  expect(await db.memoryItem.count({ where: { companyId: ctx.company.id } })).toBe(2);
  expect(await db.bankRule.count({ where: { companyId: ctx.company.id } })).toBe(0);
  expect(await db.entityContext.count({ where: { companyId: ctx.company.id } })).toBe(0);
});

// ─── E ────────────────────────────────────────────────────────────────
it('(e) a textual match without confirmed identity never confirms identity or meaning', async () => {
  const ctx = await scaffold('e');
  // Two movements per unresolved cluster: the legacy discovery keeps minOccurrences=2.
  await ctx.movement('PAYMENT TO CAFE LUNA');
  await ctx.movement('PAYMENT TO CAFE LUNA', -12.25, '2026-03-02');
  const proposal = await seedIdentity(ctx.company.id, 'CAFE LUNA', ['PAYMENT TO CAFE LUNA'], 'llm');
  // Exact-key semantics: a confirmed identity is not inherited by a near match.
  const confirmedIdentity = await seedIdentity(ctx.company.id, 'TIENDA SOL', ['PAYMENT TO TIENDA SOL']);
  await ctx.movement('PAYMENT TO TIENDA SOLA');
  await ctx.movement('PAYMENT TO TIENDA SOLA', -8.5, '2026-03-03');

  const list = await candidates(ctx);
  const luna = candidateNamed(list, 'CAFE LUNA');
  expect(luna.resolvedEntityId).toBeUndefined();
  expect(luna.identityStatus).toBeUndefined();
  expect(luna.identityMeaning).toEqual(PENDING_ENVELOPE);
  const sola = candidateNamed(list, 'TIENDA SOLA');
  expect(sola.resolvedEntityId).toBeUndefined();
  expect(sola.identityMeaning).toEqual(PENDING_ENVELOPE);
  // The confirmed identity was not applied to the near match.
  expect(list.some((candidate) => candidate.resolvedEntityId === confirmedIdentity.id)).toBe(false);

  // confirm-identity keeps its previous contract: AI provenance is never claimed.
  const rejected = await confirmIdentity(ctx, {
    canonicalName: 'CAFE LUNA',
    observedAlias: 'PAYMENT TO CAFE LUNA',
    entityType: 'company',
  });
  expect(rejected.status).toBe(409);
  expect((await rejected.json()) as { error: string }).toEqual({
    error: 'Identity could not be confirmed. Refresh and review existing identities.',
  });
  const storedProposal = await db.companyKnowledge.findUnique({ where: { id: proposal.id } });
  expect(storedProposal?.source).toBe('llm');
  expect(await db.companyKnowledge.count({ where: { companyId: ctx.company.id } })).toBe(2);
  expect(await db.memoryItem.count({ where: { companyId: ctx.company.id } })).toBe(0);
});

// ─── F ────────────────────────────────────────────────────────────────
it('(f) two active treatments for the same entity and direction are CONTRADICTORY and reuse is blocked', async () => {
  const ctx = await scaffold('f');
  await ctx.movement('PAYMENT TO CAFE LUNA');
  const identity = await seedIdentity(ctx.company.id, 'CAFE LUNA', ['PAYMENT TO CAFE LUNA']);
  await seedTreatment(ctx.company.id, identity.id, ctx.expenseGl.id, 'debit');
  await seedTreatment(ctx.company.id, identity.id, ctx.otherGl.id, 'debit');
  const before = await memoryItemSnapshot(ctx.company.id);

  const contradictory: Envelope = {
    identity: { status: 'CONFIRMED', entityId: identity.id, source: 'company_knowledge' },
    meaning: { status: 'CONTRADICTORY', glAccountId: null, direction: null, confidence: null, itemId: null },
  };

  expect(candidateNamed(await candidates(ctx, '&direction=debit'), 'CAFE LUNA').identityMeaning)
    .toEqual(contradictory);

  const confirmation = await confirmIdentity(
    ctx,
    { canonicalName: 'CAFE LUNA', observedAlias: 'PAYMENT TO CAFE LUNA', entityType: 'company' },
    '&direction=debit',
  );
  expect(confirmation.status).toBe(200);
  const confirmed = (await confirmation.json()) as { data: { id: string; identityMeaning?: Envelope } };
  expect(confirmed.data.identityMeaning).toEqual(contradictory);

  // Repeated, order-independent reads keep refusing to pick a winner.
  expect(candidateNamed(await candidates(ctx, '&direction=debit'), 'CAFE LUNA').identityMeaning)
    .toEqual(contradictory);

  // Nothing was resolved, overwritten or discarded by observing the contradiction.
  expect(await memoryItemSnapshot(ctx.company.id)).toBe(before);
  expect(await db.memoryItem.count({
    where: { companyId: ctx.company.id, status: 'active' },
  })).toBe(2);
});

// ─── G ────────────────────────────────────────────────────────────────
it('(g) reading the envelope creates no rule, activation, apply record or journal entry', async () => {
  const ctx = await scaffold('g');
  await ctx.movement('PAYMENT TO CAFE LUNA');
  await ctx.movement('PAYMENT TO TIENDA SOL');
  const identity = await seedIdentity(ctx.company.id, 'CAFE LUNA', ['PAYMENT TO CAFE LUNA']);
  await seedTreatment(ctx.company.id, identity.id, ctx.expenseGl.id, 'debit');
  await seedIdentity(ctx.company.id, 'TIENDA SOL', [], 'llm');

  const counts = async () => ({
    bankRule: await db.bankRule.count({ where: { companyId: ctx.company.id } }),
    bankTransaction: await db.bankTransaction.count({
      where: { statement: { bankAccount: { companyId: ctx.company.id } } },
    }),
    journalEntry: await db.journalEntry.count({ where: { companyId: ctx.company.id } }),
    ruleApplyRecord: await db.ruleApplyRecord.count({ where: { companyId: ctx.company.id } }),
    glAccount: await db.glAccount.count({ where: { companyId: ctx.company.id } }),
    entityContext: await db.entityContext.count({ where: { companyId: ctx.company.id } }),
    memoryItem: await db.memoryItem.count({ where: { companyId: ctx.company.id } }),
    companyKnowledge: await db.companyKnowledge.count({ where: { companyId: ctx.company.id } }),
    auditLog: await db.auditLog.count({ where: { companyId: ctx.company.id } }),
  });
  const before = await counts();
  expect(before).toEqual({
    bankRule: 0,
    bankTransaction: 2,
    journalEntry: 0,
    ruleApplyRecord: 0,
    glAccount: 3,
    entityContext: 0,
    memoryItem: 1,
    companyKnowledge: 2,
    auditLog: 0,
  });
  writeCalls.length = 0;
  rawCalls.length = 0;

  for (const query of ['', '&direction=debit', '&direction=credit']) {
    expect((await smartClassify(ctx, query)).status).toBe(200);
  }
  // Idempotent identity confirmation: the alias already exists, so nothing is written.
  const confirmation = await confirmIdentity(
    ctx,
    { canonicalName: 'CAFE LUNA', observedAlias: 'PAYMENT TO CAFE LUNA', entityType: 'company' },
    '&direction=debit',
  );
  expect(confirmation.status).toBe(200);
  // Refusals write nothing either.
  const refused = await confirmIdentity(ctx, {
    canonicalName: 'TIENDA SOL',
    observedAlias: 'PAYMENT TO TIENDA SOL',
    entityType: 'company',
  });
  expect(refused.status).toBe(409);
  expect((await smartClassify(ctx, '&direction=sideways')).status).toBe(400);
  expect((await confirmIdentity(
    ctx,
    { canonicalName: 'CAFE LUNA', observedAlias: 'PAYMENT TO CAFE LUNA', entityType: 'company' },
    '&direction=sideways',
  )).status).toBe(400);

  expect(await counts()).toEqual(before);
  expect(writeCalls).toEqual([]);
  // The only permitted raw statement would be the audit-chain advisory lock; none was issued.
  expect(rawCalls.filter((call) => !/pg_advisory_xact_lock/i.test(call.sql))).toEqual([]);

  // Movements, financial links and rules stayed untouched.
  const rows = await db.bankTransaction.findMany({
    where: { statement: { bankAccount: { companyId: ctx.company.id } } },
    orderBy: { id: 'asc' },
  });
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect({
      matchedRuleId: row.matchedRuleId,
      journalEntryId: row.journalEntryId,
      journalLineId: row.journalLineId,
      ruleApplyRecordId: row.ruleApplyRecordId,
      glAccountId: row.glAccountId,
      isReconciled: row.isReconciled,
      isIgnored: row.isIgnored,
    }).toEqual({
      matchedRuleId: null,
      journalEntryId: null,
      journalLineId: null,
      ruleApplyRecordId: null,
      glAccountId: null,
      isReconciled: false,
      isIgnored: false,
    });
  }
  expect(networkCalls).toBe(0);
});
