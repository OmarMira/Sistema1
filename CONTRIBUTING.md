# Contributing

## The single gate

`npm run verify` must be green before any push. It runs an explicit `npm run typecheck`
and then the isolated harness (`node scripts/ci-test-isolated.mjs --run`), which executes
the whole application suite plus the identity, bootstrap, portable-recovery,
startup-migration, registration and clean-identity stages. The explicit typecheck is there
because `--run` on its own does not typecheck.

`npm run verify:full` is the pull-request gate: the same harness with `--checks`
(`node scripts/ci-test-isolated.mjs --run --checks`). Those check stages already include
Prisma validate, typecheck, ESLint, `next build` and the gitleaks secret scan, so
`verify:full` runs no separate typecheck step and typechecks exactly once.

A scoped suite plus typecheck is **not** proof that a change works. The tests you happened
to run say nothing about the stages you did not run, and only the full suite runs them.

## Why the suite needs PostgreSQL

Most of the suite talks to a real database: migrations, bootstrap recovery, row-level
behaviour and concurrency cannot be reproduced against a stub. The harness creates the
database itself — it starts a disposable PostgreSQL 16 container, proves the container is
the one it created (labels, ownership proof, tmpfs data directory, loopback-only random
port), prepares the databases and roles it needs, runs every stage, removes the container
and verifies the cleanup. Do not create or point the run at your own database.

## When the suite is slow

The application suite needs roughly 22-33 minutes on a slow workstation, and every stage
has a time budget. If your machine is slower than the default budget, raise it with
`CI_STAGE_TIMEOUT_MS` (positive integer milliseconds, default `900000`):

```bash
CI_STAGE_TIMEOUT_MS=2400000 npm run verify
```

A stage killed by the budget is reported as `RESULT: <stage>: timeout after <n> ms`, which
is not a test failure; an ordinary result stays `RESULT: <stage>: exit <code>`. An invalid
value stops the run before anything starts instead of falling back to the default.

## Branches and commits

- Branch off `main`, and merge back with a merge commit — this repository does not squash.
- Commit messages follow Conventional Commits (`feat:`, `fix:`, `test:`, `docs:`, `chore:`,
  `ci:` …), one logical change per commit.
- Keep review slices at about 400 authored lines. Larger changes get split.

## Tests must not send real email

`SmtpAdapter` refuses delivery when `NODE_ENV=test`, because the test run inherits the
operator's real SMTP credentials. A suite that exercises delivery has to stub `NODE_ENV`
for the case it wants to observe and mock the transport; it must never leave through a real
provider.

## Lockfiles

`package-lock.json` is the only tracked lockfile. `pnpm-lock.yaml` must not be
reintroduced, and neither must a yarn lockfile: CI installs with `npm ci`.

## Done means green

Never claim a change is done without the full suite green. A failing or timed-out stage is
not done, even when the scoped tests pass.
