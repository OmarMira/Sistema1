import { describe, expect, it } from 'vitest';
import { prepareAiRequestBody } from '@/lib/ai-provider-request';
import { AI_PROVIDERS } from '@/lib/constants/ai-config';
const messages = [{ role: 'user', content: 'Return JSON.' }];
describe('Documented provider payload policies', () => {
  it.each(AI_PROVIDERS)('preserves $id messages, tools and caller-owned input', provider => {
    const input = { model: provider.defaultModel, messages, tools: [{ type: 'function', function: { name: 'lookup' } }], max_tokens: 400 };
    const snapshot = structuredClone(input);
    const body = prepareAiRequestBody(provider.baseUrl, input);
    expect(body.messages).toEqual(messages);
    expect(body.tools).toEqual(input.tools);
    expect(input).toEqual(snapshot);
  });
  it('keeps legacy OpenAI payloads but uses modern token fields without unsupported temperature', () => {
    const base = 'https://api.openai.com/v1';
    const old = { model: 'gpt-4o-mini', max_tokens: 400, temperature: 0.1, messages };
    expect(prepareAiRequestBody(base, old)).toEqual(old);
    expect(prepareAiRequestBody(base, { ...old, model: 'gpt-5.4-mini' })).toEqual({
      model: 'gpt-5.4-mini', max_completion_tokens: 400, messages,
    });
  });
  it('does not send unsupported json_object to the Claude compatibility API', () => {
    const body = prepareAiRequestBody('https://api.anthropic.com/v1', { messages, model: 'claude-sonnet-4-6', response_format: { type: 'json_object' } });
    expect(body).toEqual({ messages, model: 'claude-sonnet-4-6' });
  });
  it('uses documented minimal Gemini reasoning and disables default DeepSeek thinking for structured output', () => {
    expect(prepareAiRequestBody('https://api.deepseek.com/v1', { model: 'deepseek-flash', messages })).toMatchObject({ thinking: { type: 'disabled' } });
    expect(prepareAiRequestBody('https://generativelanguage.googleapis.com/v1beta/openai', { model: 'gemini-3.6-flash', messages })).toMatchObject({ reasoning_effort: 'minimal' });
  });
  it('does not overwrite explicitly enabled DeepSeek thinking', () => {
    expect(prepareAiRequestBody('https://api.deepseek.com/v1', { thinking: { type: 'enabled' } }).thinking).toEqual({ type: 'enabled' });
  });
  it('keeps zero token limits when adapting modern OpenAI requests', () => {
    const body = prepareAiRequestBody('https://api.openai.com/v1', { model: 'gpt-5.4-mini', max_tokens: 0, temperature: 0, messages });
    expect(body.max_completion_tokens).toBe(0);
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
  });
  it('retains OpenRouter structured routing and native Claude importer fields', () => {
    const router = { model: 'openrouter/free', response_format: { type: 'json_object' }, provider: { require_parameters: true }, messages };
    expect(prepareAiRequestBody('https://openrouter.ai/api/v1', router)).toEqual(router);
    const native = { model: 'claude-sonnet-4-6', system: 'System', max_tokens: 1500, messages };
    expect(prepareAiRequestBody('https://api.anthropic.com/v1', native)).toEqual(native);
  });
});
