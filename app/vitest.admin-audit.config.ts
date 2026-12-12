import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/mcp/admin-audit.test.ts'],
    testTimeout: 60000,
    hookTimeout: 60000,
  },
});