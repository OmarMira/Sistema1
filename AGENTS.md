<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

## Working rules

These rules are for anyone — human or agent — changing this repository. The commands themselves, what each stage covers, and how to raise the stage time budget are documented in `CONTRIBUTING.md`; this section states the rules and what skipping them has cost here.

### Keep changes small and reviewable

Aim for review slices of roughly 400 authored changed lines. When the work is bigger than that, split it into slices that each stand on their own instead of sending one giant pull request. Work happens on a feature branch, lands with a Conventional Commit message (`fix(db):`, `test(mail):`, `chore:` …) and a merge commit — this repository never squashes — and tests and docs ship in the same commit as the behaviour they describe, so a reader of that commit can judge the change without hunting for a second one. The recent history shows the size this implies: `fix(db): make the slow-query diagnostic sink itself non-throwing` is 73 lines and `fix(db): a logging failure can no longer break a query` is 87, each on its own branch and merged separately.

### Never commit inherited work without the full gate

Files you did not author, uncommitted changes you found on arrival, and anything you cannot explain line by line must pass `npm run verify:full` before it enters a commit. Inherited work is precisely the code nobody in the review has read yet, so it gets the strongest gate rather than the benefit of the doubt. The history is blunt about this: 206 inherited uncommitted files were committed in eight reviewed slices, and a lockfile that broke `npm ci` still had to be corrected afterwards (`fix(lock): remove pnpm-lock.yaml again to keep npm ci working`) because it went in unchecked.

### Never call work done without the full suite green

A scoped suite plus a passing typecheck is not proof that a change works. The only evidence that counts is the `RESULT:` lines from `npm run verify` — one per stage — together with the command's exit code. This is not hypothetical here: a run reported 8254 passing tests and zero failures while the process still exited 1 because of 19 uncaught errors, and a change was briefly called finished on that run before anyone examined the exit code.

