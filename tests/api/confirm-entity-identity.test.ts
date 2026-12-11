import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const mocks = vi.hoisted(() => ({ context: vi.fn(), role: vi.fn(), confirm: vi.fn() }));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: mocks.context }));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: mocks.role }));
vi.mock('@/internal/company-knowledge/entity/service', () => ({ confirmEntityIdentity: mocks.confirm }));
import { POST } from '@/app/api/company-knowledge/confirm-identity/route';
const body = { canonicalName: 'Example Company', observedAlias: 'Example Alias', entityType: 'company', targetEntityId: 'stable-1' };
const request = (payload: unknown = body) => POST(new NextRequest('http://localhost/api/company-knowledge/confirm-identity?companyId=foreign', { method: 'POST', body: JSON.stringify(payload) }), { params: Promise.resolve({}) });
beforeEach(() => { vi.resetAllMocks(); mocks.context.mockReturnValue({ companyId: 'active-company' }); mocks.confirm.mockResolvedValue({ id: 'stable-1', canonicalName: 'Example Company' }); });
describe('explicit identity confirmation route', () => {
  it('uses active tenant and administrative permission, delegates only identity data', async () => {
    const response = await request();
    expect(response.status).toBe(200);
    // The route replies with the persisted identity PLUS the BR-04 read-only
    // meaning envelope: 'const identityMeaning = await readIdentityMeaningEnvelope(...)'
    // → '...(identityMeaning ? { identityMeaning } : {})'. For an entity id that
    // does not exist yet the read is PENDING and writes nothing.
    expect(await response.json()).toEqual({
      data: {
        id: 'stable-1',
        canonicalName: 'Example Company',
        identityStatus: 'KNOWN',
        identityMeaning: {
          identity: { status: 'PENDING', entityId: null, source: null },
          meaning: { status: 'PENDING', glAccountId: null, direction: null, confidence: null, itemId: null },
        },
      },
    });
    expect(mocks.role).toHaveBeenCalledExactlyOnceWith('active-company', ['company_admin']);
    expect(mocks.confirm).toHaveBeenCalledExactlyOnceWith({ ...body, companyId: 'active-company', rejectUnconfirmedExisting: true });
  });
  it.each(['context', 'role'] as const)('rejects %s denial before service writes', async guard => {
    mocks[guard].mockImplementation(() => { throw new Error('Denied'); });
    await expect(request()).rejects.toThrow('Denied');
    expect(mocks.confirm).not.toHaveBeenCalled();
  });
  it.each([{ ...body, canonicalName: ' ' }, { ...body, observedAlias: '' }, { ...body, entityType: 'invalid' }, { ...body, companyId: 'foreign' }, { ...body, createRule: true }])('rejects invalid or out-of-scope fields without writes %#', async invalid => {
    const response = await request(invalid);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid identity confirmation' });
    expect(mocks.confirm).not.toHaveBeenCalled();
  });
  it('keeps conflict explicit without disclosing names or storage internals', async () => {
    mocks.confirm.mockRejectedValue(new Error('Private conflict detail'));
    const response = await request();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Identity could not be confirmed. Refresh and review existing identities.' });
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
  });
});
