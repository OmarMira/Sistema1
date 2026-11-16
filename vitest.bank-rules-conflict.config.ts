import { defineConfig } from 'vitest/config';
import path from 'node:path';
export default defineConfig({
  envDir: false,
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  test: {
    include: ['tests/components/BankRulesPage.test.tsx'],
    environment: 'jsdom',
    setupFiles: [],
    fileParallelism: false,
  },
});
