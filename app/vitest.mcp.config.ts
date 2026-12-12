import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Hermetic config for the L3.2 MCP tests: no global setup, no live or shared
 * database, no listening service. Each test builds its own SQLite file from
 * the repo fixture, copies nothing from the runtime DB, and drives the real
 * router through supertest's in-process listener (ephemeral, closed per call).
 */
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname),
    },
  },
  test: {
    globals: true,
    include: ['tests/mcp/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});