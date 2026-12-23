export const AI_PROVIDERS = [
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', defaultModel: 'openrouter/free' },
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-flash' },
  { id: 'anthropic', name: 'Anthropic (Claude)', baseUrl: 'https://api.anthropic.com/v1', defaultModel: 'claude-sonnet-4-6' },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-5.4-mini' },
  { id: 'google', name: 'Google (Gemini)', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', defaultModel: 'gemini-3.6-flash' },
  { id: "groq", name: "Groq", baseUrl: "https://api.groq.com/openai/v1", defaultModel: "openai/gpt-oss-20b", keyUrl: "https://console.groq.com/keys" },
  { id: "mistral", name: "Mistral AI", baseUrl: "https://api.mistral.ai/openai/v1", defaultModel: "mistral-small-latest", keyUrl: "https://admin.mistral.ai/" },
  { id: "xai", name: "Grok (xAI)", baseUrl: "https://api.grok.com/v1", defaultModel: "grok-4.7", keyUrl: "https://console.x.ai/team/default/api-keys" },
  { id: "cerebras", name: "Cerebras", baseUrl: "https://api.cerebras.ai/v1", defaultModel: "qwen-3.8-27b", keyUrl: "https://cloud.cerebras.ai/" },
  { id: "together", name: "Together AI", baseUrl: "https://api.together.ai/v1", defaultModel: "meta-models/Muse-Glimmer-30B", keyUrl: "https://api.together.ai/settings/api-keys" },
  { id: "fireworks", name: "Fireworks AI", baseUrl: "https://api.fireworks.ai/inference/v1", defaultModel: "accounts/fireworks/models/glm-5p3-flash", keyUrl: "https://app.fireworks.ai/api-keys" },
] as const;

export type ProviderId = (typeof AI_PROVIDERS)[number]['id'];

export const AI_PROVIDER_IDS: readonly ProviderId[] = AI_PROVIDERS.map((p) => p.id);

// ─── Canonical allowlist (server-side source of truth for egress destinations) ───

const CANONICAL_BASE_URLS: ReadonlySet<string> = new Set(AI_PROVIDERS.map((p) => p.baseUrl));

export class AiProviderReconfigurationError extends Error {
  readonly code = 'AI_PROVIDER_RECONFIGURATION_REQUIRED' as const;

  constructor(
    message = 'The stored AI provider is no longer supported. Select one of the allowed providers and re-save your configuration.',
  ) {
    super(message);
    this.name = 'AiProviderReconfigurationError';
  }
}

export function resolveProviderBaseUrl(providerId: string): string {
  const provider = AI_PROVIDERS.find((p) => p.id === providerId);
  if (!provider || !provider.baseUrl) {
    throw new AiProviderReconfigurationError(`Unknown or unsupported AI provider: '${providerId}'`);
  }
  return provider.baseUrl;
}

export function resolveProviderDefaultModel(providerId: string): string | undefined {
  return AI_PROVIDERS.find((p) => p.id === providerId)?.defaultModel;
}

export function isCanonicalAiBaseUrl(baseUrl: string): boolean {
  return CANONICAL_BASE_URLS.has(baseUrl);
}

export function providerIdForCanonicalBaseUrl(baseUrl: string): ProviderId | null {
  const provider = AI_PROVIDERS.find((p) => p.baseUrl === baseUrl);
  return provider ? provider.id : null;
}

export const AI_PROFILE_KEY_PREFIX = 'ai_provider_profile:';

export const AI_CONFIG = {
  DEFAULT_MODEL: 'openrouter/free',
  LEGACY_MODEL: 'deepseek/deepseek-chat',
  BASE_URL: 'https://openrouter.ai/api/v1',
  STORAGE_KEYS: {
    ENCRYPTED_KEY: 'ai_encrypted_key',
    MODEL: 'ai_model',
    BASE_URL: 'ai_base_url',
  },
  STORAGE_KEYS_SET: new Set(['ai_encrypted_key', 'ai_model', 'ai_base_url']),
  AVAILABLE_MODELS: [
    { id: 'openrouter/free', name: 'Enrutador Gratis (Recomendado - 100% Gratis)', isFree: true },
    { id: 'qwen/qwen-2.5-72b-instruct', name: 'Qwen 2.5 72B (Pago - Ultra Barato)', isFree: false },
    { id: 'qwen/qwen3.7-plus', name: 'Qwen 3.7 Plus (Pago - Modelo Insignia)', isFree: false },
    { id: 'custom', name: 'Otro Modelo (Personalizado)', isFree: false },
  ],
} as const;
