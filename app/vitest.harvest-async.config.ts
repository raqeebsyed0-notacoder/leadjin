import { defineConfig } from 'vitest/config';

/**
 * Temporary config for the async-harvest contract test. Deleted after the run.
 * No globalSetup: the test boots its own server on 3791 against a temp DB so
 * the live runtime and its database are never touched.
 */
export default defineConfig({
  test: {
    globals: true,
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
    include: ['tests/harvest-async.test.ts'],
  },
});