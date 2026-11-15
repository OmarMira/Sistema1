# Save a direction-scoped rule without applying movements

Saving a relationship, creating a rule, and applying it to movements remain separate actions (S2, S3, S8). The entity stays visible with accounting pending after saving.

## Quick path

1. Choose the relationship. Relationship-only saves need no movement direction.
2. To create a rule, choose its concept, an active company account, and outgoing/debit or incoming/credit scope.
3. Confirm the save. No movements are applied here; review and application are separate.

## Direction boundary

| Input | Result |
|---|---|
| Wholly known 100% debit or credit profile | That scope may be prefilled; it remains editable. |
| Mixed, unknown, or 90% majority profile | Explicit direction choice required before confirmation. |
| Closing and reopening | Discards the previous explicit selection. |
| Missing, null, invalid, or `any` direction with createRule or truthy autoAssign | Service rejects before context, rule, assignment timestamp or role-memory writes. |
| Relationship-only context | Existing contextual save behavior retained. |

The validated direction goes to the existing rule persistence helper, including its direction-specific dedupe, conflict and reactivation logic and debit/credit GL side. Historical 80% dominance is not rule authority. Tenant and active-account lookup guards are unchanged. No journal writer, schema, matcher or already-reviewed/accounted movement changes.

## Verification

Synthetic component, service and route regressions (S9):

```sh
node node_modules/vitest/vitest.mjs run --config vitest.entity-direction-save.config.ts
node node_modules/typescript/bin/tsc --noEmit --incremental false
```

The dedicated configuration disables environment-file loading and database setup; persistence and providers are mocked. These checks do not claim browser/layout or independent verification, or measured accounting accuracy.
