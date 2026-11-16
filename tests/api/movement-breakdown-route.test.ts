import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { ValidationError } from '@/lib/api-error';
const mocks = vi.hoisted(() => ({
  session: vi.fn(), submit: vi.fn(), membership: vi.fn(),
}));
vi.mock('@/lib/sessions', () => ({ getSessionUserId: mocks.session }));
vi.mock('@/lib/security/rate-limiter', () => ({ checkRateLimit: () => ({ allowed: true, limit: 100, remaining: 99, resetAt: 0 }) }));
vi.mock('@/lib/db', () => ({ db: {
  user: { findUnique: vi.fn(async () => ({ platformRole: 'user' })) },
  company: { findUnique: vi.fn(async () => ({ isActive: true })) },
  companyMember: { findUnique: mocks.membership },
  companyModuleEntitlement: { findFirst: vi.fn(async () => ({ enabled: true })) },
} }));
vi.mock('@/lib/services/movement-breakdown', () => ({ submitMovementBreakdown: mocks.submit }));
import { POST } from '@/app/api/transactions/[id]/breakdown/route';
const answer = { principal: { glAccountId: 'principal', amount: '80' }, interest: { glAccountId: 'interest', amount: '20' } };
const request = () => new NextRequest('http://localhost/api/transactions/payment/breakdown?companyId=c1', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(answer),
});
const context = () => ({ params: Promise.resolve({ id: 'payment' }) });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue('user');
  mocks.membership.mockResolvedValue({ userId: 'user', companyId: 'c1', role: 'company_admin' });
  mocks.submit.mockResolvedValue({ transactionId: 'payment', glAccountId: 'principal', journalEntryId: 'entry' });
});
describe('POST individual movement breakdown', () => {
  it('passes the authenticated company, route movement and unchanged human answer to the authority', async () => {
    const response = await POST(request(), context());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ transaction: { transactionId: 'payment', glAccountId: 'principal', journalEntryId: 'entry' } });
    expect(mocks.submit).toHaveBeenCalledWith('c1', 'payment', answer);
  });
  it('returns a validation error without pretending the movement was classified', async () => {
    mocks.submit.mockRejectedValue(new ValidationError('Principal and interest must equal the movement amount exactly'));
    const response = await POST(request(), context());
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'Principal and interest must equal the movement amount exactly' });
  });
  it('rejects an unauthenticated caller before the authority', async () => {
    mocks.session.mockResolvedValue(null);
    const response = await POST(request(), context());
    expect(response.status).toBe(401);
    expect(mocks.submit).not.toHaveBeenCalled();
  });
  it('rejects a foreign company before the authority', async () => {
    mocks.membership.mockResolvedValue(null);
    const response = await POST(request(), context());
    expect(response.status).toBe(403);
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});
