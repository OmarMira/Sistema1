import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { NextRequest } from 'next/server';
import { expect, it } from 'vitest';
import { db } from '@/lib/db';
import { createSession } from '@/lib/sessions';
import { POST } from '@/app/api/accounts/route';
import { createTestCompany, createTestCompanyMember, createTestGlAccount, createTestUser } from '../helpers/factories';

const owner = process.env.ECONOMIC_PREPARED_PG_OWNER;
it.runIf(Boolean(owner))('concurrent equivalent children commit once under the same parent', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  const directory = process.env.ECONOMIC_PREPARED_PG_DATA;
  if (!owner || !/^[a-f0-9]{32}$/.test(owner) || !directory || url.username !== `economic_${owner}` ||
      url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || Number(url.port) < 49152 ||
      url.pathname !== '/accountexpress_bootstraptest') throw new Error('Disposable cluster required');
  const [identity] = await db.$queryRaw<{dir:string; owner:string; marker:string; port:string; name:string}[]>`
    SELECT current_setting('data_directory') AS dir, pg_get_userbyid(datdba) AS owner,
      current_setting('economic_prepared.owner') AS marker, current_setting('port') AS port, current_database() AS name
    FROM pg_database WHERE datname = current_database()`;
  expect(identity).toMatchObject({owner:url.username, marker:owner, port:url.port, name:'accountexpress_bootstraptest'});
  expect(realpathSync(identity.dir)).toBe(realpathSync(directory));
  const company = await createTestCompany();
  const user = await createTestUser(`${randomUUID()}@example.test`);
  await createTestCompanyMember(user.id, company.id);
  const token = await createSession(user.id);
  const parent = await createTestGlAccount({companyId: company.id, code:'10', name:'Parent'});
  const submit = (code: string, name: string) => POST(new NextRequest(`http://localhost/api/accounts?companyId=${company.id}`, {
    method:'POST', headers:{authorization:`Bearer ${token}`, 'content-type':'application/json'},
    body:JSON.stringify({code, name, parentId:parent.id, accountType:parent.accountType, normalBalance:parent.normalBalance}),
  }), {params:Promise.resolve({})});
  let pending: Promise<PromiseSettledResult<Response>[]> | undefined;
  try {
    await db.$transaction(async holder => {
      await holder.$queryRaw`SELECT id FROM "GlAccount" WHERE id = ${parent.id} FOR UPDATE`;
      await holder.glAccount.create({ data: {
        companyId: company.id, parentId: parent.id, code: '10-01', name: 'Office supplies',
        accountType: parent.accountType, normalBalance: parent.normalBalance,
      } });
      pending = Promise.allSettled([submit('10-02', ' OFFICE   SUPPLIES ')]);
      const deadline = Date.now() + 3500;
      do {
        // pg_stat_activity may cache its snapshot for the transaction. Refresh
        // it so a waiter that arrived after the first poll becomes visible.
        await holder.$executeRaw`SELECT pg_stat_clear_snapshot()`;
        const [row] = await holder.$queryRaw<{ waiting: boolean }[]>`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity a WHERE a.datname = current_database()
          AND a.wait_event_type = 'Lock' AND a.query LIKE '%"GlAccount"%FOR UPDATE%'
          AND pg_backend_pid() = ANY(pg_blocking_pids(a.pid))
        ) AS waiting`;
        if (row.waiting) return; // Only now may the holder commit 10-01.
        await delay(20);
      } while (Date.now() < deadline);
      throw new Error('POST did not observably wait on the held parent row lock');
    }, { timeout: 7500 });
    const [result] = await pending!;
    if (result.status === 'rejected') throw result.reason;
    expect(result.value.status).toBe(409);
    expect(await result.value.json()).toEqual({ error: 'Child account name is empty or already in use' });
    expect(await db.glAccount.findMany({ where: { companyId: company.id, parentId: parent.id },
      select: { code: true, name: true } })).toEqual([{ code: '10-01', name: 'Office supplies' }]);
  } finally {
    // The transaction has committed or rolled back, releasing its locks even
    // on a polling error. Drain the request before the fixture exits.
    await pending;
  }
});
