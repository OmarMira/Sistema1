import { expect, it, vi } from 'vitest';
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/security/safe-fetch', () => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/guardrails', () => ({ checkPromptInjection: () => ({ passed: true }), addSystemDelimiter: (text: string) => text }));
vi.mock('@/lib/ai-quota', () => ({ assertAiCallAllowed: vi.fn(), recordAiTokenUsage: vi.fn(), extractTotalTokens: (data: any) => data.usage?.total_tokens ?? 0 }));
import { parseWithAI } from '@/lib/services/conversational-service';
import { AI_PROVIDERS } from '@/lib/constants/ai-config';
it.each(AI_PROVIDERS)('the real conversational parser uses the documented $id payload', async provider => {
  const fetchMock = vi.fn(async (_url: unknown, options: any) => {
    const body = JSON.parse(options.body);
    if (provider.id === 'anthropic') expect(body).not.toHaveProperty('response_format');
    if (provider.id === 'openai') {
      expect(body).toHaveProperty('max_completion_tokens', 400);
      expect(body).not.toHaveProperty('max_tokens');
      expect(body).not.toHaveProperty('temperature');
    }
    if (provider.id === 'deepseek') expect(body.thinking).toEqual({ type: 'disabled' });
    if (provider.id === 'google') expect(body.reasoning_effort).toBe('minimal');
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      role: 'PROVEEDOR', glAccountCode: 'FICTITIOUS-ACCOUNT',
    }) } }], usage: { total_tokens: 17 } }));
  });
  const result = await parseWithAI('FICTITIOUS ENTITY', 'Synthetic supplier payments', {
    apiKey: 'synthetic-test-key', model: provider.defaultModel, baseUrl: provider.baseUrl,
    fetch: fetchMock as typeof fetch,
    readAssistantConfig: () => ({ temperature: 0.1, maxTokens: 400, systemInstruction: 'Return JSON only.' }),
  });
  expect(result).toMatchObject({ role: 'PROVEEDOR', glAccountCode: 'FICTITIOUS-ACCOUNT', tokenUsage: 17 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][0]).toBe(provider.baseUrl + '/chat/completions');
});
