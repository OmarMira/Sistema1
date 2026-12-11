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

## Optional company partners and linked people

Onboarding's company step and Settings → Company data include a collapsible,
skippable **Partners and linked people** panel. A closed panel makes no request
and never blocks company setup. It reuses the same canonical person/company
identities and aliases; there is no separate partner registry or login access.

After explicit identity confirmation, propose an owner/partner, employee or
related-company relationship. Participation (0–100%) and validity dates are
optional; no percentage or date is invented. These facts remain **pending** until
a different company administrator approves the existing knowledge proposal.
Confirmation of identity alone is not approval of a business relationship.

The existing propose-update API additionally accepts `updates.companyLink` with
optional `ownershipPercent`, `validFrom`, `validTo` fields. Dates must be valid
ISO calendar dates with end not preceding start. This patch is person/company-only
and cannot be combined with `updates.metadata`. Proposal creation does not
activate the relationship. Existing confirm-update authorization, four-eyes,
company lock, tenant checks and audit remain authoritative. At approval, only the
company-link metadata is merged into the current record, preserving unrelated
notes changed since the proposal. No rule, financial record, member or permission
is written by this flow. A failed or unapproved proposal is not presented as an
active partner relationship.

## Identity-bound operational relationship review

The wizard sends the confirmed `entityId` with explicit relationship saves to
`POST /api/learning/classify-entity`. This optional field preserves legacy
name-only callers. When supplied, the service locks the active company and
requires exactly one active, nonmerged canonical/alias owner, of manual or
identity-service provenance, matching that ID and name. Missing, foreign,
ambiguous or unconfirmed identity evidence is rejected before context/rule writes.

The saved operational context uses the canonical name. Its role-memory projection
carries the same canonical ID and actor provenance, inside the lock-owning
transaction. An ID-bound memory failure rejects the transaction rather than
reporting a partial success. A name-only caller retains the previous best-effort
post-commit null-ID bridge. Identity/role
confirmation does not implicitly create a rule or change bank movements. The
separate Company Knowledge business-fact approval policy is not bypassed.

## Confirmed facts versus relationship proposals

An optional confirmed `entityId` on `POST /api/learning/suggest-role` adds a
separately labeled Company Knowledge relationship fact. Reads stay within the
active tenant and require active, unmerged, manually confirmed provenance.
Pending proposals never supply the approved relationship. Name-only callers keep
the previous response and do not query Company Knowledge.

The original AI/local proposal remains visible. A different mapped role is an
explicit disagreement and never triggers automatic assignment. It is not a
blanket prohibition: a partner can also be a customer or vendor. Accept/Edit/Pending
remain separate choices; accepting an operational role never replaces the
approved business fact. The wizard also offers an explicit relationship-only
choice to use the current confirmed fact, without creating a rule.

Optional validity bounds are inclusive UTC dates. Future, expired, malformed or
unmapped facts do not authorize automatic assignment; malformed bounds are not
silently treated as open-ended. Facts without bounds remain current. A manual
refresh still calls AI and retains existing provider-error recovery, confidence
gates and account guidance. Company Knowledge changes still require the existing
proposal and distinct-administrator approval flow.

## Movement evidence within an identity

Confirmed identity cards now contain nested evidence groups. A group keeps one
bank account, exact original bank description and signed direction together;
member IDs, dates and signed integer cents remain available beyond the limited
representative samples. Account separation avoids assuming a common currency.
Existing identity totals and candidate eligibility are unchanged.

A group's concept starts pending. Equal descriptions do not establish equal
purpose, accounting treatment or allocations. Missing IDs/account, unsafe amounts,
duplicate members or ambiguous extraction make evidence incomplete rather than
silently inventing a zero or dropping members. Unsafe totals remain unavailable.

Selecting a nested group only displays evidence. It does not change the identity,
relationship, AI request, rule intent or accounting state, and it creates no rule.
Group-scoped rule review and application are a subsequent step, not implied by
this read-only selection.

## Account-scoped matching foundation

The new workflow will keep each rule in its reviewed bank account. The engine
supports an optional JSON condition `{ field: 'bankAccountId', operator: 'equals',
value: '<source account ID>' }`, normalized to `bank_account_eq`. Account IDs are
opaque: case folding, text patterns, wildcards and absent IDs never establish
scope. Invalid scoped conditions cannot fall back to unscoped legacy columns.
This is an eligibility constraint, not additional confidence or rule precedence.
Existing unrelated unscoped rule behavior is preserved. Storage validation,
draft preview, activation and application controls are still under construction;
this foundation does not itself create or activate rules.

The draft-creation foundation accepts the new account condition
only with an additional description or amount condition. It validates an exact
active source account belonging to the current company under company/account
locks, and creates the rule inactive. Explicit `isActive: true` is rejected with
400 (`Account-scoped rules must be created inactive`). Generic PUT cannot activate
or remove scope; only explicit deactivation is accepted there for now (otherwise
409). Scoped drafts defer conflict analysis to the future faithful preview.
These draft-write controls passed 134 parent tests and 310 independent assertions
across 76 cases, including 23 legacy differential cases. SQL locking, rollback and
authorization were modeled or stubbed in offline verification, not proved against
PostgreSQL or live membership. Preview, reviewed activation/application and UI
integration remain pending; this is not a completed end-to-end workflow.

Existing single-rule application derives each movement's source account from its
statement rather than request or movement metadata. Existing automatic
reconciliation and its legacy auto-preview forward the validated account into
matching (and winner scoring where applicable). This preserves exact scoped-bank
eligibility; legacy auto-preview is **not** the new reviewed draft preview.
These forwarding seams passed 146 parent tests and 623 independent assertions,
including 27 legacy subprocess comparisons. Fiscal, acquisition, authorization and
ledger boundaries were mocked; this does not prove live reconciliation or journals.

## Offline checks

```sh
node node_modules/vitest/vitest.mjs run --config vitest.bank-account-rules.config.ts
node node_modules/vitest/vitest.mjs run --config vitest.entity-memory.config.ts
node node_modules/vitest/vitest.mjs run --config vitest.entity-identity-grouping.config.ts
node node_modules/vitest/vitest.mjs run --config vitest.entity-identity-review.config.ts
node node_modules/vitest/vitest.mjs run --config vitest.company-linked-people.config.ts
node node_modules/vitest/vitest.mjs run --config vitest.entity-relationship-review.config.ts
node node_modules/typescript/bin/tsc --noEmit --incremental false
```

Tests use synthetic identities and mocked storage. No live provider, original PDF,
real company records or credentials are needed. Protected historical movements
and tenant access remain outside the mutation surface of the identity guard.
