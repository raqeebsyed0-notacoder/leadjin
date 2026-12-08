import { defineConfig } from 'vitest/config';

/**
 * Dedicated config for the Jin grounding test.
 *
 * The default vitest.config.ts targets the live service on port 3001 and must
 * not be used for these tests. Run from app/:
 *   npx vitest run --config vitest.jin-grounding.config.ts
 */
export default defineConfig({
  test: {
    globals: true,
    fileParallelism: false,
    sequence: { shuffle: false },
    globalSetup: ['./tests/jin-grounding.setup.ts'],
    include: ['tests/jin-grounding.test.ts'],
  },
});