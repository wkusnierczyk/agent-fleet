import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'node', include: ['test/*.test.ts'], testTimeout: 10_000 } },
      {
        oxc: { jsx: { runtime: 'automatic' } },
        test: { name: 'web', include: ['test/web/*.test.tsx'], environment: 'jsdom' },
      },
    ],
  },
});
