import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/pdpl-basis-purpose.test.ts'],
    environment: 'node',
  },
});
