import { defineConfig } from 'vitest/config';
import path from 'node:path';
process.env.DATABASE_URL = 'postgresql://blocked:blocked@127.0.0.1:1/never_connect';
export default defineConfig({
  envDir: false,
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  test: { include: ['tests/components/EntityMovementGroups.test.tsx', 'tests/services/entity-movement-groups-extra.test.ts', 'tests/services/entity-movement-groups.test.ts', 'tests/services/confirmed-identity-grouping.test.ts', 'tests/services/confirmed-identity-grouping-collision.test.ts', 'tests/api/smart-classify-pending.test.ts'],
    globalSetup: [], setupFiles: [], environment: 'node', isolate: true, fileParallelism: false },
});
