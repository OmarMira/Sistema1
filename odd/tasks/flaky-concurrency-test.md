# Deterministic TOCTOU concurrency tests

CI failed on PR #189 in tests/api/concurrency-findings-verification.test.ts
(C-05 concurrent delete+update), unrelated to the modal change.

## Specs

- **S1** — The TOCTOU tests in tests/api/concurrency-findings-verification.test.ts must not depend on wall-clock timers to establish their interleaving. Use an explicit barrier/deferred promise so the ordering (parent read -> parent delete -> update attempt) is guaranteed, proving the FK constraint refuses the update. Same for the sibling timer-based C-04 test if it has the same shape. No assertion is weakened and no production code changes.

## Tasks

- T1 — replace setTimeout races with an explicit barrier (S1) — writer

## Log

- L1: CI run 49570989808 on PR #189 failed only in tests/api/concurrency-findings-verification.test.ts:511 "C-05: Account Update TOCTOU > concurrent delete+update: update fails if parent deleted first": expected true to be false. Root cause: deleteParent waits 20 ms and readAndSetParent waits 50 ms; under load the delete lands after the update, so the FK never fires.
- L2: T1/S1 done. Both timer-shaped TOCTOU tests now use a deferred barrier: C-05 (readAndSetParent awaits `parentDeleted`; deleteParent deletes then resolves it) and C-04 (checkAndDelete awaits `journalLineCreated`; createJournalLine creates the line then resolves it). No setTimeout remains in either test, no assertion changed, no production code touched. File run 3x via `npx vitest run tests/api/concurrency-findings-verification.test.ts`: 10/10 passed, exit 0 each time.
