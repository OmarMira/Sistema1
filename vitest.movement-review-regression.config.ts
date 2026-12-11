import { defineConfig } from 'vitest/config';
import { resolve } from 'path';
export default defineConfig({
  envDir: false,
  test: {
    include: [
      'tests/unit/characterization-apply-all-legacy.test.ts',
      'tests/unit/characterization-apply-all-adapter.test.ts',
      'tests/unit/apply-all-engine-shadow.test.ts',
      'tests/api/transactions-review-integration.test.ts',
    ],
    setupFiles: [], environment: 'node', fileParallelism: false,
    env: { DATABASE_URL: 'postgresql://blocked:blocked@127.0.0.1:1/blocked' },
  },
  resolve: { alias: { '@': resolve(__dirname, 'src') } },
});
