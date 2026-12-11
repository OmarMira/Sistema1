# Bounded bank-profile matching

Profile regular expressions are untrusted data, even after human approval. Native JavaScript matching now runs only in disposable Node workers, both during inference validation and when parsing a PDF. PDF extraction, financial interpretation, AI, approval, database access and audit remain on the caller.

## Failure behavior

A failed matching boundary aborts the affected PDF with a typed `BankProfileRegexError`, no returned transactions or preview, and no automatic profile fallback or AI retry. A single-file `/api/import` request returns HTTP 422 with the exact `BANK_PROFILE_REGEX_*` code and safe message. Multi-file imports retain the existing HTTP 200 batch envelope: the affected file has `status: 'failed'`, the safe message in `reason`, and zero transaction/duplicate counts; no new per-file code field is added. No proposal, bank account, statement, transaction or import audit is written for a rejected PDF. Unrelated PDF parse failures remain validation errors (400); governed AI failures retain their existing typed 503 contract. The matching-boundary message is:

> No se pudo leer el perfil bancario de forma segura. Revisá el perfil antes de volver a importar.

Codes are `BANK_PROFILE_REGEX_TIMEOUT`, `BANK_PROFILE_REGEX_BUSY`, `BANK_PROFILE_REGEX_LIMIT`, `BANK_PROFILE_REGEX_INVALID`, `BANK_PROFILE_REGEX_WORKER`, and `BANK_PROFILE_REGEX_CANCELLED`. Inspect the profile before manually retrying; do not automatically retry these errors. Errors omit patterns, document text and captures. Development profile diagnostics no longer print statement lines or matched account data.

## Isolation and budgets

`src/lib/security/bank-profile-regex.ts` owns the engineering constants:

| Budget | Limit |
| --- | --- |
| Concurrent workers per loaded server module | 2, no waiting queue |
| Worker startup deadline | 2,000 ms |
| Whole matching batch deadline after readiness | 250 ms |
| V8 old / young generation; stack | 64 / 16 MiB; 4 MiB |
| Patterns per batch / characters per pattern | 128 / 8,192 |
| Matching evaluations | 100,000 |
| Aggregate pattern and input characters | 8 Mi characters |
| Aggregate returned capture characters | 8 Mi characters |

Character budgets count JavaScript UTF-16 code units. Repeated input across patterns counts toward the aggregate budget. Over-budget documents or patterns are rejected, never truncated. These limits are not bank-specific business rules. V8 resource limits are not a hard OS RSS cap, especially for native allocations; deployments still need process/container memory limits and request admission outside this module.

The deadline timer runs on the caller, not the matching worker. Timeout, cancellation, success and errors terminate the worker; admission is released only after termination completes. `ParseOptions.signal` cancels isolated matching when supplied; existing HTTP routes do not yet forward disconnect signals. This does not add cancellation to PDF extraction or provider requests.

## Compatibility and deployment

- The engine remains native `RegExp`: anchors use no flags; metadata, continuation, total and stop patterns use `i`. Capture indexes, backreferences, full-text multiline inputs and ordered metadata alternatives are preserved.
- A shared pattern inventory includes continuation markers and applies to inferred, stored, packaged and server-resolved approved profiles. Parsing precomputes matches on complete inputs, then uses lookups; no profile regex executes in the caller. Separators use literal string replacement.
- Validation samples need not match. They are bounded probes, not proof that a pattern is safe for every input; actual document matching is independently isolated.
- The worker is fixed application-owned JavaScript bundled as a string. `eval: true` executes that fixed bootstrap only; patterns and text travel as structured data, never interpolated source. There is no runtime TypeScript file path, generated file, dependency installation or user-source evaluation. Workers receive an empty environment and no application imports.
- Node worker support is required. Restricted runtimes fail closed rather than falling back to synchronous matching. Next.js production bundling, standalone packaging and deployment-specific worker support still require deployment verification; no production build or server was run for this unit.
- Inference still returns inactive, review-required transient proposals without upserts. Exact-document approval resolution is unchanged. A profile approval never bypasses matching containment.

## Offline proof

Use only the isolated runner (no real database bootstrap):

```sh
npx vitest run --config tests/pdf-import-offline.config.ts tests/services/import-regex-error-route-offline.test.ts tests/services/import-profile-preview-offline.test.ts tests/services/import-approved-profile-route-offline.test.ts --reporter=dot
npx vitest run --config tests/pdf-import-offline.config.ts --reporter=dot
npm run typecheck -- --incremental false
git diff --check
```

The import error-contract tests call the real `ImportService.importFile`, `/api/import` handler, and `apiHandler` serializer using `NextRequest`, without sockets. PDF parsing, database, authentication/authorization, runtime maintenance admission and rate-limit state are mocked; these tests prove response serialization and no-write calls, not live authentication, database rollback or deployed HTTP transport.

The hostile-input tests place the caller itself in an independently terminable test worker with a seven-second watchdog, protecting the test runner even against the old synchronous implementation. They use synthetic catastrophic failing input, not customer statements. Recovery fixtures also exercise the real packaged profile through the ordinary parser module. No filesystem scratch is needed by these tests.
