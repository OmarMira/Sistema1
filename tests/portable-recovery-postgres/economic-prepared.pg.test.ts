import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createAuditLogWithRetry } from '@/lib/audit';
import { requestContext } from '@/lib/context-storage';
import { db } from '@/lib/db';
import { computeAuditHash, verifyAuditChain } from '@/lib/journal-hash';
import { authorizeSuggestionPattern, confirmEconomicExplanation, suggestEconomicMeaning } from '@/memory/economic-explanation';
import {
  createTestBankAccount, createTestBankStatement, createTestBankTransaction,
  createTestCompany, createTestCompanyMember, createTestGlAccount, createTestJournalEntry, createTestUser,
} from '../helpers/factories';

const entity = 'EconomicSuggestionEmission';
const token = process.env.ECONOMIC_PREPARED_PG_OWNER;
// The shared config also serves the portable recovery suite, which provisions
// a different cluster and deliberately does not set this runner marker.
const pgTest = it.runIf(Boolean(token));
let blocker: PrismaClient;
let prepare: typeof import('@/memory/economic-prepared').prepareEconomicSuggestion;
beforeAll(async () => {
  if (!token) return;
  const url = new URL(process.env.DATABASE_URL ?? '');
  const directory = process.env.ECONOMIC_PREPARED_PG_DATA;
  if (!/^[a-f0-9]{32}$/.test(token) || !directory || url.username !== `economic_${token}` ||
      url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || Number(url.port) < 49152 ||
      !url.port || url.pathname !== '/accountexpress_bootstraptest') {
    throw new Error('Use run-economic-prepared.mjs to provision a guarded local cluster');
  }
  const [identity] = await db.$queryRaw<Array<{ directory: string; port: string; name: string; owner: string; user: string; instance: string }>>`
    SELECT current_setting('data_directory') AS directory, current_setting('port') AS port,
           current_database() AS name, pg_get_userbyid(datdba) AS owner, current_user AS user,
           current_setting('economic_prepared.owner') AS instance
    FROM pg_database WHERE datname = current_database()`;
  expect(identity).toMatchObject({ port: url.port, name: 'accountexpress_bootstraptest',
    owner: url.username, user: url.username, instance: token });
  expect(realpathSync(identity.directory)).toBe(realpathSync(directory));
  blocker = new PrismaClient();
  ({ prepareEconomicSuggestion: prepare } = await import('@/memory/economic-prepared'));
});
afterAll(async () => {
  if (token) await Promise.all([blocker?.$disconnect(), db.$disconnect()]);
});

const description = 'Synthetic regular payment | evidence';
const rows = () => db.auditLog.findMany({ orderBy: { id: 'asc' } });
const financial = () => db.$queryRaw`
  SELECT
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM "BankTransaction" t) AS movements,
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM "BankStatement" t) AS statements,
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM "BankAccount" t) AS accounts,
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM "BankRule" t) AS rules,
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM "RuleApplyRecord" t) AS applications,
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM "JournalEntry" t) AS entries,
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM "JournalLine" t) AS lines,
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM "GlAccount" t) AS ledger`;

async function account(companyId: string) {
  const gl = await createTestGlAccount({ companyId, code: randomUUID(), name: 'Synthetic cash' });
  const bank = await createTestBankAccount(companyId, gl.id);
  const statement = await createTestBankStatement(companyId, bank.id);
  const movement = (amount: number) => createTestBankTransaction(companyId, statement.id,
    { amount, description, date: '2025-03-11' });
  return { gl, bank, movement };
}

async function fixture() {
  const tenant = await createTestCompany('Synthetic original');
  const foreign = await createTestCompany('Synthetic foreign');
  const actor = await createTestUser(`${randomUUID()}@example.test`);
  const other = await createTestUser(`${randomUUID()}@example.test`);
  const membership = await createTestCompanyMember(actor.id, tenant.id);
  await createTestCompanyMember(other.id, tenant.id);
  await createTestCompanyMember(actor.id, foreign.id);
  const main = await account(tenant.id);
  const outside = await (await account(foreign.id)).movement(-42);
  const target = await main.movement(-42);
  const debit = await main.movement(-12);
  const credit = await main.movement(12);
  await db.bankRule.create({ data: { companyId: tenant.id, name: 'Synthetic rule', conditionType: 'contains', conditionValue: description } });
  await createTestJournalEntry(tenant.id, { date: '2025-03-11', description: 'Synthetic entry', lines: [
    { glAccountId: main.gl.id, debit: 12, credit: 0 }, { glAccountId: main.gl.id, debit: 0, credit: 12 },
  ] });
  const as = <T>(fn: () => Promise<T>, companyId = tenant.id, userId = actor.id) => requestContext.run({ companyId, userId }, fn);
  const histories = await as(async () => {
    const histories = [];
    // Fixture writes use Serializable; keep them sequential so SSI conflicts
    // cannot obscure the audit-writer races that the tests actually target.
    for (const [explanation, id, direction] of [
      ['Synthetic explanation A', debit.id, 'debit'], ['Synthetic explanation B', debit.id, 'debit'],
      ['Synthetic credit alternative', credit.id, 'credit'],
    ] as const) {
      const history = await confirmEconomicExplanation({ bankAccountId: main.bank.id, explanation, transactionIds: [id] });
      await authorizeSuggestionPattern({ explanationId: history.id, direction, description });
      histories.push(history);
    }
    return histories;
  });
  return { tenant, foreign, actor, other, membership, target, debit, outside, main, as, histories };
}

pgTest('persists the complete sealed server snapshot and returns the exact historical receipt without recalculation', async () => {
  const f = await fixture();
  const input = { movementId: f.target.id, retryKey: 'synthetic-history' };
  const invoke = () => f.as(() => prepare(input));
  const expected = await f.as(() => suggestEconomicMeaning({ transactionId: input.movementId }));
  expect(expected).toMatchObject({ status: 'pending', reason: 'conflict', movement: { bankAccountId: f.main.bank.id, amount: '-42.00' } });
  expect(expected.candidates).toHaveLength(2);
  expect(expected.directionExclusions).toHaveLength(1);
  for (const { support } of [...expected.candidates, ...expected.directionExclusions]) {
    expect(support).toEqual([expect.objectContaining({ explanationVersionId: expect.any(String),
      permissions: [expect.objectContaining({ permissionVersionId: expect.any(String) })], evidence: [expect.any(Object)] })]);
  }
  const finances = await financial();
  const result = await invoke();
  const row = await db.auditLog.findUniqueOrThrow({ where: { id: result.id } });
  const scope = { companyId: f.tenant.id, actorId: f.actor.id, recipientId: f.actor.id, movementId: f.target.id };
  expect(result).toMatchObject({ ...scope, status: 'PREPARED', suggestion: expected });
  expect(row).toMatchObject({ entity, action: 'PREPARED', entityId: f.target.id,
    companyId: f.tenant.id, userId: f.actor.id, hash: computeAuditHash(row) });
  expect(JSON.parse(row.details!)).toMatchObject({ ...scope, suggestion: expected, requestFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(await financial()).toEqual(finances);

  await db.memoryItem.updateMany({ where: { id: { in: f.histories.map(x => x.id) } }, data: { status: 'forgotten' } });
  expect(await f.as(() => suggestEconomicMeaning({ transactionId: input.movementId }))).not.toEqual(expected);
  // A retry must not even read the suggestion histories. NOWAIT on acquisition
  // makes fixture contention fail quickly; a recalculating retry hits its own tx timeout.
  const auditBefore = await rows();
  await blocker.$transaction(async tx => {
    await tx.$executeRaw`LOCK TABLE "MemoryItem" IN ACCESS EXCLUSIVE MODE NOWAIT`;
    expect(await invoke()).toStrictEqual(result);
  }, { timeout: 12_000 });
  expect(await rows()).toStrictEqual(auditBefore);
  expect(await financial()).toEqual(finances);
});

pgTest('rejects malformed requests, key reuse for another movement, and unauthorized replays; isolates scopes', async () => {
  const f = await fixture();
  const input = { movementId: f.target.id, retryKey: 'same-key-across-scopes' };
  const invoke = () => f.as(() => prepare(input));
  const pristine = await rows();
  for (const invalid of [null, [], {}, { ...input, actorId: f.other.id }, { ...input, companyId: f.foreign.id },
    { ...input, recipientId: f.other.id }, { ...input, suggestion: {} }, { ...input, retryKey: 5 },
    { ...input, retryKey: ' ' }, { ...input, retryKey: 'x'.repeat(1000) }, { ...input, movementId: 'x'.repeat(201) }]) {
    await expect(f.as(() => prepare(invalid as typeof input))).rejects.toMatchObject({ statusCode: 400 });
  }
  expect(await rows()).toStrictEqual(pristine);
  const first = await invoke();
  const before = await rows();
  await expect(f.as(() => prepare({ ...input, movementId: f.debit.id }))).rejects.toMatchObject({ statusCode: 409 });
  await expect(prepare(input)).rejects.toMatchObject({ statusCode: 403 });
  await expect(f.as(() => prepare(input), f.foreign.id)).rejects.toThrow('Movement not found');
  await expect(f.as(() => prepare({ ...input, retryKey: 'foreign', movementId: f.outside.id }))).rejects.toThrow('Movement not found');
  await db.companyMember.update({ where: { id: f.membership.id }, data: { role: 'viewer' } });
  await expect(invoke()).rejects.toMatchObject({ statusCode: 403 });
  await db.companyMember.update({ where: { id: f.membership.id }, data: { role: 'company_admin' } });
  const entitlement = { companyId_moduleKey: { companyId: f.tenant.id, moduleKey: 'banking' } };
  await db.companyModuleEntitlement.update({ where: entitlement, data: { enabled: false } });
  await expect(invoke()).rejects.toMatchObject({ code: 'MODULE_NOT_ENTITLED' });
  await db.companyModuleEntitlement.update({ where: entitlement, data: { enabled: true } });
  await db.bankTransaction.update({ where: { id: f.target.id }, data: { companyId: f.foreign.id } });
  await expect(invoke()).rejects.toThrow('Movement not found');
  await db.bankTransaction.update({ where: { id: f.target.id }, data: { companyId: null } });
  expect(await rows()).toStrictEqual(before);
  const other = await f.as(() => prepare(input), f.tenant.id, f.other.id);
  const foreign = await f.as(() => prepare({ ...input, movementId: f.outside.id }), f.foreign.id);
  expect(other).toMatchObject({ companyId: f.tenant.id, recipientId: f.other.id, actorId: f.other.id });
  expect(foreign).toMatchObject({ companyId: f.foreign.id, recipientId: f.actor.id, movementId: f.outside.id });
  expect(new Set([first.id, other.id, foreign.id]).size).toBe(3);
  expect(await invoke()).toStrictEqual(first);
});

pgTest('fails closed on unsealed, tampered, or validly sealed wrong-scope collisions', async () => {
  const f = await fixture();
  const input = { movementId: f.target.id, retryKey: 'collision' };
  const invoke = () => f.as(() => prepare(input));
  const original = await invoke();
  const where = { id: original.id };
  const row = await db.auditLog.findUniqueOrThrow({ where });
  const wrongRecipient = { ...row, details: JSON.stringify({ ...JSON.parse(row.details!), recipientId: f.other.id }) };
  const wrongCompany = { ...row, companyId: f.foreign.id };
  try {
    for (const data of [{ hash: null }, { details: '{}', hash: row.hash },
      { details: wrongRecipient.details, hash: computeAuditHash(wrongRecipient) },
      { companyId: wrongCompany.companyId, hash: computeAuditHash(wrongCompany) }]) {
      await db.auditLog.update({ where, data: { details: row.details, companyId: row.companyId, ...data } });
      const before = await rows();
      await expect(invoke()).rejects.toMatchObject({ statusCode: 409 });
      expect(await rows()).toStrictEqual(before);
    }
  } finally {
    await db.auditLog.update({ where, data: { details: row.details, hash: row.hash, companyId: row.companyId } });
  }
});

pgTest('serializes repeated insert races with a normal writer on three distinct waiting PostgreSQL backends', async () => {
  const f = await fixture();
  const finances = await financial();
  const startCount = (await rows()).length;
  for (let n = 0; n < 4; n++) {
    const input = { movementId: f.target.id, retryKey: `race-${n}` };
    const invoke = (movementId = input.movementId) => f.as(() => prepare({ ...input, movementId }));
    const competingMovement = n === 3 ? f.debit.id : input.movementId;
    let completed: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await blocker.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('audit:chain-tail', 0))`;
        completed = Promise.allSettled([invoke(), invoke(competingMovement), createAuditLogWithRetry({
          companyId: f.foreign.id, userId: f.actor.id, entity: 'SyntheticNormalWriter', action: 'PROOF',
        })]);
        let backends = 0;
        for (let attempt = 0; attempt < 100 && backends < 3; attempt++) {
          const [row] = await tx.$queryRaw<Array<{ count: number }>>`
            SELECT count(DISTINCT waiter.pid)::int AS count FROM pg_locks holder JOIN pg_locks waiter
              USING (locktype, database, classid, objid, objsubid)
            WHERE holder.pid = pg_backend_pid() AND holder.locktype = 'advisory' AND holder.granted AND NOT waiter.granted`;
          backends = row.count;
          if (backends < 3) await delay(25);
        }
        expect(backends).toBe(3);
      }, { timeout: 8_000 });
    } finally {
      await completed;
    }
    const [first, second, normal] = (await completed)!;
    expect(normal.status).toBe('fulfilled');
    if (n === 3) {
      const accepted = [first, second].find(x => x.status === 'fulfilled');
      const denied = [first, second].find(x => x.status === 'rejected');
      expect(accepted).toBeDefined();
      expect(denied?.reason).toMatchObject({ statusCode: 409 });
    } else {
      expect(first.status).toBe('fulfilled');
      expect(second).toStrictEqual(first);
    }
  }
  const all = await rows();
  expect(all.length).toBe(startCount + 8);
  expect(all.filter(x => x.entity === entity && x.companyId === f.tenant.id)).toHaveLength(4);
  expect(all.filter(x => x.entity === 'SyntheticNormalWriter' && x.companyId === f.foreign.id)).toHaveLength(4);
  for (const row of all.filter(row => row.hash !== null)) expect(row.hash).toBe(computeAuditHash(row));
  expect(await verifyAuditChain()).toMatchObject({ valid: true, members: all.filter(row => row.hash !== null).length });
  expect(await financial()).toEqual(finances);
});

pgTest('rolls back the insert when an actual PostgreSQL trigger rejects the seal update', async () => {
  const f = await fixture();
  const input = { movementId: f.target.id, retryKey: 'rollback' };
  const invoke = () => f.as(() => prepare(input));
  const before = await rows();
  const finances = await financial();
  await db.$executeRaw`CREATE FUNCTION reject_prepared_seal() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.entity = 'EconomicSuggestionEmission' AND OLD.hash IS NULL AND NEW.hash IS NOT NULL THEN
        RAISE EXCEPTION 'synthetic seal update rejected';
      END IF;
      RETURN NEW;
    END $$`;
  await db.$executeRaw`CREATE TRIGGER reject_prepared_seal BEFORE UPDATE OF hash ON "AuditLog"
    FOR EACH ROW EXECUTE FUNCTION reject_prepared_seal()`;
  try {
    await expect(invoke()).rejects.toThrow('synthetic seal update rejected');
    expect(await rows()).toStrictEqual(before);
  } finally {
    await db.$executeRaw`DROP TRIGGER reject_prepared_seal ON "AuditLog"`;
    await db.$executeRaw`DROP FUNCTION reject_prepared_seal()`;
  }
  const result = await invoke();
  expect(await rows()).toHaveLength(before.length + 1);
  const row = await db.auditLog.findUniqueOrThrow({ where: { id: result.id } });
  expect(row.hash).toBe(computeAuditHash(row));
  expect(await verifyAuditChain()).toMatchObject({ valid: true });
  expect(await financial()).toEqual(finances);
});
