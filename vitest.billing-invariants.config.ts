// Lane-root shim for the L9.11 billing-invariant suite (L9.13).
// The real config lives in app/vitest.billing-invariants.config.ts; this shim
// lets the gate command `npx vitest run --config vitest.billing-invariants.config.ts`
// work identically from the lane root and from app/. It mirrors the app config
// exactly and points vitest's root at app/ so includes resolve the same way.
export default {
  root: new URL('./app', import.meta.url).pathname,
  test: {
    globals: true,
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 180_000,
    include: ['tests/billing-invariants.test.ts'],
  },
};
