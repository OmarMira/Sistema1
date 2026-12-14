import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m=vi.hoisted(()=>({
 scoped:true, bankId:'Bank-A' as string|null, rows:[] as Record<string,unknown>[], statements:[] as Record<string,unknown>[],
 statementRead:vi.fn(), transactionRead:vi.fn(), bankRead:vi.fn(), acquire:vi.fn(), write:vi.fn(),
 audit:vi.fn(), fiscal:vi.fn(), winner:vi.fn(), revalidate:vi.fn(), transaction:vi.fn(),
 journalLines:vi.fn(),
}));
vi.mock('@/lib/api-handler',()=>({apiHandler:(handler:unknown)=>handler}));
vi.mock('@/lib/context-storage',()=>({requireCompanyContext:()=>({companyId:'c1',userId:'u1'})}));
vi.mock('@/lib/rbac',()=>({requireCompanyRole:vi.fn()}));
vi.mock('@/lib/module-entitlement-guard',()=>({requireModuleEntitlement:vi.fn()}));
vi.mock('@/lib/audit',()=>({createAuditLogWithRetry:m.audit}));
vi.mock('@/lib/fiscal-period-guard',()=>({assertActiveFiscalPeriod:m.fiscal}));
vi.mock('@/lib/services/journal-entry.service',()=>({JournalEntryService:{recalculateBalance:vi.fn()}}));
vi.mock('@/lib/journal-chain',()=>({appendEntryToJournalChain:vi.fn()}));
vi.mock('@/app/api/reconciliation/auto/helpers',()=>({revalidateAutoMatchCandidate:m.revalidate}));
vi.mock('@/lib/services/single-rule-apply.service',()=>({
 excludePendingHumanDecisions:vi.fn(async()=>({})),executeSingleRuleClassificationApply:m.acquire,
}));
vi.mock('@/lib/services/rule-matching-engine',async importOriginal=>{
 const actual=await importOriginal<typeof import('@/lib/services/rule-matching-engine')>();
 return {...actual,transactionMatchesRule:vi.fn(actual.transactionMatchesRule),
  loadEntityFirstContext:vi.fn(async()=>({knownSocioPatterns:[],entityFirstMode:false})),
  loadRolePriorities:vi.fn(async()=>({})),evaluateWinningRule:m.winner};
});
const rule=()=>({id:'r1',companyId:'c1',name:'Payment',isActive:true,priority:10,
 conditionType:'equals',conditionValue:'PAYMENT',transactionDirection:'debit',glAccountId:'gl-1',
 debitGlAccountId:'gl-1',creditGlAccountId:null,
 conditions:m.scoped?[
  {field:'description',operator:'equals',value:'PAYMENT'},
  {field:'bankAccountId',operator:'equals',value:'Bank-A'},
 ]:undefined});
vi.mock('@/lib/db',()=>({db:{
 bankRule:{findFirst:vi.fn(async()=>rule()),findMany:vi.fn(async()=>[rule()])},
 bankAccount:{findFirst:m.bankRead},bankStatement:{findMany:m.statementRead},
 bankTransaction:{findMany:m.transactionRead,update:m.write},entityContext:{findMany:vi.fn(async()=>[])},
 journalLine:{findMany:m.journalLines},
 $transaction:m.transaction,
}}));
import { db } from '@/lib/db';
import { transactionMatchesRule } from '@/lib/services/rule-matching-engine';
import { POST as apply } from '@/app/api/bank-rules/[id]/route';
import { POST as auto } from '@/app/api/reconciliation/auto/route';
import { POST as preview } from '@/app/api/reconciliation/auto-preview/route';
const movement=(id:string,statementId:string)=>({id,statementId,description:'PAYMENT',amount:-10,date:new Date('2026-01-01')});
const request=(body:unknown)=>new NextRequest('http://localhost/api/test?companyId=foreign',{
 method:'POST',body:JSON.stringify(body),
});
const context={params:Promise.resolve({id:'r1'})};
beforeEach(()=>{
 vi.clearAllMocks();m.scoped=true;m.bankId='Bank-A';
 m.statements=[{id:'sA',bankAccountId:'Bank-A'},{id:'sB',bankAccountId:'Bank-B'},
  {id:'sCase',bankAccountId:'bank-a'},{id:'sMissing'}];
 m.rows=m.statements.map(s=>movement(String(s.id),String(s.id)));
 m.statementRead.mockImplementation(async()=>m.statements);
 m.transactionRead.mockImplementation(async()=>m.rows);
 m.bankRead.mockImplementation(async()=>m.bankId?{id:m.bankId,companyId:'c1',glAccountId:'bank-gl'}:null);
 m.transaction.mockImplementation(async work=>work(db));
 m.acquire.mockImplementation(async(_tx,input)=>({actualMatched:input.debitIds.length+input.creditIds.length,
  acquiredIds:[...input.debitIds,...input.creditIds]}));
 m.winner.mockImplementation(rules=>rules[0]);m.revalidate.mockResolvedValue(true);
 m.journalLines.mockResolvedValue([]);
});
describe('source-account forwarding through actual public HTTP loaders',()=>{
 it('single-rule apply resolves bank from each statement, never from body or another statement',async()=>{
  const r=await apply(request({action:'apply',bankAccountId:'Bank-B'}),context);
  expect(r.status).toBe(200);expect(await r.json()).toEqual({success:true,matched:1,total:4});
  expect(m.statementRead).toHaveBeenCalledWith({where:{companyId:'c1'},select:{id:true,bankAccountId:true}});
  expect(m.acquire).toHaveBeenCalledExactlyOnceWith(db,expect.objectContaining({companyId:'c1',debitIds:['sA'],creditIds:[]}));
  expect(vi.mocked(transactionMatchesRule).mock.calls.map(([t])=>t.bankAccountId)).toEqual(['Bank-A','Bank-B','bank-a',undefined]);
  expect(m.write).not.toHaveBeenCalled();expect(m.fiscal).toHaveBeenCalledTimes(1);
 });
 it('single-rule apply preserves unscoped matching across all source accounts',async()=>{
  m.scoped=false;const r=await apply(request({action:'apply'}),context);
  expect(r.status).toBe(200);expect((await r.json()).matched).toBe(4);
  expect(m.acquire.mock.calls[0][1]).toMatchObject({debitIds:['sA','sB','sCase','sMissing'],creditIds:[]});
 });
 for(const [name,handler]of [['auto',auto],['preview',preview]]as const){
  for(const [account,matched]of [['Bank-A',1],['Bank-B',0],['bank-a',0]]as const){
   it(`${name} forwards the verified ${account} account to matching and winner selection`,async()=>{
    m.bankId=account;m.statements=[{id:'s-current'}];m.rows=[movement('t-current','s-current')];
    const r=await handler(request({bankAccountId:account,companyId:'foreign',matchByAmount:false,createJournalEntries:false}),context);
    expect(r.status).toBe(200);expect(await r.json()).toMatchObject({success:true,matched,matchedByRule:matched,matchedByAmount:0});
    expect(m.bankRead).toHaveBeenCalledWith(expect.objectContaining({where:{id:account,companyId:'c1'}}));
    expect(vi.mocked(transactionMatchesRule).mock.calls[0][0]).toMatchObject({id:'t-current',bankAccountId:account});
    if(name==='auto'&&matched){
     expect(m.winner.mock.calls[0][1]).toMatchObject({id:'t-current',bankAccountId:account});
     expect(m.write).toHaveBeenCalledExactlyOnceWith({where:{id:'t-current'},data:expect.objectContaining({matchedRuleId:'r1',glAccountId:'gl-1'})});
    }else expect(m.write).not.toHaveBeenCalled();
    expect(m.acquire).not.toHaveBeenCalled();
   });
  }
  it(`${name} keeps unscoped rules matching on another bank`,async()=>{
   m.scoped=false;m.bankId='Bank-B';m.statements=[{id:'s-current'}];m.rows=[movement('t-current','s-current')];
   const r=await handler(request({bankAccountId:'Bank-B',matchByAmount:false}),context);
   expect(r.status).toBe(200);expect((await r.json()).matched).toBe(1);
  });
  it(`${name} rejects a missing account without matching or movement writes`,async()=>{
   m.bankId=null;const r=await handler(request({bankAccountId:'missing',matchByAmount:false}),context);
   expect(r.status).toBe(404);expect(await r.json()).toEqual({error:'Bank account not found'});
   expect(transactionMatchesRule).not.toHaveBeenCalled();expect(m.write).not.toHaveBeenCalled();expect(m.acquire).not.toHaveBeenCalled();
  });
 }
});

describe('reconciliation auto and preview report rule conflicts instead of picking a winner',()=>{
 const paymentNames=[{id:'r1',name:'Payment'},{id:'r2',name:'Rent'}];
 const conflictingRules=()=>[
  {...rule(),id:'r1',name:'Payment',priority:10},
  {...rule(),id:'r2',name:'Rent',priority:20},
 ];
 const postedEntry=()=>[{
  entryId:'je-existing',debit:0,credit:10,glAccountId:'bank-gl',
  entry:{id:'je-existing',date:new Date('2026-01-01'),description:'Existing entry',reference:null,
   lines:[{glAccountId:'bank-gl'},{glAccountId:'gl-existing'}]},
 }];
 const expectedConflict={
  transaction:{id:'t-conflict',date:'2026-01-01T00:00:00.000Z',description:'PAYMENT',amount:-10},
  rules:paymentNames,
 };
 const single=()=>{
  m.bankId='Bank-A';m.statements=[{id:'s-one',bankAccountId:'Bank-A'}];
  m.rows=[movement('t-one','s-one')];
  vi.mocked(db.bankRule.findMany).mockResolvedValue([rule()] as never);
 };
 const conflicting=()=>{
  m.bankId='Bank-A';m.statements=[{id:'s-conflict',bankAccountId:'Bank-A'}];
  m.rows=[movement('t-conflict','s-conflict')];
  vi.mocked(db.bankRule.findMany).mockResolvedValue(conflictingRules() as never);
 };

 it('auto writes nothing for a movement matched by two active rules and names both rules as a conflict',async()=>{
  conflicting();m.journalLines.mockResolvedValue(postedEntry());
  const r=await auto(request({bankAccountId:'Bank-A',companyId:'c1',matchByAmount:true,createJournalEntries:true}),context);
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({
   success:true,matched:0,total:1,matchedByRule:0,matchedByAmount:0,
   journalEntriesCreated:0,unresolvedRuleMatches:0,conflicts:[expectedConflict],
  });
  expect(m.winner).not.toHaveBeenCalled();
  expect(m.write).not.toHaveBeenCalled();
  expect(m.fiscal).not.toHaveBeenCalled();
 });

 it('preview reports the same conflict for the same movement and applies nothing',async()=>{
  conflicting();m.journalLines.mockResolvedValue(postedEntry());
  const r=await preview(request({bankAccountId:'Bank-A',companyId:'c1',matchByAmount:true}),context);
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({
   success:true,matched:0,total:1,matchedByRule:0,matchedByAmount:0,conflicts:[expectedConflict],
  });
  expect(m.winner).not.toHaveBeenCalled();
  expect(m.write).not.toHaveBeenCalled();
 });

 it('auto keeps single-match behaviour byte-identical and reports no conflicts',async()=>{
  single();
  const r=await auto(request({bankAccountId:'Bank-A',companyId:'c1',matchByAmount:false,createJournalEntries:false}),context);
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({
   success:true,matched:1,total:1,matchedByRule:1,matchedByAmount:0,
   journalEntriesCreated:0,unresolvedRuleMatches:0,
  });
  expect(m.write).toHaveBeenCalledExactlyOnceWith({where:{id:'t-one'},
   data:expect.objectContaining({glAccountId:'gl-1',isReconciled:true,matchedRuleId:'r1'})});
  expect(m.fiscal).toHaveBeenCalledOnce();
 });

 it('preview keeps single-match behaviour byte-identical and reports no conflicts',async()=>{
  single();
  const r=await preview(request({bankAccountId:'Bank-A',companyId:'c1',matchByAmount:false}),context);
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({success:true,matched:1,total:1,matchedByRule:1,matchedByAmount:0});
  expect(m.write).not.toHaveBeenCalled();
 });

 for(const [name,handler]of [['auto',auto],['preview',preview]]as const){
  it(`${name} never treats a matching inactive rule as a conflict`,async()=>{
   single();
   vi.mocked(db.bankRule.findMany).mockResolvedValue([
    {...rule(),id:'r1',name:'Payment'},
    {...rule(),id:'r2',name:'Inactive Rent',isActive:false,priority:1},
   ] as never);
   const r=await handler(request({bankAccountId:'Bank-A',companyId:'c1',matchByAmount:false}),context);
   expect(r.status).toBe(200);
   const body=await r.json();
   expect(body).not.toHaveProperty('conflicts');
   expect(body).toMatchObject({success:true,matched:1,matchedByRule:1,matchedByAmount:0});
   expect(db.bankRule.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where:{companyId:'c1',isActive:true},
   }));
  });
 }
});
