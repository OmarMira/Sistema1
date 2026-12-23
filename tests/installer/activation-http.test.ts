import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const marks = vi.hoisted(() => ({
  verify: vi.fn(), finalize: vi.fn(), session: vi.fn(), report: vi.fn(), login: vi.fn(),
}));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/identity/runtime', () => ({ createIdentityService: () => ({ verifyCode: marks.verify }) }));
vi.mock('@/lib/services/auth.service', () => ({ AuthService: { finalizeRegistration: marks.finalize, login: marks.login } }));
vi.mock('@/lib/sessions', () => ({ createSession: marks.session }));
vi.mock('@/lib/security/client-ip', () => ({ getClientIp: () => null }));
vi.mock('@/lib/rate-limiter', () => ({ authRateLimiter: { check: () => ({ success: true }), reset: vi.fn(), increment: vi.fn() } }));
vi.mock('@/lib/identity/relay-transport', () => ({ reportInstalledActivation: marks.report }));
import { POST as verify } from '@/app/api/auth/verify/route';
import { POST as login } from '@/app/api/auth/login/route';

const user = { id: 'fictional-user', email: 'fixture@example.invalid', firstName: 'Fake', lastName: 'User', platformRole: 'super_admin', avatar: null, companyMemberships: [] };
const profile = { email:user.email, password:'fixture-password-123', firstName:'Fake', lastName:'User', companyName:'Fictitious Company', code:'123456' };
const request = (name: string, body: object) => new NextRequest('http://localhost/api/auth/' + name, { method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify(body) });
const context = { params: Promise.resolve({}) };
beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'production');
  for (const mark of Object.values(marks)) mark.mockReset();
  marks.finalize.mockResolvedValue(user);
  marks.session.mockResolvedValue('isolated-test-session');
  marks.report.mockResolvedValue(undefined);
  marks.login.mockResolvedValue({ user, companies: [] });
  marks.verify.mockImplementation(async (_email, _code, _ip, transaction) => { await transaction({});return true; });
});
afterEach(() => vi.unstubAllEnvs());
describe('activation reporting through the registration and login routes', () => {
  it('reports only after the registration is confirmed, committed and session created', async () => {
    const response = await verify(request('verify',profile),context);
    expect(response.status).toBe(200);expect(marks.report).toHaveBeenCalledExactlyOnceWith(true);
    expect(marks.finalize.mock.invocationCallOrder[0]).toBeLessThan(marks.session.mock.invocationCallOrder[0]);
    expect(marks.session.mock.invocationCallOrder[0]).toBeLessThan(marks.report.mock.invocationCallOrder[0]);
  });
  it('does not report wrong codes or legacy verification without full registration', async () => {
    marks.verify.mockResolvedValueOnce(false);
    expect((await verify(request('verify',profile),context)).status).toBe(400);
    expect(marks.report).not.toHaveBeenCalled();
    expect((await verify(request('verify',{email:user.email,code:'123456'}),context)).status).toBe(200);
    expect(marks.report).not.toHaveBeenCalled();
  });
  it('normal successful login only requests retry, never begins an activation', async () => {
    const response=await login(request('login',{email:user.email,password:profile.password}),context);
    expect(response.status).toBe(200);expect(marks.report).toHaveBeenCalledExactlyOnceWith(false);
  });
});
