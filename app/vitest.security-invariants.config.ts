import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vitest/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * L9.9: standalone config for the static security-invariant suite.
 * No globalSetup (the default config boots a server on :3001 and needs a
 * DB); this suite is reflection over source only.
 * Run: npx vitest run --config vitest.security-invariants.config.ts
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
    include: ['tests/security-invariants.test.ts'],
  },
});
