import { defineConfig } from 'vitest/config';
import path from 'node:path';
export default defineConfig({
  envDir: false,
  resolve: { alias: { '@': path.resolve(__dirname, 'src'), 'server-only': path.resolve(__dirname, 'node_modules/next/dist/compiled/server-only/empty') } },
  test: { globalSetup: [], setupFiles: [], fileParallelism: false, include: ['tests/services/ai-provider-consumers.test.ts', 'tests/api/ai-config-masked-key.test.ts', 'tests/api/ai-provider-verification.test.ts', 'tests/api/openrouter-connection.test.ts', 'tests/unit/ai-provider-request.test.ts', 'tests/unit/ai-config-protection.test.ts', 'tests/ai-config.test.ts'], testTimeout: 10000 },
});
