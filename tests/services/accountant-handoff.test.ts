import { expect, it } from 'vitest';
import { prepareAccountantHandoff as prepare } from '@/lib/reports/accountant-handoff';
const a={id:'a',label:'Synthetic A',currency:'USD',statements:[{id:'s',start:'2026-01-01',end:'2026-01-31',openingCents:1300,closingCents:1200}]};
const b={id:'b',label:'Synthetic B',currency:'EUR',statements:[]};
const one={id:'m',statementId:'s',bankId:'a',date:'2026-01-31',amountCents:-90,description:'never included by default',ledgerAccount:'general',reconciled:true,pendingReason:null};
const payload={company:'Synthetic',start:'2026-01-01',end:'2026-01-31',banks:[a,b],movements:[one]};
it('compares only complete coverage and never combines currencies',()=>{
 const report=prepare(payload);
 expect(report.coverage[0]).toMatchObject({signedCents:-90,closingComputedCents:1210,differenceFromStatementCents:10,missing:[]});
 expect(report.coverage[1]).toMatchObject({currency:'EUR',signedCents:0,closingComputedCents:null,missing:[{start:'2026-01-01',end:'2026-01-31'}]});
 expect(report.movements[0]).not.toHaveProperty('description');
});
it('does not invent balances for partial spans or overlaps',()=>{
 const overlap={...a,statements:[...a.statements,{id:'ss',start:'2026-01-20',end:'2026-01-25',openingCents:0,closingCents:0}]};
 expect(prepare({...payload,start:'2026-01-03'}).coverage[0].openingStatementCents).toBeNull();
 expect(prepare({...payload,banks:[overlap]}).coverage[0].closingComputedCents).toBeNull();
});
it('keeps source anomalies as visible evidence without silently computing a balance',()=>{
 const report=prepare({...payload,movements:[{...one,statementId:'uncovered-source',pendingReason:'classification'}]});
 expect(report.pending[0]).toMatchObject({id:'m',statusNote:'Fecha fuera del extracto disponible'});
 expect(report.coverage[0].closingComputedCents).toBeNull();
});
