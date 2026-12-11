import { randomUUID } from 'node:crypto';
import { beforeAll, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { requestContext } from '@/lib/context-storage';
import { createTestBankAccount, createTestBankStatement, createTestBankTransaction, createTestCompany, createTestCompanyMember, createTestGlAccount, createTestUser } from '../helpers/factories';
import { authorizeSuggestionPattern, confirmEconomicExplanation } from '@/memory/economic-explanation';

async function account(companyId: string) {
  const gl = await createTestGlAccount({ companyId, code: randomUUID(), name: 'Fixture bank' });
  const bank = await createTestBankAccount(companyId, gl.id);
  const statement = await createTestBankStatement(companyId, bank.id);
  const movement = await createTestBankTransaction(companyId, statement.id, { amount: -12, description: 'Synthetic obligation', date: '2026-01-05' });
  return { bank, movement };
}
async function fixture() {
  const a = await createTestCompany(), b = await createTestCompany();
  const users = await Promise.all([1, 2, 3].map(() => createTestUser(`${randomUUID()}@example.test`)));
  for (const [i, u] of users.entries()) await createTestCompanyMember(u.id, i === 2 ? b.id : a.id);
  return { a, b, users, main: await account(a.id), other: await account(a.id), foreign: await account(b.id) };
}
let ctx: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => { ctx = await fixture(); });
const as = <T>(i: number, fn: () => Promise<T>, companyId = ctx.a.id) => requestContext.run({ userId: ctx.users[i].id, companyId }, fn);
const input = () => ({ bankAccountId: ctx.main.bank.id, transactionIds: [ctx.main.movement.id], explanation: 'Payment of a business obligation' });
const counts = () => db.memoryItem.count({ where: { companyId: ctx.a.id } });

it('requires authenticated company administration for both decisions', async () => {
  const before = await counts();
  await expect(confirmEconomicExplanation(input())).rejects.toThrow();
  await expect(as(2, () => confirmEconomicExplanation(input()))).rejects.toThrow();
  await expect(as(2, () => authorizeSuggestionPattern({ explanationId: 'missing', description: 'x', direction: 'debit' }))).rejects.toThrow();
  expect(await counts()).toBe(before);
});
it('R3-001: denies valid reuse criteria to a non-admin member of the owning company', async () => {
  const history = await as(0, () => confirmEconomicExplanation(input()));
  const employee = await createTestUser(`${randomUUID()}@example.test`);
  await db.companyMember.create({ data: { companyId: ctx.a.id, userId: employee.id, role: 'employee' } });
  const criteria = { explanationId: history.id, description: ctx.main.movement.description, direction: 'debit' as const };
  const permissions = () => db.memoryItem.findMany({ where: { companyId: ctx.a.id, type: 'economic_suggestion_permission' }, select: { id: true }, orderBy: { id: 'asc' } });
  const before = await permissions();
  await expect(requestContext.run({ companyId: ctx.a.id, userId: employee.id }, () => authorizeSuggestionPattern(criteria)))
    .rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
  expect(await permissions()).toEqual(before);
  // Same history and criteria succeed when only the actor changes.
  expect((await as(0, () => authorizeSuggestionPattern(criteria))).sourceAuthor).toBe(ctx.users[0].id);
});

it('R3-002: stores exact signed cents and provenance for both movements in version one', async () => {
  const source = (statementId: string, date: string, amount: string, description: string) => db.bankTransaction.create({
    data: { companyId: ctx.a.id, statementId, date: new Date(date), amount, description }, select: { id: true },
  });
  const firstStatement = ctx.main.movement.statementId;
  const secondStatement = await db.bankStatement.create({ data: { companyId: ctx.a.id, bankAccountId: ctx.main.bank.id,
    startDate: new Date('2025-04-01'), endDate: new Date('2025-04-30'), openingBalance: 0, closingBalance: 0, format: 'csv' } });
  const firstDate = '2025-03-10T12:34:56.789Z', secondDate = '2025-04-02T01:02:03.004Z';
  // These cents would lose precision on a round trip through a JS number.
  const first = await source(firstStatement, firstDate, '-900719925474099.91', 'Synthetic debit');
  const second = await source(secondStatement.id, secondDate, '18.07', 'Synthetic credit');
  const history = await as(0, () => confirmEconomicExplanation({ ...input(), transactionIds: [second.id, first.id] }));
  const version = await db.memoryVersion.findFirstOrThrow({ where: { itemId: history.id, versionNumber: 1 } });
  const evidence = JSON.parse(version.content).evidence;
  expect(evidence).toHaveLength(2);
  expect(evidence).toEqual(expect.arrayContaining([
    { transactionId: first.id, statementId: firstStatement, date: firstDate, amount: '-900719925474099.91', direction: 'debit', description: 'Synthetic debit' },
    { transactionId: second.id, statementId: secondStatement.id, date: secondDate, amount: '18.07', direction: 'credit', description: 'Synthetic credit' },
  ]));
});

it.each(['other', 'foreign', 'missing'] as const)('rejects an entire mixed selection: %s', async kind => {
  const before = await counts();
  const id = kind === 'missing' ? randomUUID() : ctx[kind].movement.id;
  await expect(as(0, () => confirmEconomicExplanation({ ...input(), transactionIds: [...input().transactionIds, id] }))).rejects.toThrow();
  expect(await counts()).toBe(before);
});
it('records two independent versioned decisions without classification or accounting effects', async () => {
  const before = await db.bankTransaction.findUniqueOrThrow({ where: { id: ctx.main.movement.id } });
  const snapshot = () => db.$queryRaw<{ row: string }[]>`SELECT to_jsonb(t)::text AS row FROM "BankTransaction" t WHERE t.id = ${before.id}`;
  const originalRow = await snapshot();
  expect(originalRow).toHaveLength(1);
  const start = await counts();
  const historical = await as(0, () => confirmEconomicExplanation(input()));
  expect(await counts()).toBe(start + 1);
  expect(historical.sourceAuthor).toBe(ctx.users[0].id);
  expect(JSON.parse(historical.content)).toMatchObject({ explanation: input().explanation, bankAccountId: ctx.main.bank.id, evidence: [{ transactionId: before.id, direction: 'debit' }] });
  const criteria = { explanationId: historical.id, description: before.description, direction: 'debit' as const };
  await expect(as(2, () => authorizeSuggestionPattern(criteria), ctx.b.id)).rejects.toThrow();
  await expect(as(1, () => authorizeSuggestionPattern({ ...criteria, direction: 'credit' }))).rejects.toThrow();
  expect(await counts()).toBe(start + 1);
  const pattern = await as(1, () => authorizeSuggestionPattern(criteria));
  expect(pattern.sourceAuthor).toBe(ctx.users[1].id);
  expect(pattern.type).not.toBe(historical.type);
  const version = await db.memoryVersion.findFirstOrThrow({ where: { itemId: historical.id, versionNumber: 1 } });
  expect(JSON.parse(pattern.content)).toMatchObject({ explanationId: historical.id, explanationVersionId: version.id, bankAccountId: ctx.main.bank.id, description: before.description, direction: 'debit' });
  expect(await db.memoryVersion.count({ where: { itemId: pattern.id } })).toBe(1);
  expect(await snapshot()).toEqual(originalRow);
  expect(await db.bankRule.count({ where: { companyId: ctx.a.id } })).toBe(0);
  expect(await db.journalEntry.count({ where: { companyId: ctx.a.id } })).toBe(0);
});
