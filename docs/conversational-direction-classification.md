# Account proposals require movement direction

An entity relationship does not determine the account for all its movements. Conversational account inference now requires actual `debit` or `credit` direction before consulting knowledge, rules, role-account mappings or AI. Unknown direction incurs no provider call and creates no inferred context or rule.

## Public requests

| Endpoint | Direction contract | Clarification |
| --- | --- | --- |
| `POST /api/learning/conversational-parse` | Optional `transactionDirection: "debit" \| "credit"`; otherwise only a profile exactly `{creditPct: 1, debitPct: 0}` or its debit inverse scopes a proposal | HTTP 200, existing `success/data` low-confidence result, empty role/code and null account ID; no audit write |
| `POST /api/learning/classify-entity` | Role inference, `autoAssign: true` and `createRule: true` require explicit `transactionDirection` | HTTP 400 `{error: <localized clarification>}` before parser/persistence; an empty inferred role also cannot be saved |

A mixed, 90%-dominant or unknown profile is not each movement's direction. Explicit selection scopes only the selected movement context; account-direction validation uses that selection rather than the aggregate profile. Profiles have finite proportions in `[0,1]` whose sum cannot exceed one. Missing proportions may represent unknown movements and never establish a wholly-one-direction profile.

An explicitly supplied direction other than `debit` or `credit` (including `null`, `any`, empty or arbitrary strings) returns HTTP 400 with the localized invalid-direction error, without parser calls or writes. Direct service callers with missing/invalid direction receive the pending result before knowledge/provider access.

Explicit human role-only relationship saves still work without movement direction; saving a relationship does not classify all its movements. Existing company-chart validation remains in place; this change creates no accounts and changes no classification writer API.

## Preserved knowledge behavior

Both exact treatment lookup and authorized structural matching receive the actual direction. Opposite treatments cannot supply an account. Valid stored `any` remains compatible with explicit debit/credit. Exact precedence, authorized-only structural fallback, tentative/uncertain disclosure, confidence grades and explicit knowledge errors are unchanged for known direction.

## Offline proof

`node node_modules/vitest/vitest.mjs run --config vitest.conversational-direction.config.ts`

The dedicated config loads no environment files, setup or global setup, blocks the database URL, and includes only synthetic service/API suites. No production data, migrations or paid providers are used. Cases measure directional correctness, not an invented accuracy percentage.
