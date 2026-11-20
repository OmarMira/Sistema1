import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it } from 'vitest';
import { requestContext } from '@/lib/context-storage';
import { db } from '@/lib/db';
import { authorizeSuggestionPattern, confirmEconomicExplanation, suggestEconomicMeaning } from '@/memory/economic-explanation';
import { createTestBankAccount, createTestBankStatement, createTestBankTransaction, createTestCompany, createTestCompanyMember, createTestGlAccount, createTestUser } from '../helpers/factories';

const description = 'Synthetic obligation';
const explanation = 'Payment of a business obligation';
async function account(companyId: string) {
  const gl = await createTestGlAccount({ companyId, code: randomUUID(), name: 'Fixture bank' });
  const bank = await createTestBankAccount(companyId, gl.id);
  const statement = await createTestBankStatement(companyId, bank.id);
  return { bank, movement: (amount = -12, text = description, date = '2026-01-06') =>
    createTestBankTransaction(companyId, statement.id, { amount, description: text, date }) };
}
async function fixture() {
  const tenant = await createTestCompany(), foreign = await createTestCompany();
  const admin = await createTestUser(`${randomUUID()}@example.test`);
  await createTestCompanyMember(admin.id, tenant.id);
  const main = await account(tenant.id);
  const source = await main.movement(-12, ` ${description} `, '2026-01-05');
  const as = <T>(fn: () => Promise<T>) => requestContext.run({ companyId: tenant.id, userId: admin.id }, fn);
  const confirm = (meaning = explanation) => as(() => confirmEconomicExplanation({
    bankAccountId: main.bank.id, explanation: meaning, transactionIds: [source.id],
  }));
  const consent = (explanationId: string) => as(() => authorizeSuggestionPattern({ explanationId, description, direction: 'debit' }));
  const suggest = (transactionId: string) => as(() => suggestEconomicMeaning({ transactionId }));
  return { tenant, foreign, admin, main, source, confirm, consent, suggest };
}
let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => { f = await fixture(); });

const versions = (itemId: string) => db.memoryVersion.findMany({ where: { itemId }, orderBy: { versionNumber: 'desc' } });

it('S1/S4: explains an exact match using actual consent and evidence, deduplicated and without writes', async () => {
  const target = await f.main.movement(-42);
  const history = await f.confirm();
  const permission = await f.consent(history.id);
  const duplicate = await f.consent(history.id);
  const [historyVersion] = await versions(history.id);
  const permissionVersions = await Promise.all([permission, duplicate].map(async item => ({
    permissionId: item.id, permissionVersionId: (await versions(item.id))[0].id,
  })));
  const companyId = f.tenant.id;
  const snapshot = async () => Promise.all([
    db.$queryRaw`SELECT to_jsonb(t)::text AS row FROM "BankTransaction" t WHERE t.id IN (${f.source.id}, ${target.id}) ORDER BY t.id`,
    db.memoryItem.findMany({ where: { companyId }, orderBy: { id: 'asc' }, include: {
      versions: { orderBy: { id: 'asc' } }, traceabilityLogs: { orderBy: { id: 'asc' } },
    } }),
    db.bankRule.count({ where: { companyId } }), db.journalEntry.count({ where: { companyId } }),
  ]);
  const before = await snapshot();
  expect(await f.suggest(target.id)).toMatchObject({ status: 'suggested', reason: 'exact_match',
    movement: { transactionId: target.id, amount: '-42.00', direction: 'debit' }, directionExclusions: [], candidates: [{
      explanation, support: [{ explanationId: history.id, explanationVersionId: historyVersion.id,
        permissions: expect.arrayContaining(permissionVersions), evidence: [{ transactionId: f.source.id,
          statementId: f.source.statementId, direction: 'debit', amount: '-12.00', description: ` ${description} `,
          date: '2026-01-05T00:00:00.000Z' }],
      }],
    }],
  });
  expect(await snapshot()).toEqual(before);
});

it('S2: excludes only the opposite direction of an otherwise exact, valid consent', async () => {
  const refund = await f.main.movement(12);
  const history = await f.confirm();
  expect(await f.suggest(refund.id)).toMatchObject({ status: 'pending', directionExclusions: [] });
  const permission = await f.consent(history.id);
  expect(await f.suggest(refund.id)).toMatchObject({ status: 'excluded', reason: 'opposite_direction', candidates: [],
    movement: { direction: 'credit' }, directionExclusions: [{ permittedDirection: 'debit',
      explanation, support: [{ permissions: [{ permissionId: permission.id }], evidence: [{ transactionId: f.source.id }] }],
    }],
  });
  for (const target of [await f.main.movement(12, `${description} refund`), await f.main.movement(0), f.source]) {
    expect(await f.suggest(target.id)).toMatchObject({ status: 'pending', candidates: [], directionExclusions: [] });
  }
});

it('S2/S4: scopes reads by actor, tenant and account', async () => {
  await f.consent((await f.confirm()).id);
  const other = await account(f.tenant.id), foreign = await account(f.foreign.id);
  const target = await f.main.movement();
  await expect(suggestEconomicMeaning({ transactionId: target.id })).rejects.toThrow();
  const foreignTarget = await foreign.movement();
  await expect(requestContext.run({ companyId: f.foreign.id, userId: f.admin.id },
    () => suggestEconomicMeaning({ transactionId: foreignTarget.id }))).rejects.toMatchObject({ statusCode: 403 });
  await expect(f.suggest(foreignTarget.id)).rejects.toThrow('Movement not found');
  await expect(f.suggest(randomUUID())).rejects.toThrow('Movement not found');
  expect(await f.suggest((await other.movement(12)).id)).toMatchObject({ status: 'pending', directionExclusions: [] });
});

it('S2/S4: ignores stale history, revoked consent, and unversioned changes', async () => {
  const target = await f.main.movement(12);
  const history = await f.confirm();
  const stale = await f.consent(history.id);
  const content = JSON.stringify({ ...JSON.parse(history.content), explanation: 'Revised economic meaning' });
  await db.memoryVersion.create({ data: { itemId: history.id, versionNumber: 2, content, snapshot: {} } });
  await db.memoryItem.update({ where: { id: history.id }, data: { content } });
  expect(await f.suggest(target.id)).toMatchObject({ status: 'pending', directionExclusions: [] });
  const replacement = await f.consent(history.id);
  const [historyVersion] = await versions(history.id);
  expect(await f.suggest(target.id)).toMatchObject({ status: 'excluded', directionExclusions: [{
    support: [{ explanationVersionId: historyVersion.id, permissions: [{ permissionId: replacement.id }] }],
  }] });
  await db.memoryItem.update({ where: { id: history.id }, data: { status: 'forgotten' } });
  expect(await f.suggest(target.id)).toMatchObject({ status: 'pending', directionExclusions: [] });
  await db.memoryItem.update({ where: { id: history.id }, data: { status: 'active' } });
  await db.memoryItem.update({ where: { id: replacement.id }, data: { status: 'forgotten' } });
  await db.memoryItem.update({ where: { id: stale.id }, data: { content: replacement.content } });
  expect(await f.suggest(target.id)).toMatchObject({ status: 'pending', directionExclusions: [] });
  await db.memoryVersion.create({ data: { itemId: stale.id, versionNumber: 2, content: replacement.content, snapshot: {} } });
  expect(await f.suggest(target.id)).toMatchObject({ status: 'pending', directionExclusions: [] });
});

it('S3: leaves incompatible meanings pending and presents both with evidence', async () => {
  const target = await f.main.movement();
  const first = await f.confirm();
  const second = await f.confirm('Repayment of a loan');
  await f.consent(first.id);
  await f.consent(second.id);
  expect(await f.suggest(target.id)).toMatchObject({ status: 'pending', reason: 'conflict', candidates: expect.arrayContaining([
    { explanation, support: [expect.objectContaining({ explanationId: first.id, evidence: [expect.objectContaining({ transactionId: f.source.id })] })] },
    { explanation: 'Repayment of a loan', support: [expect.objectContaining({ explanationId: second.id, evidence: [expect.objectContaining({ transactionId: f.source.id })] })] },
  ]) });
});

it('R3-001: direct confirmations take precedence over otherwise matching permissions', async () => {
  const fresh = await f.main.movement();
  const expenseSource = await f.main.movement();
  const loan = await f.confirm('Loan repayment');
  const expense = await requestContext.run({ companyId: f.tenant.id, userId: f.admin.id }, () =>
    confirmEconomicExplanation({ bankAccountId: f.main.bank.id, transactionIds: [expenseSource.id], explanation: 'Operating expense' }));
  await f.consent(loan.id);
  const permit = await f.consent(expense.id);
  const snapshot = async () => Promise.all([
    db.$queryRaw`SELECT to_jsonb(t)::text FROM "BankTransaction" t WHERE t.id = ${f.source.id}`,
    db.bankRule.count({ where: { companyId: f.tenant.id } }), db.journalEntry.count({ where: { companyId: f.tenant.id } }),
  ]);
  const before = await snapshot();
  expect(await f.suggest(f.source.id)).toMatchObject({ status: 'pending', reason: 'already_confirmed', candidates: [], directionExclusions: [] });
  expect(await f.suggest(fresh.id)).toMatchObject({ status: 'pending', reason: 'conflict' });
  // A historical decision needs no permission to override generic patterns.
  const other = await f.confirm('Independent historical correction');
  const conflict = await f.suggest(f.source.id);
  expect(conflict).toMatchObject({ status: 'pending', reason: 'conflict', directionExclusions: [] });
  expect(conflict.candidates.map(c => c.explanation).sort()).toEqual(['Independent historical correction', 'Loan repayment']);
  for (const item of [loan, other]) expect(conflict.candidates.flatMap(c => c.support)).toContainEqual(expect.objectContaining({
    explanationId: item.id, permissions: [], evidence: [expect.objectContaining({ transactionId: f.source.id })],
  }));
  await db.memoryItem.update({ where: { id: permit.id }, data: { status: 'forgotten' } });
  expect(await f.suggest(fresh.id)).toMatchObject({ status: 'suggested', candidates: [{ explanation: 'Loan repayment' }] });
  expect(await snapshot()).toEqual(before);
});
