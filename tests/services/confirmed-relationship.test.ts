import { describe, expect, it } from 'vitest';
import { projectConfirmedRelationship, compareConfirmedRelationship } from '@/lib/services/confirmed-relationship';
const now = new Date('2026-06-15T23:00:00Z');
const row = { id: 'confirmed-1', canonicalName: 'Example Company', relationship: 'owner', metadata: {} as unknown };
describe('approved relationship facts and validity', () => {
  it.each([['owner','SOCIO'],['employee','EMPLEADO'],['vendor','PROVEEDOR'],['customer','CLIENTE'],['tenant','INQUILINO'],['lender','PRESTAMO'],['credit_card_provider','TARJETA_CREDITO']])('projects %s without inventing treatment', (relationship, role) => {
    expect(projectConfirmedRelationship({ ...row, relationship }, now)).toEqual({ entityId:'confirmed-1',canonicalName:'Example Company',relationship,role,validity:'current' });
  });
  it.each([
    [{validFrom:'2026-06-15',validTo:'2026-06-15'},'current'],
    [{validFrom:'2026-06-16'},'future'], [{validTo:'2026-06-14'},'expired'],
    [{validFrom:'2026-06-16',validTo:'2026-06-14'},'invalid'],
    [{validTo:'2026-02-30'},'invalid'], [null,'invalid'], [{ownershipPercent:101},'invalid'],
  ])('treats bounds %j as %s', (companyLink, validity) => {
    const fact=projectConfirmedRelationship({...row,metadata:{companyLink}},now)!;
    expect(fact.validity).toBe(validity);
    const result=compareConfirmedRelationship({suggestedRole:'SOCIO',autoAssign:true},fact);
    expect(result.autoAssign).toBe(validity==='current');
    expect(result.relationshipConflict).toBe(false);
  });
  it('does not treat malformed metadata or an invalid clock as current',()=>{
    expect(projectConfirmedRelationship({...row,metadata:'broken'},now)?.validity).toBe('invalid');
    expect(projectConfirmedRelationship(row,new Date('invalid'))?.validity).toBe('invalid');
  });
  it('does not invent a base role for a related company or a custom relationship',()=>{
    for(const relationship of ['related_company','income_platform','custom_role']){
      const fact=projectConfirmedRelationship({...row,relationship},now)!;
      expect(fact.role).toBeNull();
      expect(compareConfirmedRelationship({suggestedRole:'SOCIO',autoAssign:true},fact).autoAssign).toBe(false);
    }
  });
  it('keeps a distinct proposal visible without promoting a conflicting role',()=>{
    const proposal={suggestedRole:'PROVEEDOR',autoAssign:true,confidence:0.99};
    const before=JSON.stringify(proposal); const fact=projectConfirmedRelationship(row,now)!;
    expect(compareConfirmedRelationship(proposal,fact)).toMatchObject({suggestedRole:'PROVEEDOR',confirmedRelationship:fact,relationshipConflict:true,autoAssign:false});
    expect(JSON.stringify(proposal)).toBe(before);
  });
  it('retains the same object and response when no approved relationship exists',()=>{
    const proposal={suggestedRole:'SOCIO',confidence:0.95};
    expect(projectConfirmedRelationship({...row,relationship:null},now)).toBeNull();
    expect(compareConfirmedRelationship(proposal,null)).toBe(proposal);
  });
});
