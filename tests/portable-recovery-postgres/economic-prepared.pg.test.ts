import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { PrismaClient } from '@prisma/client';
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
