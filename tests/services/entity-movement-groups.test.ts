import { describe, expect, it } from 'vitest';
import { loadConfig } from '@/lib/services/entity-detector';
import { clusterWithConfirmedIdentities } from '@/lib/services/confirmed-identity-grouping';
const owner={id:'identity-1',canonicalName:'EXAMPLE ENTITY',aliases:[],source:'company_knowledge'};
const transactions=[
 {id:'t1',bankAccountId:'bank-1',description:'Zelle payment from EXAMPLE ENTITY',amount:0.1,amountCents:10,date:'2026-01-01'},
 {id:'t2',bankAccountId:'bank-1',description:'Zelle payment from EXAMPLE ENTITY',amount:0.2,amountCents:20,date:'2026-01-02'},
 {id:'t3',bankAccountId:'bank-1',description:'Zelle payment to EXAMPLE ENTITY',amount:-0.3,amountCents:-30,date:'2026-01-03'},
];
it('keeps one identity but separate exact-direction evidence with complete member IDs and cents',()=>{
 const before=JSON.stringify(transactions);
 const rows=clusterWithConfirmedIdentities(transactions,loadConfig(),[owner]);
 expect(rows).toHaveLength(1); expect(rows[0].occurrences).toBe(3);
 expect(rows[0]).toHaveProperty('movementGroups');
 const groups=rows[0].movementGroups!;
 expect(groups).toHaveLength(2);
 expect(groups.find((g:any)=>g.direction==='credit')).toMatchObject({occurrences:2,amountCents:30,concept:null,complete:true,members:[{transactionId:'t1',amountCents:10},{transactionId:'t2',amountCents:20}]});
 expect(groups.find((g:any)=>g.direction==='debit')).toMatchObject({occurrences:1,amountCents:-30,concept:null,complete:true,members:[{transactionId:'t3',amountCents:-30}]});
 expect(JSON.stringify(transactions)).toBe(before);
});
