import { defineConfig } from 'vitest/config';

/**
 * L2.7 — outreach mail / webhook / bounce proofs.
 * No globalSetup: bounce-handling is pure unit (in-memory DB),
 * outreach-mail is pure unit, outreach-webhook drives the app in-process
 * against a throwaway copy of the harness fixture. Run: npm run test:l2-7
 * (bounce-handling also runs in the default suite; the other two are
 * legacy suites that do not pass against the current schema yet, kept
 * enumerated here so the wiring check accounts for them.)
 */
export default defineConfig({
  test: {
    globals: true,
    fileParallelism: false,
    include: [
      'tests/bounce-handling.test.ts',
      'tests/outreach-mail.test.ts',
      'tests/outreach-webhook.test.ts',
    ],
  },
});
