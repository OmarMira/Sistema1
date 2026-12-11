import { defineConfig } from 'vitest/config';
import path from 'node:path';

// Never inherit the default runner's database bootstrap or a usable DB target.
process.env.DATABASE_URL = 'postgresql://blocked:blocked@127.0.0.1:1/never_connect';

export default defineConfig({
  envDir: false,
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  test: {
    name: 'concept-clarification-offline',
    include: ['tests/services/concept-clarification.test.ts'],
    globalSetup: [],
    setupFiles: [],
    environment: 'node',
    globals: true,
    isolate: true,
    fileParallelism: false,
  },
});
