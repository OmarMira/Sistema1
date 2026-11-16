import { defineConfig } from 'vitest/config';
import { resolve } from 'path';
export default defineConfig({
  envDir: false,
  test: {
    include: ['tests/components/MovementBreakdownForm.test.tsx', 'tests/components/UncategorizedReviewDialog.test.tsx', 'tests/components/ReclassifyDialog.test.tsx'],
    setupFiles: [], environment: 'jsdom', fileParallelism: false,
  },
  resolve: { alias: { '@': resolve(__dirname, 'src') } },
});
