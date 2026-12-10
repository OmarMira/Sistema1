import { defineConfig } from 'vitest/config';
import path from 'node:path';
export default defineConfig({
  envDir: false,
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  test: { globalSetup: [], setupFiles: [], fileParallelism: false,
    include: ['tests/components/knowledge-return-home.test.tsx', 'tests/components/knowledge-return-navigation.test.tsx', 'tests/components/settings-knowledge-engine.test.tsx'],
    testTimeout: 10000 },
});
