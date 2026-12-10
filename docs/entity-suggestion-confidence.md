# Read entity suggestion confidence accurately

A proposed relationship (for example, Partner) and its confidence are separate.
A valid relationship suggestion can have no usable confidence measurement.
The UI then says **Confidence unavailable. Review the suggestion manually.**
It must not claim that the probability is zero.

## Accepted inputs

| Provider value | Displayed confidence | Newly eligible for automatic assignment? |
| --- | --- | --- |
| Numeric `0` through `1` | Original score, as a percentage | Existing threshold and caller guards still apply |
| Decimal numeric string `"0.95"`, `"+0.95"` or `"9.5e-1"` | 95% | Existing threshold and caller guards still apply |
| Explicit percent `"95%"` | 95% | No: format repair stays advisory |
| `"high"`, `"alta"`, `"certain"` | Unavailable, no invented percentage | No |
| Bare `95` or `"95"` | Unavailable: missing/ambiguous unit | No |
| Missing, null, empty, boolean, object, array, non-finite or out-of-range | Unavailable | No |

A real zero remains **0%**. A percentage is a model-reported confidence score,
not a statistically calibrated probability or a guarantee of correct accounting.
The number of bank transactions does not by itself establish high confidence.

## Compatibility and safety

The response keeps its numeric `confidence` field for existing consumers.
If no measurement was available, `confidenceAvailable:false` is authoritative:
the numeric zero is a fail-closed compatibility value, not a measurement.
New UI rendering checks that flag and also validates unexpected/missing values
defensively. Both existing-role and proposed-new-role banners use the same label.

Strict JSON and truncated-response recovery apply the same validation.
Web re-prompts cannot promote malformed confidence and valid improvements retain
the existing 0.70 cap. Original numeric automatic thresholds and manual-request,
fresh-request and company automation guards remain in place. No role, account,
rule or movement is written merely because a suggestion was obtained.

The shared `normalizeConfidence` contract is unchanged; qualitative memory grades
are not repurposed into percentages for AI role suggestions. Successful suggestion
logs record only whether confidence was available, not the raw provider response.

## Offline checks

```sh
node node_modules/vitest/vitest.mjs run --config vitest.entity-suggestions.config.ts
node node_modules/typescript/bin/tsc --noEmit --incremental false
```

The isolated tests mock providers, storage, sessions and web search. They do not
read dotenv or real API keys, call a live provider or write financial records.
The original provider value behind the reported screenshot was not captured;
these checks prove the reproduced conversion defects, not its unknown exact input.
