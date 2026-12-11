import { defineConfig } from 'vitest/config';
import path from 'node:path';
export default defineConfig({
  envDir: false,
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  test: {
    include: ['tests/memory/entity-resolution.test.ts'],
    environment: 'node',
    setupFiles: [],
    fileParallelism: false,
  },
});
