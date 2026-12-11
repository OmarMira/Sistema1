## What changed and why

<!-- One short paragraph: the reason, not a file list. -->

## Verification evidence

Quote the exact `RESULT:` lines from the run you are submitting:

```
RESULT: <stage>: exit <code>
```

- [ ] `npm run verify` green (`npm run verify:full` for a pull request)

## High-risk surface

Does this change touch data or migrations, authentication/authorization, a contract another
consumer depends on, concurrency, or delivery (email/backup/export)?

- [ ] No — say why not
- [ ] Yes — name the surface and what protects it

## Tests

- [ ] Added tests for the new behaviour
- [ ] Updated tests affected by the change
- [ ] No tests — say why

## Left undone

Anything knowingly out of scope, deferred, or still broken.
