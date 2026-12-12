import { defineConfig } from 'vitest/config';

/**
 * L9.11 billing-invariant suite.
 *
 * Deliberately does NOT use the default vitest.config.ts globalSetup, which
 * boots the live runtime on :3001. This suite starts its own throwaway
 * server (temp SQLite file, port 3911, stubbed provider) inside the test.
 */
export default defineConfig({
  test: {
    globals: true,
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 180_000,
    include: ['tests/billing-invariants.test.ts'],
  },
});