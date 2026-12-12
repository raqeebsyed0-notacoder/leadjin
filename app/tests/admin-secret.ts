/**
 * Test-only admin secret for the isolation harness.
 *
 * The harness runs the throwaway service on a private DB and port, so it does
 * not need the deployment secret. Defaulting here means a clean
 * `npx vitest run` (API_URL only) still exercises the admin-only route with a
 * positive control instead of failing on a missing environment variable. A real
 * exported secret still wins; the harness passes the same value to the server.
 *
 * Single source of truth: the test server (test-utils.ts) and the unsubscribe
 * test both sign and verify with this constant, so a valid link can never be
 * rejected for being signed with a stale fallback.
 */
export const ADMIN_SECRET =
  process.env.LEADJIN_ADMIN_SECRET || 'leadjin-test-admin-secret';

// Tests that import integrationCredentials directly (no server harness) need the
// same key the harness passes to the throwaway service. A real exported secret
// still wins; this only fills the fallback so a clean offline run works.
if (!process.env.LEADJIN_ADMIN_SECRET) process.env.LEADJIN_ADMIN_SECRET = ADMIN_SECRET;