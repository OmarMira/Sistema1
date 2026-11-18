// @vitest-environment jsdom
import React from 'react';
import { afterEach,expect,it,vi } from 'vitest';
import { cleanup,render,screen,fireEvent } from '@testing-library/react';
import { EntityMovementGroups } from '@/components/learning/EntityMovementGroups';
import type { EntityMovementGroup } from '@/lib/services/entity-movement-groups';
afterEach(cleanup);
const group:EntityMovementGroup={id:'group-1',bankAccountId:'bank-1',direction:'credit',description:'Original transfer text',concept:null,occurrences:1,amountCents:10,complete:true,members:[{transactionId:'t1',description:'Original transfer text',date:'2026-01-01',amountCents:10}]};
it('selects evidence only and never sends a request or confirms a concept',()=>{
 const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
 try{
 render(<EntityMovementGroups locale="en" groups={[group,{...group,id:'group-2',direction:'debit',amountCents:-10}]}/>);
 expect(screen.queryByTestId('selected-movement-evidence')).toBeNull();
 const buttons=screen.getAllByTestId('movement-group');expect(buttons).toHaveLength(2);
 fireEvent.click(buttons[1]);expect(buttons[1].getAttribute('aria-pressed')).toBe('true');
 expect(screen.getByTestId('selected-movement-evidence').textContent).toContain('Concept awaiting review');
 expect(screen.getByTestId('selected-movement-evidence').textContent).toContain('t1');
 expect(fetch).not.toHaveBeenCalled();
 }finally{vi.unstubAllGlobals();}
});
it('labels incomplete evidence and never hides its missing member ID',()=>{
 render(<EntityMovementGroups locale="en" groups={[{...group,complete:false,members:[{...group.members[0],transactionId:null}]}]}/>);
 fireEvent.click(screen.getByTestId('movement-group'));
 expect(screen.getByText('Incomplete evidence: not ready for a rule.')).toBeTruthy();
});
