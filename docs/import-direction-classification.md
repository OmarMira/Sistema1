# Import classification requires movement direction

Import classification uses the movement's finite, strictly nonzero signed amount: negative is `debit`, positive is `credit`. Entity identity alone never supplies a universal account (S3/S8).

## Decision boundary

| Input | Outcome |
| --- | --- |
| Explicit `debit` / `credit` | Pass the same direction to existing exact treatment lookup and authorized structural matcher. |
| Missing or invalid resolver direction (including `any`) | `{ source: 'pending', glAccountId: null, matchedRuleId: null }` before entity/knowledge reads, rule/AI/account fallback or learning. |
| Zero production amount (including negative zero) | Retain the imported row, pending and unclassified; no directional evidence, shadow rule evaluation, final-decision trace or journal entry. |
| Nonfinite production amount | Reject before statement/transaction persistence with `El importe del movimiento debe ser un número finito.`; pending never authorizes invalid financial data. |

Intentional stored `any` treatments/patterns remain compatible with either **known** direction. Missing/invalid stored exact direction is not `any`. Existing tenant/activity eligibility, exact-before-structural precedence, confidence rules and KE errors remain unchanged for known directions. Uncertain knowledge continues through the existing rule resolver; errors do not silently fall back. A valid no-account rule result remains unclassified/unposted, not a successful rule execution.

## Offline evidence (S9)

Run only:

```text
node node_modules/vitest/vitest.mjs run --config vitest.import-direction.config.ts
node node_modules/typescript/bin/tsc --noEmit --incremental false
```

The dedicated configuration disables environment-file loading and all setup hooks and blocks `DATABASE_URL`. Synthetic resolver cases exercise the real existing matchers; production-path cases invoke `ImportService.importFile` with mocked parser/storage/provider boundaries. These are not PostgreSQL transaction/rollback proof or measured real-world accuracy. Root TypeScript checking excludes tests.

No schema, parser, journal-writer, reviewed/posted-entry or conversational changes are part of this slice. Resolver callers omitting direction intentionally receive pending rather than legacy directionless authority.
