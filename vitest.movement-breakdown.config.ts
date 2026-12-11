import { defineConfig } from 'vitest/config';
import { resolve } from 'path';
export default defineConfig({
  envDir: false,
  test: {
    include: ['tests/services/movement-breakdown.test.ts', 'tests/api/movement-breakdown-route.test.ts'], setupFiles: [], environment: 'node',
    env: { DATABASE_URL: 'postgresql://blocked:blocked@127.0.0.1:1/blocked' },
  },
  resolve: { alias: { '@': resolve(__dirname, 'src') } },
});
