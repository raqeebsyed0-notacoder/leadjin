/**
 * Test-only admin secret for the isolation harness.
 *
 * The harness runs the throwaway service on a private DB and port, so it does
 * not need the deployment secret. Defaulting here means a clean
 * `npx vitest run` (API_URL only) still exercises the admin-only route with a
 * positive control instead of failing on a missing environment variable. A real
 * exported secret still wins; the harness passes the same value to the server.
 * The default matches tests/reset-and-unsubscribe.test.ts's ADMIN_SECRET
 * fallback so a clean run has one shared value.
 */
export const ADMIN_SECRET =
  process.env.LEADJIN_ADMIN_SECRET || 'leadjin-unsubscribe-fallback';