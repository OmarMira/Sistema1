import { realpathSync } from 'node:fs';
import { NextRequest } from 'next/server';
import { expect, it } from 'vitest';
import { db } from '@/lib/db';
import { createSession } from '@/lib/sessions';
import { POST } from '@/app/api/bank-rules/route';
import { buildReviewedCandidate, previewKey, submitReviewedCandidate } from '@/components/learning/reviewed-rule-candidate';
import { movementEvidence } from '@/lib/services/entity-movement-groups';
import { createTestCompany, createTestCompanyMember, createTestGlAccount, createTestUser, createTestBankAccount, createTestBankTransaction, createTestBankStatement } from '../helpers/factories';

it('inactive rule closure: reviewed candidate through actual handler and durable readback', async () => {
  const owner = process.env.ECONOMIC_PREPARED_PG_OWNER;
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (!owner || !/^[a-f0-9]{32}$/.test(owner) || url.username !== `economic_${owner}` || url.hostname !== '127.0.0.1' || Number(url.port)<49152 || url.pathname !== '/accountexpress_bootstraptest') throw Error('Disposable cluster required');
  const [cluster] = await db.$queryRaw<{dir:string; owner:string; marker:string; port:string; name:string}[]>`SELECT current_setting('data_directory') AS dir, pg_get_userbyid(datdba) AS owner, current_setting('economic_prepared.owner') AS marker, current_setting('port') AS port, current_database() AS name FROM pg_database WHERE datname=current_database()`;
  expect(cluster).toMatchObject({owner:url.username, marker:owner, port:url.port, name:'accountexpress_bootstraptest'});
  expect(realpathSync(cluster.dir)).toBe(realpathSync(process.env.ECONOMIC_PREPARED_PG_DATA!));
  const {id:companyId} = await createTestCompany();
  const user = await createTestUser(); await createTestCompanyMember(user.id,companyId);
  const token = await createSession(user.id);
  const asset = await createTestGlAccount({companyId, code:'100', name:'Bank'});
  const account = await createTestGlAccount({companyId, code:'500', name:'Rent', accountType:'expense'});
  const bank = await createTestBankAccount(companyId,asset.id);
  const statement = await createTestBankStatement(companyId,bank.id);
  const movement = {description:'Tenant rent', amount:-12, date:'2026-01-01'};
  const tx = await createTestBankTransaction(companyId,statement.id,movement);
  const snapshot = () => Promise.all([db.glAccount.findMany({orderBy:{id:'asc'}}), db.bankAccount.findMany(), db.bankTransaction.findMany(), db.journalEntry.findMany()]);
  const before = await snapshot();
  const context = {entityId:'tenant',entityName:'Tenant',meaning:'Monthly rent',account,group:movementEvidence('tenant',{...movement,id:tx.id,bankAccountId:bank.id})};
  const condition = {field:'description',operator:'equals',value:movement.description};
  const candidate = buildReviewedCandidate(companyId,context,condition,previewKey(companyId,context,condition));
  if (!candidate.ok) throw Error(candidate.reason);
  const id = await submitReviewedCandidate(companyId,candidate,async (url, init) => POST(new NextRequest(`http://localhost${url}`, {...init, headers:{...init.headers, authorization:`Bearer ${token}`}}), {params:Promise.resolve({})}));
  const persisted = await db.bankRule.findMany({ where: { companyId }, select: {
    id:true, companyId:true, name:true, isActive:true, transactionDirection:true, conditions:true, debitGlAccountId:true, creditGlAccountId:true,
  } });
  expect(persisted).toEqual([{id,companyId,...candidate.body,creditGlAccountId:null}]);
  console.info('Disposable fixture readback:', JSON.stringify(persisted[0]));
  // Compare persisted scalar values (including dates and Prisma decimals), not ORM prototypes.
  expect(JSON.stringify(await snapshot())).toBe(JSON.stringify(before));
});
