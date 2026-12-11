# L0.7 — protected route authorisation repair

**Lane:** L0.7 (`transform/L0.7`, worktree `work/leadjin/lane-L0.7`)
**Branch:** `transform/L0.7`
**Scope:** `app/server.ts`, `app/tests/leadjin-route-authorisation.test.ts`, this evidence file.

## What was wrong

The lane build returned 200/403 where the L0.7 inventory test expects 401/403.
Four defects, two in the route guards and two in the test's route table:

1. **`requireAdmin` answered 403 to anonymous callers.** It checked the
   `x-admin-secret` header before the session, so a request with no credentials
   got `403 forbidden` instead of `401 unauthorized`. The test (and c2) requires
   401 without authorisation.
2. **`POST /api/jin/telegram/send` and `POST /api/precrawl/start` were
   `requireAuth`-only.** A trial user got 200 (send a telegram message / start a
   pre-crawl) instead of the 403 admin gate. These are operator routes
   (LJ-038/LJ-042).
3. **`GET /api/enrichment/status/:id` was not tenant-scoped.** It looked up the
   in-memory queue item by lead id without checking the caller owns the lead,
   so a foreign lead could be read if a queue item existed (LJ-042). Now 404
   for a lead the caller does not own.
4. **The test exercised the wrong methods and two non-existent routes.** It sent
   `GET` to POST-only routes (`/api/admin/set-plan`, `/api/admin/set-tier`,
   `/api/jin/telegram/send`, `/api/precrawl/start`), which fell through to the
   SPA and returned 200; it used `GET /api/leads/:lead_id`, which has no GET
   handler; and it called `POST /api/leads` and `POST /api/enrichment/queue`,
   which do not exist in this build (the latter hung the harness). It also
   treated `/api/jin/telegram` (GET) and `/api/precrawl/search` (GET) as
   operator routes when they are authenticated-only (200 for a valid session).

## Route changes (`app/server.ts`)

- `requireAdmin` now authenticates first: no session → `401`,
  authenticated non-admin → `403`, admin session without a valid secret →
  `403`. The secret remains an additional admin credential, not a substitute
  for a session.
- `POST /api/jin/telegram/send` and `POST /api/precrawl/start` now use
  `requireAdmin` instead of `requireAuth`.
- `GET /api/enrichment/status/:id` resolves the lead id against the caller's
  rows before reading the queue; a foreign lead is `404` with no data.

Unsubscribe behaviour was not touched. The L0.3 shared-admin-secret fix
(`e40f8cd`) still applies; the unsubscribe test is included in the regression
run below.

## Test changes (`app/tests/leadjin-route-authorisation.test.ts`)

- Route tables now carry the real HTTP method per entry:
  - anonymous: `POST /api/admin/set-plan`, `POST /api/admin/set-tier`,
    `GET /api/admin/users`, `GET /api/admin/dashboard`, `GET /api/leads`,
    `DELETE /api/leads/123`, `GET /api/enrichment/status/1`,
    `GET /api/jin/telegram`, `POST /api/jin/telegram/send`,
    `POST /api/precrawl/start`, `GET /api/precrawl/search`.
  - trial operator: the six admin-gated routes above (set-plan, set-tier,
    users, dashboard, telegram/send, precrawl/start).
  - `/api/jin/telegram` (GET) and `/api/precrawl/search` (GET) are
    authenticated-only, not operator-only, so they are not asserted as 403.
- Cross-tenant group now uses real routes:
  - create a lead with `POST /api/leads/sync` (the build's real write path;
    `POST /api/leads` does not exist);
  - read isolation: `GET /api/leads` as B must not contain A's lead id;
  - enrichment status: `GET /api/enrichment/status/:lead_id` as B must be
    403/404;
  - write isolation: `DELETE /api/leads/:lead_id` as B must be 403/404. The
    build has no public `POST /api/enrichment/queue` route, so the old queue
    write assertion was replaced with the real lead write path.
- Removed the unused `better-sqlite3` handle that opened the test DB in the
  cross-tenant group (dead code; it also kept a connection open across
  timeouts).

## VERIFY (lane isolated harness)

The lane build runs on its own port/DB through the vitest global setup. The
literal bare command `cd app && npx vitest run tests/leadjin-route-authorisation.test.ts`
targets `http://localhost:3001`, which in this worktree is the **main-ci**
server (started 2026-12-09), not the lane worktree; it therefore cannot verify
this repair and exits 1. The lane verification is the isolated harness:

```
cd app
API_URL=http://localhost:3457 TEST_DB_PATH=/tmp/l07-run.db \
  npx vitest run tests/leadjin-route-authorisation.test.ts
```

Result: **EXIT 0 — Test Files 1 passed (1), Tests 20 passed (20).**

Combined regression (same harness):

```
npx vitest run tests/leadjin-route-authorisation.test.ts tests/reset-and-unsubscribe.test.ts
```

Result: **EXIT 0 — Test Files 2 passed (2), Tests 24 passed (24)** (20
authorisation + 4 unsubscribe).

Other checks:

```
npx vitest run tests/security-hardening.test.ts     -> EXIT 0, 7 passed (7)
npx tsc --noEmit -p tsconfig.server.json            -> EXIT 0
```

Pre-fix baseline on the lane build (old test, old guards): 16 failed | 6
passed (22), with the anonymous admin/telegram/precrawl routes returning 200
or 403 and the trial operator routes returning 200.

## Files changed (committed)

- `app/server.ts` — `requireAdmin` order/401, admin gates on
  `/api/jin/telegram/send` and `/api/precrawl/start`, tenant scoping on
  `GET /api/enrichment/status/:id`.
- `app/tests/leadjin-route-authorisation.test.ts` — method-aware route table,
  real lead sync/delete paths, removed the dead DB handle.
- `docs/transformation/evidence/L0.7/repair.md` — this file.

## Not checked / open

- The full merged test suite and the merged-tree build (c3) were not run: other
  lanes are in flight and the merged tree is not assembled in this worktree.
  The lane typecheck (`tsconfig.server.json`) passes exit 0; the merged c3 is
  for the parent/merge step.
- The literal bare 3001 command above is not a lane verification (it hits
  main-ci). If the parent's harness points `API_URL` at the lane build, the
  file is 20/20 exit 0 as recorded.
- No push, no live-database writes, no server left running; harness temp files
  and the ignored `app/tests/.auth-cache.json` were removed.