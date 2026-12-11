import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Exercise the browser flow with synthetic files and mocked HTTP only.
export default defineConfig({
  envDir: false,
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  test: {
    cache: false,
    setupFiles: [],
    globalSetup: [],
    include: ['tests/components/ImportPage.test.tsx', 'tests/components/import-bank-setup*.test.tsx'],
  },
});
