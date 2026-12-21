import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({ company:vi.fn(), account:vi.fn(), statement:vi.fn(), moves:vi.fn(), audit:vi.fn(), entitlement:vi.fn() }));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: () => ({companyId:'fixture-company',userId:'fixture-user'}) }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: m.entitlement }));
vi.mock('@/lib/db', () => ({ db: {
  company:{findUnique:m.company}, bankAccount:{findMany:m.account},
  bankStatement:{findMany:m.statement}, bankTransaction:{findMany:m.moves},
}}));
vi.mock('@/lib/reports/direct-export-audit',()=>({recordDirectReportExport:m.audit}));
import { GET as csv } from '@/app/api/export/csv/route';
import { GET as print } from '@/app/api/export/pdf/route';
const request = (extra = '', dates = '&startDate=2026-01-01&endDate=2026-01-31') =>
  new NextRequest('http://localhost/api/export?type=accountant_handoff'+dates+extra);
const ctx = { params: Promise.resolve({}) };
const asDate = (x:string) => new Date(x+'T00:00:00Z');
beforeEach(() => {
  vi.resetAllMocks();
  m.company.mockResolvedValue({legalName:'<Synthetic company>'});
  m.account.mockResolvedValue([{id:'bank-fixture',accountName:'Cuenta ficticia',bankName:'Banco ficticio',currency:'EUR'}]);
  m.statement.mockResolvedValue([{id:'extract-fixture',bankAccountId:'bank-fixture',startDate:asDate('2026-01-01'),endDate:asDate('2026-01-30'),openingBalance:'100.10',closingBalance:'100.00'}]);
  m.moves.mockResolvedValue([{id:'movement-fixture',date:asDate('2026-01-30'),amount:'-0.10',
    description:'=FICTITIOUS <only opted in>',isReconciled:false,status:'pending_review',
    statement:{id:'extract-fixture',bankAccountId:'bank-fixture'},
    glAccount:{companyId:'foreign',code:'foreign-code',name:'FOREIGNLEDGER'}}]);
});

it('keeps CSV bank-level scope, explicit pending and gap, private defaults and audit', async ()=> {
  const res=await csv(request(),ctx); const contents=await res.text();
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toContain('no-store');
  expect(contents).toContain('2026-01-31');
  expect(contents).toContain('Pendiente');
  expect(contents).toContain('EUR');
  expect(contents).toContain('-0.10');
  expect(contents).toContain('movement-fixture');
  expect(contents).not.toContain('FOREIGNLEDGER');
  expect(contents).not.toContain('FICTITIOUS');
  expect(m.entitlement).toHaveBeenCalledWith('accounting');
  expect(m.moves.mock.calls[0][0]).toMatchObject({
    where:{date:{gte:asDate('2026-01-01'),lt:asDate('2026-02-01')},statement:{companyId:'fixture-company',bankAccount:{companyId:'fixture-company'}}},
    select:{description:false},
  });
  expect(m.account.mock.calls[0][0].select).not.toHaveProperty('accountNo');
  expect(m.audit).toHaveBeenCalledExactlyOnceWith({companyId:'fixture-company',userId:'fixture-user'},'accountant_handoff','csv',expect.any(String),expect.any(URLSearchParams));
});

it('renders the same report inline and escapes HTML with opt-in descriptions',async ()=>{
  const res=await print(request('&includeDescriptions=1'),ctx); const contents=await res.text();
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/html');
  expect(res.headers.get('content-disposition')).toMatch(/^inline/);
  expect(contents).toContain('&lt;Synthetic company&gt;');
  expect(contents).toContain('=FICTITIOUS &lt;only opted in&gt;');
  expect(contents).not.toContain('<only opted in>');
  expect(m.audit.mock.calls[0][2]).toBe('print');
});

it('protects CSV formula-like opted-in text',async ()=>{
  const res=await csv(request('&includeDescriptions=1'),ctx);
  expect(await res.text()).toContain("'=FICTITIOUS");
});

it('calendar date strict and missing before DB, foreign bank and over-limit never audited', async ()=>{
  expect((await csv(request('','&startDate=2026-02-30&endDate=2026-03-01'),ctx)).status).toBe(400);
  expect((await print(request('',''),ctx)).status).toBe(400);
  expect(m.moves).not.toHaveBeenCalled();
  m.account.mockResolvedValueOnce([]);
  expect((await csv(request('&bankAccountId=foreign'),ctx)).status).toBe(404);
  m.moves.mockResolvedValueOnce(Array(50001).fill({}));
  expect((await print(request(),ctx)).status).toBe(413);
  expect(m.audit).not.toHaveBeenCalled();
});

it('never returns an unaudited file if audit storage fails', async ()=>{
  m.audit.mockRejectedValueOnce(new Error('audit unavailable'));
  await expect(csv(request(),ctx)).rejects.toThrow('audit unavailable');
});
