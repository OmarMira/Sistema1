# Knowledge Engine return navigation in development

Conflicts and Structural Patterns link back to Settings → Knowledge Engine with
`/#settings/knowledge-engine`. The SPA restores that tab after session hydration.
The requested destination is captured before loading so React Strict Mode's two
hydration completions cannot send the second completion back to the dashboard.

## Avoid mixed server and browser versions

Development chunk URLs can be reused. Sending them with a year-long immutable
cache policy allows old JavaScript to disagree with fresh server HTML, including
an old return link to `/`. A hydration mismatch is not proof that the new href is
installed in the DOM.

The proxy now sends:
- Development `/_next/static`: `Cache-Control: no-store, max-age=0`.
- The two exact Knowledge Engine page paths, development only:
  `Clear-Site-Data: "cache"`, to retire assets cached under the old policy.

The clear directive does not name cookies or storage. It does not clear the
selected company, sign users out, or modify database records. The change takes
effect when one of the pages is requested; it cannot change an already-open old
document without navigation. Production and test header policies stay unchanged.

## Verification

```sh
node node_modules/vitest/vitest.mjs run --config vitest.development-cache.config.ts
node node_modules/vitest/vitest.mjs run --config vitest.knowledge-return.config.ts
node node_modules/typescript/bin/tsc --noEmit --incremental false
```

Tests isolate environment variables, sessions and data; they do not load dotenv
or run global database setup. Browser checks used a separate context with
synthetic API responses, not a real account. They exercised each page's return
link and checked both the Settings heading and Knowledge Engine content.
