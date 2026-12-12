# L9.6 — CI false 429s: explicit harness rate-limit ceiling

Status: **fixed and committed** on `transform/L9.6` as `c12888c` (not pushed — push owed to parent).
Full suite green in the project harness except one failure that also fails on clean `origin/main` (pre-existing, see "Known remaining failure").

## Confirmed mechanism

Pre-fix, both limiters in `app/server.ts` inferred their ceiling from `NODE_ENV`:

- `app/server.ts:766` (auth limiter): `max: process.env.NODE_ENV === 'test' ? 10000 : 100,`
- `app/server.ts:798` (write limiter): `max: process.env.NODE_ENV === 'test' ? 10000 : 100,`

`app/.github/workflows/ci.yml` starts the test target with `npm run start`, which is
`NODE_ENV=production tsx server.ts`, on port 3001, then runs `npx vitest run` against it.
The default `vitest.config.ts` has no `API_URL`, so `tests/global-setup.ts` takes the
non-isolated branch (`ISOLATED = Boolean(process.env.API_URL)` false) and does **not** boot
a throwaway server — the tests run against that production-mode service. Both limiters
therefore used 100 per 15 minutes per IP. The suite registers/logs in hundreds of accounts
from 127.0.0.1, so later requests received 429 and failed assertions that expected 200/400.

Why Transform's own CI passed: `npm run test:isolated` sets `API_URL=http://localhost:3456`,
so `global-setup.ts` boots a throwaway child with `NODE_ENV=test`, hitting the 10000 branch
and hiding the defect. The bug was inference from `NODE_ENV`, not a real limit change.

## The flag

`LEADJIN_RATE_LIMIT_MAX` — an explicit, harness-owned ceiling override.

`app/server.ts:763-786` (after edit):

```ts
// --- Rate limiting configuration -------------------------------------------
// Production ceiling, unchanged: 100 requests per 15-minute window per client
// IP for both the auth limiter and the write limiter below. This is the value
// used whenever LEADJIN_RATE_LIMIT_MAX is unset.
const PRODUCTION_RATE_LIMIT_MAX = 100;

/**
 * Explicit, harness-owned override for the rate-limit ceiling.
 * ...
 * It is read once, at module load, from process.env — never
 * from a request, header or body — and it may only RAISE the ceiling: a value
 * that is not a positive integer above PRODUCTION_RATE_LIMIT_MAX is ignored, so
 * the flag cannot lower or otherwise weaken production.
 * ...
 */
const configuredRateLimitMax = Number(process.env.LEADJIN_RATE_LIMIT_MAX);
const RATE_LIMIT_MAX =
  Number.isFinite(configuredRateLimitMax) &&
  configuredRateLimitMax > PRODUCTION_RATE_LIMIT_MAX
    ? Math.floor(configuredRateLimitMax)
    : PRODUCTION_RATE_LIMIT_MAX;
```

Both limiters now use it (`app/server.ts:792` auth, `:826` write):
`max: RATE_LIMIT_MAX,` with `windowMs: 15 * 60 * 1000` unchanged.

Properties:
- **No flag → exactly today's production default (100/15min/IP)** for both limiters.
- **Only ever raises**: a value at or below 100, non-numeric, or negative is ignored
  and 100 is used, so the flag cannot weaken production or any deployment.
- **Impossible to set by a request**: the value is read once at module load from
  `process.env` before the app listens. `app/server.ts` contains no assignment to
  `process.env.*` (grep for `process.env.X =` returns none); no route, header or body
  is consulted. The limiters also do not read the flag per request.

## Where the harness sets it

- `app/tests/global-setup.ts:57` — the throwaway child env:
  `LEADJIN_RATE_LIMIT_MAX: process.env.LEADJIN_RATE_LIMIT_MAX || '100000'` (with a comment
  that the harness owns the ceiling explicitly instead of inferring it from `NODE_ENV`).
- `app/.github/workflows/ci.yml:44` — the CI test service start step:
  `LEADJIN_RATE_LIMIT_MAX: "100000"` (the service CI runs against is the production-mode
  one; this is what makes the CI path use the override).
- `app/.env.example:14-23` — documents the flag, its raise-only behavior, and that
  production leaves it unset.

Nothing else was changed: limiter counting keys, the 15-minute window, the founder skip,
the write-verb skip, and every route are untouched. No test was weakened, skipped, or
special-cased (notably `tests/auth.test.ts` is unmodified).

## Production default proof (unchanged)

Code: with the flag unset, `RATE_LIMIT_MAX` evaluates to `PRODUCTION_RATE_LIMIT_MAX` = 100
for both limiters; the block above is the post-edit state.

Runtime (production-mode server, `LEADJIN_RATE_LIMIT_MAX` unset, fresh DB, port 3472 —
never 3001), 101 `POST /api/auth/login` with non-founder emails:

```
    100 401
      1 429
```

The first 100 requests are processed (401 bad credentials) and only the 101st is throttled:
the production ceiling is still exactly 100.

## Red before (same harness, production-mode server, no flag)

Command: production-mode server on a free port, full suite `npx vitest run` against it
(mirrors `ci.yml`: production service + default config).

```
 Test Files  11 failed | 62 passed | 1 skipped (74)
      Tests  24 failed | 479 passed | 4 skipped (507)
```

16 occurrences of `429`. Quoted failures (all `register -> 429 ... expected 429 to be 200`):

```
FAIL  tests/enrich-credit-guard.test.ts > R-11 ... > 1. a zero-balance caller gets 402 ...
AssertionError: register -> 429 {"error":"Too many requests, please try again in 15 minutes."}: expected 429 to be 200
FAIL  tests/enrich-credit-guard.test.ts > ... > 2. a paid batch debits every delivered item ...
FAIL  tests/enrich-credit-guard.test.ts > ... > 3. a batch that cannot be fully covered ...
FAIL  tests/tenant-isolation-activity.test.ts > R-04c ... > B cannot update A's lead; ...
FAIL  tests/tenant-isolation-activity.test.ts > ... > B cannot change A's lead status; ...
FAIL  tests/tenant-isolation-jin.test.ts > R-04 ... > foreign job/stakeholder ids ...
FAIL  tests/tenant-isolation-jin.test.ts > ... > list and status responses never expose ...
FAIL  tests/tenant-isolation-status.test.ts > R-04 ... > a stranger cannot change A's lead status ...
```

## Green after

Project's own full-suite invocation, letting `globalSetup` boot the throwaway server with
the flag (`npm run test:isolated` → `API_URL=http://localhost:3456 vitest run`):

```
 Test Files  1 failed | 72 passed | 1 skipped (74)
      Tests  1 failed | 502 passed | 4 skipped (507)
```

`0` occurrences of 429. `tests/auth.test.ts` green on its own against the flagged harness:

```
 Test Files  1 passed (1)
      Tests  10 passed (10)
```

CI-faithful production-mode run (service booted `NODE_ENV=production` with the flag and the
harness env, full suite):

```
 Test Files  2 failed | 71 passed | 1 skipped (74)
      Tests  2 failed | 501 passed | 4 skipped (507)
```

`0` occurrences of 429. The two failures are the pre-existing one below plus
`tests/hunt-orchestrate.test.ts` "degrades gracefully when WATHQ_CONSUMER_KEY is not set"
(15 s timeout) — an artifact of this git worktree not containing the gitignored `app/.env`
that the main checkout has; the same test passes in the isolated harness.

### Known remaining failure (pre-existing, not caused by this change)

`tests/l1-5-token-hashing.test.ts > d) access-log surface writes no raw token` fails with
"the log surface must have produced a line for this request: expected 0 to be greater than 0"
(the test's own throwaway server writes no new access-log line for the two requests). It
fails identically on clean `origin/main` under the same isolated harness:

```
clean origin/main, npm run test:isolated:
 Test Files  3 failed | 70 passed | 1 skipped (74)
      Tests  6 failed | 497 passed | 4 skipped (507)   # 5 agentmail + this l1-5 test
```

It is out of scope for L9.6 (no test weakened or skipped; the failure is not rate-limit
related). The 5 agentmail failures on clean main are environmental (SMTP/AgentMail
unreachable in this sandbox) and do not occur on the fixed branch's isolated run.

## Typecheck

```
npx tsc --noEmit -p tsconfig.json          → exit 0
npx tsc --noEmit -p tsconfig.server.json   → exit 0
```

(Note: the worktree had no `node_modules`; it was linked to the main-ci checkout's
`node_modules` for verification only — not committed.)

## Commit

`c12888c` — `fix(ci): explicit LEADJIN_RATE_LIMIT_MAX harness ceiling for the throwaway server`
on `transform/L9.6`, based on `origin/main` `1e3c1eb`.

**Push owed to parent** (not pushed; scope forbids it).

## Housekeeping

No port 3001 was bound at any point (live service untouched; no live DB used — all runs
used scratch/`test-gate1.db` paths in the worktree). Servers started for these runs were
killed by exact PID and their ports confirmed closed.