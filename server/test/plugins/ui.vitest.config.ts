import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['test/plugins/workbench.e2e.ts'], testTimeout: 60000, fileParallelism: false },
});
