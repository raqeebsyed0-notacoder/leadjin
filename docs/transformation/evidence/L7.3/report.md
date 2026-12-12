# L7.3 — sign out everywhere (self + admin) and reuse-detection audit rows

Branch `transform/L7.3`, base `fde63a7` (`origin/transform/main`).
Code commit **`2c29ae0`** — `push owed to parent` (nothing pushed).
Test file added in the same commit; this report follows as a second commit.

**Red before / green after** was run on the worktree at `fde63a7` with only the
new test file and its `vitest.config.ts` include entry present (no
implementation), then again with the implementation. Five proofs, five red,
five green, stable across repeat runs.

---

## Routes added

| # | Method + path | Auth gate | Behaviour | Success response |
|---|---|---|---|---|
| 1 | `POST /api/auth/session/signout-everywhere` | Bearer access token via the existing L7.2 `requireSessionUser` (401 `invalid_grant` when missing/expired) | Ends every **live refresh-token family** for the caller across all devices in one transaction: revoke every non-revoked row in each family, delete the caller's other sessions, keep the caller's own access-token session so the call is retryable, write one audit row (`actor_type=user`). Answers the count ended. | `200 { status:"ok", ended, sessions_terminated, audit_event_id }` |
| 2 | `POST /api/admin/users/:userId/signout-everywhere` | The product's existing `requireAdmin` (`app/server.ts:2461`): valid session with `is_admin` **and** `x-admin-secret` matching `LEADJIN_ADMIN_SECRET`. Anonymous → 401 `unauthorized`; authenticated non-admin → `403 { error:"forbidden", code:"ADMIN_REQUIRED" }`; missing secret → 503 (unchanged product behaviour). | Same operation for a named user: revokes every live family, deletes **all** of the target's sessions (no keep), writes one audit row naming the admin, the target, the count and the time. `userId` must be a positive integer (400) and must exist (404 `user_not_found`). | `200 { status:"ok", ended, sessions_terminated, audit_event_id, target_user_id, target_email }` |

Idempotency (both routes): a second call finds no live family and returns
`200` with `ended: 0`, `audit_event_id: null`, and writes **no** row. It never
errors. The self route keeps the caller's access-token session so the retry is
still authenticated; every refresh family — the current device's included — is
revoked, so no new session can be minted and that bearer dies at its 15-minute
TTL. The admin route deletes the target's sessions outright.

## Audit row shape

Table `auth_audit_events`, created by `ensureRotatingAuthSchema` (idempotent,
same mechanism as the L7.2 tables).

| Column | Meaning |
|---|---|
| `id` | row id |
| `occurred_at` | UTC `YYYY-MM-DD HH:MM:SS` at the moment of the event |
| `event_type` | `sign_out_everywhere` · `admin_sign_out_everywhere` · `refresh_token_reuse_detected` |
| `actor_type` | `user` · `admin` · `system` |
| `actor_id` / `actor_email` | the acting user/admin; NULL for `system` |
| `target_user_id` / `target_email` | the user whose sessions ended / whose reuse was detected |
| `family_id` | revoked family, NULL for a sign-out-everywhere (spans families) |
| `count` | families ended (sign-out) / token rows revoked (reuse) |
| `reason` | `sign_out_everywhere` · `admin_sign_out_everywhere` · `reuse_detected` |
| `details` | optional JSON: `{families, sessionsTerminated}` or `{familyId, tokenRowsRevoked}` |

Real row from the green admin proof (id 9):

```json
{
  "id": 9,
  "occurred_at": "2026-12-12 06:21:22",
  "event_type": "admin_sign_out_everywhere",
  "actor_type": "admin",
  "actor_id": 5,
  "actor_email": "l73_1797056482449-wjbf2k@example.test",
  "target_user_id": 6,
  "target_email": "l73_1797056482538-vk1s7l@example.test",
  "family_id": null,
  "count": 2,
  "reason": "admin_sign_out_everywhere",
  "details": "{\"families\":2,\"sessionsTerminated\":3}"
}
```

Reuse row (proof e): `event_type=refresh_token_reuse_detected`,
`actor_type=system`, `actor_id`/`actor_email` NULL, `family_id` = the rotated-
away family, `target_user_id`/`target_email` = the owner, `count` = token rows
revoked, `reason=reuse_detected`.

**One deliberate semantic:** a row is written only when the revocation actually
changed at least one token row. Replaying a token that was *already* revoked
(sign-out-everywhere, logout, an earlier reuse) returns 401 and writes no row,
otherwise every post-sign-out replay would append a zero-count `reuse_detected`
row. A true reuse always revokes ≥1 row and therefore always writes its row.

---

## The five proofs

File: `app/tests/l7-3-signout-everywhere.test.ts`. Each test owns its server:
free port, fresh `/tmp` database, `LEADJIN_ADMIN_SECRET` generated per run
(`randomBytes`), never the live runtime or a repository DB. No secret is in
code, tests or logs.

### (a) three device families, sign-out-everywhere ends all three, every refresh refused

Red (base `fde63a7`, route absent):

```
× (a) sign-out-everywhere ends all three device families and every refresh is refused 228ms
AssertionError: sign-out-everywhere -> 404 {"error":"Not Found","code":"not_found"}: expected 404 to be 200
```

Green:

```
✓ (a) sign-out-everywhere ends all three device families and every refresh is refused 221ms
```

Asserts three logins mint three distinct families, `ended === 3`, and all three
refresh calls return `401 invalid_grant` with every row in every family carrying
`revoked_at`.

### (b) a different user's families survive untouched (isolation)

Red:

```
× (b) a different user's families survive untouched (isolation) 285ms
AssertionError: expected 404 to be 200
```

Green:

```
✓ (b) a different user's families survive untouched (isolation) 288ms
```

Asserts the attacker's 2 families die, the victim's 2 families are intact
(none revoked) and one still rotates to a new token.

### (c) second call ends zero and still succeeds

Red:

```
× (c) a second sign-out-everywhere ends zero and still succeeds 158ms
AssertionError: expected 404 to be 200
```

Green:

```
✓ (c) a second sign-out-everywhere ends zero and still succeeds 140ms
```

Asserts first call `ended: 2`, second and third calls `200` with `ended: 0`.

### (d) admin path: one audit row with actor and count; non-admin gets the existing 403, not a 500

Red:

```
× (d) admin path writes one audit row with actor and count; non-admin gets 403 ADMIN_REQUIRED 317ms
AssertionError: non-admin -> 404: expected 404 to be 403
```

Green:

```
✓ (d) admin path writes one audit row with actor and count; non-admin gets 403 ADMIN_REQUIRED 343ms
```

Asserts the non-admin gets `403` with `error: "forbidden"` and
`code: "ADMIN_REQUIRED"` (not 500) and writes no row; the admin gets
`ended: 2`; exactly one row with `actor_type=admin`, the admin's id/email, the
target's id/email, `count: 2`, `reason: admin_sign_out_everywhere` and a parseable
`occurred_at`; the target's refreshes are refused while the intruder's still work;
a second admin call returns `200 / ended: 0` and leaves the row count at 1.

### (e) reuse audit row in the same transaction as the revocation

Red:

```
× (e) reuse detection writes its audit row in the same transaction as the revocation 99ms
SqliteError: no such table: auth_audit_events
```

Green:

```
✓ (e) reuse detection writes its audit row in the same transaction as the revocation 296ms
```

Asserts a rotated-then-replayed token returns 401 and writes exactly one
`reuse_detected` row (`actor_type=system`, `family_id`, `target_user_id`,
`count > 0`) with the family fully revoked. Atomicity is then proven directly:
with a `BEFORE INSERT` trigger on `auth_audit_events` raising `ABORT`, a fresh
reuse makes the service throw and the family stays **completely unrevoked**
(zero rows with `revoked_at`), no audit row appears, and the live token still
rotates `200` — the revocation and its row commit or roll back together. The
trigger is dropped in `finally`; the next reuse revokes and audits normally.

---

## Verification runs

```
$ npx tsc --noEmit                       # root tsconfig.json
exit 0, no diagnostics

$ npx tsc --noEmit -p tsconfig.server.json
exit 0, no diagnostics

$ npx vitest run tests/l7-2-rotating-refresh-oauth.test.ts
Test Files  1 passed (1)
Tests       6 passed (6)        exit 0

$ npx vitest run tests/l7-3-signout-everywhere.test.ts --reporter=verbose
✓ (a) ... 221ms
✓ (b) ... 288ms
✓ (c) ... 140ms
✓ (d) ... 343ms
✓ (e) ... 296ms
Test Files  1 passed (1)
Tests       5 passed (5)        exit 0
```

L7.3 was run twice consecutively: 5/5 both times. Both suites print a vitest
teardown note ("something prevents Vite server from exiting") and the
`WebSocket server error: Port 24678 is already in use` line from another lane's
run; both still exit 0.

## Files

- `app/src/services/rotatingAuth.ts` — `auth_audit_events` schema, `signOutEverywhere`,
  `revokeFamilyAndAuditInTx`, reuse-path refactor, self route.
- `app/server.ts` — import + `POST /api/admin/users/:userId/signout-everywhere`
  behind the existing `requireAdmin`.
- `app/tests/l7-3-signout-everywhere.test.ts` — the five proofs.
- `app/vitest.config.ts` — registers the new test in the default and isolated
  include lists (same pattern L7.2 used).

## Commit / push

- `2c29ae0` — `feat(leadjin): sign out everywhere + reuse-detection audit rows (L7.3)` on `transform/L7.3`.
- This report is committed as a follow-up `docs(L7.3): ...` commit.
- **push owed to parent** — nothing pushed; no remote write was attempted.

## Constraints respected

No app server, no public port, no live DB (temp `/tmp` fixtures per run), no
secret in code/tests/logs (admin secret generated per run), no test weakened,
no push.