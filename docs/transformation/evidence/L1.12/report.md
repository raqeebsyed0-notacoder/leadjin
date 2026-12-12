# L1.12 — Privacy-request tenant scope

- Lane: `transform/L1.12`, worktree `work/leadjin/lane-L1.12` (branch `transform/L1.12`, tracking `origin/transform/main`).
- Base: `fde63a7` (`merge(transformation): L4.2 per-tenant usage ledger with budget denial`).
- Status: fixed, verified red-before/green-after, committed locally. **Not pushed — push owed to parent.**
- Fix commit: `a433ad2a88d365873013cbad22080d10fb1f3df2` — `fix(leadjin): scope privacy-request fulfil, status and list to the session tenant`.
- This report is the follow-up docs commit after that fix.

## What was wrong on base (verified, not assumed)

The audit finding named the fulfil path. On base `fde63a7` the HTTP route already had an ownership guard before this lane — `ownedPrivacyRequest(db, req.params.id, user.id)` at `app/server.ts:8704-8706`, introduced by `f3a08ad` on 2026-12-09 — so a direct HTTP caller could not fulfil another tenant's request. The live gap was behind the guard and in the status read:

- `fulfilRequest(db, requestId)` (base `privacyRequests.ts:399`) read and updated by `WHERE id = ?` only. The guard protected the route, but the primitive itself was unscoped and any direct caller (or future route that forgot the guard) could fulfil another tenant's request.
- `correctData`, `deleteData`, `refuseRequest` — base `WHERE id = ?` only; same gap.
- `accessReport(db, leadId)` (base `:283`) looked up the lead by `lead_id` only and the latest request by `lead_id` only; it returned another tenant's latest request for a lead the caller did not own.
- `listRequests(db, filters)` was already tenant-scoped (`user_id = ?`, required) — the list was not the gap.

So the red-before is real at the service/status layer and green at the HTTP fulfil layer on base. The fix makes the scope part of every query so the guard is defence-in-depth rather than the only control.

## Fix

- `app/src/services/privacyRequests.ts`
  - `fulfilRequest(db, requestId, userId)`, `correctData(db, input, userId)`, `deleteData(db, requestId, userId)`, `refuseRequest(db, requestId, userId)` — each reads `SELECT ... FROM privacy_requests WHERE id = ? AND user_id = ?`. A foreign row or a missing `userId` returns the normal `unknown_request`.
  - `accessReport(db, leadId, userId)` — lead lookup and latest-request lookup both add `AND user_id = ?`; a foreign lead returns `unknown_lead`.
  - No schema change, no new column, no join: `privacy_requests.user_id` and `leads.user_id` already existed. If a future schema drops `user_id` from a table, a column or join would be required; that is not this change.
- `app/server.ts` — every action route passes `String(user.id)` from the session; the existing 404 ownership guard stays in front, so the HTTP refusal remains the product's normal not-found and never a 403 that confirms the id exists.
- `app/tests/privacy-requests.test.ts` — fixture carries `user_id`, and all service calls pass the owning user id (assertions unchanged; the existing semantics still hold).
- `app/tests/tenant-isolation-b.test.ts` — the legacy-schema call passes the owning user id (`fulfilRequest(db, 'legacy-1', 'user-1')`).

## Affected routes (file:line after the fix)

| Route | Handler | Scope mechanism |
|---|---|---|
| `GET /api/privacy/requests` | `app/server.ts:8684` | list already scoped by `user_id` (service `privacyRequests.ts:248-276`); unchanged |
| `POST /api/privacy/requests/:id/fulfil` | `app/server.ts:8698` | guard `8704-8706`; `fulfilRequest(db, req.params.id, String(user.id))` at `8707` |
| `POST /api/privacy/requests/:id/correct` | `app/server.ts:8717` | guard; `correctData(db, { requestId: String(req.params.id), updates }, String(user.id))` at `8730` |
| `POST /api/privacy/requests/:id/delete` | `app/server.ts:8739` | guard inside transaction; `deleteData(db, String(req.params.id), String(user.id))` at `8746` |
| `POST /api/privacy/requests/:id/refuse` | `app/server.ts:8754` | guard inside transaction; `refuseRequest(db, String(req.params.id), String(user.id))` at `8761` |
| `GET /api/privacy/access/:leadId` | `app/server.ts:8769` | lead ownership check; `accessReport(db, req.params.leadId, String(user.id))` at `8776` |

Service primitives (after): `accessReport` `:283`, `correctData` `:329`, `deleteData` `:384`, `fulfilRequest` `:428`, `refuseRequest` `:454`; scoped reads at `:342`, `:395`, `:438`, `:464`, and the report lookups at `:294`/`:306`.

## Five proofs

`app/tests/privacy-tenant-scope.test.ts`, run with `app/vitest.l1-12.config.ts`: in-process supertest, a temp copy of `data/test-gate1.db`, no listener, no live DB, no secret in output.

### Red before (base `fde63a7`, same final test file)

Reproduced by stashing only the two source files:

```
git stash push -- app/server.ts app/src/services/privacyRequests.ts
cd app && npx vitest run --config vitest.l1-12.config.ts --reporter=verbose
git stash pop
```

```
FAIL tests/privacy-tenant-scope.test.ts > L1.12 privacy-request tenant scope > (a) tenant A fulfilling tenant B's request id gets not-found and B's request stays unchanged
AssertionError: expected { ok: true } to deeply equal { Object (ok, reason) }
    expect(fulfilRequest(db, reqB, A.id)).toEqual({ ok: false, reason: 'unknown_request' });

FAIL tests/privacy-tenant-scope.test.ts > ... > (c) list and status return only the caller's rows
AssertionError: A's status read exposed foreign-1797056810488-4rk4cg: expected 'foreign-1797056810488-4rk4cg' to be '23076cc4-aab6-49c1-9d8c-521a5ee363b2'

Test Files  1 failed | 1 passed (2)
     Tests  2 failed | 13 passed (15)
```

- **(a) Foreign fulfil** — red: `fulfilRequest(db, reqB, A.id)` returned `{ ok: true }`; B's request was fulfilled. Green: `fulfilRequest(db, reqB, String(A.id))` returns `{ ok: false, reason: 'unknown_request' }`; B's row stays `received`; the HTTP route returns 404 for A on B's id.
- **(b) Own fulfil** — green on base and after: A fulfilling its own request returns 200 + `fulfilled`.
- **(c) List and status** — red: A's status read returned B's request id. Green: A's status read returns A's request id; the list returns only A's rows; `correctData`/`deleteData`/`refuseRequest` on foreign ids return `unknown_request`.
- **(d) No admin bypass** — green on base and after: anonymous → 401; admin secret with a non-admin session → 404; `/api/admin/privacy/requests/:id/fulfil` → 404. No admin-only privacy route exists in this build, so there is no admin bypass to find. If one is added later it must use the product's `requireAdmin` check and write an audit row naming the admin, the target tenant and the request id.
- **(e) Foreign id ≡ missing id** — green on base and after: foreign id and missing id produce the same 404 status, body and content type; the fix preserves that.

### Green after (commit `a433ad2`)

```
 ✓ tests/privacy-tenant-scope.test.ts > L1.12 privacy-request tenant scope > (a) ... 125ms
 ✓ ... > (b) ... 49ms
 ✓ ... > (c) ... 113ms
 ✓ ... > (d) ... 105ms
 ✓ ... > (e) ... 97ms
 Test Files  2 passed (2)
      Tests  15 passed (15)
```

## Verification

- `npx vitest run --config vitest.l1-12.config.ts` → 2 test files, 15 tests passed (5 proofs + 10 existing privacy unit/integration tests).
- `npx tsc --noEmit` → exit 0, empty output.
- `npx tsc --noEmit -p tsconfig.server.json` → exit 0, empty output.
- `git status --short` clean after the fix commit; branch `transform/L1.12`; no push.

## Files changed

- `app/src/services/privacyRequests.ts` — `userId`-scoped reads in `accessReport`, `fulfilRequest`, `correctData`, `deleteData`, `refuseRequest`.
- `app/server.ts` — pass the session user id to all five calls; keep the 404 guard.
- `app/tests/privacy-tenant-scope.test.ts` — new five-proof suite.
- `app/vitest.l1-12.config.ts` — dedicated scoped runner (no harness child server).
- `app/vitest.config.ts` — include the new suite in the default run.
- `app/tests/privacy-requests.test.ts` — fixture `user_id`, calls pass the owning id; assertions unchanged.
- `app/tests/tenant-isolation-b.test.ts` — legacy call passes the owner id.

## Admin path

No admin-only privacy route exists in this build. Proof (d) checks the boundaries that exist (anonymous 401, admin secret with non-admin session 404, admin endpoint path 404). If a future admin path is added, it must be separately gated by the product's admin check and write an audit row naming the admin, the target tenant and the request id. Not implemented here: the product has no such route and adding one is outside this lane.

## Not checked / caveats

- No live DB, no app server, no public port. All proofs use an in-process app and a temp fixture copy; the runtime DB on `:3001` was not touched.
- The red-before was reproduced by stashing the two source files with the final test file, not by a separate worktree; the same file is green on the fix commit.
- The quoted foreign id and request id are from the recorded run; the foreign id is a random UUID per run, so the exact values differ on re-run.
- No push. The parent owes `git push` on `transform/L1.12` if the lane is merged upstream.