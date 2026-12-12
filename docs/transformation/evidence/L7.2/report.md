# L7.2 — rotating refresh tokens, PKCE and device codes: evidence

## Branch and merge
- Lane: `transform/L7.2`, worktree `/home/euphoria/euphoria-v2/work/leadjin/lane-L7.2`.
- Merge main forward: `git fetch origin && git merge origin/transform/main` → fast-forward `1606ece -> 3c1a977` (origin/transform/main). No conflicts; nothing non-mechanical. After the stash pop, all four L7.2 auth hunks verified intact:
  - `app/server.ts`: import of `ensureRotatingAuthSchema, mountRotatingAuth, issueSessionBundle`; boot calls `ensureRotatingAuthSchema(db)` + `mountRotatingAuth(app, db)`; `/api/auth/login` mints `issueSessionBundle(db, user.id)` and returns `access_token`/`refresh_token`/`expires_in`/`refresh_expires_in` alongside the legacy `token`.
  - `app/vitest.config.ts`: `tests/l7-2-rotating-refresh-oauth.test.ts` added to both config include lists.

## Token shapes and lifetimes
- Access token: opaque 32-byte random value, 15 minutes (900 s, `expires_in: 900`), stored ONLY as SHA-256 digest in `sessions.token_hash` (plaintext `token` stays NULL). Accepted as a normal bearer credential by existing `/api/*` routes via `getUserFromToken` / `getUserFromTokenCached`, both of which apply `isExpired(session.expires_at)`.
- Refresh token: 30 days (2,592,000 s, `refresh_expires_in: 2592000`), stored ONLY as SHA-256 digest in `refresh_tokens.token_hash` (no `token` column). One minted family per sign-in (random UUID `family_id`). One-time use: rotation marks the row `used_at` and mints the next token in the same family plus a new access token. Reuse of a used/revoked token revokes the WHOLE family (`revoked_at` on every family row) and deletes the user's sessions, then `401 invalid_grant`.
- Refresh-token schema: `refresh_tokens(id, token_hash UNIQUE, family_id, user_id, parent_id, expires_at, used_at, revoked_at, created_at)`.
- PKCE authorization code: single-use, 60 s TTL, S256 challenge (`code_challenge` = SHA-256/base64url of verifier), bound to `client_id` + `redirect_uri`; constant-time verifier compare; single-use enforced by `UPDATE ... AND used_at IS NULL` affecting exactly one row.
- Device code (RFC 8628 shape): `device_code` hashed at rest, 8-char `user_code`, 900 s TTL, 5 s minimum poll interval; poll before interval → `428 slow_down` + `retry_after`; expired → `400 expired_token`; approved code consumed once and returns the token pair; second poll → `400 invalid_grant`.

## Tests
Run: `vitest run --config vitest.l72.offline.config.ts` (temporary config, removed before commit; no `globalSetup`, no globalSetup server, no live DB — the test binds its own ephemeral localhost port via `freePort()` and a fresh `/tmp` database, torn down in `afterAll`).

File: `app/tests/l7-2-rotating-refresh-oauth.test.ts` (407 lines).

Result: 1 test file passed, 6 tests passed, 8.72 s, `VITEST_EXIT=0`.

| Task proof | Test name (verbatim) | Result |
|---|---|---|
| (a) refresh rotation returns a new refresh token and invalidates the old one | `(a) refresh rotation issues a new token and rejects the old one` | rotation → 200, new `refresh_token` != old, `expires_in: 900`; chain rotation works; old token replay → 401 `invalid_grant` |
| (b) replaying a used refresh token revokes the whole family, fails closed | `(b) reuse of a rotated token revokes the whole family` | reuse → 401 `invalid_grant` /reuse; newer token refused too (401); both family rows carry `revoked_at`, exactly 1 row `used_at` |
| (c) an expired access token is refused | `an expired access token is refused on /api/auth/me` | session row expired to -1 hour → `GET /api/auth/me` with the bearer token → 401 `not authenticated` |
| (d) PKCE verifier mismatch is refused | `(c) PKCE verifier mismatch is rejected, the correct verifier works once, and code replay fails` | wrong verifier → 400 `invalid_grant` matching `/verifier/`; correct verifier → 200 with bearer pair; code replay → 400 `invalid_grant`; exchanged access token works on `/api/auth/me` |
| (e) a device code is single-use | `(d) device code polling interval and expiry are enforced, and approval returns a one-time pair` | early poll → 428 `slow_down` with `retry_after` 1-5; interval wait → 200 token pair; second poll → 400 `invalid_grant`; expired code → 400 `expired_token`, row status `expired` |

Also covered by the login test (`login issues a 15-minute access token and a hashed 30-day refresh token; the access token works on /api/auth/me`): `expires_in: 900`, `refresh_expires_in: 2592000`, legacy `token` still issued, refresh token stored as SHA-256 only (no plaintext column, no raw match), session-row access token TTL 14-16 minutes.

## Compile
- `tsc --noEmit` (`app/tsconfig.json`): exit 0.
- `tsc --noEmit -p app/tsconfig.server.json`: exit 0.

## Commit
- One commit on `transform/L7.2`: `ee64a44 feat(transformation): L7.2 rotating refresh tokens, PKCE and device codes` (4 files, 1052 insertions, 1 deletion).
- Not pushed (host rule: no push). **push owed to parent**: `git push origin transform/L7.2`.
