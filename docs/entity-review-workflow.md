# Reviewed entity and rule workflow

Identity, business relationship, movement concept, rule activation and application
are separate decisions. This feature connects the existing flows in that order.
See `odd/tasks/entity-review-workflow.md` for current task status and proof.

## Identity boundary

A canonical name or confirmed alias can resolve to a known entity. An approximate
name match is only a candidate for human review. The suggestion enricher must not
query that candidate entity's treatment, authorized patterns or evidence to offer
an accounting account before identity confirmation.

The existing known/unknown/error behavior and company/direction lookup boundaries
remain unchanged. This does not itself confirm aliases, merge identities, create
rules or apply anything to bank movements.

## Offline checks

```sh
node node_modules/vitest/vitest.mjs run --config vitest.entity-memory.config.ts
node node_modules/typescript/bin/tsc --noEmit --incremental false
```

Tests use synthetic identities and mocked storage. No live provider, original PDF,
real company records or credentials are needed. Protected historical movements
and tenant access remain outside the mutation surface of the identity guard.
