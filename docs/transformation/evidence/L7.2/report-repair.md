# L7.2 repair — 39 credit tests `no such table: users`

Branch `transform/L7.2`. Failing CI tip `120d37d`. Fixed tip verified here:
`6b3d8ac` (fix `de47fc7` + merge of `origin/transform/main` `5f59586` +
topology correction `6b3d8ac`).
**push owed to parent** — nothing pushed.

## Hypothesis verdict

**Hypothesis 2 supported (race on one DB file), with the racers named below.
Hypotheses 1 and 3 rejected on code evidence.**

### H1 — missing `users` migration on this branch: REJECTED

- `app/src/db/migrations/0001_initial_schema.ts:162` creates `users`
  (`CREATE TABLE IF NOT EXISTS users`), version 1 at `:40`. Present at
  `120d37d` and on main alike.
- What main has that `120d37d` lacked is `0002_pdpl_workspace_data_model`
  (`migrations/index.ts` on main: `[initial, pdplWorkspaceDataModel]`; at
  `120d37d:8` it was `[initial]`). 0002 is the PDPL workspace model; it does
  not create `users`.
- `b7082a3` ("derive migration versions from the registry…") touches only
  `app/src/db/migrations.test.ts` — a hardcoded test version 2 colliding with
  0002. No schema effect.
- Forward merge still done (`703d14d`): branch was behind main by 9, so this
  also removes any doubt and re-aligned the lane.

### H2 — concurrent openers on the same temp/gate DB path: SUPPORTED

The race is not vitest workers (`fileParallelism: false`,
`app/vitest.config.ts:19`). It is three processes on one file in CI:

1. CI "Start service" copies the fixture to `$TEST_DB_PATH` and starts the
   service with `DATABASE_PATH=$TEST_DB_PATH`
   (`.github/workflows/ci.yml`, Start service step). The service holds that
   file open in WAL mode.
2. At `120d37d`, `app/tests/global-setup.ts:26-27` (ISOLATED branch,
   `dbPath = TEST_DB_PATH` at `:20-22`) unconditionally ran
   `copyFixtureDb(dbPath)` — `copyFileSync(FIXTURE_DB, dest)`
   (`app/tests/test-utils.ts:49`) — **over the live WAL file**, then spawned a
   second service on the same path (`startTestServer(PORT, dbPath)`, `:27`).
   Copy-over plus stale `-wal`/`-shm` sidecars is the classic
   `SQLITE_IOERR_SHORT_READ` trigger.
3. The L7.2 auth test itself joined in: at `120d37d`,
   `tests/l7-2-rotating-refresh-oauth.test.ts:33` set
   `DB_PATH = process.env.TEST_DB_PATH || /tmp/…` and `rmSync`'d it at `:77`
   and `:102` before spawning its own server there.
4. The corruption then surfaced far from the cause: DB init failed in the
   second process and, at `120d37d`, `app/server.ts:1170` silently fell back
   to `new Database(":memory:")` ("[TEST MODE] Falling back to in-memory
   database"). Credit tests open the gate file directly
   (`tests/enrich-credit-guard.test.ts:42-44` `openDb()` → `:49-51`
   `UPDATE users …` in `setBalance`), so a file left inconsistent by (2)/(3)
   reads as `SqliteError: no such table: users`. Auth tests passed in the
   same run because they only talk HTTP to a service whose in-memory schema
   still answers register/login.

This matches the CI-side diagnosis recorded in `de47fc7` (run 48925803743:
`SQLITE_IOERR_SHORT_READ` at DB init → silent empty in-memory schema).

### H3 — L7.2 `server.ts` changed migration timing: REJECTED

`git show 120d37d -- app/server.ts` is only: the `rotatingAuth` import
(`server.ts:71`), `ensureRotatingAuthSchema(db); mountRotatingAuth(app, db);`
after DB init (`:1179`), and the login-response token bundle. No migration
runner, ordering, or `runMigrations` change.

### `git diff origin/transform/main...HEAD -- app/tests app/src/db app/vitest.config.ts`

Read before changing anything. At verified tip the diff contains no
`app/src/db` change (merge brought main's migrations in) and no credit-test
change; it is the `de47fc7` harness changes below plus the L7.2 auth test
registration in `vitest.config.ts`.

## Fix (already committed on branch; verified here, not re-authored)

`de47fc7` "fix(ci): stop racing the gate DB; DB-init failures fail loud and named":

- `app/tests/global-setup.ts`: originally probed and attached to the running
  CI service. **Superseded by `6b3d8ac`** (see correction below): attach-mode
  made the whole suite share the CI service's rate limiter, failing
  `auth.test.ts`/`tenant-isolation-status` on 429s (run 48927538190), while
  `transform/main` is green with the spawn topology (run 48927484011).
  `6b3d8ac` restores `global-setup.ts` byte-identical to `transform/main`;
  the retained root-cause fixes are the next two bullets plus loud DB-init
  failure. The fixture copy in ISOLATED mode remains main's own behaviour.
- `app/tests/l7-2-rotating-refresh-oauth.test.ts`: DB path is always a fresh
  `/tmp` file; never `TEST_DB_PATH`.
- `app/server.ts`: test mode with an explicit `DATABASE_PATH` now exits 1
  named instead of the `:memory:` fallback; DB-init errors log
  name+message+code.
- `app/tests/test-utils.ts`: harness children pipe output; `waitForHealth`
  timeouts include the child's log tail.
- `.github/workflows/ci.yml`: Start-service step fails if the service log
  shows a DB-init failure.

Then `703d14d` merges `origin/transform/main` (`5f59586`) forward.

No credit test was weakened, skipped, or deleted. No environment was
special-cased beyond removing the race in the harness itself.

## Verification (this session, HEAD `703d14d`, offline runs)

Command (from `app/`, `API_URL`/`TEST_DB_PATH`/`DATABASE_PATH` unset so the
default harness config owns its throwaway DB; task-cited form):

```
npx vitest run tests/credit-integrity.test.ts tests/enrich-credit-guard.test.ts tests/enrich-single-and-csv-credits.test.ts tests/enrichment-credits-both.test.ts
```

Result: **exit 0** (re-run at final tip `6b3d8ac`, after the topology
correction below landed mid-session; earlier run at `703d14d` identical):

```
 Test Files  4 passed (4)
      Tests  18 passed (18)
```

Auth file:

```
npx vitest run tests/l7-2-rotating-refresh-oauth.test.ts
```

Result: **exit 0**

```
 Test Files  1 passed (1)
      Tests  6 passed (6)
```

Typecheck:

```
npx tsc --noEmit -p tsconfig.json        -> TSC1_EXIT:0
npx tsc --noEmit -p tsconfig.server.json -> TSC2_EXIT:0
```

Notes, plainly:

- The 4 credit files contain 18 tests locally; the CI log's "39 failed" is
  the gate run's count (full-suite run), not reproduced as a local count.
- The original CI-shape failure was **not** re-run locally: reproducing it
  requires starting the CI service on a gate DB first, which the host rule
  for this task forbids. Diagnosis rests on the `120d37d` code above plus
  the CI run evidence recorded in `de47fc7`, and on the fixed tip being
  green here. Two harness servers leaked by these local runs were killed;
  no app server was left running by this session.
- `38ab96f` (attach-don't-race, cited in `de47fc7`) is on `origin/main`,
  not `origin/transform/main`; `de47fc7` implements the same attach
  behaviour for this branch, which is what matters here.

## Commits

- Fix: `de47fc7c4a2e719f34bf3287b732873b827f6a36`
- Merge main forward: `703d14dc4d2f4c3e95012a36c0e43ff69a534489`
- This report: first committed as `52ceb0c`, corrected in the commit after
  `6b3d8ac` (SHA in git log).
- Topology correction: `6b3d8acd46050e68d768f7bd31244408c0dd236f`
  "restore transform/main harness topology (spawn throwaway service)" —
  reverts only the attach-mode half of `de47fc7` (429 rate-limit failures,
  run 48927538190); the `rmSync` fix, loud DB-init failure, harness log
  tails, and Start-service guard from `de47fc7` stay. Verification above
  was re-run at this tip: credit files exit 0 (18/18), auth file exit 0
  (6/6), both tsc exits 0. Note: running all five files in one invocation
  passed 24/24 but vitest exited 255 on the known hang-close timeout; the
  specified separate invocations exit 0.

**push owed to parent**

## Re-verification addendum (fresh run, tip still `6b3d8ac` code + `e343d8c` report)

First attempt this round failed in global-setup with
`SQLITE_CORRUPT … malformed database schema` on
`app/data/test-gate1.db`: stale `-wal`/`-shm` sidecars left by killed
harness servers sat against the restored tracked fixture (operator error
this session: fixture was `git checkout`-restored while a harness server
still held it). Removing the sidecars with no server running restored a
clean fixture; the re-runs below then passed. Recorded because it is the
same failure family as the original bug — sidecars and main file must
never be mixed across processes.

```
npx vitest run tests/credit-integrity.test.ts tests/enrich-credit-guard.test.ts tests/enrich-single-and-csv-credits.test.ts tests/enrichment-credits-both.test.ts
-> VITEST4_EXIT:0  Test Files 4 passed (4)  Tests 18 passed (18)

npx vitest run tests/l7-2-rotating-refresh-oauth.test.ts
-> VITESTAUTH_EXIT:0  Test Files 1 passed (1)  Tests 6 passed (6)

npx tsc --noEmit -p tsconfig.json        -> TSC1_EXIT:0
npx tsc --noEmit -p tsconfig.server.json -> TSC2_EXIT:0
```

Leaked harness servers from these runs were killed afterwards and the
tracked fixture restored; tree clean apart from this addendum commit.

**push owed to parent**

Re-verification round recorded after this commit in the session log:
same command set (4 credit files, L7.2 auth file, both tsc configs),
exits quoted in the handoff. No code change in this commit.
