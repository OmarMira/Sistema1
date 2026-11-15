import { defineConfig } from 'vitest/config';
import path from 'node:path';

// Synthetic persistence/provider mocks only; no environment files or database setup.
export default defineConfig({
  envDir: false,
  resolve: { alias: {
    '@': path.resolve(__dirname, './src'),
    'server-only': path.resolve(__dirname, './node_modules/next/dist/compiled/server-only/empty'),
  } },
  test: {
    setupFiles: [], globalSetup: [], fileParallelism: false,
    env: { DATABASE_URL: 'postgresql://blocked:blocked@127.0.0.1:1/blocked' },
    include: ['tests/components/EntityOnboardingModal.test.tsx', 'tests/services/entity-classifier.test.ts', 'tests/api/conversational-direction-offline.test.ts'],
    testTimeout: 15000,
  },
});
