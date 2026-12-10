import { beforeEach, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/accounts/route';

const h = vi.hoisted(() => {
  const parent = { id: 'p', companyId: 'c', code: '10', isActive: true, accountType: 'asset', normalBalance: 'debit' };
  const rows: any[] = [];
  const glAccount = {
    findUnique: async () => null,
    findFirst: async ({where}: any) => where.id === parent.id && where.companyId === parent.companyId ? parent : null,
    findMany: async () => rows,
    create: async ({data}: any) => { rows.push(data); return data; },
  };
  const tx = { glAccount, $queryRaw: async (_: unknown, id: string, company: string) => id === parent.id && company === parent.companyId ? [parent] : [] };
  return { parent, rows, db: { glAccount, $transaction: async (fn: any) => fn(tx) }, audit: vi.fn(), invalidate: vi.fn() };
});
vi.mock('@/lib/db', () => ({ db: h.db }));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (fn: unknown) => fn }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: () => ({companyId:'c', userId:'u'}) }));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: vi.fn() }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: vi.fn() }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: h.audit }));
vi.mock('@/lib/cache', () => ({ journalAccountsCache: { invalidate: h.invalidate } }));
const body = { parentId:'p', code:'10-01', name:'Office supplies', accountType:'asset', normalBalance:'debit' };
const post = (patch = {}) => (POST as any)(new Request('http://localhost/api/accounts', {method:'POST', body:JSON.stringify({...body,...patch})}));
beforeEach(() => { h.rows.length = 0; h.parent.isActive = true; h.parent.companyId = 'c'; vi.clearAllMocks(); });
it('creates first child then rejects equivalent sibling with fresh code', async () => {
  expect((await post()).status).toBe(201);
  expect(h.rows[0]).toMatchObject(body);
  expect((await post({code:'10-02',name:' OFFICE   Supplies '})).status).toBe(409);
  expect(h.rows).toHaveLength(1); expect(h.audit).toHaveBeenCalledTimes(1); expect(h.invalidate).toHaveBeenCalledTimes(1);
});
it.each(['missing','inactive','foreign','code','type','balance'] as const)('rejects %s without writing', async reason => {
  if (reason === 'inactive') h.parent.isActive = false;
  if (reason === 'foreign') h.parent.companyId = 'other';
  const patch = {missing:{parentId:'none'},inactive:{},foreign:{},code:{code:'10-11'},type:{accountType:'expense'},balance:{normalBalance:'credit'}}[reason];
  expect((await post(patch)).status).toBe(['missing','foreign'].includes(reason) ? 404 : 409);
  expect(h.rows).toHaveLength(0); expect(h.audit).not.toHaveBeenCalled(); expect(h.invalidate).not.toHaveBeenCalled();
});
it('keeps top-level creation independent of child numbering', async () => {
  expect((await post({parentId:null,code:'90'})).status).toBe(201);
  expect(h.rows[0]).toMatchObject({code:'90',parentId:null});
});
