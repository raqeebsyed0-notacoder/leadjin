import { defineConfig } from 'vitest/config';

/**
 * L1.12 — runs the privacy tenant-scope proofs and the G8 unit tests without
 * the product's global harness (no child server, no live DB). The proofs use
 * in-process supertest against a temp copy of the fixture database.
 */
export default defineConfig({
  test: {
    globals: true,
    fileParallelism: false,
    include: [
      'tests/privacy-tenant-scope.test.ts',
      'tests/privacy-requests.test.ts',
    ],
  },
});