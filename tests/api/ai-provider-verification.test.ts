import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ fetch: vi.fn(), saved: vi.fn(), write: vi.fn(), admin: vi.fn() }));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (fn: unknown) => fn }));
vi.mock('@/lib/context-storage', () => ({ requireCurrentUserId: () => 'admin' }));
vi.mock('@/lib/rbac', () => ({ requireGlobalAdminRole: mocks.admin }));
vi.mock('@/lib/security/safe-fetch', () => ({ safeFetch: mocks.fetch }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/ai-config', () => ({
  getAiConfig: mocks.saved, getSavedAiProvider: mocks.saved, listSavedAiProviders: vi.fn(async () => []), activateAiProviderProfile: mocks.write,
  isMaskedKeyPayload: (key: unknown) => typeof key === 'string' && (key.includes('...') || key === '…'),
  maskAiApiKey: () => 'mask...only',
}));
import { POST } from '@/app/api/config/ai/verify/route';
import { GET } from '@/app/api/config/ai/route';
import { AI_PROVIDERS } from '@/lib/constants/ai-config';
const secret = 'synthetic-api-key-not-a-real-secret';
const request = (body: Record<string, unknown>) => new Request('http://localhost/api/config/ai/verify', { method: 'POST', body: JSON.stringify(body) });
const call = (body: Record<string, unknown>) => POST(request(body) as any, {} as any);
beforeEach(() => {
  vi.resetAllMocks();
  mocks.saved.mockResolvedValue({ apiKey: secret, providerId: 'openai', model: 'gpt-5.4-mini', baseUrl: 'https://api.openai.com/v1' });
  mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), { status: 200 }));
});
describe('Provider verification through the public handler', () => {
  it.each([
    ['deepseek', 'deepseek-flash'], ['anthropic', 'claude-sonnet-4-6'],
    ['openai', 'gpt-5.4-mini'], ['google', 'gemini-3.6-flash'],
  ])('offers a current recommended model for %s', (id, model) => {
    expect(AI_PROVIDERS.find(provider => provider.id === id)?.defaultModel).toBe(model);
  });
  it.each(AI_PROVIDERS)('verifies $id with its canonical endpoint and model', async provider => {
    const result = await call({ providerId: provider.id, model: provider.defaultModel, apiKey: secret });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ success: true });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    const [url, options] = mocks.fetch.mock.calls[0];
    expect(url).toBe(provider.baseUrl + '/chat/completions');
    expect(options.headers.Authorization).toBe('Bearer ' + secret);
    expect(JSON.parse(options.body).model).toBe(provider.defaultModel);
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it.each([
    [401, 401, 'AI_AUTHENTICATION_FAILED'], [403, 403, 'AI_PERMISSION_DENIED'],
    [404, 404, 'AI_MODEL_NOT_FOUND'], [429, 429, 'AI_RATE_LIMITED'],
    [402, 402, 'AI_CREDITS_REQUIRED'],
    [400, 400, 'AI_REQUEST_REJECTED'], [503, 502, 'AI_PROVIDER_UNAVAILABLE'],
  ])('does not report provider HTTP %i as a verified key', async (upstream, status, code) => {
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ error: { message: secret } }), { status: upstream }));
    const result = await call({ providerId: 'openai', apiKey: secret });
    expect(result.status).toBe(status);
    const body = await result.json();
    expect(body).toMatchObject({ success: false, code });
    expect(JSON.stringify(body)).not.toContain(secret);
    expect(JSON.stringify(body)).not.toContain('OpenRouter');
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it.each([['AbortError', 504, 'AI_TIMEOUT'], ['TimeoutError', 504, 'AI_TIMEOUT'], ['Error', 502, 'AI_CONNECTION_FAILED']])('sanitizes %s transport failures', async (name, status, code) => {
    const error = new Error(secret); error.name = name as string;
    mocks.fetch.mockRejectedValue(error);
    const result = await call({ providerId: 'openai', apiKey: secret });
    expect(result.status).toBe(status);
    const body = await result.json();
    expect(body).toMatchObject({ success: false, code });
    expect(JSON.stringify(body)).not.toContain(secret);
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it('rejects empty generation rather than trusting HTTP 200', async () => {
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ choices: [] })));
    const result = await call({ providerId: 'openai', apiKey: secret });
    expect(result.status).toBe(502);
    expect(await result.json()).toMatchObject({ success: false, code: 'AI_EMPTY_RESPONSE' });
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it('can verify a saved same-provider key without returning it', async () => {
    const result = await call({ providerId: 'openai', useSavedKey: true, model: 'gpt-5.4-mini' });
    expect(result.status).toBe(200);
    expect(mocks.fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer ' + secret);
    expect(JSON.stringify(await result.json())).not.toContain(secret);
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it.each([
    { providerId: 'anthropic', useSavedKey: true },
    { providerId: 'openai', apiKey: 'mask...only' },
    { providerId: 'unknown', apiKey: secret },
    { providerId: 'openai', apiKey: secret, baseUrl: 'https://untrusted.invalid' },
  ])('fails closed without outbound calls for %j', async body => {
    const result = await call(body);
    expect(result.status).toBe(400);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it('checks privileges before loading a secret or making a request', async () => {
    mocks.admin.mockRejectedValue(new Error('denied'));
    await expect(call({ providerId: 'openai', useSavedKey: true })).rejects.toThrow('denied');
    expect(mocks.saved).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it('reads stored configuration without spending provider quota', async () => {
    const result = await GET(new Request('http://localhost/api/config/ai') as any, {} as any);
    const body = await result.json();
    expect(body).toMatchObject({ isSaved: true, providerId: 'openai', apiKey: 'mask...only' });
    expect(body).not.toHaveProperty('aiAlive');
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
