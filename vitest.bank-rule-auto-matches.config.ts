import { defineConfig } from 'vitest/config';
import path from 'node:path';

// Offline suite for the rule list's "auto matches" count (S2): every database
// read is mocked inside the test file, so no database is opened and the
// application globalSetup (migrate deploy) is deliberately absent.
export default defineConfig({
  envDir: false,
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  test: {
    include: [
      'tests/services/bank-rule-auto-matches.test.ts',
      'tests/api/bank-rules-pagination.test.ts',
    ],
    setupFiles: [],
    fileParallelism: false,
  },
});
