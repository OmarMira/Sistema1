import {beforeEach,describe,expect,it,vi} from 'vitest';
const m=vi.hoisted(()=>({
 resolve:vi.fn(),root:{company:{findUnique:vi.fn()},bankRule:{findMany:vi.fn()},
  bankStatement:{findMany:vi.fn()},bankTransaction:{findMany:vi.fn()},
  pendingApproval:{findMany:vi.fn()},entityContext:{findMany:vi.fn()}},
}));
vi.mock('@/lib/db',()=>({db:m.root}));
vi.mock('@/lib/services/rule-precedence-apply-all-resolver',()=>({resolveApplyAllRule:m.resolve}));
// Step 6 — the posting tests below exercise the REAL journal writer and the
// REAL fiscal guard: an entry is only an entry if it is created as posted and
// the period guard rejects closed periods.
vi.mock('@/lib/services/journal-entry.service',async importOriginal=>await importOriginal<object>());
vi.mock('@/lib/fiscal-period-guard',async importOriginal=>await importOriginal<object>());
vi.mock('@/lib/audit',()=>({createAuditLogWithRetry:vi.fn(async()=>{})}));
vi.mock('fs/promises',()=>({readFile:vi.fn(async()=>JSON.stringify(['SOCIO','OTRO']))}));
import * as engine from '@/lib/services/apply-all-engine';
import {executeSingleRuleClassificationApply} from '@/lib/services/single-rule-apply.service';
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

// ─── Step 6 — applying a rule ALWAYS posts the accounting entry ─────────────
// The reviewed/single door (`executeSingleRuleClassificationApply`, used by
// "Aplicar al historial" and the single-rule apply endpoint) posts the SAME
// posted journal entry Apply All posts, inside the SAME transaction: the
// classification and its entry commit together or not at all, and only once.
const BANK_GL='gl-bank';
const EXPENSE_GL='gl-exp';
const LEDGER_COMPANY='c1';

type Row=Record<string,any>;

// Minimal in-memory Prisma executor: every service runs for real against it
// (JournalEntryService + the JH2 chain append + balance recalculation), and
// `runTx` gives it the rollback semantics the real `$transaction` provides.
function makeLedger(seed?:{movement?:Row;lockedPeriod?:boolean;competingRule?:boolean}){
 const state={
  rules:[] as Row[],statements:[] as Row[],bankAccounts:[] as Row[],movements:[] as Row[],
  glAccounts:[] as Row[],journalEntries:[] as Row[],journalLines:[] as Row[],
  ruleApplyRecords:[] as Row[],pendingApprovals:[] as Row[],fiscalPeriods:[] as Row[],
  head:{lastHash:null as string|null,lastEntryId:null as string|null},seq:0,
 };
 const nextId=(prefix:string)=>`${prefix}-${++state.seq}`;

 const matches=(row:Row,where:any):boolean=>{
  if(!where)return true;
  if(Array.isArray(where.AND)&&!where.AND.every((clause:any)=>matches(row,clause)))return false;
  if(Array.isArray(where.OR)&&!where.OR.some((clause:any)=>matches(row,clause)))return false;
  return Object.entries(where).filter(([key])=>key!=='AND'&&key!=='OR').every(([key,cond]:[string,any])=>{
   const value=row[key];
   if(cond===null)return value===null;
   if(typeof cond==='object'&&cond!==null){
    if('in' in cond)return(cond.in as any[]).includes(value);
    if('notIn' in cond)return!(cond.notIn as any[]).includes(value);
    if('not' in cond)return cond.not===null?value!==null:value!==cond.not;
    if('lte' in cond&&new Date(value).getTime()>new Date(cond.lte).getTime())return false;
    if('gte' in cond&&new Date(value).getTime()<new Date(cond.gte).getTime())return false;
    return true;
   }
   return value===cond;
  });
 };

 const rule=(id:string,name:string)=>({id,name,companyId:LEDGER_COMPANY,priority:id==='r1'?10:20,
  isActive:true,conditions:[],conditionType:'contains',conditionValue:'OFFICE',
  transactionDirection:'any',glAccountId:EXPENSE_GL,debitGlAccountId:EXPENSE_GL,creditGlAccountId:null});

 state.rules.push(rule('r1','Office rule'));
 if(seed?.competingRule)state.rules.push(rule('r2','Competing office rule'));
 state.glAccounts.push(
  {id:BANK_GL,companyId:LEDGER_COMPANY,normalBalance:'debit',balance:0},
  {id:EXPENSE_GL,companyId:LEDGER_COMPANY,normalBalance:'debit',balance:0},
 );
 state.bankAccounts.push({id:'bank-1',companyId:LEDGER_COMPANY,glAccountId:BANK_GL});
 state.statements.push({id:'st-1',companyId:LEDGER_COMPANY,bankAccountId:'bank-1'});
 state.movements.push({id:'m1',statementId:'st-1',date:new Date('2026-01-15'),
  description:'OFFICE SUPPLIES',amount:-150,importHash:null,status:'unreviewed',
  isReconciled:false,isIgnored:false,glAccountId:null,matchedRuleId:null,journalEntryId:null,
  journalLineId:null,ruleApplyRecordId:null,...(seed?.movement??{})});
 if(seed?.lockedPeriod)state.fiscalPeriods.push({id:'fp-2026-01',companyId:LEDGER_COMPANY,
  name:'2026-01',startDate:new Date('2026-01-01'),endDate:new Date('2026-01-31'),isLocked:true});

 const tx:any={
  company:{findUnique:async()=>({entityFirstMode:false})},
  entityContext:{findMany:async()=>[]},
  pendingApproval:{findMany:async()=>state.pendingApprovals},
  fiscalPeriod:{findFirst:async({where}:any)=>state.fiscalPeriods.find(p=>matches(p,where))??null},
  bankRule:{findMany:async({where}:any)=>state.rules.filter(r=>matches(r,where))},
  bankStatement:{findMany:async({where}:any)=>state.statements.filter(s=>matches(s,where))},
  bankAccount:{findMany:async({where}:any)=>state.bankAccounts.filter(b=>matches(b,where))},
  bankTransaction:{
   findMany:async({where}:any)=>state.movements.filter(m=>matches(m,where)),
   updateManyAndReturn:async({where,data}:any)=>{
    const rows=state.movements.filter(m=>matches(m,where));
    for(const row of rows)Object.assign(row,data);
    return rows.map(row=>({id:row.id}));
   },
   updateMany:async({where,data}:any)=>{
    const rows=state.movements.filter(m=>matches(m,where));
    for(const row of rows)Object.assign(row,data);
    return{count:rows.length};
   },
   update:async({where,data}:any)=>{
    const row=state.movements.find(m=>matches(m,where));
    if(!row)throw new Error('BankTransaction not found');
    Object.assign(row,data);
    return row;
   },
  },
  ruleApplyRecord:{create:async({data}:any)=>{const row={id:nextId('rar'),...data};
   state.ruleApplyRecords.push(row);return row;}},
  journalEntry:{
   create:async({data}:any)=>{
    const entryId=nextId('je');
    const lines=(data.lines?.create??[]).map((line:any)=>({id:nextId('jl'),entryId,...line}));
    state.journalLines.push(...lines);
    const entry={id:entryId,companyId:data.companyId,date:data.date,description:data.description,
     reference:null,status:data.status,hash:null,previousHash:null,hashVersion:null,
     ruleApplyRecordId:null};
    state.journalEntries.push(entry);
    return entry;
   },
   findUnique:async({where}:any)=>{
    const entry=state.journalEntries.find(e=>e.id===where.id);
    if(!entry)return null;
    return{...entry,lines:state.journalLines.filter(l=>l.entryId===entry.id)};
   },
   findMany:async({where}:any)=>state.journalEntries.filter(e=>matches(e,where)),
   findFirst:async({where}:any)=>state.journalEntries.find(e=>matches(e,where))??null,
   update:async({where,data}:any)=>{
    const entry=state.journalEntries.find(e=>e.id===where.id);
    if(!entry)throw new Error('JournalEntry not found');
    Object.assign(entry,data);
    return entry;
   },
   updateMany:async({where,data}:any)=>{
    const rows=state.journalEntries.filter(e=>matches(e,where));
    for(const row of rows)Object.assign(row,data);
    return{count:rows.length};
   },
  },
  journalLine:{aggregate:async({where}:any)=>{
   const entryIds=state.journalEntries.filter(e=>matches(e,where.entry)).map(e=>e.id);
   const lines=state.journalLines.filter(l=>l.glAccountId===where.glAccountId&&entryIds.includes(l.entryId));
   return{_sum:{debit:lines.reduce((s,l)=>s+Number(l.debit??0),0),
    credit:lines.reduce((s,l)=>s+Number(l.credit??0),0)}};
  }},
  glAccount:{
   findUnique:async({where}:any)=>state.glAccounts.find(g=>g.id===where.id)??null,
   update:async({where,data}:any)=>{
    const row=state.glAccounts.find(g=>g.id===where.id);
    if(!row)throw new Error('GlAccount not found');
    Object.assign(row,data);
    return row;
   },
  },
  // Lock statements come as Prisma.Sql objects; the JH2 chain head comes as a
  // tagged template (string array) — the only INSERT...RETURNING in play.
  $queryRaw:async(first:any)=>Array.isArray(first)
   ?[{lastHash:state.head.lastHash,lastEntryId:state.head.lastEntryId}]:[],
  $executeRawUnsafe:async(_sql:string,hash:string,entryId:string)=>{state.head={lastHash:hash,lastEntryId:entryId};return 1;},
 };

 const runTx=async<T>(fn:(executor:any)=>Promise<T>):Promise<T>=>{
  const snapshot=structuredClone(state);
  try{return await fn(tx);}
  catch(error){
   Object.assign(state,snapshot);
   throw error;
  }
 };

 return{state,runTx};
}

const applyInput=()=>({companyId:LEDGER_COMPANY,userId:'u1',
 rule:{id:'r1',name:'Office rule',glAccountId:EXPENSE_GL,debitGlAccountId:EXPENSE_GL,creditGlAccountId:null},
 debitIds:['m1'],creditIds:[]});

describe('Step 6 — applying a rule posts the accounting entry',()=>{
 it('posts the posted journal entry for the classified movement, with the account the rule resolves to',async()=>{
  const ledger=makeLedger();
  const result=await ledger.runTx(tx=>executeSingleRuleClassificationApply(tx,applyInput()));

  expect(result.actualMatched).toBe(1);
  expect(ledger.state.journalEntries).toHaveLength(1);
  const entry=ledger.state.journalEntries[0];
  expect(entry.status).toBe('posted');
  // Withdrawal (amount < 0): Dr resolved expense account / Cr the bank account.
  expect(ledger.state.journalLines.map(l=>({account:l.glAccountId,debit:Number(l.debit),credit:Number(l.credit)})))
   .toEqual([{account:EXPENSE_GL,debit:150,credit:0},{account:BANK_GL,debit:0,credit:150}]);

  const movement=ledger.state.movements[0];
  expect(movement.glAccountId).toBe(EXPENSE_GL);
  expect(movement.matchedRuleId).toBe('r1');
  expect(movement.journalEntryId).toBe(entry.id);
  // The entry is anchored to the apply record, as Apply All anchors its own.
  expect(entry.ruleApplyRecordId).toBe(ledger.state.ruleApplyRecords[0].id);
 });

 it('is idempotent: applying the same movement with the same rule twice creates exactly ONE entry',async()=>{
  const ledger=makeLedger();
  const first=await ledger.runTx(tx=>executeSingleRuleClassificationApply(tx,applyInput()));
  const second=await ledger.runTx(tx=>executeSingleRuleClassificationApply(tx,applyInput()));

  expect(first.actualMatched).toBe(1);
  expect(second.actualMatched).toBe(0);
  expect(ledger.state.journalEntries).toHaveLength(1);
  expect(ledger.state.ruleApplyRecords).toHaveLength(1);
 });

 it('a closed fiscal period writes NOTHING: neither classification nor entry',async()=>{
  const ledger=makeLedger({lockedPeriod:true});

  await expect(ledger.runTx(tx=>executeSingleRuleClassificationApply(tx,applyInput())))
   .rejects.toMatchObject({statusCode:403,details:{code:'FISCAL_PERIOD_LOCKED'}});

  const movement=ledger.state.movements[0];
  expect(movement.glAccountId).toBeNull();
  expect(movement.matchedRuleId).toBeNull();
  expect(movement.journalEntryId).toBeNull();
  expect(ledger.state.journalEntries).toHaveLength(0);
  expect(ledger.state.ruleApplyRecords).toHaveLength(0);
 });

 it('a reconciled movement writes NOTHING: neither classification nor entry',async()=>{
  const ledger=makeLedger({movement:{isReconciled:true}});

  const result=await ledger.runTx(tx=>executeSingleRuleClassificationApply(tx,applyInput()));

  expect(result.actualMatched).toBe(0);
  const movement=ledger.state.movements[0];
  expect(movement.glAccountId).toBeNull();
  expect(movement.matchedRuleId).toBeNull();
  expect(ledger.state.journalEntries).toHaveLength(0);
 });

 it('refuses a conflicting movement: another active rule matches too, so nothing is written',async()=>{
  const ledger=makeLedger({competingRule:true});

  await expect(ledger.runTx(tx=>executeSingleRuleClassificationApply(tx,applyInput())))
   .rejects.toMatchObject({statusCode:409});

  const movement=ledger.state.movements[0];
  expect(movement.glAccountId).toBeNull();
  expect(movement.matchedRuleId).toBeNull();
  expect(ledger.state.journalEntries).toHaveLength(0);
 });
});
