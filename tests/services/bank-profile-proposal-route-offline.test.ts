import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const mocks = vi.hoisted(() => ({ role: vi.fn(), entitlement: vi.fn(), get: vi.fn(), decide: vi.fn() }));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: Function) => async (...args: unknown[]) => {
  try { return await handler(...args); } catch { return NextResponse.json({ error: 'denied' }, { status: 403 }); }
} }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: () => ({ companyId: 'tenant-a', userId: 'reviewer-a' }) }));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: mocks.role }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: mocks.entitlement }));
vi.mock('@/lib/services/bank-profile-proposal.service', () => ({ getBankProfileProposal: mocks.get, decideBankProfileProposal: mocks.decide }));

import { GET, POST } from '@/app/api/import/bank-profile-proposals/[id]/route';
const context = { params: Promise.resolve({ id: 'proposal-a' }) };
const request = (body: unknown) => new NextRequest('http://localhost/api/import/bank-profile-proposals/proposal-a?companyId=tenant-a', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
beforeEach(() => { vi.resetAllMocks(); mocks.role.mockResolvedValue(undefined); mocks.entitlement.mockResolvedValue(undefined); });

describe('bank profile proposal HTTP authority', () => {
  it('requires a company administrator and banking entitlement to view a proposal', async () => {
    mocks.get.mockResolvedValue({ status: 'OK', digest: 'a'.repeat(64), proposal: {} });
    const res = await GET(new NextRequest('http://localhost/api/import/bank-profile-proposals/proposal-a?companyId=tenant-a'), context);
    expect(res.status).toBe(200);
    expect(mocks.role).toHaveBeenCalledWith('tenant-a', ['company_admin']);
    expect(mocks.entitlement).toHaveBeenCalledWith('banking');
    expect(mocks.get).toHaveBeenCalledWith({ companyId: 'tenant-a', approvalId: 'proposal-a' });
  });
  it('rejects unauthorized roles without reading or deciding', async () => {
    mocks.role.mockRejectedValue(new Error('forbidden'));
    expect((await POST(request({ digest: 'a'.repeat(64), decision: 'accept' }), context)).status).toBe(403);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.decide).not.toHaveBeenCalled();
  });
  it('uses the authenticated actor, tenant, digest and decision, not client-provided actor data', async () => {
    mocks.decide.mockResolvedValue({ status: 'ACCEPTED' });
    const res = await POST(request({ digest: 'a'.repeat(64), decision: 'accept' }), context);
    expect(res.status).toBe(200);
    expect(mocks.decide).toHaveBeenCalledWith({ companyId: 'tenant-a', userId: 'reviewer-a', approvalId: 'proposal-a', digest: 'a'.repeat(64), decision: 'accept' });
    mocks.decide.mockClear();
    expect((await POST(request({ digest: 'a'.repeat(64), decision: 'accept', userId: 'attacker' }), context)).status).toBe(400);
    expect(mocks.decide).not.toHaveBeenCalled();
  });
  it('returns conflicts for stale proposals instead of reporting approval', async () => {
    mocks.decide.mockResolvedValue({ status: 'STALE_PROPOSAL' });
    const res = await POST(request({ digest: 'a'.repeat(64), decision: 'accept' }), context);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ status: 'STALE_PROPOSAL' });
  });
});
