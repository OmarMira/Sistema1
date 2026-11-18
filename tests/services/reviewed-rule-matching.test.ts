import {beforeEach,describe,expect,it,vi} from 'vitest';
const m=vi.hoisted(()=>({
 resolve:vi.fn(),root:{company:{findUnique:vi.fn()},bankRule:{findMany:vi.fn()},
  bankStatement:{findMany:vi.fn()},bankTransaction:{findMany:vi.fn()},
  pendingApproval:{findMany:vi.fn()},entityContext:{findMany:vi.fn()}},
}));
vi.mock('@/lib/db',()=>({db:m.root}));
vi.mock('@/lib/services/rule-precedence-apply-all-resolver',()=>({resolveApplyAllRule:m.resolve}));
vi.mock('@/lib/services/journal-entry.service',()=>({JournalEntryService:{}}));
vi.mock('@/lib/fiscal-period-guard',()=>({assertActiveFiscalPeriod:vi.fn()}));
vi.mock('fs/promises',()=>({readFile:vi.fn(async()=>JSON.stringify(['SOCIO','OTRO']))}));
import * as engine from '@/lib/services/apply-all-engine';
import {loadEntityFirstContext} from '@/lib/services/rule-matching-engine';
import {getKnownSocioPatterns} from '@/lib/services/entity-classifier';
import type {RuleRecord} from '@/lib/services/rule-precedence-import-resolver';
const candidate:RuleRecord={id:'draft',name:'Payment',companyId:'c1',priority:5,isActive:false,
 conditionType:'equals',conditionValue:'PAYMENT',transactionDirection:'debit',
 glAccountId:'gl-1',debitGlAccountId:'gl-1',creditGlAccountId:null,
 conditions:[{field:'description',operator:'equals',value:'PAYMENT'},
  {field:'bankAccountId',operator:'equals',value:'Bank-A'}]};
const competitor={...candidate,id:'other',name:'Other',priority:10,isActive:true};
const row=(id:string,description='PAYMENT',status='unreviewed')=>({id,statementId:'s1',description,status,
 amount:-10,date:new Date('2026-01-01'),updatedAt:new Date('2026-01-01'),importHash:null,
 isIgnored:false,isReconciled:false,glAccountId:null,journalEntryId:null,matchedRuleId:null});
function client(rules:RuleRecord[]=[competitor],rows=[row('z1'),row('z2')]){
 return{company:{findUnique:vi.fn(async(_args?:unknown)=>({maxApplyTransactions:2,entityFirstMode:true}))},
  bankRule:{findMany:vi.fn(async(_args?:unknown)=>rules)},bankStatement:{findMany:vi.fn(async(_args?:unknown)=>[{id:'s1',bankAccountId:'Bank-A'}])},
  bankTransaction:{findMany:vi.fn(async(_args?:unknown)=>rows)},pendingApproval:{findMany:vi.fn(async(_args?:unknown)=>[])},
  entityContext:{findMany:vi.fn(async(_args?:unknown)=>[{pattern:'OWNER',role:'OTRO',roles:'["SOCIO"]'}])}};
}
beforeEach(()=>{
 vi.clearAllMocks();const base=client();
 for(const name of Object.keys(m.root) as Array<keyof typeof m.root>){
  const target=m.root[name] as Record<string,ReturnType<typeof vi.fn>>;
  for(const method of Object.keys(target))target[method].mockImplementation((base[name] as any)[method]);
 }
 m.resolve.mockImplementation(async(tx,rules)=>{
  const winner=rules.find((r:RuleRecord)=>r.id===(tx.description==='PAYMENT'?'draft':'other'));
  return winner?{matchedRuleId:winner.id,resolvedRule:winner}:{matchedRuleId:null,resolvedRule:null};
 });
});
describe('read-only reviewed candidate overlay in the existing winner pipeline',()=>{
 it('uses the transaction executor and overlays an inactive candidate without consuming its cap on competitors',async()=>{
  expect(typeof engine.matchReviewedRuleCandidate).toBe('function');
  const tx=client([competitor],[row('a1','OTHER'),row('a2','OTHER'),row('a3','OTHER'),row('z1'),row('z2')]);
  const result=await engine.matchReviewedRuleCandidate(tx as any,'c1',candidate);
  expect(result.match.matchedRules.map(r=>[r.rule.id,r.txIds])).toEqual([['draft',['z1','z2']]]);
  expect(result.match.totalCount).toBe(2);expect(result.match.totalAmount).toBe(-20);
  expect(result.snapshot.rules.map(r=>[r.id,r.isActive])).toEqual([['draft',true],['other',true]]);
  expect(result.snapshot.knownSocioPatterns).toEqual(['owner']);
  expect(result.snapshot.rolePriorities).toEqual({SOCIO:1,OTRO:2});
  expect(result.snapshot.rows).toHaveLength(5);
  expect(candidate.isActive).toBe(false);expect(m.root.bankRule.findMany).not.toHaveBeenCalled();
  expect(tx.bankRule.findMany).toHaveBeenCalledExactlyOnceWith({where:{companyId:'c1',isActive:true},orderBy:{priority:'asc'}});
  expect(m.resolve.mock.calls[0][0]).toMatchObject({bankAccountId:'Bank-A'});
 });
 it('includes the only inactive candidate and excludes private review states without mutating public options',async()=>{
  expect(typeof engine.matchReviewedRuleCandidate).toBe('function');
  const tx=client([],[row('a1','PAYMENT','pending_review'),row('a2','PAYMENT','suspense'),row('z1')]);
  const result=await engine.matchReviewedRuleCandidate(tx as any,'c1',candidate);
  expect(result.match.matchedRules[0].txIds).toEqual(['z1']);
  expect(tx.bankTransaction.findMany.mock.calls[0][0]).toMatchObject({where:{AND:expect.arrayContaining([{status:{in:['unreviewed','posted']}}])}});
 });
 it('deduplicates an already active candidate and rejects another tenant before reading',async()=>{
  expect(typeof engine.matchReviewedRuleCandidate).toBe('function');
  const tx=client([{...candidate,isActive:true},competitor]);
  const result=await engine.matchReviewedRuleCandidate(tx as any,'c1',candidate);
  expect(result.snapshot.rules.filter(r=>r.id==='draft')).toHaveLength(1);
  const foreign=client();await expect(engine.matchReviewedRuleCandidate(foreign as any,'c2',candidate)).rejects.toThrow('Candidate company mismatch');
  expect(foreign.company.findUnique).not.toHaveBeenCalled();
 });
 it('threads a supplied read executor through entity-first and SOCIO role reads',async()=>{
  const tx=client();
  expect(await loadEntityFirstContext('c1',tx as any)).toEqual({knownSocioPatterns:['owner'],entityFirstMode:true});
  expect(await getKnownSocioPatterns('c1',tx as any)).toEqual(['owner']);
  expect(m.root.company.findUnique).not.toHaveBeenCalled();expect(m.root.entityContext.findMany).not.toHaveBeenCalled();
 });
 it('preserves legacy public matching without the private overlay or status restriction',async()=>{
  const result=await engine.matchTransactions('c1',{reviewedCandidate:candidate} as any);
  expect(result.totalCount).toBe(0);expect(m.root.bankRule.findMany).toHaveBeenCalledTimes(1);
  const where=m.root.bankTransaction.findMany.mock.calls[0][0].where;
  expect(JSON.stringify(where)).not.toContain('"status"');
 });
});
