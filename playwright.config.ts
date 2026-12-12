import { defineConfig } from '@playwright/test';

/**
 * End-to-end harness for the real UI.
 *
 * It never builds and never reuses the operator's dev server: the app runs in
 * its own `next dev` on port 3100 against the disposable DATABASE_URL the
 * caller exported (see `scripts/e2e-seed.mjs`, which refuses anything that is
 * not a local test/e2e database).
 */
const PORT = 3100;
const BASE_URL = `http://localhost:${PORT}`;
// Own build directory: the operator's dev server keeps `.next/dev/lock`, and a
// second dev server sharing the same distDir can never become ready.
const DIST_DIR = '.next-e2e';

function disposableDatabaseUrl(): string {
  const url = (process.env.DATABASE_URL || '').trim();
  if (!url) {
    throw new Error(
      'DATABASE_URL is not set. Start a disposable PostgreSQL, export its URL and seed it with `node scripts/e2e-seed.mjs` before running the e2e suite.',
    );
  }
  return url;
}

export default defineConfig({
  testDir: 'tests/e2e',
  // Dev-mode compilation happens inside the first navigation.
  timeout: 120_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
  },
  webServer: {
    command: `npx next dev -p ${PORT}`,
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 180_000,
    stdout: 'pipe',
    stderr: 'pipe',
    // The dev server must not report itself as an agent to Next.js' upgrade
    // nudge: that nudge exits the process once per fresh build directory.
    env: { DATABASE_URL: disposableDatabaseUrl(), NEXT_DIST_DIR: DIST_DIR, AI_AGENT: '' },
  },
});
