import { defineConfig } from 'vitest/config';
import path from 'node:path';

// Dedicated offline runner: never inherit database bootstrap or load .env.
process.env.DATABASE_URL = 'postgresql://blocked:blocked@127.0.0.1:1/never_connect';

export default defineConfig({
  envDir: false,
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  test: {
    name: 'entity-memory-offline',
    include: [
      'tests/memory/treatment-lookup.test.ts',
      'tests/services/entity-enricher-structural.test.ts',
      'tests/services/entity-enricher.test.ts',
    ],
    globalSetup: [],
    setupFiles: [],
    environment: 'node',
    globals: true,
    isolate: true,
    fileParallelism: false,
  },
});
