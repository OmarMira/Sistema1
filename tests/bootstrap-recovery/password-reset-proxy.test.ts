import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { proxy } from '@/proxy';

function request(path: string, method = 'POST', origin = 'http://localhost:3000') {
  return new NextRequest(`http://localhost:3000${path}`, {
    method,
    headers: { host: 'localhost:3000', origin },
  });
}

describe('anonymous password recovery at the proxy boundary', () => {
  for (const path of ['/api/auth/forgot-password', '/api/auth/reset-password', '/api/auth/reset-password/validate']) {
    it(`allows same-origin anonymous requests to ${path}`, async () => {
      expect((await proxy(request(path))).status).toBe(200);
    });
    it(`retains CSRF protection for ${path}`, async () => {
      expect((await proxy(request(path, 'POST', 'https://attacker.invalid'))).status).toBe(403);
    });
  }
  it('keeps unrelated API routes protected', async () => {
    const response = await proxy(request('/api/auth/me', 'GET'));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized', code: 'AUTH_REQUIRED' });
  });
});
