import { NextRequest } from 'next/server';
import { createHash } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ activate: vi.fn(), fetch: vi.fn(), admin: vi.fn(), user: 'admin' }));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (fn: unknown) => fn }));
vi.mock('@/lib/context-storage', () => ({ requireCurrentUserId: () => mocks.user }));
vi.mock('@/lib/rbac', () => ({ requireGlobalAdminRole: mocks.admin }));
vi.mock('@/lib/crypto', () => ({
  encrypt: async (value: string) => Buffer.from(value).toString('base64url'),
  decrypt: async (value: string) => Buffer.from(value, 'base64url').toString(),
}));
vi.mock('@/lib/ai-config', () => ({ activateAiProviderProfile: mocks.activate, isMaskedKeyPayload: (value: string) => value.includes('...') }));
vi.mock('@/lib/security/safe-fetch', () => ({ safeFetch: mocks.fetch }));
import { GET, POST } from '@/app/api/config/ai/openrouter/route';

const origin = 'http://localhost:3000';
const route = origin + '/api/config/ai/openrouter';
const context = {} as never;
const start = (from = origin) => POST(new NextRequest(route, { method: 'POST', headers: { Origin: from } }), context);
const complete = (state: string, cookie: string) => GET(new NextRequest(route + '?' + new URLSearchParams({ code: 'synthetic-code', state }), { headers: { Cookie: cookie } }), context);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.user = 'admin';
  mocks.activate.mockResolvedValue(true);
  mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ key: 'synthetic-returned-key' })));
});

async function getFlow() {
  const response = await start();
  const setCookie = response.headers.get('set-cookie')!;
  return { response, setCookie, cookie: setCookie.split(';')[0], redirect: new URL(response.headers.get('location')!) };
}

it('initiates an official PKCE flow without activating or calling a model', async () => {
  const { response, setCookie, redirect } = await getFlow();
  expect(response.status).toBe(303);
  expect(redirect.origin + redirect.pathname).toBe('https://openrouter.ai/auth');
  expect(redirect.searchParams.get('callback_url')).toBe(route);
  expect(redirect.searchParams.get('code_challenge_method')).toBe('S256');
  expect(redirect.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(setCookie).toMatch(/HttpOnly/i);
  expect(setCookie).toMatch(/SameSite=lax/i);
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(mocks.activate).not.toHaveBeenCalled();
});

it('rejects cross-origin starts and invalid or wrong-user callbacks without spending quota', async () => {
  expect((await start('https://example.invalid')).status).toBe(403);
  const { cookie, redirect } = await getFlow();
  expect((await complete('a'.repeat(43), cookie)).status).toBe(400);
  mocks.user = 'other-user';
  expect((await complete(redirect.searchParams.get('state')!, cookie)).status).toBe(400);
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(mocks.activate).not.toHaveBeenCalled();
});

it('exchanges a valid code once with the fixed provider then activates only the free model', async () => {
  const { cookie, redirect } = await getFlow();
  const response = await complete(redirect.searchParams.get('state')!, cookie);
  expect(response.status).toBe(200);
  expect(response.headers.get('set-cookie')).toMatch(/Max-Age=0/i);
  expect(await response.text()).not.toContain('synthetic-returned-key');
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
  const [url, options] = mocks.fetch.mock.calls[0]!;
  expect(url).toBe('https://openrouter.ai/api/v1/auth/keys');
  expect(options.maxRedirects).toBe(0);
  const body = JSON.parse(options.body);
  expect(createHash('sha256').update(body.code_verifier).digest('base64url')).toBe(redirect.searchParams.get('code_challenge'));
  expect(mocks.activate).toHaveBeenCalledWith('openrouter', 'openrouter/free', 'synthetic-returned-key');
});

it('leaves the active profile alone when the provider denies the exchange', async () => {
  const { cookie, redirect } = await getFlow();
  mocks.fetch.mockResolvedValue(new Response('denied', { status: 403 }));
  expect((await complete(redirect.searchParams.get('state')!, cookie)).status).toBe(502);
  expect(mocks.activate).not.toHaveBeenCalled();
});
