import { providerIdForCanonicalBaseUrl } from '@/lib/constants/ai-config';

/** Adapt payloads only. Callers retain their existing host, redirect and quota guards. */
export function prepareAiRequestBody(baseUrl: string, input: Record<string, unknown>): Record<string, unknown> {
  const body = { ...input };
  const provider = providerIdForCanonicalBaseUrl(baseUrl);
  const model = typeof body.model === 'string' ? body.model : '';
  if (provider === 'anthropic' && (body.response_format as { type?: string } | undefined)?.type === 'json_object') {
    delete body.response_format;
  }
  if (provider === 'openai' && /^(gpt-[5-9]|o[1-9])/.test(model)) {
    if (body.max_tokens !== undefined) {
      body.max_completion_tokens ??= body.max_tokens;
      delete body.max_tokens;
    }
    delete body.temperature;
  }
  // A short structured response must not spend its whole budget on hidden reasoning.
  if (provider === 'deepseek' && body.thinking === undefined) body.thinking = { type: 'disabled' };
  if (provider === 'google' && /^gemini-[34]/.test(model) && body.reasoning_effort === undefined) {
    body.reasoning_effort = 'minimal';
  }
  return body;
}
