import { describe,expect,it } from 'vitest';
import { loadConfig } from '@/lib/services/entity-detector';
import { clusterWithConfirmedIdentities } from '@/lib/services/confirmed-identity-grouping';
const owner={id:'identity-1',canonicalName:'EXAMPLE ENTITY',aliases:[],source:'company_knowledge'};
const tx={id:'t1',bankAccountId:'bank-1',description:'Zelle payment from EXAMPLE ENTITY',amount:0.1,amountCents:10,date:'2026-01-01'};
const project=(rows:typeof tx[])=>clusterWithConfirmedIdentities(rows,loadConfig(),[owner]);
describe('movement evidence is not concept authority',()=>{
 it('separates exact descriptions, accounts and signs without a new identity',()=>{
  const rows=project([tx,{...tx,id:'t2',description:tx.description+' '},{...tx,id:'t3',bankAccountId:'bank-2'},{...tx,id:'t4',amount:-0.1,amountCents:-10}]);
  expect(rows).toHaveLength(1);expect(rows[0].occurrences).toBe(4);
  expect(rows[0].movementGroups).toHaveLength(4);
  expect(rows[0].movementGroups?.every(g=>g.concept===null&&g.complete)).toBe(true);
  expect(rows[0].movementGroups?.flatMap(g=>g.members.map(m=>m.transactionId)).sort()).toEqual(['t1','t2','t3','t4']);
 });
 it('is stable under input permutation and preserves exact cent sums',()=>{
  const rows=[tx,{...tx,id:'t2',amount:0.2,amountCents:20}];
  const forward=project(rows)[0].movementGroups;
  expect(project([...rows].reverse())[0].movementGroups).toEqual(forward);
  expect(forward?.[0].amountCents).toBe(30);
 });
 it('marks repeated member IDs incomplete without silently dropping records',()=>{
  const group=project([tx,{...tx,amount:0.2,amountCents:20}])[0].movementGroups![0];
  expect(group.complete).toBe(false);expect(group.members).toHaveLength(2);expect(group.amountCents).toBe(30);
 });
 it('never turns unavailable amounts or missing scope into zero/complete evidence',()=>{
  const unknown=project([{...tx,amountCents:Number.NaN}])[0].movementGroups![0];
  expect(unknown).toMatchObject({amountCents:null,direction:'unknown',complete:false,concept:null});
  const missing=clusterWithConfirmedIdentities([{description:tx.description,amount:0.1,date:tx.date}],loadConfig(),[owner])[0].movementGroups![0];
  expect(missing).toMatchObject({complete:false,amountCents:10,bankAccountId:null,members:[{transactionId:null}]});
 });
 it('does not add confirmed groups to an unresolved singleton',()=>{
  expect(clusterWithConfirmedIdentities([tx],loadConfig(),[])).toEqual([]);
 });
});
