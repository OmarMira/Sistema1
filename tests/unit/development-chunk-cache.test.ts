import { afterEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { proxy } from '@/proxy';

afterEach(() => vi.unstubAllEnvs());
function request(path: string) {
  return new NextRequest('http://localhost:3000' + path, { headers: { host: 'localhost:3000' } });
}
it('never caches mutable development chunks as immutable', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  const response = await proxy(request('/_next/static/chunks/app.js'));
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store, max-age=0');
});
it('preserves immutable caching for production content-hashed assets', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('CSP_SCRIPT_NONCE', '0');
  const response = await proxy(request('/_next/static/chunks/app.hash.js'));
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
});
it('invalidates only the stale development cache on Knowledge Engine entry, not cookies or storage', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  for (const route of ['/company-knowledge/conflicts', '/company-knowledge/structural-candidates']) {
    expect((await proxy(request(route))).headers.get('Clear-Site-Data')).toBe('"cache"');
  }
  expect((await proxy(request('/'))).headers.get('Clear-Site-Data')).toBeNull();
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('CSP_SCRIPT_NONCE', '0');
  expect((await proxy(request('/company-knowledge/conflicts'))).headers.get('Clear-Site-Data')).toBeNull();
});
it('does not change ordinary page cache policy or anonymous API authorization', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  const page = await proxy(request('/company-knowledge/conflicts'));
  expect(page.headers.get('Cache-Control')).toBeNull();
  const response = await proxy(request('/api/auth/me'));
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: 'Unauthorized', code: 'AUTH_REQUIRED' });
});
