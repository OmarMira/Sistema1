// BR-03 — safe inactive-creation contract (row BR-03: "Guardar candidata→inactiva;
// inactiva existente→conserva estado; activa existente→sin cambios;
// activar/aplicar/contabilizar = permisos separados").
//
// The suite runs only inside the disposable PostgreSQL cluster provisioned by
// tests/portable-recovery-postgres/run.mjs (default discovery) and calls the REAL
// route handlers and the REAL classifier service — nothing is reimplemented here.
// All data is synthetic and destroyed with the container.
//
// WRITE COVERAGE NOTE: the delegate spies below only observe top-level `db`
// writes. The routes write inside `db.$transaction`, whose client is a different
// object, so the definitive "no financial write" proof is the row-set snapshot
// comparison (bankTransaction / journalEntry / ruleApplyRecord), not the spies.
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { createSession } from '@/lib/sessions';
import { POST as createLearningRuleRoute } from '@/app/api/learning/rules/route';
import { POST as classifyEntityRoute } from '@/app/api/learning/classify-entity/route';
import {
  createTestBankAccount,
  createTestBankStatement,
  createTestBankTransaction,
  createTestCompany,
  createTestCompanyMember,
  createTestGlAccount,
  createTestUser,
} from '../helpers/factories';

type Scaffold = Awaited<ReturnType<typeof scaffold>>;

// ─── write sensors (top-level db writes only, see coverage note) ──────
const GUARDED_MODELS = ['bankTransaction', 'journalEntry', 'ruleApplyRecord'] as const;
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
  // No provider/AI call is needed: every classification below supplies its role.
  vi.stubGlobal('fetch', () => {
    networkCalls += 1;
    throw new Error('network access is not allowed in the BR-03 suite');
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  writeCalls.length = 0;
  rawCalls.length = 0;
  networkCalls = 0;
});

const scaffold = async (tag: string) => {
  const user = await createTestUser(`br03-${tag}@example.test`);
  const company = await createTestCompany(`BR03 ${tag}`);
  await createTestCompanyMember(user.id, company.id);
  const token = await createSession(user.id);
  const bankGl = await createTestGlAccount({ companyId: company.id, code: '9300', name: 'BR03 Cash' });
  const expenseGl = await createTestGlAccount({
    companyId: company.id,
    code: '9301',
    name: 'BR03 Office Expense',
    accountType: 'expense',
  });
  const bank = await createTestBankAccount(company.id, bankGl.id, 'BR03 Bank');
  const statement = await createTestBankStatement(company.id, bank.id);
  const movement = await createTestBankTransaction(company.id, statement.id, {
    date: '2026-02-01',
    amount: -45.5,
    description: 'BR03 OFFICE DEPOT',
  });
  return { user, company, token, bankGl, expenseGl, bank, statement, movement };
};

const authHeaders = (token: string) => ({ 'content-type': 'application/json', authorization: `Bearer ${token}` });

const saveCandidate = (ctx: Scaffold, body: Record<string, unknown>) =>
  createLearningRuleRoute(
    new NextRequest(`http://localhost/api/learning/rules?companyId=${ctx.company.id}`, {
      method: 'POST',
      headers: authHeaders(ctx.token),
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );

const classify = (ctx: Scaffold, body: Record<string, unknown>) =>
  classifyEntityRoute(
    new NextRequest(`http://localhost/api/learning/classify-entity?companyId=${ctx.company.id}`, {
      method: 'POST',
      headers: authHeaders(ctx.token),
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );

/** Full bankRule rows of one company, ordered, serialized for exact comparison. */
const rulesJson = async (companyId: string) =>
  JSON.stringify(await db.bankRule.findMany({ where: { companyId }, orderBy: { id: 'asc' } }));

const rules = (companyId: string) =>
  db.bankRule.findMany({ where: { companyId }, orderBy: { id: 'asc' } });

/** The three financial/applied tables BR-03 must never touch. */
const financialSnapshot = async (companyId: string) =>
  JSON.stringify({
    bankTransaction: await db.bankTransaction.findMany({
      where: { statement: { bankAccount: { companyId } } },
      orderBy: { id: 'asc' },
    }),
    journalEntry: await db.journalEntry.findMany({ where: { companyId }, orderBy: { id: 'asc' } }),
    ruleApplyRecord: await db.ruleApplyRecord.findMany({ where: { companyId }, orderBy: { id: 'asc' } }),
  });

const automaticClassification = (pattern: string) => ({
  pattern,
  role: 'PROVEEDOR',
  createRule: true,
  transactionDirection: 'debit',
  intent: 'OPERATING_EXPENSE',
  glAccountCode: '9301',
});

it('(a) a fresh candidate save persists isActive=false in the database and reports activation off', async () => {
  const ctx = await scaffold('a');
  const response = await saveCandidate(ctx, {
    pattern: 'BR03 OFFICE DEPOT',
    role: 'PROVEEDOR',
    glAccountCode: '9301',
    lockedDirection: 'debit',
  });

  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    success: boolean;
    ruleSaved: boolean;
    ruleActivated: boolean;
    data: { id: string; isActive: boolean };
  };
  expect(body.success).toBe(true);
  expect(body.ruleSaved).toBe(true);
  expect(body.ruleActivated).toBe(false);
  expect(body.data.isActive).toBe(false);

  const rows = await rules(ctx.company.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.id).toBe(body.data.id);
  expect(rows[0]!.isActive).toBe(false);
  expect(rows[0]!.glAccountId).toBe(ctx.expenseGl.id);
});

it('(b) an existing inactive matching rule stays inactive after a repeated classify (no reactivation)', async () => {
  const ctx = await scaffold('b');
  const first = await classify(ctx, automaticClassification('BR03 SEED B'));
  expect(first.status).toBe(200);
  const created = (await first.json()) as {
    ruleState?: string;
    ruleId?: string;
    ruleMessage?: string;
    ruleCreated?: boolean;
  };
  expect(created.ruleState).toBe('created-inactive');
  expect(created.ruleCreated).toBe(true);

  const [persisted] = await rules(ctx.company.id);
  expect(persisted).toBeDefined();
  expect(persisted!.isActive).toBe(false);
  expect(created.ruleId).toBe(persisted!.id);
  const afterFirst = await rulesJson(ctx.company.id);

  const repeat = await classify(ctx, automaticClassification('BR03 SEED B'));
  expect(repeat.status).toBe(200);
  const repeated = (await repeat.json()) as {
    ruleState?: string;
    ruleId?: string;
    ruleMessage?: string;
    ruleCreated?: boolean;
    warning?: string;
  };
  expect(repeated.ruleState).toBe('unchanged-inactive');
  expect(repeated.ruleId).toBe(persisted!.id);
  expect(repeated.ruleMessage).toBe(
    'existing inactive rule unchanged; activation requires an explicit decision',
  );
  expect(repeated.ruleCreated).toBe(false);
  expect(repeated.warning).toBeUndefined();

  const rows = await rules(ctx.company.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.isActive).toBe(false);
  // Byte-identical row (including updatedAt): no update, no GL shift, no reactivation.
  expect(await rulesJson(ctx.company.id)).toBe(afterFirst);
});

it('(c) an existing active matching rule stays active and unchanged in every field', async () => {
  const ctx = await scaffold('c');
  const seed = await classify(ctx, { pattern: 'BR03 SEED C', role: 'PROVEEDOR' });
  expect(seed.status).toBe(200);
  const seeded = (await seed.json()) as { data: { entityContext: { id: string } } };
  expect(seeded.data.entityContext.id).toBeTruthy();

  const active = await db.bankRule.create({
    data: {
      companyId: ctx.company.id,
      name: 'BR03 seeded active rule',
      conditionType: 'contains',
      conditionValue: 'br03 seed c',
      transactionDirection: 'debit',
      glAccountId: ctx.expenseGl.id,
      debitGlAccountId: ctx.expenseGl.id,
      priority: 5,
      isActive: true,
      entityContextId: seeded.data.entityContext.id,
      intent: 'OPERATING_EXPENSE',
    },
  });
  const before = await rulesJson(ctx.company.id);

  const response = await classify(ctx, automaticClassification('BR03 SEED C'));
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    ruleState?: string;
    ruleId?: string;
    ruleMessage?: string;
    ruleCreated?: boolean;
    requiresReview?: boolean;
  };
  expect(body.ruleState).toBe('unchanged-active');
  expect(body.ruleId).toBe(active.id);
  expect(body.ruleMessage).toBe('existing active rule unchanged');
  // Nothing was created by this call.
  expect(body.ruleCreated).toBe(false);
  // No decision is needed either: the active rule is left exactly as it was.
  expect(body.requiresReview).toBeUndefined();

  const rows = await rules(ctx.company.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.isActive).toBe(true);
  expect(rows[0]!.glAccountId).toBe(ctx.expenseGl.id);
  expect(rows[0]!.debitGlAccountId).toBe(ctx.expenseGl.id);
  expect(rows[0]!.creditGlAccountId).toBeNull();
  expect(rows[0]!.priority).toBe(5);
  expect(rows[0]!.name).toBe('BR03 seeded active rule');
  expect(await rulesJson(ctx.company.id)).toBe(before);
});

it('(d) repeated classification never mutates an inactive rule and creates at most one rule', async () => {
  const ctx = await scaffold('d');
  const seed = await classify(ctx, { pattern: 'BR03 SEED D', role: 'PROVEEDOR' });
  expect(seed.status).toBe(200);
  const seeded = (await seed.json()) as { data: { entityContext: { id: string } } };

  const inactive = await db.bankRule.create({
    data: {
      companyId: ctx.company.id,
      name: 'BR03 seeded inactive rule',
      conditionType: 'contains',
      conditionValue: 'br03 seed d',
      transactionDirection: 'debit',
      glAccountId: ctx.expenseGl.id,
      debitGlAccountId: ctx.expenseGl.id,
      priority: 5,
      isActive: false,
      entityContextId: seeded.data.entityContext.id,
      intent: 'OPERATING_EXPENSE',
    },
  });
  const before = await rulesJson(ctx.company.id);

  const observed: string[] = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await classify(ctx, automaticClassification('BR03 SEED D'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ruleState?: string; ruleId?: string };
    observed.push(body.ruleState ?? 'missing');
    expect(body.ruleState).toBe('unchanged-inactive');
    expect(body.ruleId).toBe(inactive.id);
    expect(await rulesJson(ctx.company.id)).toBe(before);
  }
  expect(observed).toEqual(['unchanged-inactive', 'unchanged-inactive', 'unchanged-inactive']);

  // At most one rule ever exists for the pattern (no duplicate creation) ...
  expect(await db.bankRule.count({ where: { companyId: ctx.company.id } })).toBe(1);
  expect(await db.entityContext.count({ where: { companyId: ctx.company.id } })).toBe(1);
  const [row] = await rules(ctx.company.id);
  expect(row!.isActive).toBe(false);
  // ... and at most one provider/AI call was deducted (zero observed: role supplied).
  expect(networkCalls).toBeLessThanOrEqual(1);
  expect(networkCalls).toBe(0);
});

it('(e) candidate save and classification write no bank transaction, journal entry or apply record', async () => {
  const ctx = await scaffold('e');
  writeCalls.length = 0;
  rawCalls.length = 0;
  const before = await financialSnapshot(ctx.company.id);

  const save = await saveCandidate(ctx, {
    pattern: 'BR03 OFFICE DEPOT',
    role: 'PROVEEDOR',
    glAccountCode: '9301',
    lockedDirection: 'debit',
  });
  expect(save.status).toBe(200);

  const classifySave = await classify(ctx, automaticClassification('BR03 OFFICE DEPOT'));
  expect(classifySave.status).toBe(200);

  expect(await financialSnapshot(ctx.company.id)).toBe(before);
  expect(writeCalls).toEqual([]);
  // The only raw statements are the audit-chain advisory locks (src/lib/audit.ts:35),
  // never a financial write.
  expect(rawCalls.filter((call) => !/pg_advisory_xact_lock/i.test(call.sql))).toEqual([]);

  const [row] = await db.bankTransaction.findMany({
    where: { statement: { bankAccount: { companyId: ctx.company.id } } },
  });
  expect(row).toBeDefined();
  expect({
    matchedRuleId: row!.matchedRuleId,
    journalEntryId: row!.journalEntryId,
    journalLineId: row!.journalLineId,
    ruleApplyRecordId: row!.ruleApplyRecordId,
    glAccountId: row!.glAccountId,
    isReconciled: row!.isReconciled,
    isIgnored: row!.isIgnored,
    status: row!.status,
  }).toEqual({
    matchedRuleId: null,
    journalEntryId: null,
    journalLineId: null,
    ruleApplyRecordId: null,
    glAccountId: null,
    isReconciled: false,
    isIgnored: false,
    status: 'posted',
  });
  expect(await db.journalEntry.count({ where: { companyId: ctx.company.id } })).toBe(0);
  expect(await db.ruleApplyRecord.count({ where: { companyId: ctx.company.id } })).toBe(0);
});

it('(g) ruleState distinguishes created, unchanged-active and unchanged-inactive with distinct messages', async () => {
  const ctx = await scaffold('g');

  const createdResponse = await classify(ctx, automaticClassification('BR03 G CREATED'));
  expect(createdResponse.status).toBe(200);
  const created = (await createdResponse.json()) as {
    ruleState?: string;
    ruleId?: string;
    ruleMessage?: string;
    ruleCreated?: boolean;
  };
  expect(created.ruleState).toBe('created-inactive');
  expect(created.ruleMessage).toBe('Rule created inactive; activation is a separate permission.');
  expect(created.ruleCreated).toBe(true);
  expect(created.ruleId).toBeTruthy();

  const againResponse = await classify(ctx, automaticClassification('BR03 G CREATED'));
  expect(againResponse.status).toBe(200);
  const again = (await againResponse.json()) as {
    ruleState?: string;
    ruleId?: string;
    ruleMessage?: string;
  };
  expect(again.ruleState).toBe('unchanged-inactive');
  expect(again.ruleId).toBe(created.ruleId);

  const activeSeed = await classify(ctx, { pattern: 'BR03 G ACTIVE', role: 'PROVEEDOR' });
  expect(activeSeed.status).toBe(200);
  const activeSeeded = (await activeSeed.json()) as { data: { entityContext: { id: string } } };
  await db.bankRule.create({
    data: {
      companyId: ctx.company.id,
      name: 'BR03 G active rule',
      conditionType: 'contains',
      conditionValue: 'br03 g active',
      transactionDirection: 'debit',
      glAccountId: ctx.expenseGl.id,
      debitGlAccountId: ctx.expenseGl.id,
      priority: 5,
      isActive: true,
      entityContextId: activeSeeded.data.entityContext.id,
      intent: 'OPERATING_EXPENSE',
    },
  });

  const activeResponse = await classify(ctx, automaticClassification('BR03 G ACTIVE'));
  expect(activeResponse.status).toBe(200);
  const active = (await activeResponse.json()) as {
    ruleState?: string;
    ruleId?: string;
    ruleMessage?: string;
  };
  expect(active.ruleState).toBe('unchanged-active');

  const states = [created.ruleState, again.ruleState, active.ruleState];
  const messages = [created.ruleMessage, again.ruleMessage, active.ruleMessage];
  expect(states).toEqual(['created-inactive', 'unchanged-inactive', 'unchanged-active']);
  expect(new Set(states).size).toBe(3);
  expect(new Set(messages).size).toBe(3);
  for (const message of messages) expect(typeof message).toBe('string');

  const rows = await rules(ctx.company.id);
  expect(rows.map((row) => [row.conditionValue, row.isActive]).sort()).toEqual([
    ['br03 g active', true],
    ['br03 g created', false],
  ]);
});

it('(h) an explicit isActive:true candidate save is rejected before any write (activation gate)', async () => {
  const ctx = await scaffold('h');
  writeCalls.length = 0;
  rawCalls.length = 0;
  const before = await financialSnapshot(ctx.company.id);
  const rulesBefore = await rulesJson(ctx.company.id);
  const countsBefore = {
    bankRule: await db.bankRule.count({ where: { companyId: ctx.company.id } }),
    entityContext: await db.entityContext.count({ where: { companyId: ctx.company.id } }),
    auditLog: await db.auditLog.count({ where: { companyId: ctx.company.id } }),
    glAccount: await db.glAccount.count({ where: { companyId: ctx.company.id } }),
  };
  expect(countsBefore.bankRule).toBe(0);
  expect(countsBefore.entityContext).toBe(0);

  const response = await saveCandidate(ctx, {
    pattern: 'BR03 ACTIVATE ME',
    role: 'PROVEEDOR',
    glAccountCode: '9301',
    lockedDirection: 'debit',
    createSubAccount: true,
    subAccountName: 'BR03 Activation Sub',
    isActive: true,
  });

  // Rejected by the request contract, not coerced to inactive and not persisted.
  expect(response.status).toBe(400);
  const body = (await response.json()) as {
    error: string;
    details?: { fieldErrors?: Record<string, string[]> };
  };
  expect(body.error).toBe('Validation failed');
  expect(body.details?.fieldErrors?.isActive?.length).toBe(1);

  // No rule, sub-account, entity context or audit row was written.
  expect(await rulesJson(ctx.company.id)).toBe(rulesBefore);
  expect({
    bankRule: await db.bankRule.count({ where: { companyId: ctx.company.id } }),
    entityContext: await db.entityContext.count({ where: { companyId: ctx.company.id } }),
    auditLog: await db.auditLog.count({ where: { companyId: ctx.company.id } }),
    glAccount: await db.glAccount.count({ where: { companyId: ctx.company.id } }),
  }).toEqual(countsBefore);
  expect(await db.glAccount.count({ where: { companyId: ctx.company.id, code: { startsWith: '9301-' } } })).toBe(0);
  // No financial write and no generic transaction write either.
  expect(await financialSnapshot(ctx.company.id)).toBe(before);
  expect(writeCalls).toEqual([]);
  expect(rawCalls.filter((call) => !/pg_advisory_xact_lock/i.test(call.sql))).toEqual([]);
});
