// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { ConfirmedRelationshipNotice } from '@/components/learning/ConfirmedRelationshipNotice';
import type { ConfirmedRelationshipFact } from '@/lib/services/confirmed-relationship';
afterEach(cleanup);
const fact: ConfirmedRelationshipFact = {entityId:'confirmed-1',canonicalName:'Example Company',relationship:'owner',role:'SOCIO',validity:'current'};
describe('explicit approved company fact notice',()=>{
  it('labels disagreement and only uses the fact after an explicit click',()=>{
    const onUse=vi.fn(); render(<ConfirmedRelationshipNotice fact={fact} conflict locale="en" onUse={onUse}/>);
    expect(screen.getByText(/Confirmed Company Knowledge fact/)).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Relationships may coexist');
    expect(onUse).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button',{name:'Use confirmed relationship'}));
    expect(onUse).toHaveBeenCalledTimes(1);
  });
  it.each(['expired','future','invalid'] as const)('does not offer %s facts as current choices',validity=>{
    const onUse=vi.fn(); render(<ConfirmedRelationshipNotice fact={{...fact,validity,validTo:'2026-06-14'}} conflict={false} locale="en" onUse={onUse}/>);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain(validity==='invalid'?'not treated as current':'outside its validity');
    expect(onUse).not.toHaveBeenCalled();
  });
});
