# L1.3 — Remove email-based founder elevation and limiter skip

**Lane:** L1.3 (`transform/L1.3`, branched from `transform/main` at `99ade06`)
**Plan:** LeadJin plan v4, L1.3 row — "Remove email-based founder elevation and limiter skip (LJ-039)"
**Scope:** `app/server.ts` (auth/register routes, auth limiter, and every `isFounder(email)` consult), one new test, one CLI script. `/api/hunt` (L1.8), health routes (L14.1), and the admin-gated telegram/precrawl routes (L1.2) are untouched.

## What changed

Before, `FOUNDER_EMAIL` in the environment silently granted rights:

- `POST /api/auth/register` with that email inserted the user as `is_founder=1, is_admin=1, plan='founder'` with unlimited searches.
- The auth rate limiter **skipped** any request whose body email matched — unlimited login/register/forgot/reset attempts from that address.
- `getSubscriptionStatus` and the credit/quota bypasses in enrich, CSV upload, API-key, email-queue, and Google-OAuth paths treated the email match (not just the DB flag) as founder.

After:

- The `isFounder(email)` helper is deleted. Founder/admin rights come only from the `is_founder` / `is_admin` columns. Every former email check now reads the DB flag (`user.is_founder`, `fresh.is_founder`, `!!freshUser?.is_founder`, etc.); `getSubscriptionStatus` checks `user.is_founder` only; the seed endpoint's production gate does a fresh DB lookup of `is_founder`.
- Register always creates a plain trial user (`plan='trial'`, 14-day trial, 50 trial enrichment credits), whatever the email. Google-OAuth signup likewise no longer withholds credits based on the email string.
- The auth limiter has **no `skip` predicate** — every request counts, including the configured founder address. The now-unused `RateLimitSkipError` was removed; register/login validate a non-string email to `400` instead of throwing on `.toLowerCase()`.
- `FOUNDER_EMAIL` is still read for one purpose only: redacting that address from log lines (`FOUNDER_EMAIL_FOR_LOG_REDACTION`). It grants nothing.

## Explicit promotion path (replaces auto-elevation)

Elevation is now an operator action against an existing account, via the new CLI:

```
DATABASE_PATH=/path/to/leadjin.db node scripts/promote-user.mjs user@example.com
```

Default promotes founder+admin (`is_founder=1, is_admin=1, subscription_plan='founder', plan='founder', monthly_searches_limit=-1, ramadan_override=1`). Variants: `--founder-only`, `--admin-only`, `--revoke`. The tool refuses unknown emails (no account creation) and prints the user row before/after for audit. Equivalent direct DB step: `UPDATE users SET is_founder=1, is_admin=1, subscription_plan='founder', plan='founder', monthly_searches_limit=-1, ramadan_override=1 WHERE email = '<email>';`

## Test

**File:** `app/tests/l1-3-founder-email.test.ts` (added to the default and isolated `vitest.config.ts` include lists).

The real app is imported in-process against a temp DB with `FOUNDER_EMAIL` set, driven with supertest (no listening server, no shared runtime DB). `NODE_ENV=production` is used in-process so the auth limiter's production ceiling (100/15 min) applies — the test-env ceiling of 10000 could never be exhausted and would hide the old skip. It asserts:

1. Registering with `FOUNDER_EMAIL` → `200`, `is_founder`/`is_admin` falsy, `founder: false`, `subscription_status`/`plan`/`subscription_plan` = `trial`; DB row matches (`is_founder=0, is_admin=0`, trial end set).
2. Logging in as that user stays a plain trial user.
3. Repeated `/api/auth/forgot` requests carrying the founder email eventually receive `429` (the limiter now applies; the old skip never limited).
4. `scripts/promote-user.mjs <email>` flips that same user to `is_founder=1, is_admin=1` and prints before/after rows.

Run: `cd app && npx vitest run tests/l1-3-founder-email.test.ts`

Result (green):

```
 Test Files  1 passed (1)
      Tests  4 passed (4)
```

Typecheck:

```
cd app && npx tsc --noEmit -p tsconfig.server.json
exit code: 0
```

Re-verified after commit on `transform/L1.3`: `npx vitest run tests/l1-3-founder-email.test.ts` → `Test Files 1 passed (1), Tests 4 passed (4)`; `npx tsc --noEmit -p tsconfig.server.json` → exit code 0.

## Files changed

- `app/server.ts` — deleted email-based `isFounder`; register always plain trial; auth limiter skip removed; all founder bypasses now DB-flag only; seed production gate reads DB flag; `FOUNDER_EMAIL` retained only for log redaction.
- `app/scripts/promote-user.mjs` — new explicit promotion CLI (documented above).
- `app/tests/l1-3-founder-email.test.ts` — new regression test.
- `app/vitest.config.ts` — include the new test in default and isolated suites.

## Checklist

- [x] Worktree `../lane-L1.3` on `transform/L1.3` from `transform/main`; `git rev-parse --abbrev-ref HEAD` → `transform/L1.3`
- [x] Registering with the configured founder email yields a plain user, no admin/founder flag
- [x] Auth limiter applies to the founder email (429 observed); no skip predicate remains
- [x] Explicit promotion path documented (`scripts/promote-user.mjs`, exercised by the test)
- [x] `npx tsc --noEmit -p tsconfig.server.json` exit 0
- [x] Evidence file committed on `transform/L1.3`
