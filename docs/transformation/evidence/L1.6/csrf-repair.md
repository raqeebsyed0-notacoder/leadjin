# L1.6 CSRF-surface repair — bearer writes on `PUT /api/user/preferences`

- Branch: `transform/L1.6-fix` (worktree `/home/euphoria/euphoria-v2/work/leadjin/lane-L1.6`)
- Fix commit: `327485a` — `fix(security): allow company_name on PUT /api/user/preferences`
- Failing CI run: `48446967749` (per handoff). The other reported failure, the error-middleware key-set assertion, is inherited from red `transform/main` and was fixed on `transform/envelope`; it is not this change.

## Failing run (pre-fix)

The lane reproduced the assertion locally before the change (same worktree, same test):

```
FAIL  tests/security-hardening.test.ts > 3. CSRF surface > no state-changing route authenticates by cookie: a cross-origin cookie-only write is refused
AssertionError: bearer-authenticated write: expected 400 to be 200 // Object.is equality

- Expected
+ Received

- 200
+ 400

 ❯ tests/security-hardening.test.ts:417:53
       415|       body: { company_name: 'Legit Update' },
       416|     });
       417|     expect(ok.status, 'bearer-authenticated write').toBe(200);
         |
       |

 Test Files  1 failed (1)
      Tests  1 failed | 6 passed (7)
```

Request shape: `PUT /api/user/preferences` with `Authorization: Bearer <token>`, `Origin: https://app.example`, the session cookie, and body `{"company_name":"Legit Update"}`. The two cookie-only requests (cross-origin and no-Origin) correctly returned 401, so the route and authentication were reachable; the bearer write alone got 400.

## Root cause

`PUT /api/user/preferences` (`app/server.ts`, handler around line 2097) validates every body key against `PREFERENCE_ALLOWLIST`, an allowlist added by `a6d8309` (`feat(security): preferences allowlist + signed click tokens (L1.6)`). `company_name` was not on the list, so the handler returned `400 { error: "unknown preference keys", code: "PREFERENCE_UNKNOWN_KEY", keys: ["company_name"] }` before any write.

This is the preferences validation, not the cookie/CSRF check:

- `requireAuth` is bearer-only, which is why the two cookie-only cases returned 401.
- The bearer request was authenticated and reached the allowlist check; the 400 came from there.

The allowlist landed after the CSRF test was written (`81a7a81`), so the test's positive control used a profile field the allowlist did not know.

## Fix

`app/server.ts` — add `company_name` to the allowlist with a comment. No authentication or CSRF change; the test is untouched and the assertion was not deleted, skipped, or weakened.

```diff
 const PREFERENCE_ALLOWLIST = new Set([
+  // company_name is a user-owned profile field that clients may also persist
+  // through this route; the same bearer token can already write it on
+  // PUT /api/user/profile, so allowing it grants no new authority.
+  'company_name',
   'language',
   'theme',
```

Why this is not a CSRF weakening: the 401s come from `requireAuth` rejecting cookie-only requests (no `Authorization` header), unchanged. The allowlist controls which keys an authenticated bearer caller may persist; `company_name` is a field the same caller can already write on `/api/user/profile`, so allowing it grants no new authority. Genuinely unknown keys still return 400.

## Verification (post-fix, quoted)

1. `cd app && npx vitest run tests/security-hardening.test.ts` (with `API_URL=http://localhost:3291` pointing at the lane's isolated test server) → exit code `0`; `Test Files 1 passed (1)`; `Tests 7 passed (7)`.
2. `npx tsc --noEmit -p tsconfig.server.json` → exit code `0`; `0` `error TS` lines; `app/server.ts` has `0` diagnostics (clean).
3. Regression on the allowlist: `LEADJIN_ADMIN_SECRET=leadjin-unsubscribe-fallback npx vitest run tests/l1-6-security.test.ts` → exit code `0`; `Tests 10 passed (10)`, including `rejects unknown preference keys with named 400` (`400 PREFERENCE_UNKNOWN_KEY`).

## Files

- `app/server.ts` — allowlist entry.
- `docs/transformation/evidence/L1.6/csrf-repair.md` — this document.

## Scope

- Confined to `/home/euphoria/euphoria-v2/work/leadjin/lane-L1.6`.
- No push, no live database, no server on `:3001`. The test harness started the lane's isolated server on `:3291` against the test fixture `app/data/test-gate1.db`; that fixture is gitignored and was not a deliverable.