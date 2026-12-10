import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/safe-fetch-canary.test.ts', 'tests/model-connection-test.test.ts'],
  },
});
