# Provider-compatible requests and honest verification

A pure payload adapter keeps each existing transport, host allowlist, redirect
policy, authentication guard, quota boundary and response parser in place.
No SDK, dependency, schema or network framework is added.

## Request policy

- Modern OpenAI models use `max_completion_tokens` and omit unsupported
  temperature. Existing custom legacy-model payloads remain unchanged.
- Claude Chat Completions compatibility omits unsupported `json_object`;
  native Messages import retains its existing headers and response handling.
- DeepSeek disables default thinking for bounded structured responses.
- New Gemini models request documented `minimal` reasoning, never `none`.
- OpenRouter routing fields and structured-output requests remain intact.

The adapter is used by verification, saved-configuration availability, assistant,
role suggestion, conversational parsing and import. It never performs a fetch.

## Verification contract

`POST /api/config/ai/verify` keeps the existing privileged guard and accepts a
new key or `{useSavedKey:true, providerId, model}`. Saved-key mode rejects
a supplied key and cross-provider requests before egress. It returns no secret.

Success requires a nonempty generated string, not just HTTP 200.
Failures return `success:false`, a safe `error` and an additive `code`:

| HTTP | Code |
| --- | --- |
| 400 | AI_REQUEST_REJECTED |
| 401 | AI_AUTHENTICATION_FAILED |
| 402 | AI_CREDITS_REQUIRED |
| 403 | AI_PERMISSION_DENIED |
| 404 | AI_MODEL_NOT_FOUND |
| 429 | AI_RATE_LIMITED |
| 502 | AI_PROVIDER_UNAVAILABLE / AI_EMPTY_RESPONSE / AI_CONNECTION_FAILED |
| 504 | AI_TIMEOUT |

Existing configuration/masked-key validation codes remain. Provider rejection
bodies and transport error strings are not returned to clients. Availability
checks likewise reject HTTP 429 and empty responses.

## Offline checks

```sh
node node_modules/vitest/vitest.mjs run --config vitest.ai-provider-compatibility.config.ts
node node_modules/vitest/vitest.mjs run --config vitest.ai-provider-settings.config.ts
node node_modules/vitest/vitest.mjs run --config vitest.conversational-direction.config.ts
node node_modules/vitest/vitest.mjs run --config vitest.entity-suggestions.config.ts
node node_modules/vitest/vitest.mjs run --config tests/pdf-import-offline.config.ts
node node_modules/typescript/bin/tsc --noEmit --incremental false
```

The configurations disable dotenv/global database setup; provider requests and
persistence are mocked. Passing them does not prove live model access, quota,
billing or response quality. Runtime smoke against paid/live services: N/A
without separate authorization and account credentials.

Rollback boundary: the pure adapter, its narrow callsite wrappers, the four
updated default model IDs, verification/availability changes and their tests.
Remove only those owned hunks, not inherited security/import/assistant work.
Settings UX and its guide form the next local work-unit slice.
