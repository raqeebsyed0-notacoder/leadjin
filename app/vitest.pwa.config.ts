import { defineConfig } from 'vitest/config';

/**
 * PWA shell unit tests (manifest + service worker).
 *
 * Deliberately has no globalSetup and does not include the API suite: these
 * tests never start a server and never touch the runtime on :3001.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/pwa/**/*.test.ts'],
    globals: false,
  },
});