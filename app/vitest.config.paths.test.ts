import { defineConfig } from 'vitest/config';

/**
 * Server-free runner for the pure path-resolution tests.
 *
 * app/tests/appPaths.test.ts imports no service and touches no database, so it
 * must not pull in tests/global-setup.ts — that harness starts a throwaway
 * service (and, when run without API_URL, would register a user against the
 * live service on :3001). Run with: npm run test:paths
 */
export default defineConfig({
  test: {
    globals: true,
    include: ['tests/appPaths.test.ts'],
  },
});