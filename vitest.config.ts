import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
import { smallBuildHost } from './scripts/shared/build-memory.js';

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    // Keep the TypeScript route graph and database workers within the host memory budget.
    ...(smallBuildHost ? { maxWorkers: 1, fileParallelism: false } : {}),
    include: ['src/**/*.test.ts', 'scripts/build/**/*.test.ts'],
    clearMocks: true,
    restoreMocks: true,
  },
});
