# L1.2 — Admin-gate Telegram send and pre-crawl, cap batch, scope enrichment status

**Lane:** L1.2 (`transform/L1.2`, branched from `transform/main` at `99ade06`)
**Plan:** LeadJin plan v4, L1.2 row — "Admin-gate Telegram send, precrawl; cap batch; scope enrichment status (LJ-038, LJ-042)"
**Issues:** LJ-038 (Telegram send open to all users), LJ-042 (precrawl open/uncapped, enrichment status unscoped)
**Scope:** `app/server.ts` at the gated route handlers, one new test. `/api/hunt` (L1.8) and the health routes (L14.1) are untouched. `jinTelegram.ts` needed no change: the unguarded entry was the `/api/jin/telegram/send` route in `server.ts`, not the send service.

## Routes and authorisation, before → after

| Route | Before | After | Non-admin (signed-in, not admin) | Admin / owner |
|---|---|---|---|---|
| `POST /api/jin/telegram/send` | `requireAuth` only. Any signed-in user could send as the operator's bot to any `chat_id` (or the home channel). | `requireAdmin`: `x-admin-secret` must equal `LEADJIN_ADMIN_SECRET` **and** the session user must have `is_admin = 1`. | `403` with `code: "ADMIN_REQUIRED"` and `error` (`forbidden` or `admin access requires authenticated admin user`). Nothing is sent. | Proceeds; sends as before. |
| `POST /api/precrawl/start` | `requireAuth` only. Any signed-in user could start an operator-wide Gemini crawl with any cities × industries. | `requireAdmin` (secret header + `is_admin` session), plus the batch cap below. | `403` with `code: "ADMIN_REQUIRED"`; no crawl starts. | Proceeds; batch still capped. |
| `GET /api/enrichment/status/:id` | `requireAuth` only, then `getQueueItem(id)` from the in-memory queue keyed by lead id with **no owner check**. Any signed-in user who knew a lead id could read another user's enrichment status. | `requireAuth`, then `SELECT user_id FROM leads WHERE lead_id = ?`. If the row is missing or `user_id !== user.id`, return `404 {"error":"not found"}` **before** touching the queue. Only the owner's queue item is returned. | `404` and no queue data (existence is not disclosed). | `200` with the caller's own queue item. |

The shared `requireAdmin` helper now also returns a named `code: "ADMIN_REQUIRED"` on every `403` it produces (the two routes above use it). If `LEADJIN_ADMIN_SECRET` is unset it still fails closed with `503`; it never falls back to a permissive path.

### Named error codes

- `403` + `code: "ADMIN_REQUIRED"` — caller is authenticated but is not an admin (or omitted the admin secret). Used by both gated routes.
- `400` + `code: "PRECRAWL_BATCH_TOO_LARGE"` — request exceeds the configured pre-crawl batch maximum.

## Pre-crawl batch cap

The pre-crawl batch is the cross product of the requested cities × industries (deduplicated; a scalar string is treated as a one-element list).

- Maximum: `PRECRAWL_MAX_JOBS`, default **50** (the service default of 5 cities × 10 industries). A non-positive or non-numeric value falls back to 50.
- If the effective job count is greater than the maximum, the route returns `400` with `{ error: "batch_too_large", code: "PRECRAWL_BATCH_TOO_LARGE", message, requested_jobs, max_jobs }` **before** starting any crawl.
- Default `5×10 = 50` is allowed; `6×10 = 60` and `10×10 = 100` are rejected with the named 400. The test exercises the 100-job case.

## Test

**File:** `app/tests/l1-2-admin-gate.test.ts` (added to the default and isolated `vitest.config.ts` include lists).

The real app is imported in-process against a temp DB and driven with supertest (no listening server, no shared runtime DB). It asserts:

1. `POST /api/jin/telegram/send` → `403` + `ADMIN_REQUIRED` for a non-admin with and without `x-admin-secret`.
2. `POST /api/precrawl/start` → `403` + `ADMIN_REQUIRED` for a non-admin with and without the secret.
3. An admin token passes the gate (telegram send with no `chat_id` returns `400 chat_id is required`, not `403`), and a 10×10 precrawl batch returns `400 PRECRAWL_BATCH_TOO_LARGE` with `requested_jobs: 100`, `max_jobs: 50`.
4. Enrichment status: A and B each get a lead and a queue item. A→A and B→B return `200` with their own item; B→A and A→B return `404` with no other user's lead id or company name in the body.

Run: `cd app && npx vitest run tests/l1-2-admin-gate.test.ts`

Result (green):

```
 Test Files  1 passed (1)
      Tests  4 passed (4)
```

Before the fix (`app/server.ts` stashed), the same file failed 4/4 — e.g. `B reading A enrichment status -> 200` with `"company":"Acme Private"`, and oversized/non-admin precrawl starts returned `200`.

Typecheck:

```
cd app && npx tsc --noEmit -p tsconfig.server.json
exit code: 0
```

## Files changed

- `app/server.ts` — `requireAdmin` named `ADMIN_REQUIRED` code; `POST /api/jin/telegram/send` admin gate; `POST /api/precrawl/start` admin gate + `PRECRAWL_MAX_JOBS` cap; `GET /api/enrichment/status/:id` ownership check.
- `app/tests/l1-2-admin-gate.test.ts` — new regression test.
- `app/vitest.config.ts` — include the new test in the default and isolated suites.

## Checklist

- [x] Worktree `/home/euphoria/euphoria-v2/work/leadjin/lane-L1.2` on `transform/L1.2` from `transform/main`
- [x] `/api/jin/telegram/send` requires admin secret + `is_admin`; non-admin 403 `ADMIN_REQUIRED`
- [x] `/api/precrawl/start` requires admin secret + `is_admin`; non-admin 403 `ADMIN_REQUIRED`; oversized batch 400 `PRECRAWL_BATCH_TOO_LARGE`
- [x] `/api/enrichment/status/:id` scoped to the caller's lead rows; foreign lead 404 without data
- [x] Test asserts 403 on both gated routes and cross-user status isolation
- [x] `npx tsc --noEmit -p tsconfig.server.json` exit 0
- [x] Evidence file committed on `transform/L1.2`