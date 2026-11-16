# Clarify a loan payment before classifying it

Review a movement individually in the uncategorized review queue or its
classification dialog. Mixed principal/interest payments, and loan payments
whose composition is unspecified, show **Pending clarification** instead of the
single-account action. No amounts or accounts are prefilled.

1. Enter the actual principal and interest amounts.
2. Choose each account from the company's account catalog.
3. Confirm only when both amounts are nonnegative, have at most two decimal
   places, and sum exactly to the absolute movement amount. Explicit zero means
   that component is absent; it needs no account and creates no journal line.

Closing the dialog or entering invalid data leaves the movement unchanged and
visible in the queue. The pending state is derived from its description on each
load; no schema migration or entity-wide allocation is introduced. Other
movements remain independently classifiable. Apply-All skips these unanswered
payments, and the single-account classification authority rejects attempts to
bypass the breakdown.

## Accounting and protections

The server rechecks the tenant, eligibility, active catalog accounts, exact total
and fiscal period. A valid explicit answer creates one balanced journal entry
with bank, principal and interest lines, using the existing chain and balance
primitives inside one database transaction. It does not mark the payment
reconciled, create a generic/transitory account, or learn a single-account rule
for the entity. The existing primary GL field stores the principal account;
the journal lines preserve the complete user-entered breakdown. If principal
is explicitly zero, the primary field stores the interest account instead.

Already assigned, journaled, reconciled or ignored movements cannot be changed
through this new flow. Existing explicit corrections of already-classified
movements retain their previous workflow. A pending AI proposal must first be
resolved through its own review surface; the breakdown endpoint cannot bypass
that decision. A concurrent eligibility change is rejected rather than posting
a second entry.

## HTTP contract

`POST /api/transactions/{id}/breakdown?companyId={activeCompanyId}` requires the
existing authenticated banking entitlement and company-admin/employee role.

```json
{
  "principal": { "glAccountId": "company-principal-account-id", "amount": "80.00" },
  "interest": { "glAccountId": "company-interest-account-id", "amount": "20.00" }
}
```

Success returns `200` with `transactionId`, `glAccountId` and `journalEntryId`
inside `transaction`. Invalid answers return `400`, protected/stale movements
return `409`, and missing/foreign movements return `404` within an authorized
tenant. Rejected requests do not apply a fallback classification. Existing
single-account classification returns `409` / `BREAKDOWN_REQUIRED` for an
unclassified payment needing a breakdown.

## Scope and checks

This is a deterministic clarification gate in movement review, not a claim of
measured AI accuracy, a general concept-grouping engine or a candidate identity
confirmation screen. Initial import internals and entity-saving flows are not
changed. No account type or code is inferred from an entity name.

```sh
node node_modules/vitest/vitest.mjs run --config vitest.movement-breakdown.config.ts
node node_modules/vitest/vitest.mjs run --config vitest.movement-breakdown-ui.config.ts
node node_modules/vitest/vitest.mjs run --config vitest.apply-all-starvation.config.ts
```

These offline tests use mocked infrastructure. They do not substitute for a
real PostgreSQL rollback/concurrency check or a browser visual review.
