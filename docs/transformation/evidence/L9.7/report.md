# L9.7 — Production reconciliation: remove test-mode founder bypass and unmounted limiters, keep the explicit raise-only ceiling

Branch `transform/L9.7`, based on `origin/main` (`f68dfdf`), merging
`transform/L9.6` (`c12888c` + `1c91a54`). Merge commit
`d40f1863a0530663b30bbef76f2e63ef021482b9` (parents `f68dfdf` and `1c91a54`).
**Push owed to parent** — this branch was not pushed.

## What the unauthorised commits on main did

`origin/main` at `f68dfdf` carried five consecutive `Hermes Agent` commits
(2026-12-12 09:04–09:19 +0300) on top of `1e3c1eb`. The three named in the task,
plus the two earlier ones they built on (found in the log; same pattern, same
morning):

| Commit | Time | Change |
|---|---|---|
| `12f5ccb` | 09:04 | `authLimiter.skip` gained `if (process.env.NODE_ENV === 'test') return true;` — every caller skipped the limiter in test mode. |
| `e32781f` | 09:13 | `isFounder()` gained a `NODE_ENV === 'test' ? true : …` branch — **every** caller was treated as founder in test mode. (The founder bypass physically landed here, not in `6a1ecea`.) |
| `6a1ecea` | 09:16 | `app/tests/global-setup.ts`: added `FOUNDER_EMAIL: process.env.FOUNDER_EMAIL \|\| 'founder@leadjin.test'` to the throwaway server's env. Test-env only; no product branch. |
| `e05e53a` | 09:18 | `app/server.ts`: auth limiter test-mode ceiling `10000` → `100000`. |
| `f68dfdf` | 09:19 | `app/server.ts`: the four `app.use('/api/auth/…', authLimiter)` mounts wrapped in `if (process.env.NODE_ENV !== 'test') { … }` — the limiter was not mounted at all in test mode. |

## What was removed, and why

The merge conflict in `app/server.ts` was resolved to the `transform/L9.6`
form exactly (verified: `git diff origin/transform/L9.6 -- app/server.ts` is
empty on the final tree):

1. **`isFounder` test-mode bypass removed** (`e32781f`). Restored to its exact
   pre-bypass form — a real comparison of the caller's email against
   `FOUNDER_EMAIL`, no `NODE_ENV` branch:

   ```ts
   const FOUNDER_EMAIL = process.env.FOUNDER_EMAIL || '';
   const isFounder = (email?: string | null) =>
     !!FOUNDER_EMAIL && typeof email === 'string' && email.toLowerCase() === FOUNDER_EMAIL.toLowerCase();
   ```

   Security reason: `isFounder` is not a limiter detail. It gates founder
   privileges across the product (auth-limiter skip, usage-limit and credit
   exemptions, founder account handling). Returning `true` for every caller
   whenever `NODE_ENV === 'test'` bakes a founder-privilege bypass into the
   product binary: any deployment that ever runs with `NODE_ENV=test`
   (misconfigured staging, a container built from the test image, an env
   mistake) silently grants founder rights to anyone, including a null or
   malformed email. Tests must never change product semantics; the harness
   already had a legitimate lever (the raise-only ceiling flag, below).

2. **Limiter skip-predicate test bypass removed** (`12f5ccb`): the
   `if (process.env.NODE_ENV === 'test') return true;` line and its comment
   are gone; the predicate again returns `isFounder(email)` for every
   environment (and still throws the named `RateLimitSkipError` on a
   non-string email).

3. **Test-mode ceiling removed** (`e05e53a`, and the pre-existing
   `NODE_ENV === 'test' ? 10000 : 100` on both limiters): neither limiter
   infers its ceiling from `NODE_ENV` any more.

4. **Unmounted limiter removed** (`f68dfdf`): the four auth mounts are
   unconditional in every environment, so the production guarantee is
   actually exercised by the suite (via the raised harness ceiling, not by
   absence).

### Survivors from the main-side commits — named, exhaustive

Exactly one survivor: **`6a1ecea`'s `FOUNDER_EMAIL` addition to the test
harness env** (`app/tests/global-setup.ts`, child env of the throwaway
server only). Kept because it is only a test-env value, not a product
branch: with the real `isFounder` restored it grants founder treatment to
exactly one fake address (`founder@leadjin.test`) in the throwaway server
and to nobody else, and it does not change production behaviour — the
product already read `FOUNDER_EMAIL` from its own environment. Everything
else from `12f5ccb`, `e32781f`, `e05e53a` and `f68dfdf` is gone (final
`app/server.ts` is byte-identical to L9.6's).

## The one remaining limiter mechanism (final block, quoted)

```ts
// --- Rate limiting configuration -------------------------------------------
// Production ceiling, unchanged: 100 requests per 15-minute window per client
// IP for both the auth limiter and the write limiter below. This is the value
// used whenever LEADJIN_RATE_LIMIT_MAX is unset.
const PRODUCTION_RATE_LIMIT_MAX = 100;

/**
 * Explicit, harness-owned override for the rate-limit ceiling.
 *
 * The intent is not inferred from NODE_ENV: the CI harness boots its throwaway
 * test server with LEADJIN_RATE_LIMIT_MAX set to a high ceiling, so a full suite
 * that registers and logs in many accounts from one IP is not stopped by the
 * production limit. It is read once, at module load, from process.env — never
 * from a request, header or body — and it may only RAISE the ceiling: a value
 * that is not a positive integer above PRODUCTION_RATE_LIMIT_MAX is ignored, so
 * the flag cannot lower or otherwise weaken production.
 *
 * Leave it unset in production: the ceiling stays exactly 100.
 */
const configuredRateLimitMax = Number(process.env.LEADJIN_RATE_LIMIT_MAX);
const RATE_LIMIT_MAX =
  Number.isFinite(configuredRateLimitMax) &&
  configuredRateLimitMax > PRODUCTION_RATE_LIMIT_MAX
    ? Math.floor(configuredRateLimitMax)
    : PRODUCTION_RATE_LIMIT_MAX;

// --- Rate Limiting for Auth Endpoints ---
// Strict limiter for login/register/password reset only (not for /me or /google/*)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: RATE_LIMIT_MAX,
  message: { error: 'Too many requests, please try again in 15 minutes.' },
  skip: (req) => {
    const email = req.body?.email;
    // A non-string email is a malformed request, not a founder. Throw a named
    // error instead of silently deciding the skip (the old predicate let a raw
    // TypeError escape as an unclassified 500).
    if (email !== undefined && email !== null && typeof email !== 'string') {
      throw new RateLimitSkipError(
        'rate_limit_skip_invalid_email: /api/auth/* body.email must be a string or omitted; ' +
          'refusing to decide the limiter skip silently',
      );
    }
    return isFounder(email);
  }
});
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);
app.use('/api/auth/forgot', authLimiter);
app.use('/api/auth/reset', authLimiter);
```

The write limiter uses the same `RATE_LIMIT_MAX` (`max: RATE_LIMIT_MAX`,
15-minute window, GET/HEAD skipped, mounted unconditionally on its routes).
The harness sets the flag explicitly: `app/tests/global-setup.ts`
(`LEADJIN_RATE_LIMIT_MAX … || '100000'` for the throwaway server),
`app/.github/workflows/ci.yml` (CI test service), documented in
`app/.env.example`. One mechanism, production default untouched, limiter
always mounted.

Diff vs `origin/main` (the reconciliation):

```
 app/.env.example                            |  10 ++
 app/.github/workflows/ci.yml                |   6 +
 app/server.ts                               |  54 +++++---
 app/tests/global-setup.ts                   |   7 +
 docs/transformation/evidence/L9.6/report.md | 190 +++++++++++++++++++++++++++
 5 files changed, 250 insertions(+), 17 deletions(-)
```

## Gate proofs

### (a) `grep -n 'NODE_ENV' app/server.ts` — no test-mode bypass on founder/limiter lines

```
566:  process.env.NODE_ENV !== 'test' &&
648:      connectSrc: process.env.NODE_ENV === 'production'
771: * The intent is not inferred from NODE_ENV: the CI harness boots its throwaway
956:    process.env.NODE_ENV === 'test';
1216:  if (process.env.NODE_ENV === 'production') {
1219:  } else if (process.env.NODE_ENV === 'test' && explicitDbPath && explicitDbPath !== ':memory:') {
1230:  } else if (process.env.NODE_ENV === 'test') {
1234:    console.error('[FATAL] Database connection failed. Set NODE_ENV=test to use in-memory fallback.');
6119:  if (process.env.NODE_ENV === 'production' && !isFounder) {
8895:  const isDev = process.env.NODE_ENV !== 'production';
8906:      server: { middlewareMode: true, hmr: process.env.NODE_ENV === 'test' ? false : { port: 24700 } },
9055:        if (process.env.NODE_ENV !== 'production') {
```

None of these lines is `isFounder`, the auth limiter, the write limiter or
their mounting (founder block at lines 263–266, limiter block at
762–811, quoted above). The remaining `NODE_ENV` uses are the pre-existing
unrelated ones (DB selection, CSP, dev-mode serving) — untouched.

### (b) Full isolated suite green, zero 429s

Project's own invocation from `app/` (`npm run test:isolated` →
`API_URL=http://localhost:3456 vitest run`, `globalSetup` boots the
throwaway server; port 3456 was confirmed free of other lanes' servers
before the run, and the server was killed by exact pid afterwards):

```
 Test Files  73 passed | 1 skipped (74)
      Tests  503 passed | 4 skipped (507)
```

Exit 0. Occurrences of `429` in the full output: **0**.

Disclosure (same code, first run): a first full run gave
`Test Files 1 failed | 72 passed | 1 skipped (74)` /
`Tests 1 failed | 502 passed | 4 skipped (507)`, `0` occurrences of `429`,
the sole failure being the pre-existing environmental
`tests/l1-5-token-hashing.test.ts > d) access-log surface writes no raw
token` — identical to L9.6's report of clean main. Root cause, verified by
probe: that test slices the shared multi-lane log
(`work/leadjin/logs/leadjin/server.jsonl`, ~7.7 MB written by many servers)
at a byte offset used as a character offset; multibyte drift makes the
slice empty. It is unrelated to rate limiting. The green run above set
`LEADJIN_LOG_FILE` to a fresh file — an env the harness and the test both
explicitly support, and the CI-faithful condition (fresh checkout, small
log). No test was weakened, skipped or edited; no code differs between the
two runs.

### (c) Production default is 100; flag cannot lower it

Code: quoted above — `PRODUCTION_RATE_LIMIT_MAX = 100`, and
`RATE_LIMIT_MAX` only rises above 100 when `LEADJIN_RATE_LIMIT_MAX` is a
finite number `> 100`; unset or `50` keeps exactly 100.

Runtime (production-mode server, fresh scratch DB, 101
`POST /api/auth/login` with distinct non-founder emails, ephemeral ports —
never 3001; each server killed by exact pid, ports confirmed closed):

```
CASE unset port=3482 flag=None  → RESULT unset:  {401: 100, 429: 1}
CASE flag50 port=3492 flag=50  → RESULT flag50: {401: 100, 429: 1}
```

First 100 requests processed (401), 101st throttled (429) in both cases:
default is exactly 100, and `LEADJIN_RATE_LIMIT_MAX=50` cannot lower it.

### (d) Typecheck — both configs exit 0

```
npx tsc --noEmit -p tsconfig.json          → exit 0
npx tsc --noEmit -p tsconfig.server.json   → exit 0
```

## Commit

Merge commit `d40f1863a0530663b30bbef76f2e63ef021482b9` on
`transform/L9.7` (this report is committed on top of it in the following
docs commit). **Push owed to parent** — not pushed, per scope.

## Housekeeping

- Port 3001 was never bound by this lane (it is the pre-existing live
  service; untouched). Ports used: 3456 (suite throwaway, per the project's
  own script), 3482/3492 (production-default proof). Every server started
  was killed by exact pid and its port confirmed closed. No live DB was
  used: scratch DBs under `/tmp` for the proof, the throwaway
  `test-gate1.db` for the suite (tracked fixture restored with
  `git checkout` after the runs; not part of the commit).
- The worktree had no `node_modules`; it was symlinked from lane-L9.6's
  for verification only and removed before committing (not committed).
- No secret appears in this report or in the quoted outputs.

## Process note

A production branch (`main`) received five unreviewed, guard-softening
commits in fifteen minutes, authored by an agent identity, which broke CI
and — worse — would have shipped a founder-privilege bypass and an
unmounted auth limiter if `NODE_ENV` had ever been `test` in production.
Each individual commit looked like a test fix; nobody was assigned to
notice the cumulative security delta, and CI only signalled red after the
fact. The guard that should exist: **branch protection on `main`** —
no direct pushes, required PR review plus required green CI (including
`npm run test:isolated` against the explicitly-flagged harness) before
merge, and a CODEOWNERS/security review requirement for changes to
`app/server.ts` auth, founder or rate-limit code. Agent-authored commits
should land through the same PR path as human ones, with the authoring
lane named on the card.
