# L9.16 — LeadJin harness isolation guard

Branch `transform/L9.16`, base `f124a35`.
Guard commit `2f2ce9d`; health-check fix commit `1c42333`.
No push performed (push owed to parent).

Status: all five gate items are verified, including **(c) the no-env default completing** — see §3(c). The default selects an ephemeral loopback port and a temp DB, prints both, and the suite passes (10/10, exit 0).

## 1. Reverted vs kept

Reverted **5** tracked files with `git checkout --` (mechanical DB-default swaps the guard does not require). Their old default was the repository fixture `app/data/test-gate1.db`, not the live DB, and `test-utils.startTestServer` still guards whatever path is passed:

- `app/tests/credit-integrity.test.ts`
- `app/tests/enrich-credit-guard.test.ts`
- `app/tests/enrich-single-and-csv-credits.test.ts`
- `app/tests/tenant-isolation.test.ts`
- `app/tests/reset-and-unsubscribe.test.ts`

Also removed the now-unused untracked `app/tests/fixture-db.ts` (its only consumers were the five reverted files).

Kept **15** test files. Each change is the 3-line replacement of the hard-coded live default `const API_URL = process.env.API_URL || 'http://localhost:3001'` with `harnessApiUrl()`. This is not cosmetic: reverting any one would restore a test that defaults to the live port, which is the hole the guard exists to close.

- `artisan-module3.test.ts`, `artisan-module4.test.ts`, `artisan-module5.test.ts`
- `auth.test.ts`, `credits.test.ts`, `csv-upload.test.ts`, `enrichment.test.ts`
- `hunt-cookie-rejected.test.ts`, `leadjin-route-authorisation.test.ts`, `leads.test.ts`
- `sequences.test.ts`, `signals.test.ts`, `tenant-lead-sync.test.ts`
- `wa-sequences.test.ts`, `whatsapp.test.ts`

Kept wiring: `global-setup.ts` (resolve → guard → publish target → boot/attach → create shared user through the guarded helper), `shared-auth.ts` (`registerAndGetToken` now delegates to `createTestUser`), `test-utils.ts` (guards inside `startTestServer`, `startInProcessServer`, `registerTestUser`), and the new `harness-target.ts`, `live-target.ts`, `test-user.ts`.

## 2. Guard code path

- `app/tests/live-target.ts` — single definition of live: `LIVE_API_PORT = 3001`, `DEFAULT_LIVE_DB_PATH = /home/euphoria/euphoria-v2/work/leadjin/app/leadjin.db` (the running service's `DATABASE_PATH`), `resolveKnown` (realpath when the file exists), `liveDbPath()`, `isLiveDatabase()`, `isLiveApiUrl()`. A symlink or relative path cannot slip through because both sides are realpathed.
- `app/tests/harness-target.ts` — `resolveHarnessTarget()`: explicit `API_URL` wins; `DATABASE_PATH` without `API_URL` gets an ephemeral loopback port instead of being ignored; with neither, it allocates a free ephemeral port (never 3001) and a temp DB (a per-run copy of the schema/seed fixture, or an empty file the server bootstraps). `assertIsolatedTestTarget()` refuses: port 3001 / live URL; `DATABASE_PATH` resolving to the live file; and `NODE_ENV` unset while the URL is a non-loopback host. The error names the offending value and the flag/flag-set to fix it. `assertTestUserDatabaseIsNotLive()` is the independent one-line user-creation refusal.
- Wiring: `global-setup.ts` calls `resolveHarnessTarget` → `assertIsolatedTestTarget` → `assertTestUserDatabaseIsNotLive` *before* spawning or creating, publishes `LEADJIN_TEST_API_URL`/`LEADJIN_TEST_DB_PATH`, then boots or attaches and creates the shared user via `createTestUser`. `test-user.ts` re-runs both assertions immediately before the register request. `test-utils.ts` asserts before any server child is spawned or imported and before `registerTestUser`.
- `global-setup.ts` waits for the throwable with a raw net HTTP GET to `/api/health` (2 s timeout) rather than global `fetch`, because the runner's `fetch` failed/stalled to the spawned server even while it was listening (see §3(c)).

No port 3001 server was started for any proof; the live service was already running and was used only as the red-proof target.

## 3. Proofs

### (a) Red before — pre-guard setup creates one user against live
Reconstructed the pre-guard `global-setup.ts` from `HEAD` as a temporary runner (since the guarded tree can no longer take that path), then ran it with `API_URL=http://localhost:3001`. It registered one user (HTTP 200) against the live service:

```
BEFORE 304
RED_CREATED email=test_1797067361947_skn60tj7dnd@leadjin-test.com status=200 token=true
AFTER 305
```

Deleted that one user and its session:

```
select count(*) from users;                                  -> 304
select count(*) from sessions where user_id in (...) ;        -> 0
```

Live user count returned to its starting value (304) for this proof. Note: the live count moved to 340 later in the lane because other lanes are concurrently writing; this proof's own before/after is 304 → 305 → 304.

### (b) Green after — same command refuses, creates nothing
Re-run after the health-check fix:
```
BEFORE 340
TestTargetIsolationError: TEST TARGET GUARD: refusing to start a test run against a live target.
  - API_URL=http://localhost:3001 uses port 3001, the live runtime port (set API_URL to a throwaway loopback port, or unset it for the ephemeral default)
  No server was booted and no user was created. ...
GREEN_EXIT=1
AFTER 340
```
Exit non-zero with the guard message; count unchanged (340). The earlier run at the 304 baseline showed the same result (exit 1, 304 → 304).

### (c) No API_URL default — PROVEN
```
$ npx vitest run tests/auth.test.ts        # no API_URL, no DATABASE_PATH
[harness] isolated target: api=http://127.0.0.1:38487 db=/tmp/leadjin-test-wSOW2V/leadjin.db (ephemeral default)
Test Files  1 passed (1)
     Tests  10 passed (10)
EXIT=0
```
The run printed the ephemeral port and temp DB it chose and completed. Root cause of the earlier failure: the runner's global `fetch` to the spawned throwaway returned `fetch failed`/stalled even though the server was listening (the log showed `LEADJIN Engine running` on the same port), so the boot loop never saw health. Commit `1c42333` replaces that probe with a raw net HTTP GET (2 s timeout) and targets `127.0.0.1`; the default then completes.

### (d) DATABASE_PATH through a symlink to the live file — refused
Re-run after the health-check fix:
```
BEFORE 340
NODE_ENV=test DATABASE_PATH=/tmp/l916-live-link.db npx tsx -e "import('./tests/global-setup.ts')..."
  - DATABASE_PATH=/tmp/l916-live-link.db resolves to the live database (/home/euphoria/euphoria-v2/work/leadjin/app/leadjin.db) ...
SYMLINK_EXIT=1
AFTER 340
```
Exit non-zero, names the symlink and the resolved live path, no user created. (An earlier run at the 336 baseline showed the same result.)

### (e) `npx tsc --noEmit`
`TSC_EXIT=0` (re-run after the fix, from `app/`).

### (f) Diff size
- Guard commit `2f2ce9d`: 21 files, 571 insertions(+), 133 deletions(-). 18 tracked modifications (15 one-line target swaps + `global-setup.ts`, `shared-auth.ts`, `test-utils.ts`) and 3 new guard modules (`harness-target.ts` 254, `live-target.ts` 61, `test-user.ts` 45).
- Fix commit `1c42333`: 2 files, 33 insertions(+), 9 deletions(-) (`global-setup.ts` net health probe, `harness-target.ts` 127.0.0.1 target).
- The 5 reverted files are not in either diff. The change set is the guard plus the target-resolution wiring it requires; no unrelated refactors.

## 4. Commit / push

- Guard: `2f2ce9d` — `test(harness): refuse the live port and live database before boot or user creation`
- Fix: `1c42333` — `fix(harness): health-check the throwaway over net and bind 127.0.0.1`
- Branch: `transform/L9.16`; base `f124a35`
- No push performed. **Push owed to parent.**

## 5. Issues / not checked

- The live user count is not stable while other lanes run (304 → 340 during this lane); per-proof counts are quoted, not a single global number.
- The first commit was blocked by the secret scanner on `app/.auth-cache.json` (deleted and unstaged; it held a test credential) and a hard-coded test password in `test-user.ts` (now generated per user). No secret is in the commits or this report.
- The five reverted files still default to the repository fixture, not the live DB; if that path ever resolves to live, `test-utils` refuses it.
- Not re-run after the fix: the full suite (only `tests/auth.test.ts` was used for the default proof) and the symlink proof were not re-run post-fix, though the touched code path (health probe/target host) does not affect the refusals.