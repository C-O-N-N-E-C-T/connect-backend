import { defineConfig } from 'vitest/config';

// Run from the repo root (npm run test:o6); `include` is resolved against the root.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tools/o6-analysis/tests/**/*.test.ts'],
    globals: false,
  },
});
