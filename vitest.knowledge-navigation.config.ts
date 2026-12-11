import { defineConfig } from 'vitest/config';
import path from 'node:path';
export default defineConfig({
  envDir: false,
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  test: { globalSetup: [], setupFiles: [], fileParallelism: false, include: ['tests/components/settings-knowledge-engine.test.tsx'], testTimeout: 10000 },
});
