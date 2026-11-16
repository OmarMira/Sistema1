# Configure and test an AI provider

Choose a provider and a model in Settings → AI. Credentials, model permissions,
billing and available quota belong to that provider; a Chat UI subscription is
not proof of API access. No API key is interchangeable between providers.

## Quick path

1. Choose OpenRouter, DeepSeek, Anthropic, OpenAI or Google.
2. Enter that provider's API key. Switching providers clears the previous key.
3. Use the recommended model or enter another model your account can access.
4. Select **Verify connection**. A usable generated response is required.
5. Select **Save and activate**. An unchanged successful verification is reused;
   editing the key, provider or model invalidates it.

A stored masked key can be verified for the same provider without exposing it to
the browser. It cannot be reused to switch providers. Loading settings preserves
a saved model, including an old one: **Use recommended model** is an explicit
choice, not a silent rewrite of stored configuration.

## Defaults and protocol

| Provider | Recommended model | API behavior |
| --- | --- | --- |
| OpenRouter | `openrouter/free` | OpenAI-compatible; free capacity varies |
| DeepSeek | `deepseek-flash` | OpenAI-compatible; thinking disabled for bounded structured responses |
| Anthropic | `claude-sonnet-4-6` | OpenAI compatibility for chat; existing native Messages path for import |
| OpenAI | `gpt-5.4-mini` | Chat Completions with modern completion-token field |
| Google | `gemini-3.6-flash` | OpenAI compatibility, minimal reasoning effort |

Defaults follow documentation checked during this change, not a guarantee that a
model will remain available forever. The model field is editable for this reason.
A custom model may have additional parameter or capability restrictions.

## Read failures accurately

- **401:** key was not accepted.
- **402:** credits or billing are required.
- **403:** the account lacks permission.
- **404:** model or endpoint is unavailable; do not assume the key is invalid.
- **429:** rate/quota limit; not a successful verification.
- **Empty response / timeout / provider failure:** retry later or choose another
  available model; the configuration is not verified.

Verification does not save credentials. No failed verification permits the UI to
save a new configuration. Server-side save keeps its existing privileged,
encrypted-key and masked-key protections. Browser devtools may still show the
correct non-2xx HTTP status on a failed request.

## Official references

- [OpenRouter API](https://openrouter.ai/docs/api/reference/overview)
- [DeepSeek models](https://api-docs.deepseek.com/) and [thinking](https://api-docs.deepseek.com/guides/thinking_mode)
- [Claude compatibility](https://platform.claude.com/docs/en/cli-sdks-libraries/libraries/openai-sdk)
- [OpenAI model](https://developers.openai.com/api/docs/models/gpt-5.4-mini)
- [Gemini model](https://ai.google.dev/gemini-api/docs/models/gemini-3.6-flash) and [compatibility](https://ai.google.dev/gemini-api/docs/openai)

## Verification limits

Automated checks mock provider responses and persistence. A later live test must
use an authorized account with the right key, model access and quota. No test of
real keys or paid provider requests is implied by the offline suite.
