import { defineConfig } from 'vitest/config';
import path from 'node:path';

// Offline only: no environment files or database bootstrap.
process.env.DATABASE_URL = 'postgresql://blocked:blocked@127.0.0.1:1/never_connect';
export default defineConfig({
  envDir: false,
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  test: {
    include: [
      'tests/services/import-direction-offline.test.ts',
      'tests/memory/import-pipeline-integration.test.ts',
    ],
    setupFiles: [],
    globalSetup: [],
    environment: 'node',
    isolate: true,
    fileParallelism: false,
  },
});
