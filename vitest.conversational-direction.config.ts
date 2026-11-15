import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  envDir: false,
  resolve: { alias: {
    '@': path.resolve(__dirname, './src'),
    'server-only': path.resolve(__dirname, './node_modules/next/dist/compiled/server-only/empty'),
  } },
  test: {
    setupFiles: [], globalSetup: [], fileParallelism: false,
    env: { DATABASE_URL: 'postgresql://blocked:blocked@127.0.0.1:1/blocked' },
    include: ['tests/services/conversational-service.test.ts', 'tests/services/conversational-structural.test.ts', 'tests/api/conversational-direction-offline.test.ts'],
  },
});
