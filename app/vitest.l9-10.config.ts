import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vitest/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * L9.10 — standalone config for the L9.10 proof harness.
 * No globalSetup (that would boot the :3001 service); the harness boots the
 * real app in-process against a throwaway temp-file DB and mocks only the
 * generative client, so no provider or live database is touched.
 */
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname),
    },
  },
  test: {
    globals: true,
    fileParallelism: false,
    include: ['tests/l9-10-security-fixes.test.ts'],
  },
});