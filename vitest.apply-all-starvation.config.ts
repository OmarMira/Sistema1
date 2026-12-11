import { defineConfig } from 'vitest/config';
import { resolve } from 'path';
export default defineConfig({
  envDir: false,
  test: {
    include: ['tests/unit/apply-all-starvation.test.ts', 'tests/unit/characterization-apply-all-legacy.test.ts'],
    setupFiles: [], environment: 'node',
    env: { DATABASE_URL: 'postgresql://blocked:blocked@127.0.0.1:1/blocked' },
  },
  resolve: { alias: { '@': resolve(__dirname, 'src') } },
});
