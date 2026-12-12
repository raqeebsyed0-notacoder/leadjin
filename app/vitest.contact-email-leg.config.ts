import { defineConfig } from 'vitest/config';

/**
 * L9.12 — dedicated config for the contact-email-leg suite.
 *
 * No globalSetup: the suite binds its own loopback stub server (port 3781)
 * and never uses the shared harness service. It also needs a 30s test
 * timeout (the harvest leg performs real loopback fetches with retries);
 * the default config sets no testTimeout, so the 5s vitest default kills
 * its provenance test. Same pattern as vitest.harvest-async.config.ts.
 * Run with: npm run test:contact-email-leg (also part of test:separate).
 */
export default defineConfig({
  test: {
    globals: true,
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
    include: ['tests/contact-email-leg.test.ts'],
  },
});
