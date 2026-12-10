# L0.3 — valid unsubscribe link returns 200

## Symptom

`app/tests/reset-and-unsubscribe.test.ts` failed at line 153:

```
GET /unsubscribe -> 400 {}: expected 400 to be 200
```

Test b) and test d) failed (2 failed | 2 passed). Test d) reuses the same
valid URL, so it failed for the same reason.

## Route check (read before editing)

`app/server.ts:5345-5353` (`unsubscribeTarget`) and `:5385-5410`
(`GET /unsubscribe`):

- Expected token = `HMAC-SHA256(ADMIN_SECRET, email).hex.slice(0, 16)`.
- 400 only when the token does not match; 200 + suppression when it does.

The route was probed against a harness-started server (temp probe, not
committed):

```
shared secret = leadjin-test-admin-secret
valid token (shared secret) -> 200
invalid token (other secret) -> 400
```

The route is correct: a link signed with the app's admin secret returns 200
and a token signed with another secret returns 400. The 400 in the test was
the test signing with a stale secret, not the route rejecting a valid link.

## Root cause — three-way secret drift

- `app/tests/admin-secret.ts` default: `leadjin-unsubscribe-fallback`
- `app/tests/test-utils.ts` hardcoded: `leadjin-test-admin-secret`
- `app/tests/reset-and-unsubscribe.test.ts` (committed): `leadjin-unsubscribe-fallback`

The isolation harness started the throwaway server with
`LEADJIN_ADMIN_SECRET=leadjin-test-admin-secret` (test-utils), while the
committed test signed its token with `leadjin-unsubscribe-fallback`. The
route correctly returned 400 `Invalid unsubscribe link` for that token.

Pre-fix reproduction (test temporarily restored to the committed constant):

```
$ cd app && npx vitest run tests/reset-and-unsubscribe.test.ts
Test Files  1 failed (1)
     Tests  2 failed | 2 passed (4)
  × b) GET /unsubscribe with a valid HMAC token returns 200 ...
      AssertionError: GET /unsubscribe -> 400 {} expected 400 to be 200  (line 153)
  × d) after unsubscribe, queueing mail to that address is refused
```

## Fix

Made `app/tests/admin-secret.ts` the single source of truth (default
`leadjin-test-admin-secret`) and imported it from both the harness
(`test-utils.ts`) and the unsubscribe test, removing both hardcoded copies.

No `app/server.ts` change: the route's HMAC check is correct. Accepting the
stale fallback secret would weaken the token check, so the defect was in the
test/harness agreement, not the route.

## Verification (post-fix)

Command: `cd app && npx vitest run tests/reset-and-unsubscribe.test.ts`

Exit code: **0**

```
Test Files  1 passed (1)
     Tests  4 passed (4)
   Duration  1.89s
```

vitest also prints a pre-existing teardown warning
(`close timed out after 10000ms ... prevents Vite server from exiting`) and
leaves the throwaway server child running; that is present before this change
and is not a test failure. The leftover child was killed after the run; the
fixture DB was restored to its committed state.

## Files changed

| File | Change |
|------|--------|
| `app/tests/admin-secret.ts` | Single source of truth; default `leadjin-test-admin-secret`; comment explains why |
| `app/tests/test-utils.ts` | Imports `ADMIN_SECRET` instead of hardcoding a second value |
| `app/tests/reset-and-unsubscribe.test.ts` | Imports `ADMIN_SECRET` instead of a local stale constant |
| `docs/transformation/evidence/L0.3/repair.md` | This evidence file |

## Not checked / open

- c2 (protected route returns 401) and c3 (merged tree typecheck/build) are
  not this lane's; not run here.
- No push, no live database writes, no server left running.
- The pre-existing Vite teardown warning/orphan is not fixed (out of scope).