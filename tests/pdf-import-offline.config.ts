import { defineConfig } from 'vitest/config';
import path from 'node:path';

// Never inherit the default runner's database bootstrap or a usable DB target.
process.env.DATABASE_URL = 'postgresql://blocked:blocked@127.0.0.1:1/never_connect';

export default defineConfig({
  envDir: false,
  resolve: { alias: { '@': path.resolve(__dirname, '../src') } },
  test: {
    name: 'pdf-import-offline',
    include: [
      'tests/services/model-fallback-offline.test.ts',
      'tests/services/reconciliation-periods-offline.test.ts',
      'tests/services/bank-profile-service.test.ts',
      'tests/services/bank-profile-proposal-offline.test.ts',
      'tests/services/bank-profile-proposal-route-offline.test.ts',
      'tests/services/import-profile-preview-offline.test.ts',
      'tests/services/import-approved-profile-route-offline.test.ts',
      'tests/services/import-regex-error-route-offline.test.ts',
      'tests/services/import-validation-warning-offline.test.ts',
      'tests/services/assistant-memory-boundary-offline.test.ts',
      'tests/services/assistant-memory-confirmation-offline.test.ts',
      'tests/api/ai-assistant-date-filters.test.ts',
      'tests/services/bank-profile-preview-dialog.test.tsx',
      'tests/services/pdf-profile-recovery.test.ts',
      'tests/services/bank-profile-regex-offline.test.ts',
      'tests/services/pdf-ai-errors.test.ts',
      'tests/services/import-ai-response-contract.test.ts',
      'tests/services/ai-profile-quota-offline.test.ts',
      'tests/services/ai-quota-concurrency-offline.test.ts',
      'tests/file-validation.test.ts',
      'tests/csv-parser.test.ts',
      'tests/ofx-parser.test.ts',
    ],
    globalSetup: [],
    setupFiles: [],
    environment: 'node',
    globals: true,
    isolate: true,
    fileParallelism: false,
  },
});
