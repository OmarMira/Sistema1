# Apply-All progression

Apply-All scans eligible movements in ascending date/id order and selects at most
`min(company.maxApplyTransactions, 200)` rule matches per application (200 when the
company limit is unset). Movements with no winning rule do not consume that cap.
They remain pending; they are not assigned a fallback account or modified.

`remaining` counts eligible rows not yet scanned after the selected-match cap is
reached. It is not a count of all unresolved movements. Repeating Apply-All after
successful application can therefore advance past the same unmatched prefix.
Simulation and execution use the same matching engine and selection order.
Existing eligibility and pending-human-decision guards are unchanged.

## Regression checks

```sh
node node_modules/vitest/vitest.mjs run --config vitest.apply-all-starvation.config.ts
```

The regression uses the real matcher with a synthetic database boundary: two old
unmatched rows, company cap two, and three later matches. The first call selects
two matches; after those leave eligibility, the second selects the last one.
No database, journal or existing reviewed movement is changed by this test.
