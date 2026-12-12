import { defineConfig } from 'vitest/config';

/**
 * Temporary config for the L4.5 calendar-booking proofs. No globalSetup: each
 * test boots its own in-process server on an ephemeral port against a temp DB
 * copy of the fixture, so the live runtime and its database are never touched.
 */
export default defineConfig({
  test: {
    globals: true,
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
    include: [
      'tests/calendar-booking-ownership.test.ts',
      'tests/calendar-booking-rate-limit.test.ts',
    ],
  },
});