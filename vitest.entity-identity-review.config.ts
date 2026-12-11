import { defineConfig } from 'vitest/config';
import path from 'node:path';
process.env.DATABASE_URL = 'postgresql://blocked:blocked@127.0.0.1:1/never_connect';
export default defineConfig({
  envDir: false,
  resolve: { alias: { '@': path.resolve(__dirname, 'src'), 'server-only': path.resolve(__dirname, 'node_modules/next/dist/compiled/server-only/empty') } },
  test: { include: ['tests/memory/entity-identity-confirmation.test.ts', 'tests/api/confirm-entity-identity.test.ts', 'tests/components/EntityIdentityReview.test.tsx'],
    globalSetup: [], setupFiles: [], isolate: true, fileParallelism: false, environment: 'node' },
});
