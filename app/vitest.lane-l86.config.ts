import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vitest/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * L8.6 — isolated component suite. No globalSetup, no server, no :3001.
 *   npx vitest run --config vitest.lane-l86.config.ts
 */
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname),
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    include: ['tests/lead-compliance-panel.test.tsx'],
  },
});