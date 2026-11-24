import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  envDir: false,
  resolve: { alias: { '@': resolve(__dirname, 'src') } },
  test: {
    environment: 'jsdom',
    globalSetup: [],
    setupFiles: [],
    cache: false,
    include: ['tests/components/bank-movement-understanding.test.tsx'],
  },
});
