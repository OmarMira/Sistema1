import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { PrismaClient, type AuditLog, type Prisma } from '@prisma/client';
import { NextRequest } from 'next/server';
import type { RouteContext } from '@/lib/api-handler';
import { createSession } from '@/lib/sessions';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createAuditLogWithRetry } from '@/lib/audit';
import { requestContext } from '@/lib/context-storage';
import { db } from '@/lib/db';
import { computeAuditHash, verifyAuditChain } from '@/lib/journal-hash';
import { authorizeSuggestionPattern, confirmEconomicExplanation, correctEconomicExplanation, suggestEconomicMeaning } from '@/memory/economic-explanation';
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
  const base = (globalThis as unknown as { prisma: PrismaClient<Prisma.PrismaClientOptions, 'query'> }).prisma;
  base.$on('query', event => historyQueries?.push({ query: event.query, duration: event.duration }));
  ({ prepareEconomicSuggestion: prepare } = await import('@/memory/economic-prepared'));
});
afterAll(async () => {
  if (token) await Promise.all([blocker?.$disconnect(), db.$disconnect()]);
});

const routeModules = import.meta.glob<{ POST: (request: NextRequest, context: RouteContext) => Promise<Response> }>(
  '../../src/app/api/banks/economic/*/route.ts',
);

type EconomicStage = 'prepared' | 'delivered' | 'presented';

async function postEconomic(stage: EconomicStage, selector: URLSearchParams, session: string | null, body: string,
  extraHeaders: Record<string, string> = {}) {
  const load = routeModules[`../../src/app/api/banks/economic/${stage}/route.ts`];
  expect(load, `${stage} route should exist`).toBeDefined();
  const { POST } = await load();
  const response = await POST(new NextRequest(`http://127.0.0.1/api/banks/economic/${stage}?${selector}`, {
    method: 'POST', body, headers: { 'content-type': 'application/json',
      ...(session ? { authorization: `Bearer ${session}` } : {}), ...extraHeaders },
  }), { params: Promise.resolve({}) });
  expect(response.headers.get('content-type')).toContain('application/json');
  return { status: response.status, body: await response.json() };
}

pgTest('economic POST routes return direct sealed receipts, ordinal candidates and exact retries without financial writes', async () => {
  const { acknowledgeEconomicSuggestion, economicCandidateId } = await import('@/memory/economic-delivered');
  const { presentEconomicSuggestion } = await import('@/memory/economic-presented');
  const f = await fixture(true);
  const session = await createSession(f.actor.id);
  const selector = new URLSearchParams({ companyId: f.tenant.id });
  const post = (stage: EconomicStage, body: object) => postEconomic(stage, selector, session, JSON.stringify(body));
  const input = { movementId: f.target.id, retryKey: 'route-lifecycle' };
  const [before, finances] = await Promise.all([rows(), financial()]);
  const prepared = await post('prepared', input);
  expect(prepared.status).toBe(200);
  const source = await f.as(() => prepare(input));
  const candidateIds = source.suggestion.candidates.map((_, ordinal) => economicCandidateId(source.id, ordinal));
  expect(candidateIds).toHaveLength(3);
  expect(prepared.body).toStrictEqual({ ...source, candidateIds });
  const delivery = { emissionId: source.id, candidateIds: candidateIds.slice(0, 2).reverse() };
  const presentation = { emissionId: source.id, candidateIds: candidateIds.slice(1, 2) };
  await blocker.$transaction(async tx => {
    await tx.$executeRaw`LOCK TABLE "MemoryItem" IN ACCESS EXCLUSIVE MODE NOWAIT`;
    expect(await post('prepared', input)).toStrictEqual(prepared);
    const delivered = await post('delivered', delivery);
    expect(delivered.status).toBe(200);
    expect(delivered.body).toStrictEqual(await f.as(() => acknowledgeEconomicSuggestion(delivery)));
    const presented = await post('presented', presentation);
    expect(presented.status).toBe(200);
    expect(presented.body).toStrictEqual(await f.as(() => presentEconomicSuggestion(presentation)));
    expect(await post('delivered', delivery)).toStrictEqual(delivered);
    expect(await post('presented', presentation)).toStrictEqual(presented);
    const after = await rows();
    expect(after).toHaveLength(before.length + 3);
    for (const receipt of [prepared.body, delivered.body, presented.body]) {
      const row = after.find(row => row.id === receipt.id)!;
      expect(row).toMatchObject({ entity, action: receipt.status, companyId: f.tenant.id,
        userId: f.actor.id, hash: computeAuditHash(row) });
    }
  }, { timeout: 12_000 });
  expect(await financial()).toStrictEqual(finances);
});

pgTest.each(['prepared', 'delivered', 'presented'] as const)('%s POST rejects invalid requests and scopes without changing stored data', async stage => {
  const f = await deliveryFixture();
  await f.deliver();
  const session = await createSession(f.actor.id);
  const otherSession = await createSession(f.other.id);
  const selector = new URLSearchParams({ companyId: f.tenant.id });
  const foreignSelector = new URLSearchParams({ companyId: f.foreign.id });
  const input = stage === 'prepared' ? { movementId: f.target.id, retryKey: 'route-rejection' } : f.input;
  const json = JSON.stringify(input);
  const invalidInput = {
    prepared: 'Invalid economic suggestion preparation input',
    delivered: 'Invalid economic suggestion acknowledgement input',
    presented: 'Invalid economic suggestion presentation input',
  }[stage];
  const notFound = stage === 'prepared' ? 'Movement not found' : 'Economic suggestion emission not found';
  const [before, finances] = await Promise.all([rows(), financial()]);
  const expectError = async (promise: ReturnType<typeof postEconomic>, status: number, code: string, error: string) => {
    expect(await promise).toStrictEqual({ status, body: { error, code } });
  };
  await expectError(postEconomic(stage, selector, null, json), 401, 'UNAUTHORIZED', 'Unauthorized');
  await expectError(postEconomic(stage, new URLSearchParams(), session, json, { 'x-company-id': f.tenant.id }),
    400, 'VALIDATION_ERROR', 'companyId is required');
  const duplicateSelector = new URLSearchParams([['companyId', f.tenant.id], ['companyId', f.foreign.id]]);
  await expectError(postEconomic(stage, duplicateSelector, session, json),
    400, 'VALIDATION_ERROR', 'companyId must be specified once');
  await expectError(postEconomic(stage, selector, session, '{'), 400, 'VALIDATION_ERROR', 'Invalid JSON body');
  await expectError(postEconomic(stage, selector, session, JSON.stringify({ ...input, recipientId: f.other.id })),
    400, 'VALIDATION_ERROR', invalidInput);
  await expectError(postEconomic(stage, foreignSelector, otherSession, json), 403, 'FORBIDDEN', 'Forbidden');
  await expectError(postEconomic(stage, foreignSelector, session, json), 404, 'NOT_FOUND', notFound);
  if (stage !== 'prepared') {
    await expectError(postEconomic(stage, selector, otherSession, json), 404, 'NOT_FOUND', notFound);
  }
  expect(await rows()).toStrictEqual(before);
  expect(await financial()).toStrictEqual(finances);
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

async function fixture(includeThirdDebit = false) {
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
      ...(includeThirdDebit ? [['Synthetic explanation C', debit.id, 'debit']] as const : []),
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

async function deliveryFixture() {
  const { acknowledgeEconomicSuggestion, economicCandidateId } = await import('@/memory/economic-delivered');
  const f = await fixture();
  const source = await f.as(() => prepare({ movementId: f.target.id, retryKey: 'delivery-source' }));
  const candidateIds = source.suggestion.candidates.map((_, i) => economicCandidateId(source.id, i));
  expect(candidateIds).toHaveLength(2);
  expect(source.suggestion.directionExclusions).toHaveLength(1);
  const input = { emissionId: source.id, candidateIds };
  const deliver = (request = input) => f.as(() => acknowledgeEconomicSuggestion(request));
  return { ...f, source, input, deliver, economicCandidateId, acknowledgeEconomicSuggestion };
}

pgTest('DELIVERED seals one canonical receipt, preserves its first timestamp, and never refreshes PREPARED or finances', async () => {
  const f = await deliveryFixture();
  const { candidateIds, emissionId } = f.input;
  const preparedRow = await db.auditLog.findUniqueOrThrow({ where: { id: emissionId } });
  const finances = await financial();
  const auditBefore = await rows();
  expect(f.source.suggestion.candidates.map((_, i) => f.economicCandidateId(emissionId, i))).toEqual(candidateIds);
  expect(new Set(candidateIds).size).toBe(2);
  const reversed = { emissionId, candidateIds: [...candidateIds].sort().reverse() };
  // Acceptance and replay must use stored candidates, not recalculate them.
  await blocker.$transaction(async tx => {
    await tx.$executeRaw`LOCK TABLE "MemoryItem" IN ACCESS EXCLUSIVE MODE NOWAIT`;
    const receipt = await f.deliver(reversed);
    const row = await db.auditLog.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(receipt).toMatchObject({ emissionId, status: 'DELIVERED', companyId: f.tenant.id,
      actorId: f.actor.id, recipientId: f.actor.id, candidateIds: [...candidateIds].sort(), deliveredAt: row.createdAt.toISOString() });
    expect(row).toMatchObject({ entity, action: 'DELIVERED', entityId: emissionId,
      companyId: f.tenant.id, userId: f.actor.id, hash: computeAuditHash(row) });
    expect(JSON.parse(row.details!)).toMatchObject({ format: 1, emissionId, preparedHash: preparedRow.hash,
      companyId: f.tenant.id, actorId: f.actor.id, recipientId: f.actor.id,
      candidateIds: [...candidateIds].sort(), deliveredAt: receipt.deliveredAt });
    expect(await f.deliver()).toStrictEqual(receipt);
    await expect(f.deliver({ emissionId, candidateIds: candidateIds.slice(0, 1) })).rejects.toMatchObject({ statusCode: 409 });
    const all = await rows();
    expect(all).toHaveLength(auditBefore.length + 1);
    expect(all.filter(existing => existing.id !== row.id)).toStrictEqual(auditBefore);
  }, { timeout: 12_000 });
  expect(await f.as(() => prepare({ movementId: f.target.id, retryKey: 'delivery-source' }))).toStrictEqual(f.source);
  expect(await db.auditLog.findUniqueOrThrow({ where: { id: emissionId } })).toStrictEqual(preparedRow);
  expect(await financial()).toStrictEqual(finances);
});

pgTest('DELIVERED rejects extra input, duplicates, foreign ordinal namespaces and direction exclusions', async () => {
  const f = await deliveryFixture();
  const { emissionId, candidateIds } = f.input;
  const second = await f.as(() => prepare({ movementId: f.target.id, retryKey: 'other-delivery-source' }));
  expect(second.suggestion).toStrictEqual(f.source.suggestion);
  const secondId = f.economicCandidateId(second.id, 0);
  expect(candidateIds).not.toContain(secondId);
  const before = await rows();
  for (const invalid of [null, [], {}, { ...f.input, deliveredAt: '2026-01-01' }, { ...f.input, companyId: f.tenant.id },
    { ...f.input, recipientId: f.actor.id }, { ...f.input, actorId: f.actor.id }, { ...f.input, suggestion: f.source.suggestion },
    { ...f.input, emissionId: ` ${emissionId}` }, { emissionId, candidateIds: 'bad' }, { emissionId, candidateIds: [7] },
    { emissionId, candidateIds: [candidateIds[0], candidateIds[0]] }, { emissionId, candidateIds: [secondId] },
    { emissionId, candidateIds: [f.economicCandidateId(emissionId, candidateIds.length)] }]) {
    await expect(f.deliver(invalid as typeof f.input)).rejects.toMatchObject({ statusCode: 400 });
  }
  expect(await rows()).toStrictEqual(before);
  const unmatched = await createTestBankTransaction(f.tenant.id, f.target.statementId,
    { amount: -42, description: 'Synthetic unmatched payment', date: '2025-03-11' });
  const empty = await f.as(() => prepare({ movementId: unmatched.id, retryKey: 'empty-delivery-source' }));
  expect(empty.suggestion.candidates).toHaveLength(0);
  const emptyInput = { emissionId: empty.id, candidateIds: [] };
  const receipt = await f.deliver(emptyInput);
  expect(receipt.candidateIds).toEqual([]);
  expect(await f.deliver(emptyInput)).toStrictEqual(receipt);
});

pgTest('DELIVERED uniformly rejects missing, foreign, wrong-state and unverified source rows, including on replay', async () => {
  const f = await deliveryFixture();
  const { emissionId } = f.input;
  const where = { id: emissionId };
  const source = await db.auditLog.findUniqueOrThrow({ where });
  const details = JSON.parse(source.details!);
  const notFound = { statusCode: 404, code: 'NOT_FOUND', message: 'Economic suggestion emission not found' };
  const asOther = (companyId: string, userId: string) => f.as(() => f.acknowledgeEconomicSuggestion(f.input), companyId, userId);
  const scopedRefusals = async () => {
    await expect(f.deliver({ ...f.input, emissionId: 'missing-synthetic-emission' })).rejects.toMatchObject(notFound);
    await expect(asOther(f.foreign.id, f.actor.id)).rejects.toMatchObject(notFound);
    await expect(asOther(f.tenant.id, f.other.id)).rejects.toMatchObject(notFound);
  };
  const sourceRefusals = async () => {
    const signed = (data: Partial<typeof source>) => ({ ...data, hash: computeAuditHash({ ...source, ...data }) });
    for (const change of [{ hash: null }, { details: '{}' }, signed({ details: '{' }),
      signed({ action: 'OTHER' }), signed({ entity: 'SyntheticUnrelated' }), signed({ entityId: f.debit.id }),
      signed({ details: JSON.stringify({ ...details, extra: 1 }) }),
      signed({ details: JSON.stringify({ ...details, requestFingerprint: 'wrong' }) }),
      signed({ details: JSON.stringify({ ...details, actorId: f.other.id }) }),
      signed({ details: JSON.stringify({ ...details, companyId: f.foreign.id }) }),
      signed({ details: JSON.stringify({ ...details, recipientId: f.other.id }) }),
      signed({ details: JSON.stringify({ ...details, suggestion: { ...details.suggestion, extra: 1 } }) })]) {
      await db.auditLog.update({ where, data: change });
      try {
        const before = await rows();
        await expect(f.deliver()).rejects.toMatchObject(notFound);
        expect(await rows()).toStrictEqual(before);
      } finally {
        const { hash, details, action, entity, entityId } = source;
        await db.auditLog.update({ where, data: { hash, details, action, entity, entityId } });
      }
    }
  };
  const before = await rows();
  await scopedRefusals();
  await sourceRefusals();
  expect(await rows()).toStrictEqual(before);
  const receipt = await f.deliver();
  await scopedRefusals();
  await sourceRefusals();
  await expect(f.deliver({ ...f.input, emissionId: receipt.id })).rejects.toMatchObject(notFound);
  await expect(f.acknowledgeEconomicSuggestion(f.input)).rejects.toMatchObject({ statusCode: 403 });
  await db.companyMember.update({ where: { id: f.membership.id }, data: { role: 'viewer' } });
  await expect(f.deliver()).rejects.toMatchObject({ statusCode: 403 });
  await db.companyMember.update({ where: { id: f.membership.id }, data: { role: 'company_admin' } });
  const entitlement = { companyId_moduleKey: { companyId: f.tenant.id, moduleKey: 'banking' } };
  await db.companyModuleEntitlement.update({ where: entitlement, data: { enabled: false } });
  await expect(f.deliver()).rejects.toMatchObject({ code: 'MODULE_NOT_ENTITLED' });
  expect(await rows()).toHaveLength(before.length + 1);
});

pgTest('DELIVERED fails closed on a tampered receipt and on a validly resealed but changed PREPARED source', async () => {
  const f = await deliveryFixture();
  const receipt = await f.deliver();
  const where = { id: receipt.id };
  const row = await db.auditLog.findUniqueOrThrow({ where });
  const details = JSON.parse(row.details!);
  const timestamp = new Date(row.createdAt.getTime() + 10_000);
  const signed = (override: object) => {
    const data = { details: JSON.stringify({ ...details, ...override }) };
    return { ...data, hash: computeAuditHash({ ...row, ...data }) };
  };
  for (const change of [{ hash: null }, { details: '{}' }, { createdAt: timestamp },
    signed({ candidateIds: [...receipt.candidateIds].reverse() }), signed({ emissionId: 'another-emission' }),
    signed({ preparedHash: 'f'.repeat(64) }), signed({ recipientId: f.other.id }),
    signed({ deliveredAt: timestamp.toISOString() })]) {
    await db.auditLog.update({ where, data: change });
    try {
      if ('createdAt' in change) {
        expect((await db.auditLog.findUniqueOrThrow({ where })).hash).toBe(computeAuditHash(row));
      }
      const before = await rows();
      await expect(f.deliver()).rejects.toMatchObject({ statusCode: 409 });
      expect(await rows()).toStrictEqual(before);
    } finally {
      await db.auditLog.update({ where, data: { hash: row.hash, details: row.details, createdAt: row.createdAt } });
    }
  }
  const sourceWhere = { id: f.source.id };
  const original = await db.auditLog.findUniqueOrThrow({ where: sourceWhere });
  const changed = { ...original, details: JSON.stringify({ ...JSON.parse(original.details!), requestFingerprint: 'a'.repeat(64) }) };
  await db.auditLog.update({ where: sourceWhere, data: { details: changed.details, hash: computeAuditHash(changed) } });
  try {
    await expect(f.deliver()).rejects.toMatchObject({ statusCode: 409 });
  } finally {
    await db.auditLog.update({ where: sourceWhere, data: { details: original.details, hash: original.hash } });
  }
  expect(await f.deliver()).toStrictEqual(receipt);
});

pgTest('DELIVERED persists one winner under identical and conflicting sets alongside a normal audit writer', async () => {
  const f = await deliveryFixture();
  const finances = await financial();
  for (const same of [true, false]) {
    const source = same ? f.source : await f.as(() => prepare({ movementId: f.target.id, retryKey: 'delivery-conflict' }));
    const ids = source.suggestion.candidates.map((_, i) => f.economicCandidateId(source.id, i));
    const firstInput = { emissionId: source.id, candidateIds: ids };
    const secondInput = { emissionId: source.id, candidateIds: same ? [...ids].reverse() : ids.slice(0, 1) };
    const before = await rows();
    let completed: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await blocker.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('audit:chain-tail', 0))`;
        completed = Promise.allSettled([f.deliver(firstInput), f.deliver(secondInput), createAuditLogWithRetry({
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
    if (same) {
      expect(first.status).toBe('fulfilled');
      expect(second).toStrictEqual(first);
    } else {
      const winningInput = first.status === 'fulfilled' ? firstInput : secondInput;
      const winner = first.status === 'fulfilled' ? first : second;
      const loser = first.status === 'fulfilled' ? second : first;
      expect(winner.status).toBe('fulfilled');
      expect(loser).toMatchObject({ status: 'rejected', reason: { statusCode: 409 } });
      expect(await f.deliver(winningInput)).toStrictEqual((winner as PromiseFulfilledResult<unknown>).value);
    }
    const after = await rows();
    expect(after).toHaveLength(before.length + 2);
    expect(after.filter(row => row.action === 'DELIVERED' && row.entityId === source.id)).toHaveLength(1);
    expect(after.filter(row => before.some(existing => existing.id === row.id))).toStrictEqual(before);
    expect(await verifyAuditChain()).toMatchObject({ valid: true, members: after.filter(row => row.hash !== null).length });
  }
  expect(await financial()).toStrictEqual(finances);
});

pgTest('DELIVERED rejects a source edit committed while its transaction waits on that row', async () => {
  const f = await deliveryFixture();
  const before = await rows();
  const where = { id: f.source.id };
  const source = await db.auditLog.findUniqueOrThrow({ where });
  let result: Promise<PromiseSettledResult<unknown>[]> | undefined;
  try {
    await blocker.$transaction(async tx => {
      await tx.auditLog.update({ where, data: { details: '{}' } });
      result = Promise.allSettled([f.deliver()]);
      let waiting = false;
      for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
        const [row] = await tx.$queryRaw<Array<{ waiting: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM pg_stat_activity a WHERE pg_backend_pid() = ANY(pg_blocking_pids(a.pid))) AS waiting`;
        waiting = row.waiting;
        if (!waiting) await delay(25);
      }
      expect(waiting).toBe(true);
    }, { timeout: 8_000 });
    expect(await result).toMatchObject([{ status: 'rejected', reason: { statusCode: 404 } }]);
  } finally {
    await result;
    await db.auditLog.update({ where, data: { details: source.details } });
  }
  expect(await rows()).toStrictEqual(before);
});

pgTest('DELIVERED rolls back when the PostgreSQL trigger rejects the seal and leaves financial data and PREPARED unchanged', async () => {
  const f = await deliveryFixture();
  const before = await rows();
  const finances = await financial();
  await db.$executeRaw`CREATE FUNCTION reject_delivered_seal() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.entity = 'EconomicSuggestionEmission' AND OLD.action = 'DELIVERED' AND OLD.hash IS NULL AND NEW.hash IS NOT NULL THEN
        RAISE EXCEPTION 'synthetic delivery seal rejected';
      END IF;
      RETURN NEW;
    END $$`;
  await db.$executeRaw`CREATE TRIGGER reject_delivered_seal BEFORE UPDATE OF hash ON "AuditLog"
    FOR EACH ROW EXECUTE FUNCTION reject_delivered_seal()`;
  try {
    await expect(f.deliver()).rejects.toThrow('synthetic delivery seal rejected');
    expect(await rows()).toStrictEqual(before);
  } finally {
    await db.$executeRaw`DROP TRIGGER reject_delivered_seal ON "AuditLog"`;
    await db.$executeRaw`DROP FUNCTION reject_delivered_seal()`;
  }
  const receipt = await f.deliver();
  const after = await rows();
  expect(after.filter(row => row.id !== receipt.id)).toStrictEqual(before);
  expect(await verifyAuditChain()).toMatchObject({ valid: true });
  expect(await financial()).toStrictEqual(finances);
});

async function correctionFixture() {
  const f = await presentationFixture();
  const delivered = await f.deliver();
  const presented = await f.present();
  const explanationId = f.histories[0].id;
  const item = () => db.memoryItem.findUniqueOrThrow({ where: { id: explanationId },
    include: { versions: { orderBy: { versionNumber: 'asc' } } } });
  const original = await item();
  expect(original.versions).toHaveLength(1);
  const [v1] = original.versions;
  const request = { explanationId, bankAccountId: f.main.bank.id, baseVersionId: v1.id,
    explanation: 'Synthetic corrected meaning', reason: 'Synthetic human correction reason' };
  const correct = (input = request) => f.as(() => correctEconomicExplanation(input));
  const permissions = () => db.memoryItem.findMany({ where: { companyId: f.tenant.id, type: 'economic_suggestion_permission' },
    orderBy: { id: 'asc' }, include: { versions: { orderBy: { versionNumber: 'asc' } } } });
  const suggest = () => f.as(() => suggestEconomicMeaning({ transactionId: f.target.id }));
  return { ...f, delivered, presented, item, original, v1, request, correct, permissions, suggest };
}

pgTest('CORRECTION appends an exact version chain without rewriting receipts, finances or consent', async () => {
  const f = await correctionFixture();
  const priorSuggestion = await f.suggest();
  const oldSupport = priorSuggestion.candidates.flatMap(c => c.support).find(s => s.explanationVersionId === f.v1.id)!;
  expect(oldSupport.permissions).toHaveLength(1);
  const [oldPermissions, auditBefore, finances] = await Promise.all([f.permissions(), rows(), financial()]);
  const corrected = await f.correct();
  const { versions, ...current } = await f.item();
  const [v1, v2] = versions;
  expect(versions).toHaveLength(2);
  expect(v1).toStrictEqual(f.v1);
  expect(v2).toMatchObject({ itemId: current.id, versionNumber: 2, content: current.content });
  expect(corrected).toMatchObject({ explanationId: current.id, versionId: v2.id });
  expect(JSON.parse(v2.content)).toStrictEqual({ ...JSON.parse(v1.content), explanation: f.request.explanation });
  const { versions: _versions, ...originalItem } = f.original;
  expect(current).toStrictEqual({ ...originalItem, content: v2.content, updatedAt: v2.createdAt });
  const binding = { actorId: f.actor.id, correctedAt: v2.createdAt.toISOString(), reason: f.request.reason,
    baseVersionId: v1.id, versionId: v2.id };
  expect(v2.snapshot).toMatchObject({ id: current.id, content: v2.content, correction: binding });
  const auditAfter = await rows();
  const additions = auditAfter.filter(row => !auditBefore.some(old => old.id === row.id));
  expect(additions).toHaveLength(1);
  const [audit] = additions;
  expect(audit).toMatchObject({ entity, action: 'CORRECTED', entityId: current.id, companyId: f.tenant.id,
    userId: f.actor.id, hash: computeAuditHash(audit) });
  expect(JSON.parse(audit.details!)).toMatchObject(binding);
  expect(auditAfter.filter(row => row.id !== audit.id)).toStrictEqual(auditBefore);
  expect(await verifyAuditChain()).toMatchObject({ valid: true });
  expect(await f.as(() => prepare({ movementId: f.target.id, retryKey: 'presentation' }))).toMatchObject({ suggestion: priorSuggestion });
  expect(await f.deliver()).toStrictEqual(f.delivered);
  expect(await f.present()).toStrictEqual(f.presented);
  expect(await f.permissions()).toStrictEqual(oldPermissions);
  expect((await f.suggest()).candidates).toStrictEqual(priorSuggestion.candidates.filter(c =>
    !c.support.some(s => s.explanationId === current.id)));
  const newPermission = await f.as(() => authorizeSuggestionPattern({ explanationId: current.id, direction: 'debit', description }));
  const afterConsent = await f.permissions();
  expect(afterConsent.filter(p => p.id !== newPermission.id)).toStrictEqual(oldPermissions);
  const newPermissionVersion = afterConsent.find(p => p.id === newPermission.id)!.versions[0];
  expect((await f.suggest()).candidates.find(c => c.explanation === f.request.explanation)).toStrictEqual({
    explanation: f.request.explanation, support: [{ explanationId: current.id, explanationVersionId: v2.id,
      evidence: oldSupport.evidence, permissions: [{ permissionId: newPermission.id, permissionVersionId: newPermissionVersion.id }] }],
  });
  for (const input of [f.request, { ...f.request, explanation: 'Changed intent on stale V1' },
    { ...f.request, baseVersionId: newPermissionVersion.id }]) {
    await expect(f.correct(input)).rejects.toMatchObject({ statusCode: 409 });
  }
  expect(await f.item()).toStrictEqual({ ...current, versions });
  expect(await rows()).toStrictEqual(auditAfter);
  const next = await f.correct({ ...f.request, baseVersionId: v2.id, explanation: 'Synthetic third meaning' });
  const { versions: [storedV1, storedV2, v3] } = await f.item();
  expect([storedV1, storedV2]).toStrictEqual(versions);
  expect(v3).toMatchObject({ id: next.versionId, versionNumber: 3,
    snapshot: { correction: { baseVersionId: v2.id, versionId: next.versionId } } });
  expect(await financial()).toStrictEqual(finances);
});

pgTest('CORRECTION rejects non-exact input, unauthorized scopes and inconsistent stored sources', async () => {
  const f = await correctionFixture();
  const before = await rows();
  const permission = (await f.permissions())[0];
  for (const input of [{ ...f.request, baseVersionId: undefined }, { ...f.request, baseVersionId: ' ' + f.v1.id },
    { ...f.request, evidence: [] }, { ...f.request, actorId: f.other.id }, { ...f.request, companyId: f.foreign.id }]) {
    await expect(f.correct(input as typeof f.request)).rejects.toMatchObject({ statusCode: 400 });
  }
  await expect(correctEconomicExplanation(f.request)).rejects.toMatchObject({ statusCode: 403 });
  await expect(f.as(() => correctEconomicExplanation(f.request), f.foreign.id)).rejects.toMatchObject({ statusCode: 404 });
  const { bankAccountId } = await db.bankStatement.findUniqueOrThrow({ where: { id: f.outside.statementId } });
  await expect(f.correct({ ...f.request, bankAccountId })).rejects.toMatchObject({ statusCode: 404 });
  await expect(f.correct({ ...f.request, explanationId: permission.id, baseVersionId: permission.versions[0].id }))
    .rejects.toMatchObject({ statusCode: 404 });
  const membership = { id: f.membership.id };
  await db.companyMember.update({ where: membership, data: { role: 'viewer' } });
  await expect(f.correct()).rejects.toMatchObject({ statusCode: 403 });
  await db.companyMember.update({ where: membership, data: { role: 'company_admin' } });
  const entitlement = { companyId_moduleKey: { companyId: f.tenant.id, moduleKey: 'banking' } };
  await db.companyModuleEntitlement.update({ where: entitlement, data: { enabled: false } });
  await expect(f.correct()).rejects.toMatchObject({ code: 'MODULE_NOT_ENTITLED' });
  await db.companyModuleEntitlement.update({ where: entitlement, data: { enabled: true } });
  const where = { id: f.original.id };
  const { sourceName, status, content, updatedAt } = f.original;
  await db.memoryItem.update({ where, data: { status: 'forgotten' } });
  await expect(f.correct()).rejects.toMatchObject({ statusCode: 404 });
  await db.memoryItem.update({ where, data: { status, sourceName: 'synthetic unrelated source' } });
  await expect(f.correct()).rejects.toMatchObject({ statusCode: 404 });
  await db.memoryItem.update({ where, data: { sourceName, content: '{}' } });
  await expect(f.correct()).rejects.toMatchObject({ statusCode: 409 });
  await db.memoryVersion.update({ where: { id: f.v1.id }, data: { content: '{}' } });
  await expect(f.correct()).rejects.toMatchObject({ statusCode: 409 });
  await db.memoryItem.update({ where, data: { content, updatedAt } });
  await db.memoryVersion.update({ where: { id: f.v1.id }, data: { content: f.v1.content } });
  expect(await f.item()).toStrictEqual(f.original);
  expect(await rows()).toStrictEqual(before);
});

pgTest('CORRECTION allows one successor with independent PostgreSQL sessions waiting on audit and item locks', async () => {
  const f = await correctionFixture();
  const before = await rows();
  const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
  try {
    await blocker.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('audit:chain-tail', 0))`;
      const awaitWaiter = async (blockedBy: number, queryFragment: string) => {
        for (let attempt = 0; attempt < 100; attempt++) {
          await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`;
          const [row] = await tx.$queryRaw<Array<{ pid: number }>>`
            SELECT pid FROM pg_stat_activity WHERE ${blockedBy}::int = ANY(pg_blocking_pids(pid))
              AND wait_event_type = 'Lock' AND query LIKE ${'%' + queryFragment + '%'}`;
          if (row) return row.pid;
          await delay(20);
        }
        throw new Error(`No PostgreSQL waiter for ${queryFragment}`);
      };
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      pending.push(Promise.allSettled([f.correct()]));
      const winner = await awaitWaiter(pid, 'pg_advisory_xact_lock');
      pending.push(Promise.allSettled([f.correct({ ...f.request, explanation: 'Competing synthetic intent' })]));
      const loser = await awaitWaiter(winner, 'FOR UPDATE');
      expect(new Set([pid, winner, loser]).size).toBe(3);
    }, { timeout: 8_000 });
  } finally {
    await Promise.all(pending);
  }
  const [[winner], [loser]] = await Promise.all(pending);
  expect(winner.status).toBe('fulfilled');
  expect(loser).toMatchObject({ status: 'rejected', reason: { statusCode: 409 } });
  const { versions, content } = await f.item();
  expect(versions).toHaveLength(2);
  expect(versions[0]).toStrictEqual(f.v1);
  expect(versions[1]).toMatchObject({ versionNumber: 2, content });
  expect(JSON.parse(content).explanation).toBe(f.request.explanation);
  const after = await rows();
  expect(after).toHaveLength(before.length + 1);
  expect(after.filter(row => row.action !== 'CORRECTED' || row.entityId !== f.original.id)).toStrictEqual(before);
});

pgTest('CORRECTION rolls back the item, appended version and audit when PostgreSQL rejects sealing', async () => {
  const f = await correctionFixture();
  const [before, permissions, finances] = await Promise.all([rows(), f.permissions(), financial()]);
  await db.$executeRaw`CREATE FUNCTION reject_correction_seal() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.entity = 'EconomicSuggestionEmission' AND OLD.action = 'CORRECTED' AND OLD.hash IS NULL AND NEW.hash IS NOT NULL THEN
        IF NOT EXISTS (SELECT 1 FROM "MemoryItem" i JOIN "MemoryVersion" v ON i.id = v."itemId"
          WHERE i.id = OLD."entityId" AND v."versionNumber" = 2 AND i.content = v.content) THEN
          RAISE EXCEPTION 'synthetic correction not staged before seal';
        END IF;
        RAISE EXCEPTION 'synthetic correction seal rejected';
      END IF;
      RETURN NEW;
    END $$`;
  await db.$executeRaw`CREATE TRIGGER reject_correction_seal BEFORE UPDATE OF hash ON "AuditLog"
    FOR EACH ROW EXECUTE FUNCTION reject_correction_seal()`;
  try {
    await expect(f.correct()).rejects.toThrow('synthetic correction seal rejected');
    expect(await f.item()).toStrictEqual(f.original);
    expect(await rows()).toStrictEqual(before);
    expect(await f.permissions()).toStrictEqual(permissions);
    expect(await financial()).toStrictEqual(finances);
  } finally {
    await db.$executeRaw`DROP TRIGGER reject_correction_seal ON "AuditLog"`;
    await db.$executeRaw`DROP FUNCTION reject_correction_seal()`;
  }
  await f.correct();
  expect((await f.item()).versions).toHaveLength(2);
  expect(await verifyAuditChain()).toMatchObject({ valid: true });
});

async function withdrawalFixture() {
  const f = await correctionFixture();
  const support = (await f.suggest()).candidates.flatMap(c => c.support).find(s => s.explanationVersionId === f.v1.id)!;
  const { permissionId, permissionVersionId } = support.permissions[0];
  const request = { permissionId, permissionVersionId, bankAccountId: f.main.bank.id, reason: 'Synthetic withdrawal' };
  const { withdrawSuggestionPermission } = await import('@/memory/economic-explanation');
  const withdraw = (companyId = f.tenant.id) => f.as(() => withdrawSuggestionPermission(request), companyId);
  return { ...f, withdraw, permissionId, permissionVersionId };
}

pgTest('WITHDRAW retires one grant once and preserves historical receipts and financial records', async () => {
  const f = await withdrawalFixture();
  const [before, permissions, finances] = await Promise.all([rows(), f.permissions(), financial()]);
  await expect(f.withdraw(f.foreign.id)).rejects.toMatchObject({ statusCode: 404 });
  await db.companyMember.update({ where: { id: f.membership.id }, data: { role: 'viewer' } });
  await expect(f.withdraw()).rejects.toMatchObject({ statusCode: 403 });
  await db.companyMember.update({ where: { id: f.membership.id }, data: { role: 'company_admin' } });
  expect(await f.permissions()).toStrictEqual(permissions);
  expect(await rows()).toStrictEqual(before);
  const results = await Promise.all([f.withdraw(), f.withdraw()]);
  expect(results.map(r => r.changed).sort()).toEqual([false, true]);
  const after = await rows();
  const audit = after.find(r => r.action === 'PERMISSION_WITHDRAWN' && r.entityId === f.permissionId)!;
  expect(audit.userId).toBe(f.actor.id);
  expect(JSON.parse(audit.details!)).toMatchObject({ reason: 'Synthetic withdrawal', permissionId: f.permissionId,
    permissionVersionId: f.permissionVersionId, explanationId: f.original.id, explanationVersionId: f.v1.id,
    withdrawnAt: expect.any(String) });
  expect(after.filter(r => r.id !== audit.id)).toStrictEqual(before);
  const active = await f.permissions();
  expect(active.filter(p => p.id !== f.permissionId)).toStrictEqual(permissions.filter(p => p.id !== f.permissionId));
  expect(active.find(p => p.id === f.permissionId)).toMatchObject({ status: 'forgotten', versions: permissions.find(p => p.id === f.permissionId)!.versions });
  expect((await f.suggest()).candidates.flatMap(c => c.support.flatMap(s => s.permissions)).map(p => p.permissionId)).not.toContain(f.permissionId);
  expect(await f.item()).toStrictEqual(f.original);
  expect(await financial()).toStrictEqual(finances);
  expect(await verifyAuditChain()).toMatchObject({ valid: true });
});

pgTest('WITHDRAW rolls back on audit failure and withdrawing stale V1 cannot authorize V2', async () => {
  const f = await withdrawalFixture();
  const v2 = await f.correct();
  const [before, permissions, explanation] = await Promise.all([rows(), f.permissions(), f.item()]);
  await db.$executeRaw`CREATE FUNCTION reject_withdrawal() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic withdrawal rejected'; END $$`;
  await db.$executeRaw`CREATE TRIGGER reject_withdrawal BEFORE INSERT ON "AuditLog" FOR EACH ROW
    WHEN (NEW.action = 'PERMISSION_WITHDRAWN') EXECUTE FUNCTION reject_withdrawal()`;
  try {
    await expect(f.withdraw()).rejects.toThrow('synthetic withdrawal rejected');
    expect(await rows()).toStrictEqual(before);
    expect(await f.permissions()).toStrictEqual(permissions);
  } finally {
    await db.$executeRaw`DROP TRIGGER reject_withdrawal ON "AuditLog"`;
    await db.$executeRaw`DROP FUNCTION reject_withdrawal()`;
  }
  await f.withdraw();
  expect(await f.item()).toStrictEqual(explanation);
  expect((await f.suggest()).candidates.flatMap(c => c.support.map(s => s.explanationVersionId))).not.toContain(v2.versionId);
});

const explanationWithdrawalAction = 'EXPLANATION_WITHDRAWN';

async function explanationWithdrawalFixture() {
  const f = await correctionFixture();
  const v1Suggestion = await f.suggest();
  const { versionId } = await f.correct();
  const explanationId = f.original.id;
  const grant = await f.as(() => authorizeSuggestionPattern({ explanationId, direction: 'debit', description }));
  const request = { explanationId, bankAccountId: f.main.bank.id, baseVersionId: versionId, reason: 'Synthetic explanation withdrawal' };
  const { withdrawEconomicExplanation } = await import('@/memory/economic-explanation');
  const withdraw = (input = request, companyId = f.tenant.id) => f.as(async () => withdrawEconomicExplanation(input), companyId);
  const histories = () => db.memoryItem.findMany({ where: { companyId: { in: [f.tenant.id, f.foreign.id] },
    type: 'economic_explanation', id: { not: explanationId } }, orderBy: { id: 'asc' },
    include: { versions: { orderBy: { versionNumber: 'asc' } } } });
  const direct = () => f.as(() => suggestEconomicMeaning({ transactionId: f.debit.id }));
  const futureCredit = await f.main.movement(9);
  const opposite = () => f.as(() => suggestEconomicMeaning({ transactionId: futureCredit.id }));
  return { ...f, v1Suggestion, grant, request, withdraw, histories, direct, opposite, withdrawEconomicExplanation };
}

async function expectExplanationWithdrawalAudit(f: Awaited<ReturnType<typeof explanationWithdrawalFixture>>,
  before: Awaited<ReturnType<typeof rows>>) {
  const after = await rows();
  const additions = after.filter(row => !before.some(old => old.id === row.id));
  expect(additions).toHaveLength(1);
  const [audit] = additions;
  const item = await f.item();
  expect(audit).toMatchObject({ entity, action: explanationWithdrawalAction, entityId: item.id,
    companyId: f.tenant.id, userId: f.actor.id, hash: computeAuditHash(audit) });
  expect(JSON.parse(audit.details!)).toStrictEqual({ format: 1, ...f.request, actorId: f.actor.id,
    withdrawnAt: item.updatedAt.toISOString() });
  expect(after.filter(row => row.id !== audit.id)).toStrictEqual(before);
  expect(await verifyAuditChain()).toMatchObject({ valid: true });
  return after;
}

pgTest('EXPLANATION WITHDRAWAL suppresses old and new knowledge for direct and future reuse without erasing history', async () => {
  const f = await explanationWithdrawalFixture();
  const { explanationId, baseVersionId } = f.request;
  const [item, permissions, histories, finances, audit, direct, future, opposite] = await Promise.all([
    f.item(), f.permissions(), f.histories(), financial(), rows(), f.direct(), f.suggest(), f.opposite(),
  ]);
  const ownSupport = (list: readonly { support: { explanationId: string }[] }[]) =>
    list.flatMap(c => c.support).filter(s => s.explanationId === explanationId);
  const [oldSupport] = f.v1Suggestion.candidates.flatMap(c => c.support).filter(s => s.explanationId === explanationId);
  expect(oldSupport).toMatchObject({ explanationVersionId: f.v1.id, permissions: [{ permissionId: expect.any(String) }] });
  const oldGrantId = oldSupport.permissions[0].permissionId;
  expect(item.versions.map(v => v.id)).toStrictEqual([f.v1.id, baseVersionId]);
  expect(permissions.filter(p => [oldGrantId, f.grant.id].includes(p.id)).map(p => p.status)).toStrictEqual(['active', 'active']);
  expect(direct).toMatchObject({ status: 'pending', reason: 'conflict' });
  expect(ownSupport(direct.candidates)).toMatchObject([{ explanationVersionId: baseVersionId, permissions: [] }]);
  expect(ownSupport(future.candidates)).toMatchObject([{ explanationVersionId: baseVersionId, permissions: [{ permissionId: f.grant.id }] }]);
  expect(ownSupport(opposite.directionExclusions)).toMatchObject([{ explanationVersionId: baseVersionId, permissions: [{ permissionId: f.grant.id }] }]);

  expect(await f.withdraw()).toStrictEqual({ explanationId, baseVersionId, changed: true });
  const withdrawn = await f.item();
  expect(withdrawn).toStrictEqual({ ...item, status: 'forgotten', updatedAt: withdrawn.updatedAt });
  const withoutWithdrawn = <T extends { support: { explanationId: string }[] }>(list: readonly T[]) =>
    list.filter(c => !c.support.some(s => s.explanationId === explanationId));
  expect(await f.direct()).toStrictEqual({ ...direct, candidates: withoutWithdrawn(direct.candidates) });
  expect(await f.suggest()).toStrictEqual({ ...future, candidates: withoutWithdrawn(future.candidates) });
  expect(await f.opposite()).toStrictEqual({ ...opposite, directionExclusions: withoutWithdrawn(opposite.directionExclusions) });
  await expect(f.as(() => authorizeSuggestionPattern({ explanationId, direction: 'debit', description }))).rejects
    .toThrow('Active versioned explanation required');
  const after = await expectExplanationWithdrawalAudit(f, audit);

  expect(await f.withdraw({ ...f.request, reason: 'Synthetic retry cannot replace the first reason' }))
    .toStrictEqual({ explanationId, baseVersionId, changed: false });
  await expect(f.withdraw({ ...f.request, baseVersionId: f.v1.id })).rejects.toMatchObject({ statusCode: 409 });
  expect(await f.item()).toStrictEqual(withdrawn);
  expect(await f.permissions()).toStrictEqual(permissions);
  expect(await f.histories()).toStrictEqual(histories);
  expect(await financial()).toStrictEqual(finances);
  expect(await f.as(() => prepare({ movementId: f.target.id, retryKey: 'presentation' })))
    .toMatchObject({ suggestion: f.v1Suggestion });
  expect(await f.deliver()).toStrictEqual(f.delivered);
  expect(await f.present()).toStrictEqual(f.presented);
  expect(await rows()).toStrictEqual(after);
});

pgTest('EXPLANATION WITHDRAWAL rejects unauthorized scope, stale versions, and invalid provenance without writes', async () => {
  const f = await explanationWithdrawalFixture();
  const [item, permissions, histories, before, finances] = await Promise.all([f.item(), f.permissions(), f.histories(), rows(), financial()]);
  await expect(Promise.resolve().then(() => f.withdrawEconomicExplanation(f.request))).rejects.toMatchObject({ statusCode: 403 });
  await expect(f.withdraw(f.request, f.foreign.id)).rejects.toMatchObject({ statusCode: 404 });
  const { bankAccountId } = await db.bankStatement.findUniqueOrThrow({ where: { id: f.outside.statementId } });
  await expect(f.withdraw({ ...f.request, bankAccountId })).rejects.toMatchObject({ statusCode: 404 });
  await expect(f.withdraw({ ...f.request, explanationId: f.grant.id })).rejects.toMatchObject({ statusCode: 404 });
  const membership = { id: f.membership.id };
  await db.companyMember.update({ where: membership, data: { role: 'viewer' } });
  await expect(f.withdraw()).rejects.toMatchObject({ statusCode: 403 });
  await db.companyMember.update({ where: membership, data: { role: 'company_admin' } });
  const entitlement = { companyId_moduleKey: { companyId: f.tenant.id, moduleKey: 'banking' } };
  await db.companyModuleEntitlement.update({ where: entitlement, data: { enabled: false } });
  await expect(f.withdraw()).rejects.toMatchObject({ code: 'MODULE_NOT_ENTITLED' });
  await db.companyModuleEntitlement.update({ where: entitlement, data: { enabled: true } });
  await expect(f.withdraw({ ...f.request, baseVersionId: ` ${f.request.baseVersionId}` })).rejects.toMatchObject({ statusCode: 400 });
  await expect(f.withdraw({ ...f.request, baseVersionId: f.v1.id })).rejects.toMatchObject({ statusCode: 409 });
  await expect(f.withdraw({ ...f.request, baseVersionId: permissions.find(p => p.id === f.grant.id)!.versions[0].id }))
    .rejects.toMatchObject({ statusCode: 409 });
  const where = { id: item.id };
  await db.memoryItem.update({ where, data: { sourceName: 'synthetic unrelated source' } });
  await expect(f.withdraw()).rejects.toMatchObject({ statusCode: 404 });
  await db.memoryItem.update({ where, data: { sourceName: item.sourceName, content: '{}' } });
  await expect(f.withdraw()).rejects.toMatchObject({ statusCode: 409 });
  await db.memoryItem.update({ where, data: { content: item.content, updatedAt: item.updatedAt } });
  const latest = item.versions[1];
  await db.memoryVersion.update({ where: { id: latest.id }, data: { content: f.v1.content } });
  await expect(f.withdraw()).rejects.toMatchObject({ statusCode: 409 });
  await db.memoryVersion.update({ where: { id: latest.id }, data: { content: latest.content } });
  expect(await f.item()).toStrictEqual(item);
  expect(await f.permissions()).toStrictEqual(permissions);
  expect(await f.histories()).toStrictEqual(histories);
  expect(await rows()).toStrictEqual(before);
  expect(await financial()).toStrictEqual(finances);
});

for (const ordering of ['two withdrawals', 'correction first', 'withdrawal first'] as const) {
  pgTest(`EXPLANATION WITHDRAWAL serializes overlapping item and audit locks: ${ordering}`, async () => {
    const f = await explanationWithdrawalFixture();
    const [before, item, permissions] = await Promise.all([rows(), f.item(), f.permissions()]);
    const correction = () => f.correct({ ...f.request, explanation: 'Synthetic concurrent correction' });
    const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
    try {
      await blocker.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('audit:chain-tail', 0))`;
        const awaitWaiter = async (blockedBy: number, queryFragment: string) => {
          for (let attempt = 0; attempt < 100; attempt++) {
            await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`;
            const [row] = await tx.$queryRaw<Array<{ pid: number }>>`
              SELECT pid FROM pg_stat_activity WHERE ${blockedBy}::int = ANY(pg_blocking_pids(pid))
                AND wait_event_type = 'Lock' AND query LIKE ${'%' + queryFragment + '%'}`;
            if (row) return row.pid;
            await delay(20);
          }
          throw new Error(`No PostgreSQL waiter for ${queryFragment}`);
        };
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
        pending.push(Promise.allSettled([ordering === 'correction first' ? correction() : f.withdraw()]));
        const winner = await awaitWaiter(pid, 'pg_advisory_xact_lock');
        pending.push(Promise.allSettled([ordering === 'withdrawal first' ? correction() : f.withdraw()]));
        const loser = await awaitWaiter(winner, 'FOR UPDATE');
        expect(new Set([pid, winner, loser]).size).toBe(3);
      }, { timeout: 8_000 });
    } finally {
      await Promise.all(pending);
    }
    const [[winner], [loser]] = await Promise.all(pending);
    const current = await f.item();
    expect(await f.permissions()).toStrictEqual(permissions);
    if (ordering === 'correction first') {
      expect(winner).toMatchObject({ status: 'fulfilled', value: { explanationId: item.id, versionId: current.versions[2]?.id } });
      expect(loser).toMatchObject({ status: 'rejected', reason: { statusCode: 409 } });
      expect(current.status).toBe('active');
      expect(current.versions).toHaveLength(3);
      expect(current.versions.slice(0, 2)).toStrictEqual(item.versions);
      const after = await rows();
      const additions = after.filter(row => !before.some(old => old.id === row.id));
      expect(additions).toHaveLength(1);
      expect(additions[0]).toMatchObject({ action: 'CORRECTED', entityId: item.id, hash: computeAuditHash(additions[0]) });
      expect(after.filter(row => row.id !== additions[0].id)).toStrictEqual(before);
      expect(await verifyAuditChain()).toMatchObject({ valid: true });
    } else {
      const receipt = { explanationId: item.id, baseVersionId: f.request.baseVersionId };
      expect(winner).toStrictEqual({ status: 'fulfilled', value: { ...receipt, changed: true } });
      if (ordering === 'two withdrawals') {
        expect(loser).toStrictEqual({ status: 'fulfilled', value: { ...receipt, changed: false } });
      } else {
        expect(loser).toMatchObject({ status: 'rejected', reason: { statusCode: 404 } });
      }
      expect(current).toStrictEqual({ ...item, status: 'forgotten', updatedAt: current.updatedAt });
      await expectExplanationWithdrawalAudit(f, before);
    }
  }, 15_000);
}

pgTest('EXPLANATION WITHDRAWAL rolls back status and audit when PostgreSQL rejects the seal update', async () => {
  const f = await explanationWithdrawalFixture();
  const [item, permissions, histories, finances, audit, direct, future] = await Promise.all([
    f.item(), f.permissions(), f.histories(), financial(), rows(), f.direct(), f.suggest(),
  ]);
  await db.$executeRaw`CREATE FUNCTION reject_explanation_withdrawal_seal() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.entity = 'EconomicSuggestionEmission' AND OLD.action = 'EXPLANATION_WITHDRAWN' AND OLD.hash IS NULL AND NEW.hash IS NOT NULL THEN
        IF NOT EXISTS (SELECT 1 FROM "MemoryItem" WHERE id = OLD."entityId" AND status = 'forgotten') THEN
          RAISE EXCEPTION 'synthetic explanation withdrawal status not staged before seal';
        END IF;
        RAISE EXCEPTION 'synthetic explanation withdrawal seal rejected';
      END IF;
      RETURN NEW;
    END $$`;
  await db.$executeRaw`CREATE TRIGGER reject_explanation_withdrawal_seal BEFORE UPDATE OF hash ON "AuditLog"
    FOR EACH ROW EXECUTE FUNCTION reject_explanation_withdrawal_seal()`;
  try {
    await expect(f.withdraw()).rejects.toThrow('synthetic explanation withdrawal seal rejected');
    expect(await f.item()).toStrictEqual(item);
    expect(await f.permissions()).toStrictEqual(permissions);
    expect(await f.histories()).toStrictEqual(histories);
    expect(await financial()).toStrictEqual(finances);
    expect(await rows()).toStrictEqual(audit);
    expect(await f.direct()).toStrictEqual(direct);
    expect(await f.suggest()).toStrictEqual(future);
  } finally {
    await db.$executeRaw`DROP TRIGGER reject_explanation_withdrawal_seal ON "AuditLog"`;
    await db.$executeRaw`DROP FUNCTION reject_explanation_withdrawal_seal()`;
  }
  expect(await f.withdraw()).toMatchObject({ changed: true });
  await expectExplanationWithdrawalAudit(f, audit);
});

async function presentationFixture() {
  const { presentEconomicSuggestion } = await import('@/memory/economic-presented');
  const { acknowledgeEconomicSuggestion, economicCandidateId } = await import('@/memory/economic-delivered');
  const f = await fixture(true);
  const source = await f.as(() => prepare({ movementId: f.target.id, retryKey: 'presentation' }));
  const ids = source.suggestion.candidates.map((_, i) => economicCandidateId(source.id, i));
  expect(ids).toHaveLength(3);
  const [a, b, c] = ids;
  const input = { emissionId: source.id, candidateIds: [c, a] };
  const present = (request = input) => f.as(() => presentEconomicSuggestion(request));
  const deliver = (candidateIds = ids) => f.as(() => acknowledgeEconomicSuggestion({ emissionId: source.id, candidateIds }));
  return { ...f, a, b, c, ids, input, present, deliver, presentEconomicSuggestion, economicCandidateId };
}

pgTest('PRESENTED seals and replays A/C from delivered A/B/C without changing sources or finances', async () => {
  const f = await presentationFixture();
  const delivery = await f.deliver();
  expect(delivery.candidateIds).toEqual([...f.ids].sort());
  const before = await rows();
  const finances = await financial();
  const preparedRow = before.find(row => row.id === f.input.emissionId)!;
  const deliveredRow = before.find(row => row.id === delivery.id)!;
  const receipt = await blocker.$transaction(async tx => {
    await tx.$executeRaw`LOCK TABLE "MemoryItem" IN ACCESS EXCLUSIVE MODE NOWAIT`;
    const first = await f.present();
    expect(await f.present({ ...f.input, candidateIds: [f.a, f.c] })).toStrictEqual(first);
    await expect(f.present({ ...f.input, candidateIds: [f.a, f.b] })).rejects.toMatchObject({ statusCode: 409 });
    return first;
  }, { timeout: 12_000 });
  const row = await db.auditLog.findUniqueOrThrow({ where: { id: receipt.id } });
  const binding = { emissionId: preparedRow.id, deliveryId: deliveredRow.id,
    companyId: f.tenant.id, actorId: f.actor.id, recipientId: f.actor.id,
    candidateIds: [f.a, f.c].sort(), presentedAt: row.createdAt.toISOString() };
  expect(receipt).toMatchObject({ ...binding, status: 'PRESENTED', id: expect.stringMatching(/^economic-suggestion-presented:v1:[a-f0-9]{64}$/) });
  expect(row).toMatchObject({ entity, action: 'PRESENTED', entityId: preparedRow.id,
    companyId: f.tenant.id, userId: f.actor.id, hash: computeAuditHash(row) });
  expect(JSON.parse(row.details!)).toStrictEqual({ format: 1, ...binding,
    preparedHash: preparedRow.hash, deliveredHash: deliveredRow.hash });
  expect((await rows()).filter(existing => existing.id !== receipt.id)).toStrictEqual(before);
  expect(await financial()).toStrictEqual(finances);
});

pgTest('PRESENTED rejects missing delivery, genuinely prepared but undelivered IDs, and foreign IDs or scope', async () => {
  const f = await presentationFixture();
  const absent = await rows();
  const finances = await financial();
  await expect(f.present()).rejects.toMatchObject({ statusCode: 404, message: 'Economic suggestion delivery not found' });
  expect(await rows()).toStrictEqual(absent);
  const delivered = await f.deliver([f.a, f.c]);
  expect(delivered.candidateIds).not.toContain(f.b);
  const other = await f.as(() => prepare({ movementId: f.target.id, retryKey: 'foreign-alternative' }));
  const before = await rows();
  for (const input of [null, [], {}, { ...f.input, emissionId: ` ${f.input.emissionId}` },
    { ...f.input, emissionId: delivered.id }, { ...f.input, candidateIds: [7] },
    { ...f.input, candidateIds: [f.a, f.a] }, { ...f.input, candidateIds: [f.a, f.b] },
    { ...f.input, candidateIds: [f.a, f.economicCandidateId(other.id, 0)] }, { ...f.input, deliveryId: delivered.id },
    { ...f.input, actorId: f.actor.id }, { ...f.input, recipientId: f.actor.id },
    { ...f.input, companyId: f.tenant.id }, { ...f.input, presentedAt: new Date().toISOString() }]) {
    await expect(f.present(input as typeof f.input)).rejects.toMatchObject({ statusCode: 400 });
  }
  await expect(f.as(() => f.presentEconomicSuggestion(f.input), f.tenant.id, f.other.id)).rejects.toMatchObject({ statusCode: 404 });
  await expect(f.as(() => f.presentEconomicSuggestion(f.input), f.foreign.id)).rejects.toMatchObject({ statusCode: 404 });
  await expect(f.presentEconomicSuggestion(f.input)).rejects.toMatchObject({ statusCode: 403 });
  expect(await rows()).toStrictEqual(before);
  const receipt = await f.present();
  expect(receipt.candidateIds).toEqual([f.a, f.c].sort());
  expect((await rows()).filter(row => row.id !== receipt.id)).toStrictEqual(before);
  expect(await financial()).toStrictEqual(finances);
});

pgTest('PRESENTED fails closed on tampered, wrong-scope, or replaced DELIVERED, including on replay', async () => {
  const f = await presentationFixture();
  const delivered = await f.deliver();
  const where = { id: delivered.id };
  const row = await db.auditLog.findUniqueOrThrow({ where });
  const original = { details: row.details, hash: row.hash, action: row.action, companyId: row.companyId };
  const signed = (change: Partial<typeof original>) => ({ ...change, hash: computeAuditHash({ ...row, ...change }) });
  const details = JSON.parse(row.details!);
  const rejectChange = async (change: Partial<typeof original>) => {
    await db.auditLog.update({ where, data: change });
    try {
      const before = await rows();
      await expect(f.present()).rejects.toMatchObject({ statusCode: 409 });
      expect(await rows()).toStrictEqual(before);
    } finally {
      await db.auditLog.update({ where, data: original });
    }
  };
  for (const change of [{ hash: null }, { details: '{}' }, signed({ action: 'OTHER' }),
    signed({ companyId: f.foreign.id }), signed({ details: JSON.stringify({ ...details, recipientId: f.other.id }) }),
    signed({ details: JSON.stringify({ ...details, preparedHash: 'f'.repeat(64) }) }),
    signed({ details: JSON.stringify({ ...details, candidateIds: [...delivered.candidateIds].reverse() }) })]) {
    await rejectChange(change);
  }
  const receipt = await f.present();
  const stored = await rows();
  // Valid delivery containing A/C, but no longer the exact delivery that was presented.
  await rejectChange(signed({ details: JSON.stringify({ ...details, candidateIds: [f.a, f.c].sort() }) }));
  expect(await f.present()).toStrictEqual(receipt);
  expect(await rows()).toStrictEqual(stored);
});

pgTest('PRESENTED waits for DELIVERED and rejects tampering committed by its lock holder', async () => {
  const f = await presentationFixture();
  const delivery = await f.deliver();
  const before = await rows();
  const where = { id: delivery.id };
  const deliveryRow = before.find(row => row.id === delivery.id)!;
  let outcome: Promise<PromiseSettledResult<unknown>[]> | undefined;
  try {
    await blocker.$transaction(async tx => {
      await tx.auditLog.update({ where, data: { details: '{}' } });
      outcome = Promise.allSettled([f.present()]);
      let waiting = false;
      for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
        const [row] = await tx.$queryRaw<Array<{ waiting: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM pg_stat_activity a WHERE pg_backend_pid() = ANY(pg_blocking_pids(a.pid))) AS waiting`;
        waiting = row.waiting;
        if (!waiting) await delay(25);
      }
      expect(waiting).toBe(true);
    }, { timeout: 8_000 });
    expect(await outcome).toMatchObject([{ status: 'rejected', reason: { statusCode: 409 } }]);
  } finally {
    await outcome;
    await db.auditLog.update({ where, data: { details: deliveryRow.details } });
  }
  expect(await rows()).toStrictEqual(before);
});

pgTest('PRESENTED verifies winners of identical and incompatible PK races with an ordinary audit writer', async () => {
  for (const same of [true, false]) {
    const f = await presentationFixture();
    await f.deliver();
    const finances = await financial();
    const right = { ...f.input, candidateIds: same ? [f.a, f.c] : [f.a, f.b] };
    const before = await rows();
    let completed: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await blocker.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('audit:chain-tail', 0))`;
        completed = Promise.allSettled([f.present(), f.present(right), createAuditLogWithRetry({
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
    if (same) {
      expect(first.status).toBe('fulfilled');
      expect(second).toStrictEqual(first);
    } else {
      const [winner, loser, winningInput] = first.status === 'fulfilled' ? [first, second, f.input] : [second, first, right];
      expect(winner.status).toBe('fulfilled');
      expect(loser).toMatchObject({ status: 'rejected', reason: { statusCode: 409 } });
      expect(await f.present(winningInput)).toStrictEqual((winner as PromiseFulfilledResult<unknown>).value);
    }
    const after = await rows();
    expect(after).toHaveLength(before.length + 2);
    expect(after.filter(row => row.action === 'PRESENTED' && row.entityId === f.input.emissionId)).toHaveLength(1);
    expect(after.filter(row => before.some(existing => existing.id === row.id))).toStrictEqual(before);
    expect(await verifyAuditChain()).toMatchObject({ valid: true, members: after.filter(row => row.hash !== null).length });
    expect(await financial()).toStrictEqual(finances);
  }
});

pgTest('PRESENTED rolls back atomically when PostgreSQL rejects its seal update', async () => {
  const f = await presentationFixture();
  await f.deliver();
  const before = await rows();
  const finances = await financial();
  await db.$executeRaw`CREATE FUNCTION reject_presented_seal() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.entity = 'EconomicSuggestionEmission' AND OLD.action = 'PRESENTED' AND OLD.hash IS NULL AND NEW.hash IS NOT NULL THEN
        RAISE EXCEPTION 'synthetic presentation seal rejected';
      END IF;
      RETURN NEW;
    END $$`;
  await db.$executeRaw`CREATE TRIGGER reject_presented_seal BEFORE UPDATE OF hash ON "AuditLog"
    FOR EACH ROW EXECUTE FUNCTION reject_presented_seal()`;
  try {
    await expect(f.present()).rejects.toThrow('synthetic presentation seal rejected');
    expect(await rows()).toStrictEqual(before);
    expect(await financial()).toStrictEqual(finances);
  } finally {
    await db.$executeRaw`DROP TRIGGER reject_presented_seal ON "AuditLog"`;
    await db.$executeRaw`DROP FUNCTION reject_presented_seal()`;
  }
  const receipt = await f.present();
  expect((await rows()).filter(row => row.id !== receipt.id)).toStrictEqual(before);
  expect(await verifyAuditChain()).toMatchObject({ valid: true });
  expect(await financial()).toStrictEqual(finances);
});

const historyReader = async () => (await import('@/memory/economic-history')).readEconomicSuggestionHistory;

let historyQueries: Array<{ query: string; duration: number }> | undefined;
type HistoryResult = Awaited<ReturnType<Awaited<ReturnType<typeof historyReader>>>>;
async function measureHistory(label: string, read: () => Promise<HistoryResult>, maxSql: number) {
  const queries = historyQueries = [] as NonNullable<typeof historyQueries>;
  const start = performance.now();
  const memory = process.memoryUsage();
  try { return await read(); }
  finally {
    historyQueries = undefined;
    const end = process.memoryUsage();
    console.log('HISTORY proof', { label, ms: Math.round(performance.now() - start), sql: queries.length,
      sqlMs: queries.reduce((sum, q) => sum + q.duration, 0),
      walk: queries.filter(q => q.query.includes('WITH RECURSIVE')).length,
      rssMiB: [memory.rss, end.rss].map(bytes => Math.round(bytes / 1048576)),
      heapMiB: [memory.heapUsed, end.heapUsed].map(bytes => Math.round(bytes / 1048576)) });
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.length).toBeLessThanOrEqual(maxSql);
  }
}

pgTest('HISTORY distinguishes every receipt stage, preserves ordered snapshots and writes nothing on repeated reads', async () => {
  const read = await historyReader();
  const f = await presentationFixture();
  const get = () => f.as(() => read({ emissionId: f.input.emissionId }));
  const source = await f.as(() => prepare({ movementId: f.target.id, retryKey: 'presentation' }));
  const check = async (expected: object) => {
    const before = await rows();
    const finances = await financial();
    const result = await get();
    expect(result).toMatchObject({ prepared: { ...source, candidateIds: f.ids,
      preparedAt: { status: 'unverifiable' }, retryKey: { status: 'unverifiable' } }, ...expected });
    expect(result.prepared.suggestion).toStrictEqual(source.suggestion);
    await blocker.$transaction(async tx => {
      await tx.$executeRaw`LOCK TABLE "MemoryItem", "MemoryVersion" IN ACCESS EXCLUSIVE MODE NOWAIT`;
      expect(await get()).toStrictEqual(result);
    }, { timeout: 12_000 });
    expect(await rows()).toStrictEqual(before);
    expect(await financial()).toStrictEqual(finances);
  };
  await check({ delivery: { status: 'absent' }, presentation: { status: 'absent' } });
  const delivered = await f.deliver();
  await check({ delivery: { status: 'delivered', receipt: delivered }, presentation: { status: 'absent' } });
  const presented = await f.present();
  await check({ presentation: { status: 'partial', receipt: presented, coverageOfPrepared: 'partial' } });
  expect((await get()).presentation).toStrictEqual({ status: 'partial', receipt: presented, coverageOfPrepared: 'partial' });

  const { acknowledgeEconomicSuggestion } = await import('@/memory/economic-delivered');
  const emptyMovement = await createTestBankTransaction(f.tenant.id, f.target.statementId,
    { amount: -42, description: 'Synthetic unmatched history', date: '2025-03-11' });
  for (const movementId of [f.target.id, emptyMovement.id]) {
    const prepared = await f.as(() => prepare({ movementId, retryKey: `history-full-${movementId}` }));
    const emissionId = prepared.id;
    const candidateIds = prepared.suggestion.candidates.map((_, i) => f.economicCandidateId(emissionId, i));
    const delivery = await f.as(() => acknowledgeEconomicSuggestion({ emissionId, candidateIds }));
    const presentation = await f.present({ emissionId, candidateIds });
    const result = await f.as(() => read({ emissionId }));
    expect(result.delivery).toStrictEqual({ status: 'delivered', receipt: delivery });
    expect(result.presentation).toStrictEqual({ status: 'presented', receipt: presentation, coverageOfPrepared: 'full' });
  }
});

pgTest('HISTORY keeps V1 receipts unchanged and reports only provably subsequent, bound lifecycle events', async () => {
  const read = await historyReader();
  const f = await withdrawalFixture();
  const get = () => f.as(() => read({ emissionId: f.input.emissionId }));
  const original = await get();
  const v2 = await f.correct();
  // A future grant was not in V1 and must not enter this history, even on the same item.
  const grant = await f.as(() => authorizeSuggestionPattern({ explanationId: f.original.id, direction: 'debit', description }));
  const grantVersion = (await f.permissions()).find(p => p.id === grant.id)!.versions[0];
  const { withdrawEconomicExplanation, withdrawSuggestionPermission } = await import('@/memory/economic-explanation');
  await f.as(() => withdrawSuggestionPermission({ permissionId: grant.id, permissionVersionId: grantVersion.id,
    bankAccountId: f.main.bank.id, reason: 'Unrelated V2 permission reason' }));
  await f.withdraw();
  await f.as(() => withdrawEconomicExplanation({ explanationId: f.original.id, baseVersionId: v2.versionId,
    bankAccountId: f.main.bank.id, reason: 'Synthetic withdrawn explanation reason' }));
  const before = await rows();
  const correction = before.find(row => row.action === 'CORRECTED' && row.entityId === f.original.id)!;
  const originalGrant = before.find(row => row.action === 'PERMISSION_WITHDRAWN' && row.entityId === f.permissionId)!;
  const retired = before.find(row => row.action === 'EXPLANATION_WITHDRAWN' && row.entityId === f.original.id)!;
  const finances = await financial();
  const memory = await Promise.all([f.item(), f.permissions()]);
  const { lifecycle, ...receiptHistory } = await get();
  const { lifecycle: beforeLifecycle, ...originalReceipts } = original;
  expect(receiptHistory).toStrictEqual(originalReceipts);
  expect(beforeLifecycle.events).toEqual([]);
  expect(lifecycle).toStrictEqual({ status: 'VERIFIED', events: [
    { action: 'CORRECTED', id: correction.id, explanationId: f.original.id, baseVersionId: f.v1.id,
      versionId: v2.versionId, correctedAt: JSON.parse(correction.details!).correctedAt },
    { action: 'PERMISSION_WITHDRAWN', id: originalGrant.id, permissionId: f.permissionId, permissionVersionId: f.permissionVersionId,
      explanationId: f.original.id, explanationVersionId: f.v1.id, withdrawnAt: JSON.parse(originalGrant.details!).withdrawnAt },
    { action: 'EXPLANATION_WITHDRAWN', id: retired.id, explanationId: f.original.id, baseVersionId: v2.versionId,
      withdrawnAt: JSON.parse(retired.details!).withdrawnAt },
  ] });
  expect(await get()).toStrictEqual({ ...receiptHistory, lifecycle });
  expect(await rows()).toStrictEqual(before);
  expect(await financial()).toStrictEqual(finances);
  expect(await Promise.all([f.item(), f.permissions()])).toStrictEqual(memory);

  const source = before.find(row => row.id === f.input.emissionId)!;
  await db.auditLog.update({ where: { id: source.id }, data: { createdAt: new Date('2099-01-01') } });
  try {
    expect(await get()).toStrictEqual({ ...receiptHistory, lifecycle });
  } finally {
    await db.auditLog.update({ where: { id: source.id }, data: { createdAt: source.createdAt } });
  }
  await db.auditLog.update({ where: { id: correction.id }, data: { details: '{}' } });
  try {
    const result = await get();
    expect(result.lifecycle).toStrictEqual({ status: 'INVALID', events: [] });
    expect(result.prepared).toStrictEqual(original.prepared);
  } finally {
    await db.auditLog.update({ where: { id: correction.id }, data: { details: correction.details } });
  }
});

pgTest('HISTORY counts the union of probed and authenticated links', async () => {
  const { countProofLinks } = await import('@/memory/economic-history');
  for (const [probe, expected] of [[['C', 'B', 'A'], 3], [['X', 'Y', 'A'], 5]] as const) {
    const unmatched = new Set<string>(probe);
    expect(countProofLinks(unmatched, ['A', 'B'], 0)).toBe(2 + unmatched.size);
    expect(countProofLinks(unmatched, ['C'], 2)).toBe(expected);
  }
});

pgTest('HISTORY authenticates a prior correction across 5001 links within the 10000-link budget', async () => {
  const f = await fixture();
  const explanationId = f.histories[0].id;
  const v1 = await db.memoryVersion.findFirstOrThrow({ where: { itemId: explanationId, versionNumber: 1 } });
  await f.as(() => correctEconomicExplanation({ explanationId, baseVersionId: v1.id, bankAccountId: f.main.bank.id,
    explanation: 'Synthetic distant V2', reason: 'Synthetic prior correction' }));
  await f.as(() => authorizeSuggestionPattern({ explanationId, direction: 'debit', description }));
  const prepared = await f.as(() => prepare({ movementId: f.target.id, retryKey: 'prior-budget' }));
  const source = await db.auditLog.findUniqueOrThrow({ where: { id: prepared.id } });
  const correction = await db.auditLog.findFirstOrThrow({ where: { entity, action: 'CORRECTED', entityId: explanationId } });
  expect(source.previousHash).toBe(correction.hash);
  expect(prepared.suggestion.candidates.flatMap(c => c.support).some(s => s.explanationId === explanationId)).toBe(true);
  const append = historyChain(correction);
  const bridges = Array.from({ length: 5000 }, () => append());
  const anchor = { ...source, previousHash: bridges[4999].hash };
  await insertHistory(bridges);
  await db.auditLog.update({ where: { id: source.id }, data: { previousHash: anchor.previousHash, hash: computeAuditHash(anchor) } });
  const read = await historyReader();
  expect((await f.as(() => read({ emissionId: source.id }))).lifecycle).toStrictEqual({ status: 'VERIFIED', events: [] });
});

pgTest('HISTORY refuses a prior correction whose ancestry path is missing a link', async () => {
  const f = await fixture();
  const explanationId = f.histories[0].id;
  const v1 = await db.memoryVersion.findFirstOrThrow({ where: { itemId: explanationId, versionNumber: 1 } });
  await f.as(() => correctEconomicExplanation({ explanationId, baseVersionId: v1.id, bankAccountId: f.main.bank.id,
    explanation: 'Synthetic distant V2', reason: 'Synthetic prior correction' }));
  await f.as(() => authorizeSuggestionPattern({ explanationId, direction: 'debit', description }));
  const prepared = await f.as(() => prepare({ movementId: f.target.id, retryKey: 'prior-budget-gap' }));
  const source = await db.auditLog.findUniqueOrThrow({ where: { id: prepared.id } });
  const correction = await db.auditLog.findFirstOrThrow({ where: { entity, action: 'CORRECTED', entityId: explanationId } });
  const append = historyChain(correction);
  const bridges = Array.from({ length: 5000 }, () => append());
  await insertHistory(bridges);
  const anchor = { ...source, previousHash: bridges[4999].hash };
  await db.auditLog.update({ where: { id: source.id }, data: { previousHash: anchor.previousHash, hash: computeAuditHash(anchor) } });
  await db.auditLog.delete({ where: { id: bridges[2500].id } });
  const read = await historyReader();
  try {
    // One link is gone, so the ancestry path cannot be authenticated: the claimed
    // prior correction stays unproven and the receipt is INVALID, never VERIFIED.
    expect((await f.as(() => read({ emissionId: source.id }))).lifecycle).toStrictEqual({ status: 'INVALID', events: [] });
  } finally {
    // The chain tip is shared by every writer: restore the link for later tests.
    await db.auditLog.create({ data: bridges[2500] });
  }
});

pgTest('HISTORY preserves authorized V2 and excludes the proven pre-PREPARED correction', async () => {
  const read = await historyReader();
  const f = await fixture();
  const explanationId = f.histories[0].id;
  const v1 = await db.memoryVersion.findFirstOrThrow({ where: { itemId: explanationId, versionNumber: 1 } });
  const finances = await financial();
  const { versionId } = await f.as(() => correctEconomicExplanation({ explanationId, baseVersionId: v1.id,
    bankAccountId: f.main.bank.id, explanation: 'Synthetic V2 before emission', reason: 'Synthetic prior correction' }));
  const grant = await f.as(() => authorizeSuggestionPattern({ explanationId, direction: 'debit', description }));
  const foreignMarker = 'Synthetic private foreign bridge before emission';
  const bridge = await createAuditLogWithRetry({ companyId: f.foreign.id, userId: f.actor.id,
    entity: 'SyntheticNormalWriter', action: 'PROOF', details: foreignMarker });
  const input = { movementId: f.target.id, retryKey: 'history-sealed-v2' };
  const prepared = await f.as(() => prepare(input));
  const get = () => f.as(() => read({ emissionId: prepared.id }));
  const source = await db.auditLog.findUniqueOrThrow({ where: { id: prepared.id } });
  const correction = await db.auditLog.findFirstOrThrow({ where: { entity, action: 'CORRECTED', entityId: explanationId } });
  expect(bridge.hash).toBe(computeAuditHash(bridge));
  expect(bridge.previousHash).toBe(correction.hash);
  expect(source.previousHash).toBe(bridge.hash);
  const [support] = prepared.suggestion.candidates.flatMap(c => c.support).filter(s => s.explanationId === explanationId);
  expect(support).toMatchObject({ explanationVersionId: versionId, permissions: [{ permissionId: grant.id }] });
  // The unsigned clock says the reverse; only the authenticated links establish order.
  await db.auditLog.update({ where: { id: source.id }, data: { createdAt: new Date('2000-01-01') } });
  const before = await rows();
  const result = await get();
  expect(result.prepared.suggestion).toStrictEqual(prepared.suggestion);
  expect(result.lifecycle).toStrictEqual({ status: 'VERIFIED', events: [] });
  for (const privateValue of [bridge.id, foreignMarker, f.foreign.id, correction.id, v1.id]) {
    expect(JSON.stringify(result)).not.toContain(privateValue);
  }
  expect(await f.as(() => prepare(input))).toStrictEqual(prepared);
  expect(await rows()).toStrictEqual(before);
  expect(await financial()).toStrictEqual(finances);

  const expectUnverified = async () => {
    expect(await get()).toStrictEqual({ ...result, lifecycle: { status: 'INVALID', events: [] } });
  };
  await db.auditLog.update({ where: { id: bridge.id }, data: { details: '{}' } });
  try {
    await expectUnverified();
  } finally {
    await db.auditLog.update({ where: { id: bridge.id }, data: { details: bridge.details } });
  }
  const fork = { ...bridge, id: randomUUID() };
  await db.auditLog.create({ data: { ...fork, hash: computeAuditHash(fork) } });
  try {
    await expectUnverified();
  } finally {
    await db.auditLog.delete({ where: { id: fork.id } });
  }
  const detachedSource = { ...source, previousHash: null };
  await db.auditLog.update({ where: { id: source.id }, data: { previousHash: null, hash: computeAuditHash(detachedSource) } });
  try {
    await expectUnverified();
  } finally {
    await db.auditLog.update({ where: { id: source.id }, data: { previousHash: source.previousHash, hash: source.hash } });
  }
  const v2 = await db.memoryVersion.findUniqueOrThrow({ where: { id: versionId } });
  await db.memoryVersion.update({ where: { id: versionId }, data: { snapshot: {} } });
  try {
    await expectUnverified();
  } finally {
    await db.memoryVersion.update({ where: { id: versionId }, data: { snapshot: v2.snapshot as object } });
  }
  expect(await get()).toStrictEqual(result);
  expect(await rows()).toStrictEqual(before);
  const { withdrawEconomicExplanation } = await import('@/memory/economic-explanation');
  await f.as(() => withdrawEconomicExplanation({ explanationId, baseVersionId: versionId,
    bankAccountId: f.main.bank.id, reason: 'Synthetic later withdrawal of V2' }));
  const after = await rows();
  const retired = after.find(row => row.action === 'EXPLANATION_WITHDRAWN' && row.entityId === explanationId)!;
  expect(await get()).toStrictEqual({ ...result, lifecycle: { status: 'VERIFIED', events: [
    { action: 'EXPLANATION_WITHDRAWN', id: retired.id, explanationId, baseVersionId: versionId,
      withdrawnAt: JSON.parse(retired.details!).withdrawnAt },
  ] } });
  expect(await rows()).toStrictEqual(after);
  expect(await financial()).toStrictEqual(finances);
});

pgTest('HISTORY verifies 257 legitimate foreign bridges without projecting them', async () => {
  const read = await historyReader();
  const f = await withdrawalFixture();
  const { emissionId } = f.input;
  const get = () => f.as(() => read({ emissionId }));
  const { lifecycle: initial, ...receipts } = await get();
  expect(initial).toStrictEqual({ status: 'VERIFIED', events: [] });
  expect(receipts).toMatchObject({ prepared: { suggestion: await f.suggest() },
    delivery: { status: 'delivered', receipt: f.delivered }, presentation: { status: 'partial', receipt: f.presented } });
  const finances = await financial();
  const before = await rows();
  let predecessor = before.find(row => row.id === f.presented.id)!.hash;
  const foreignMarker = 'Synthetic private foreign bridge before withdrawal';
  const bridges = [];
  for (let hop = 0; hop < 257; hop++) {
    const bridge = await createAuditLogWithRetry({ companyId: f.foreign.id, userId: f.actor.id,
      entity: 'SyntheticNormalWriter', action: 'PROOF', details: `${foreignMarker} ${hop}` });
    expect(bridge.previousHash).toBe(predecessor);
    expect(bridge.hash).toBe(computeAuditHash(bridge));
    predecessor = bridge.hash;
    bridges.push(bridge.id);
  }
  expect(await f.withdraw()).toMatchObject({ changed: true });
  const after = await rows();
  const withdrawal = after.find(row => row.action === 'PERMISSION_WITHDRAWN' && row.entityId === f.permissionId)!;
  expect(withdrawal.previousHash).toBe(predecessor);
  expect(withdrawal.hash).toBe(computeAuditHash(withdrawal));
  expect(after.filter(row => row.id !== withdrawal.id && !bridges.includes(row.id))).toStrictEqual(before);
  expect(await verifyAuditChain()).toMatchObject({ valid: true });
  const result = await get();
  expect(result).toStrictEqual({ ...receipts, lifecycle: { status: 'VERIFIED', events: [
    { action: 'PERMISSION_WITHDRAWN', id: withdrawal.id, permissionId: f.permissionId,
      permissionVersionId: f.permissionVersionId, explanationId: f.original.id, explanationVersionId: f.v1.id,
      withdrawnAt: JSON.parse(withdrawal.details!).withdrawnAt },
  ] } });
  for (const privateValue of [foreignMarker, f.foreign.id, ...bridges]) {
    expect(JSON.stringify(result)).not.toContain(privateValue);
  }
  expect(await rows()).toStrictEqual(after);
  expect(await financial()).toStrictEqual(finances);
});

pgTest('HISTORY rejects foreign IDs, other recipients, and lost ownership with a uniform response', async () => {
  const read = await historyReader();
  const f = await presentationFixture();
  await f.deliver();
  const presented = await f.present();
  const foreign = await f.as(() => prepare({ movementId: f.outside.id, retryKey: 'foreign-history' }), f.foreign.id);
  const other = await f.as(() => prepare({ movementId: f.target.id, retryKey: 'other-history' }), f.tenant.id, f.other.id);
  const get = (emissionId = f.input.emissionId) => read({ emissionId });
  const notFound = { statusCode: 404, code: 'NOT_FOUND', message: 'Economic suggestion emission not found' };
  const before = await rows();
  for (const id of [foreign.id, other.id, presented.id, `economic-suggestion-prepared:v1:${'0'.repeat(64)}`]) {
    await expect(f.as(() => get(id))).rejects.toMatchObject(notFound);
  }
  await expect(f.as(get, f.tenant.id, f.other.id)).rejects.toMatchObject(notFound);
  await expect(f.as(get, f.foreign.id)).rejects.toMatchObject(notFound);
  await expect(get()).rejects.toMatchObject({ statusCode: 403 });
  await expect(f.as(() => read({ emissionId: f.input.emissionId, companyId: f.foreign.id } as never)))
    .rejects.toMatchObject({ statusCode: 400 });
  await db.companyMember.update({ where: { id: f.membership.id }, data: { role: 'viewer' } });
  await expect(f.as(get)).rejects.toMatchObject({ statusCode: 403 });
  await db.companyMember.update({ where: { id: f.membership.id }, data: { role: 'company_admin' } });
  const entitlement = { companyId_moduleKey: { companyId: f.tenant.id, moduleKey: 'banking' } };
  await db.companyModuleEntitlement.update({ where: entitlement, data: { enabled: false } });
  await expect(f.as(get)).rejects.toMatchObject({ code: 'MODULE_NOT_ENTITLED' });
  await db.companyModuleEntitlement.update({ where: entitlement, data: { enabled: true } });
  await db.bankTransaction.update({ where: { id: f.target.id }, data: { companyId: f.foreign.id } });
  await expect(f.as(get)).rejects.toMatchObject(notFound);
  await db.bankTransaction.update({ where: { id: f.target.id }, data: { companyId: null } });
  const secondMovement = await (await account(f.tenant.id)).movement(-42);
  await db.bankTransaction.update({ where: { id: f.target.id }, data: { statementId: secondMovement.statementId } });
  await db.bankAccount.update({ where: { id: f.main.bank.id }, data: { companyId: f.foreign.id } });
  await expect(f.as(get)).rejects.toMatchObject(notFound);
  await db.bankAccount.update({ where: { id: f.main.bank.id }, data: { companyId: f.tenant.id } });
  expect((await f.as(get)).prepared.suggestion.movement.statementId).toBe(f.target.statementId);
  expect(await rows()).toStrictEqual(before);
});

pgTest('HISTORY fails closed on tampered receipts, sealed cross-links and a presentation with no delivery', async () => {
  const read = await historyReader();
  const f = await presentationFixture();
  const delivered = await f.deliver([f.a, f.b]);
  const presented = await f.present({ ...f.input, candidateIds: [f.a] });
  const get = () => f.as(() => read({ emissionId: f.input.emissionId }));
  const source = await db.auditLog.findUniqueOrThrow({ where: { id: f.input.emissionId } });
  for (const id of [source.id, delivered.id, presented.id]) {
    const where = { id };
    const row = await db.auditLog.findUniqueOrThrow({ where });
    const details = JSON.parse(row.details!);
    const signed = (override: object) => {
      const data = { details: JSON.stringify({ ...details, ...override }) };
      return { ...data, hash: computeAuditHash({ ...row, ...data }) };
    };
    const changes = [{ hash: null }, { details: '{}' }, signed({ recipientId: f.other.id })];
    const earlier = new Date(row.createdAt.getTime() - 1000);
    for (const change of [...changes, ...(id === source.id ? [signed({ movementId: f.outside.id })] : [
      { createdAt: earlier }, signed({ preparedHash: 'f'.repeat(64) }),
      signed({ candidateIds: id === delivered.id ? [f.b, f.b] : [f.c] }),
      ...(id === presented.id ? [signed({ deliveredHash: 'f'.repeat(64) }),
        signed({ deliveryId: `economic-suggestion-delivered:v1:${'0'.repeat(64)}` })] : []),
    ])]) {
      await db.auditLog.update({ where, data: change });
      try {
        const before = await rows();
        await expect(get()).rejects.toMatchObject({ statusCode: id === source.id ? 404 : 409 });
        expect(await rows()).toStrictEqual(before);
      } finally {
        await db.auditLog.update({ where, data: { hash: row.hash, details: row.details, createdAt: row.createdAt } });
      }
    }
  }
  const where = { id: delivered.id };
  const row = await db.auditLog.findUniqueOrThrow({ where });
  await db.auditLog.delete({ where });
  try {
    await expect(get()).rejects.toMatchObject({ statusCode: 409 });
  } finally {
    await db.auditLog.create({ data: row });
  }
});

async function insertHistory(rows: AuditLog[]) {
  for (let start = 0; start < rows.length; start += 500) {
    const batch = rows.slice(start, start + 500);
    expect(await db.auditLog.createMany({ data: batch })).toEqual({ count: batch.length });
  }
}

function historyChain(source: AuditLog) {
  let previousHash = source.hash;
  return (fields: Partial<AuditLog> = {}) => {
    const row: AuditLog = { id: randomUUID(), companyId: null, userId: null, entityId: null,
      details: null, previousHash, createdAt: source.createdAt, hash: null,
      action: 'BRIDGE', entity: 'SyntheticHistory', ...fields };
    row.hash = previousHash = computeAuditHash(row);
    return row;
  };
}

pgTest('HISTORY enumerates 280 relevant corrections and projects the exact subsequent 140', async () => {
  const f = await fixture();
  const prepared = await f.as(() => prepare({ movementId: f.target.id, retryKey: 'split-history' }));
  const source = await db.auditLog.findUniqueOrThrow({ where: { id: prepared.id } });
  const original = await db.memoryVersion.findFirstOrThrow({ where: { itemId: f.histories[0].id, versionNumber: 1 } });
  const itemId = original.itemId;
  const version = (n: number) => n === 0 ? original.id : `${original.id}-${n}`;
  const versions: Prisma.MemoryVersionCreateManyInput[] = [];
  const chain: AuditLog[] = [];
  const append = historyChain({ ...source, hash: source.previousHash });
  const details = JSON.parse(source.details!);
  for (const candidate of [...details.suggestion.candidates, ...details.suggestion.directionExclusions]) {
    for (const support of candidate.support) {
      if (support.explanationId === itemId) {
        support.explanationVersionId = version(140);
        support.permissions = [];
      }
    }
  }
  const expected = [];
  for (let n = 1; n <= 280; n++) {
    if (n === 141) {
      // Replace the test's original anchor with a signed receipt at the split.
      chain.push(append({ ...source, previousHash: chain[chain.length - 1].hash, details: JSON.stringify(details) }));
    }
    const correction = { baseVersionId: version(n - 1), versionId: version(n),
      actorId: f.actor.id, reason: 'Synthetic split proof', correctedAt: source.createdAt.toISOString() };
    versions.push({ id: version(n), itemId, versionNumber: n + 1, content: original.content, snapshot: { correction } });
    const row = append({ companyId: f.tenant.id, userId: f.actor.id, entity, entityId: itemId,
      action: 'CORRECTED', details: JSON.stringify({ format: 1, ...correction }) });
    chain.push(row);
    if (n > 140) expected.push({ id: row.id, action: row.action, explanationId: itemId,
      baseVersionId: correction.baseVersionId, versionId: correction.versionId, correctedAt: correction.correctedAt });
  }
  const anchor = chain[140];
  await db.auditLog.update({ where: { id: source.id }, data: { details: anchor.details, hash: anchor.hash, previousHash: anchor.previousHash } });
  await insertHistory(chain.filter(row => row.id !== source.id));
  await db.memoryVersion.createMany({ data: versions });
  const read = await historyReader();
  const state = async () => Promise.all([rows(), financial(), db.memoryItem.findMany({ where: { companyId: f.tenant.id },
    orderBy: { id: 'asc' }, include: { versions: { orderBy: { versionNumber: 'asc' } } } })]);
  const before = await state();
  const get = () => f.as(() => read({ emissionId: source.id }));
  const result = await measureHistory('280 corrections', get, 25);
  expect(result.lifecycle.events).toHaveLength(140);
  expect(result.lifecycle.events).toStrictEqual(expected);
  expect(result.lifecycle.status).toBe('VERIFIED');
  expect(await state()).toStrictEqual(before);
  await blocker.$transaction(async tx => {
    await tx.$executeRaw`LOCK TABLE "MemoryVersion" IN ACCESS EXCLUSIVE MODE NOWAIT`;
    const timed = await measureHistory('statement budget', get, 25);
    expect(timed).toStrictEqual({ ...result, lifecycle: { status: 'INCOMPLETE', events: [] } });
  }, { timeout: 8_000 });
  expect(await state()).toStrictEqual(before);
});

pgTest('HISTORY batches long proofs, rejects forks on either side of a batch boundary, and reports budget exhaustion', async () => {
  const read = await historyReader();
  const f = await fixture();
  const prepared = await f.as(() => prepare({ movementId: f.target.id, retryKey: 'long-history' }));
  const source = await db.auditLog.findUniqueOrThrow({ where: { id: prepared.id } });
  const support = prepared.suggestion.candidates[0].support[0];
  const append = historyChain(source);
  const withdrawal = () => append({ action: 'EXPLANATION_WITHDRAWN', entity, entityId: support.explanationId,
    companyId: f.tenant.id, userId: f.actor.id, details: JSON.stringify({ format: 1, actorId: f.actor.id,
      reason: 'Synthetic distant withdrawal', explanationId: support.explanationId, baseVersionId: support.explanationVersionId,
      bankAccountId: f.main.bank.id, withdrawnAt: source.createdAt.toISOString() }) });
  const get = () => f.as(() => read({ emissionId: source.id }));
  const event = (row: AuditLog) => ({ id: row.id, action: row.action, explanationId: support.explanationId,
    baseVersionId: support.explanationVersionId, withdrawnAt: source.createdAt.toISOString() });
  const links = Array.from({ length: 999 }, () => append());
  const near = withdrawal();
  await insertHistory([...links, near]);
  const nearResult = await measureHistory('1000 links', get, 25);
  expect(nearResult.lifecycle.events).toStrictEqual([event(near)]);
  expect(nearResult.lifecycle.status).toBe('VERIFIED');
  for (const offset of [10, 255]) {
    const fork = historyChain(links[offset])({ companyId: f.foreign.id });
    await insertHistory([fork]);
    expect((await measureHistory(`fork at edge ${offset + 2}`, get, 25)).lifecycle)
      .toStrictEqual({ status: 'INVALID', events: [] });
    await db.auditLog.delete({ where: { id: fork.id } });
  }
  // Continue from the original bridge after removing the first withdrawal.
  await db.auditLog.delete({ where: { id: near.id } });
  const remainder = historyChain(links[998]);
  const distant = Array.from({ length: 9000 }, () => remainder());
  const far = { ...near, previousHash: distant[8999].hash };
  far.hash = computeAuditHash(far);
  await insertHistory([...distant, far]);
  const farResult = await measureHistory('10000 links', get, 60);
  expect(farResult.lifecycle).toStrictEqual({ status: 'VERIFIED', events: [event(far)] });
  const extra = historyChain(distant[8999])();
  const moved = { ...far, previousHash: extra.hash };
  await db.auditLog.update({ where: { id: far.id }, data: { previousHash: moved.previousHash, hash: computeAuditHash(moved) } });
  await insertHistory([extra]);
  const before = await rows();
  expect((await measureHistory('10001 links', get, 60)).lifecycle).toStrictEqual({ status: 'INCOMPLETE', events: [] });
  expect(await rows()).toStrictEqual(before);
});

pgTest.each([0, 2])('HISTORY ignores an independent archival root with %i successors', async successors => {
  const read = await historyReader();
  const f = await fixture();
  const prepared = await f.as(() => prepare({ movementId: f.target.id, retryKey: 'archival-root' }));
  const get = () => f.as(() => read({ emissionId: prepared.id }));
  const baseline = await get();
  expect(baseline.lifecycle.status).toBe('VERIFIED');
  const source = await db.auditLog.findUniqueOrThrow({ where: { id: prepared.id } });
  const root = historyChain(source)({ previousHash: null, companyId: f.tenant.id, entity,
    entityId: prepared.suggestion.candidates[0].support[0].explanationId, action: 'ARCHIVED' });
  const archived = { ...root, hash: '0'.repeat(64) };
  const append = historyChain(archived);
  const branch = [archived, ...Array.from({ length: successors }, () => append())];
  await insertHistory(branch);
  const queries = historyQueries = [] as NonNullable<typeof historyQueries>;
  try {
    expect(await get()).toStrictEqual(baseline);
    expect(queries.filter(q => q.query.includes('a.hash = w."previousHash"'))).toHaveLength(0);
  } finally {
    historyQueries = undefined;
    await db.auditLog.deleteMany({ where: { id: { in: branch.map(row => row.id) } } });
  }
});

pgTest.each(['valid successor', 'invalid batch', 'invalid action seal'] as const)(
  'HISTORY validates withdrawal evidence: %s', async scenario => {
  const read = await historyReader();
  const f = await fixture();
  const prepared = await f.as(() => prepare({ movementId: f.target.id, retryKey: 'r3-002-fork-completion' }));
  const source = await db.auditLog.findUniqueOrThrow({ where: { id: prepared.id } });
  const support = prepared.suggestion.candidates[0].support[0];
  const append = historyChain(source);
  const withdrawal = () => append({ action: 'EXPLANATION_WITHDRAWN', entity, entityId: support.explanationId,
    companyId: f.tenant.id, userId: f.actor.id, details: JSON.stringify({ format: 1, actorId: f.actor.id,
      reason: 'Synthetic fork completion withdrawal', explanationId: support.explanationId, baseVersionId: support.explanationVersionId,
      bankAccountId: f.main.bank.id, withdrawnAt: source.createdAt.toISOString() }) });
  const get = () => f.as(() => read({ emissionId: source.id }));
  const event = (row: AuditLog) => ({ id: row.id, action: row.action, explanationId: support.explanationId,
    baseVersionId: support.explanationVersionId, withdrawnAt: source.createdAt.toISOString() });
  const links = Array.from({ length: 3 }, () => append());
  const near = withdrawal();
  await insertHistory([...links, near]);
  const successor = historyChain(near)({ companyId: f.foreign.id });
  await insertHistory([successor]);
  const baseline = (await get()).lifecycle;
  expect(baseline).toStrictEqual({ status: 'VERIFIED', events: [event(near)] });
  if (scenario === 'valid successor') return;
  if (scenario === 'invalid batch') {
    const sibling = historyChain(near)();
    await insertHistory([sibling]);
    try {
      expect((await get()).lifecycle).toStrictEqual({ status: 'INVALID', events: baseline.events });
    } finally {
      await db.auditLog.delete({ where: { id: sibling.id } });
    }
  } else {
    const where = { id: near.id };
    try {
      const changed = await db.auditLog.update({ where, data: { action: 'OTHER' } });
      expect(changed).toStrictEqual({ ...near, action: 'OTHER' });
      expect((await get()).lifecycle).toStrictEqual({ status: 'INVALID', events: [] });
    } finally {
      await db.auditLog.update({ where, data: { action: near.action } });
    }
  }
});
pgTest('HISTORY keeps a receipt VERIFIED with a disconnected archival root past the forward budget', async () => {
  const read = await historyReader();
  const f = await fixture();
  const prepared = await f.as(() => prepare({ movementId: f.target.id, retryKey: 'archival-forward' }));
  const get = () => f.as(() => read({ emissionId: prepared.id }));
  expect((await get()).lifecycle).toStrictEqual({ status: 'VERIFIED', events: [] });
  const source = await db.auditLog.findUniqueOrThrow({ where: { id: prepared.id } });
  const root = historyChain(source)({ previousHash: null, companyId: f.tenant.id, entity,
    entityId: prepared.suggestion.candidates[0].support[0].explanationId, action: 'ARCHIVED' });
  const archived = { ...root, hash: '0'.repeat(64) };
  const append = historyChain(source);
  const successors = Array.from({ length: 10001 }, () => append());
  await insertHistory([archived, ...successors]);
  try {
    // The receipt's own sealed successors exceed the link budget; the archival
    // root is disconnected and can never project a lifecycle event.
    expect((await get()).lifecycle).toStrictEqual({ status: 'VERIFIED', events: [] });
  } finally {
    await db.auditLog.deleteMany({ where: { id: { in: [archived.id, ...successors.map(row => row.id)] } } });
  }
});
pgTest('HISTORY stops the ancestry walk at the receipt boundary before charging beyond it', async () => {
  const read = await historyReader();
  const f = await fixture();
  const explanationId = f.histories[0].id;
  const v1 = await db.memoryVersion.findFirstOrThrow({ where: { itemId: explanationId, versionNumber: 1 } });
  await f.as(() => correctEconomicExplanation({ explanationId, baseVersionId: v1.id, bankAccountId: f.main.bank.id,
    explanation: 'Synthetic immediate V2', reason: 'Synthetic prior correction' }));
  await f.as(() => authorizeSuggestionPattern({ explanationId, direction: 'debit', description }));
  const prepared = await f.as(() => prepare({ movementId: f.target.id, retryKey: 'boundary-stop' }));
  const source = await db.auditLog.findUniqueOrThrow({ where: { id: prepared.id } });
  const correction = await db.auditLog.findFirstOrThrow({ where: { entity, action: 'CORRECTED', entityId: explanationId } });
  expect(source.previousHash).toBe(correction.hash);
  // 256 valid successors the ancestry walk must never charge, plus a disconnected
  // archival branch that fills the probe with 9,800 rows.
  const append = historyChain(source);
  const successors = Array.from({ length: 256 }, () => append());
  const root = historyChain(source)({ previousHash: null, companyId: f.tenant.id, entity,
    entityId: explanationId, action: 'ARCHIVED' });
  const archived = { ...root, hash: '0'.repeat(64) };
  const archivedChain = historyChain(archived);
  await insertHistory([archived, ...Array.from({ length: 9798 }, () => archivedChain()), ...successors]);
  expect((await f.as(() => read({ emissionId: source.id }))).lifecycle).toStrictEqual({ status: 'VERIFIED', events: [] });
});

pgTest('HISTORY rejects an interior path hash duplicated by a disconnected damaged row', async () => {
  const read = await historyReader();
  const f = await fixture();
  const explanationId = f.histories[0].id;
  const v1 = await db.memoryVersion.findFirstOrThrow({ where: { itemId: explanationId, versionNumber: 1 } });
  await f.as(() => correctEconomicExplanation({ explanationId, baseVersionId: v1.id, bankAccountId: f.main.bank.id,
    explanation: 'Synthetic interior V2', reason: 'Synthetic prior correction' }));
  await f.as(() => authorizeSuggestionPattern({ explanationId, direction: 'debit', description }));
  const correction = await db.auditLog.findFirstOrThrow({ where: { entity, action: 'CORRECTED', entityId: explanationId } });
  const append = historyChain(correction);
  const interior = append();
  const near = append();
  await insertHistory([interior, near]);
  const prepared = await f.as(() => prepare({ movementId: f.target.id, retryKey: 'interior-duplicate' }));
  const source = await db.auditLog.findUniqueOrThrow({ where: { id: prepared.id } });
  const anchor = { ...source, previousHash: near.hash };
  await db.auditLog.update({ where: { id: source.id }, data: { previousHash: anchor.previousHash, hash: computeAuditHash(anchor) } });
  // A disconnected row carrying the interior bridge's stored hash and a different
  // previousHash: the interior hash is ambiguous, so the proof cannot be VERIFIED.
  const damaged = { ...interior, id: randomUUID(), details: null, previousHash: null };
  await db.auditLog.create({ data: { ...damaged, hash: interior.hash } });
  try {
    expect((await f.as(() => read({ emissionId: source.id }))).lifecycle).toStrictEqual({ status: 'INVALID', events: [] });
  } finally {
    await db.auditLog.delete({ where: { id: damaged.id } });
  }
});
