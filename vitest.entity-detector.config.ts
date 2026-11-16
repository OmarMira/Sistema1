import { defineConfig } from 'vitest/config';
import path from 'node:path';

// Dedicated offline runner for entity-detector sampling tests:
// never inherit database bootstrap or load .env.
process.env.DATABASE_URL = 'postgresql://blocked:blocked@127.0.0.1:1/never_connect';

export default defineConfig({
  envDir: false,
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  test: {
    name: 'entity-detector-offline',
    include: ['tests/services/entity-detector.test.ts'],
    globalSetup: [],
    setupFiles: [],
    environment: 'node',
    globals: true,
    isolate: true,
    fileParallelism: false,
  },
});
