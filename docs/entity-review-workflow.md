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

## Confirmed identities before grouping

The smart-classify queue extracts each eligible movement independently before
assigning a unique exact active identity. Confirmed aliases then share a stable
CompanyKnowledge ID. A known identity stays visible even with one movement.
Original descriptions, total amounts and weighted debit/credit profiles remain
available. Different concepts are not declared equivalent by identity grouping.

Only existing manual (`user`) and identity-service (`company_knowledge`) records
establish this projection; AI or unknown provenance remains advisory. Ambiguous
exact owners, retired identities and merely similar names never lend confirmation.
Unresolved movements retain the previous detector/frequency behavior. In
particular, lossy punctuation-normalized clusters are never labeled KNOWN after
they have already combined different spellings.

## Review an observed identity

Unresolved wizard rows now offer **New entity**, **Existing entity** and **Leave
pending** before relationship controls. Choosing pending performs no write.
Existing identities are loaded from the paginated active-company catalog; only
manual/identity-service provenance is selectable. Confirmation explicitly links
the observed bank name to the chosen canonical name, never merges two existing
records or changes the original bank descriptions. Existing-record conflicts
must use the separate guarded entity-management merge flow.

`POST /api/company-knowledge/confirm-identity` accepts only `canonicalName`,
`observedAlias`, `entityType` (`person`, `company`, `financial_product`, `platform`,
`asset`) and optional `targetEntityId`. Authentication, active-tenant and CSRF
checks remain owned by the existing API wrapper. Confirmation requires a company
administrator. An existing-ID selection is checked under the company lock before
alias/audit writes. It cannot silently create a different identity if the selected
name was changed, retired, moved, ambiguous or unavailable. Existing AI/unknown
provenance cannot be promoted by new-identity confirmation: that command rejects
without alias/audit writes, leaving the existing record for explicit review.

The endpoint returns the stable ID/canonical name, or 400 for invalid fields and
409 for an unresolved identity conflict. A failed confirmation stays pending.
Identity-only confirmation does not save a business relationship, create/activate
a rule, assign an account or modify a transaction. Wizard state uses candidate
IDs rather than editable names, preserving subsequent role review after renaming.

## Offline checks

```sh
node node_modules/vitest/vitest.mjs run --config vitest.entity-memory.config.ts
node node_modules/vitest/vitest.mjs run --config vitest.entity-identity-grouping.config.ts
node node_modules/vitest/vitest.mjs run --config vitest.entity-identity-review.config.ts
node node_modules/typescript/bin/tsc --noEmit --incremental false
```

Tests use synthetic identities and mocked storage. No live provider, original PDF,
real company records or credentials are needed. Protected historical movements
and tenant access remain outside the mutation surface of the identity guard.
