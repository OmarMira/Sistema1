import { defineConfig } from 'vitest/config';
import path from 'node:path';

process.env.DATABASE_URL = 'postgresql://blocked:blocked@127.0.0.1:1/never_connect';
export default defineConfig({
  envDir: false,
  resolve: { alias: {
    '@': path.resolve(__dirname, 'src'),
    'server-only': path.resolve(__dirname, 'node_modules/next/dist/compiled/server-only/empty'),
  } },
  test: {
    globals: true,
    include: [
      'tests/services/bank-account-rule-scope.test.ts',
      'tests/api/bank-account-rule-create.test.ts',
      'tests/api/bank-account-rule-loaders.test.ts',
      'tests/services/rule-matching-engine.test.ts',
      'tests/unit/rule-precedence-import-resolver.test.ts',
      'tests/unit/rule-precedence-apply-all-resolver.test.ts',
      'tests/services/rule-engine-adapter/conditions-normalizer.test.ts',
    ],
    globalSetup: [],
    setupFiles: ['tests/offline/bank-rule-db-guard.ts'],
    fileParallelism: false,
    isolate: true,
  },
});
