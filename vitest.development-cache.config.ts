import { defineConfig } from 'vitest/config';
import path from 'node:path';
export default defineConfig({
  envDir: false,
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  test: { globalSetup: [], setupFiles: [], fileParallelism: false,
    include: ['tests/unit/development-chunk-cache.test.ts', 'tests/bootstrap-recovery/password-reset-proxy.test.ts'],
    testTimeout: 10000 },
});
