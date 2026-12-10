import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
const mocks = vi.hoisted(() => ({ role: vi.fn(), create: vi.fn(), audit: vi.fn() }));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (fn: Function) => async (...args: unknown[]) => { try { return await fn(...args); } catch { return NextResponse.json({ error: 'forbidden' }, { status: 403 }); } } }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: () => ({ companyId: 'tenant-a', userId: 'admin-a' }) }));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: mocks.role }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: mocks.audit }));
vi.mock('@/lib/db', () => ({ db: { $transaction: async (fn: Function) => fn({ systemMemory: { create: mocks.create } }) } }));
import { POST } from '@/app/api/ai-assistant/memory/route';
const proposal = { title: 'Synthetic note', content: 'Synthetic content', type: 'fact', keywords: ['synthetic'] };
const call = (body: unknown) => POST(new NextRequest('http://localhost/api/ai-assistant/memory?companyId=tenant-a', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), { params: Promise.resolve({}) });
beforeEach(() => { vi.resetAllMocks(); mocks.role.mockResolvedValue(undefined); mocks.create.mockResolvedValue({ id: 'memory-a' }); mocks.audit.mockResolvedValue(undefined); });
describe('human confirmation for assistant memory', () => {
  it('creates and audits the exact confirmed memory for the authenticated tenant and user', async () => {
    const res = await call({ companyId: 'tenant-a', decision: 'approve', proposal });
    expect(res.status).toBe(200);
    expect(mocks.role).toHaveBeenCalledWith('tenant-a', ['company_admin']);
    expect(mocks.create).toHaveBeenCalledWith({ data: { companyId: 'tenant-a', ...proposal, keywords: 'synthetic', importance: 5 } });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'tenant-a', userId: 'admin-a', entityId: 'memory-a' }), expect.any(Object), 1);
  });
  it('rejects missing confirmation, forged identity, wrong tenant and unauthorized users without writes', async () => {
    for (const body of [{ proposal }, { decision: 'approve', proposal, userId: 'attacker' }, { companyId: 'foreign', decision: 'approve', proposal }]) {
      expect((await call(body)).status).toBe(400);
    }
    mocks.role.mockRejectedValue(new Error('forbidden'));
    expect((await call({ decision: 'approve', proposal })).status).toBe(403);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
