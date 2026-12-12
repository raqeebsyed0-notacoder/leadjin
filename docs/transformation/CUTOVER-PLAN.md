# LeadJin L10.4 — production cutover plan

**Status:** plan + guarded script only. No production action was taken while this plan was written.
**Lane:** L10.4 (cutover driver) · **Plan master:** `work/leadjin/docs/transformation/CUTOVER-PLAN.md`
**Committed copy:** `work/leadjin/lane-L10.4/docs/transformation/CUTOVER-PLAN.md` on branch `transform/L10.4` (off `origin/main`)
**Measured:** 2026-12-12 ~11:30 +03 (live counts move; re-run the pre-flight before any window)
**Target SHA:** `553483cd9d58a5d4a80ebd41f89eeeb945cf3dff` (L10.3 tip, includes L10.1)
**Rollback SHA:** `e18d0690e5f6b5c7345d1eb3182d6078a529f0f2` (origin/main)
**Script:** `work/leadjin/lane-L10.4/app/deploy/cutover.sh` (dry-run default; `--execute` needs a verified backup)

> This plan is written for a person under pressure. Section 1 is the quick card. Sections 4–6 are the ordered steps with expected results and stop rules. Section 7 is rollback. Section 9 is the script and what it proves. Nothing here has been run against production.

---

## 1. Quick card (print this first)

**Pre-flight — all must be true before the window opens**

1. Backup verified: `leadjin-20261212T110003.db`, sha256 `e292fe2b45d597d667f4e35ce9932b226487b545e6b983def39f139da3a23436`, `integrity ok`, 53 tables, 220/227/13 users/leads/sessions.
2. Restore rehearsed: PASS on 2026-12-12T10:00Z — restore 0.0058 s + boot + first 200 in 1.572 s (RTO 1.58 s). Rehearsal is not a live drill; do not treat it as one.
3. Disk free: ~149 GB on `/`. The cutover needs under 2 GB (pre-snapshot + retired old files + build).
4. Target `553483c` present locally and published on origin (push/merge first if not). Rollback `e18d069` is `origin/main`.
5. Live: PID `2912402`, cwd `work/leadjin/main-ci/app`, DB fd `work/leadjin/app/leadjin.db` + `-wal` + `-shm`, listening `0.0.0.0:3001`.
6. Public maintenance notice sent; freeze window scheduled; nobody else is deploying/restarting.
7. Backup timer stopped before the app stops (so no backup starts against a half-stopped DB).
8. `work/leadjin/backups/` has the verified backup and free space for the pre-snapshot.

**Window (one stop/start, ~2 min expected; rollback ~1 min)**

| # | Step | Expected | Stop if |
|---|------|----------|---------|
| C1 | Freeze: stop backup timer | timer inactive, app up | a backup is running and will not finish in <1 min; stop it after it finishes, do not kill mid-backup |
| C2 | Stop app | inactive, :3001 free, no db fd | still running after 30 s TERM/99; port still bound → escalate, do not force a half-open process |
| C3 | Pre-snapshot old DB → `/tmp` or `backups/leadjin-pre-cutover-$TS.db` | integrity ok, counts equal live, old schema | integrity/counts mismatch → abort, no code change |
| C4 | Record old SHA/cwd/PID/fds | `e18d069`, clean tree, PID `2912402`, fds on old DB | dirty tree or unexpected PID/cwd → abort and investigate |
| C5 | Tree unification: install pre-snapshot at `main-ci/app/leadjin.db`, retire old trio, remove decoys, write unit drop-in, repoint backup SRC, smoke backup | new DB old schema; drop-in points new path; backup smoke OK | smoke backup fails or drop-in/SRC grep wrong → stop before start, roll back the unit/backup script |
| C6 | Fetch, `checkout --detach 553483c`, gate, build | HEAD == target; `bootColumns.ts` + guard + derived rebuild present; `dist/index.html` | gate/build fails → stop, restore `e18d069`, do not start |
| C7 | WAL: unified → new standalone; old WAL retired with old file | no live WAL deleted; new DB integrity ok | app still running when touching WAL → stop |
| C8 | Start app, wait `/api/health` + `/api/health/ready` 200 | active, both 200 | unit fails or ready not 200 in 30 s → rollback |
| C9 | Boot DDL: rebuild logged (non-lossy) or no-op, no FATAL, schema 1/1/1, counts == pre, fd = new DB, integrity | all pass | any mismatch → rollback |
| C10 | Verify: `/`, login, one tenant-scoped read, one stub send if available, backup smoke | all pass (or "not available" only for send) | login/read/backup smoke fails → rollback |
| C11 | Post-cutover: is-active, ready, fresh `.backup` + integrity, backup.log OK, second boot no rebuild (sandbox proof) | all pass | backup timer fails → P1 fix; repeated failures → rollback |

**Rollback (any C8–C10 failure, or before the next backup/write)**

```
R1  stop app; verify inactive
R2  mv <live db> <live db>.rolled-back-$TS        (keep for forensics, never delete)
R3  install -m 600 <pre> <live db>                (pre = C3 pre-snapshot)
R4  restore backup script SRC and unit drop-in (or remove drop-in and restore old path)
R5  git -C <code parent> checkout --detach e18d069; verify HEAD; npm run build (or restore old dist build)
R6  start; wait /api/health/ready; verify counts == pre, schema old, integrity, fd = live path
R7  if the old code will not boot on the pre-snapshot: stop, restore the retired old trio and the old unit/backup, escalate
```

**Data-loss rule:** rolling back to the pre-snapshot discards any writes made after that snapshot. In the intended window the app is stopped C2→R6, so user writes should be nil; the only writes are the new code's schema DDL. If the new code was started and wrote anything (delayed queue, retry), stop and escalate before restoring — do not silently discard.

**Golden rule:** one window, one restart, one pre-snapshot, one rollback path. If a step fails, stop and use the rollback; do not “fix forward” under pressure unless the cause is unambiguous and the window is still open.

---

## 2. Scope and safety rules

- **Live read-only during this investigation.** No stop, start, restart, unit change, deploy, or port-3001 binding in the investigation session. The live service must stay `active`.
- **Writes only** in `/tmp` and inside the repo. The cutover (when executed by a person) writes the unit drop-in, the backup script SRC, the DB path, and the code checkout; that is the point of the cutover, and it is gated by `--execute` + a verified backup.
- **Never copy the live DB with `cp`.** Always `sqlite3 "<live>" ".backup '<dest>'"` (online backup API). `cp` of a live DB can miss the WAL and produce a stale/inconsistent file.
- **Never delete `-wal`/`-shm` under a running service.** The WAL belongs to the open process.
- **No secrets in output.** Do not print the unit's `Environment` block (`systemctl --user cat`/`show -p Environment` can expose `LEADJIN_ADMIN_SECRET`). The cutover does not need the secret: systemd starts the live service with its own environment; the sandbox supplies a throwaway secret.
- **No push/PR/forge effects** in this lane. The cutover target must be published by its owner before the window; the script verifies the local object and content gate, not that origin has it.
- **Live backup** is the only allowed copy of the live DB in normal operation: the hourly timer plus the pre-snapshot. The pre-snapshot is a separate `.backup` of the old path while the app is stopped.

---

## 3. Re-measured facts

All commands were read-only against the live process/DB. “Live” counts are from a fresh `.backup` copy (never a live `cp`).

### 3.1 The running process

```
$ ps -o pid,lstart,cmd -p 2912402
  PID LSTART                  CMD
2912402 Wed Dec 9 06:58:54 2026 node tsx server.ts

$ readlink /proc/2912402/cwd
/home/euphoria/euphoria-v2/work/leadjin/main-ci/app

$ ls -l /proc/2912402/fd | grep leadjin.db
32 -> /home/euphoria/euphoria-v2/work/leadjin/app/leadjin.db
34 -> /home/euphoria/euphoria-v2/work/leadjin/app/leadjin.db-wal
35 -> /home/euphoria/euphoria-v2/work/leadjin/app/leadjin.db-shm

$ ss -ltnp | grep ':3001'
LISTEN 0 511 0.0.0.0:3001 0.0.0.0:* users:(("MainThread",pid=2912402,fd=37))

$ systemctl --user show euphoria-leadjin.service -p MainPID -p ExecMainStartPID -p Restart -p WorkingDirectory
MainPID=2912402
ExecMainStartPID=2912402
Restart=always
WorkingDirectory=/home/euphoria/euphoria-v2/work/leadjin/main-ci/app
```

- The process **serves `work/leadjin/main-ci/app`** (cwd, unit `WorkingDirectory`, `node tsx server.ts`), not the data tree.
- Its **database is `work/leadjin/app/leadjin.db`** (+ `-wal` 4,136,512 bytes, `-shm` 32,768 bytes), i.e. the code tree and the data tree are **split**.
- The unit's `Environment` includes `PORT=3001` and `DATABASE_PATH=…/work/leadjin/app/leadjin.db`; the full block also contains the admin secret and is **not printed** here. The process fds are the authoritative proof of the DB path.
- The process started **2026-12-09 06:58:54** and has been running since; `work/leadjin/main-ci/app/server.ts` mtime is 2026-12-12 09:41, **after** the process start, so the running code is older than the tree HEAD. Live `sessions` has no `token_hash`, consistent with the running code not having run the L1.5/L10.1 rebuild.

### 3.2 The trees

| Path | Branch / HEAD | Role | Facts |
|---|---|---|---|
| `work/leadjin/main-ci/app` | `main-ci` @ `e18d069` == `origin/main` | **served code** | clean, 0 commits ahead/behind; `server.ts` mtime after process start; has `dist/index.html` (the live frontend shell) |
| `work/leadjin/app` | `archive/live-flat-20261128` @ `5078391` | **data tree** | 313 behind `origin/main`, 20 ahead; flat layout (`server.ts` at root); holds the live DB; `.gitignore` ignores `*.db` |
| `work/leadjin/lane-L10.3/app` | `transform/L10.3` @ `553483c` | **target code** | includes L10.1 (`bootColumns.ts`, migration `0006`, guard) + derived rebuild; has `dist/index.html` from its build |
| `work/leadjin/lane-L10.4/app` | `transform/L10.4` @ `e18d069` | cutover lane | script + plan + report; code is base, not the target |

**Decoys that must not be served:** `work/leadjin/main-ci/app/leadjin.db` (667,648 bytes, 3 users / 0 leads / 3 sessions) and `work/leadjin/main-ci/leadjin.db` (0 bytes). They are in the **served code tree** and one path typo away from serving the wrong data. They are not open fds of PID 2912402.

### 3.3 The live database (fresh `.backup` copy, app running)

```
sqlite3 file:/tmp/l104-copy.db "SELECT (SELECT count(*) FROM users),(SELECT count(*) FROM leads),(SELECT count(*) FROM sessions),(SELECT count(*) FROM email_queue);"
262|22|269|0
```

- Main file 794,624 bytes; WAL 4,136,512 bytes; SHM 32,768; journal mode `wal`; page_count 203 before the latest writes; freelist 0.
- `schema_migrations` exists but has **0 rows**; the running code never calls `runMigrations` (grep 0). Boot adds columns idempotently; the plain restart runs no migrations.
- `sessions` columns: `id, token, user_id, expires_at, created_at`; `token TEXT NOT NULL`, **no `token_hash`**. `password_reset_tokens` has `id, user_id, token, expires_at, used, created_at` (no `token_hash`). `leads` has **no `tenant_id`**.
- Newest user/session `2026-12-12 08:24:29`; newest lead `08:19:03` (at the earlier measurement; the app is idle/ingest-stopped at the time of writing, but counts can move).
- Indexes: `idx_sessions_expires`, `idx_sessions_token`, `sqlite_autoindex_sessions_1` (unique on `token`). No `tenant_id` index (column absent).

### 3.4 Backup lag (why the current backup is not the cutover basis)

| Backup | Users | Leads | Sessions | Max `created_at` | sha256 | Size |
|---|---|---|---|---|---|---|
| `leadjin-20261212T100003.db` | 215 | — | 222 | 06:57:45 | `90351c6d…` (log) | — |
| `leadjin-20261212T110003.db` | 220 | 13 | 227 | 07:18:39 | `e292fe2b45d597d667f4e35ce9932b226487b545e6b983def39f139da3a23436` | 794,624 |
| Live (fresh copy) | 262 | 22 | 269 | 08:24:29 | — | 794,624 + WAL 4.1 MB |

The 11:00 backup is **42 users / 42 sessions / 9 leads behind** the live counters and ~70 minutes behind the newest row. `backup.log` shows OK at 10:00 (690 rows) and 11:00 (705 rows). The backup is valid but **stale**; it is not the pre-cutover basis. The pre-snapshot (C3) must be taken while the app is stopped and is the rollback basis.

### 3.5 Migrations / boot DDL

- Live: 0 applied migrations, no `schema_migrations` rows; the server does not run migrations at boot.
- Target: `src/db/migrations/0006_boot_required_columns.ts` (additive, creates the three columns) and `src/db/bootColumns.ts` (idempotent, adds missing columns/tables in one transaction; skips absent tables), wired after `ensureHashedTokenSchema(db)` and before routes (`server.ts` ~1534–1540). `ensureBootColumns` is safe when the columns exist (no-op).
- L10.3: derived rebuild (`tokenHash.ts` reads `PRAGMA table_info`, copies every source column, verifies every cell/non-null counts/row count in one transaction, drops/renames, recreates indexes from a pre-swap snapshot, refuses triggers/generated/partial indexes/leftover `_l15`, nullable `token` for the rotating writer, UNIQUE relaxed). Second boot is a no-op.
- Rollback SHA `e18d069`: old fixed-shape rebuild (L1.5-era), no `bootColumns.ts`; it rebuilds the sessions/password-reset hashes on boot if the columns exist, and the pre-snapshot is old-schema so it stays consistent.

### 3.6 Restore rehearsal (input, not a live drill)

`work/leadjin/docs/transformation/evidence/restore-rehearsal/report.md`: Verdict PASS, RTO 1.58 s (restore 0.0058 s + boot + first 200 in 1.572 s), backup `leadjin-20261212T100001.db` 790,528 bytes, sha `90351c6d…`, integrity ok, 54 tables, 690 rows. The rehearsal proves the restore/boot path on a copy; it does not prove the live tree unification, the new code path, or the backup-script repoint. The script's dry-run adds those on copies.

---

## 4. Shape decision: same-tree (DB into the served code tree)

**Decision:** make the served code tree the tree that holds the DB. Move the data from `work/leadjin/app/leadjin.db` to `work/leadjin/main-ci/app/leadjin.db`, keep the unit's code tree as the single source of “what is served”, and pin the data path in a unit drop-in so future changes are explicit.

**Why:** the current split is the defect. The served tree contains a stale decoy DB (667,648 bytes, 3 users / 0 leads / 3 sessions) and a zero-byte decoy; the data tree is a flat archive 313 commits behind `origin/main` and is not the code that is served. A deploy copy, a `DATABASE_PATH` typo, or a plain `cp` of the `.db` (dropping the 4.1 MB WAL) can serve the wrong data or lose every write since the last checkpoint. One tree = one answer to “what is serving and what is it writing to”, and the hourly backup can point at the same path the service uses.

**What it requires (file changes):**

1. `work/leadjin/main-ci/app/leadjin.db` — the live DB (new path; `*.db` is gitignored). Retire the old trio `work/leadjin/app/leadjin.db{,-wal,-shm}` as `*.retired-<ts>`; remove/rename the two served-tree decoys (`main-ci/app/leadjin.db`, `main-ci/leadjin.db`) after verifying no process/fd/backup points at them.
2. Unit drop-in `/home/euphoria/.config/systemd/user/euphoria-leadjin.service.d/10-cutover.conf` with `[Service] Environment=DATABASE_PATH=<new path>`; `systemctl --user daemon-reload`. The drop-in overrides the unit's `DATABASE_PATH`; the original unit is untouched. (Do not print the Environment block — it contains the admin secret.)
3. `work/leadjin/ops/backup-leadjin.sh` — repoint `SRC=` to the new path; save the original as `backup-leadjin.sh.pre-cutover`; run one smoke backup before starting.
4. Docs: `work/leadjin/docs/transformation/RESTORE-RUNBOOK.md` and `work/leadjin/docs/RESTORE.md` — update the “live DB”/backup SRC references from the old path to the new path (or parameterize them). The runbook is otherwise unchanged; its abort rules still apply.
5. Guard: the served tree's `.gitignore` already ignores `*.db`; add an operational prohibition **never run `git clean -fdx` in `main-ci/app`** (it would delete the ignored DB), and keep the script's `test -s "$LIVE_DB"` preflight. If the deploy pipeline runs `git clean`, fix the pipeline, not the DB.

**Risks of same-tree (and the mitigation):**

| Risk | Mitigation |
|---|---|
| `git clean -fdx`/deploy copy deletes the ignored DB | prohibition + preflight `test -s` + a pipeline check; the DB is not tracked, so it is not in git history/backups from git |
| Old decoy in the served tree is selected by a path typo | C5 removes/renames both decoys; the cutover verifies the process fd and the backup SRC; the plan requires the fd check after start |
| Backup timer still points at the old path | C5 repoints SRC and runs a smoke backup; the timer is stopped during the window; the next-hour check reads `backup.log` for the new SRC |
| Build outputs `dist/` are untracked; a failed build leaves a partial shell | C6 backs up nothing (git can restore the old code + rebuild) but **stops before start** if the build fails; rollback rebuilds from `e18d069` |
| The served worktree is a git worktree; a branch checkout could move the DB path? No — the path is outside git; but a `git clean`/`reset` could delete untracked `dist`/DB | never `clean`/`reset` in the served tree during the window; checkout by SHA only |
| Two nodes/hosts share the DB path? Not in the current setup; if scaled, the same-tree rule must include the shared volume | out of scope; document if the deployment scales |

**Why not keep the split:** it preserves two trees with divergent code/data, a decoy in the served tree, a WAL that a plain copy drops, and a backup path that can disagree with the service. Every one of those is a one-command way to serve the wrong data or lose writes. The split’s only advantage is avoiding a file move; the file move is a verified `.backup` swap with the app stopped, and the rollback is a restore of the pre-snapshot.

**Why not move the code into the data tree:** the data tree is a flat pre-restructure archive 313 commits behind `origin/main` with 20 of its own commits; checking out the target there restructures the tree (root → `app/`), risks tracked/untracked data files, and changes more than the DB path. Moving the DB keeps the current served layout (`main-ci/app`) and is the smaller, more reversible change.

---

## 5. Pre-flight (P1–P12) — before the window

Each step: action, expected, stop rule. Re-run all of them immediately before the window; do not trust earlier measurements.

- **P1 Backup verified.** Take or use the newest backup; `sha256sum` it, `sqlite3 <backup> "PRAGMA integrity_check;"`, count tables/rows, and confirm `backup.log` has an OK line for it. Expected: sha matches the log, integrity `ok`, counts plausible, size > 0. Stop: any mismatch, corrupt file, or missing log line → abort, no window.
- **P2 Restore rehearsed.** The 2026-12-12T10:00Z rehearsal is PASS (RTO 1.58 s). If the runbook/rehearsal is older than the current schema or the backup has changed, re-rehearse on a copy. Expected: restore + boot + first 200 within the rehearsed RTO. Stop: no PASS for the current backup/schema → abort.
- **P3 Disk space.** `df -h /` and check free > pre-snapshot + retired old trio + build + logs (>2 GB headroom; ~149 GB now). Expected: comfortable headroom. Stop: less than 5 GB free → abort/freespace.
- **P4 Target and rollback SHAs.** `git -C <code parent> rev-parse --verify "$TARGET^{commit}"` and `git cat-file -e "$ROLLBACK^{commit}"`; confirm `553483c` is the L10.3 tip and contains `bootColumns.ts`, the guard, and the derived rebuild (the script's gate is the runtime check; the plan requires the owner to confirm). Confirm the target is published on origin (push/merge first if not). Expected: both SHAs present, target is the intended fix. Stop: missing target/rollback, or the target is not the L10.3 tip → abort.
- **P5 Live process identity.** PID `2912402`, cwd `main-ci/app`, fds on `app/leadjin.db{-wal,-shm}`, listening `:3001`, unit active, `Restart=always`. Expected: matches section 3.1. Stop: PID/cwd/fds/port differ → abort and re-measure; do not cut over to a different process than the one you recorded.
- **P6 Live schema/counts.** Fresh `.backup` copy: counts 262/22/269/0 (or the then-current), old schema 0/0/0, no `schema_migrations` rows. Expected: matches section 3.3. Stop: counts/schema differ from the recorded baseline in a way you cannot explain → abort; record the actual numbers in the window log.
- **P7 Backup lag awareness.** The 11:00 backup is ~42/42/9 behind and ~70 min behind the newest row. Expected: you know the RPO and that the pre-snapshot (C3), not the hourly backup, is the rollback basis. Stop: no pre-snapshot path/space → abort.
- **P8 Unit/backup script current state.** Read (do not print the Environment block) the unit `WorkingDirectory`, `MainPID`, `Restart`; confirm the backup script's `SRC` is the old path and that `backup-leadjin.sh.pre-cutover` does not already exist (if it does, stop and use the existing one). Expected: old path, no cutover artifacts. Stop: a previous cutover drop-in/SRC exists → abort, reconcile before a new window.
- **P9 Freeze coordination.** Maintenance notice sent; no other deploy/restart/backup manual run; the window start/end agreed; the decision-maker present. Expected: all clear. Stop: another deploy/restart in progress or the notice not sent → abort.
- **P10 Rollback readiness.** `e18d069` present; the pre-snapshot will be at a known path; the rollback commands are printed (section 7); the old trio is retained; the team knows the data-loss rule. Expected: rollback ready. Stop: rollback SHA missing or pre-snapshot path unknown → abort.
- **P11 Build/frontend.** `npm run build` works from the target in a sandbox (the dry-run proves it on a copy; the live build is C6). Expected: build green in the sandbox. Stop: build fails in the sandbox → abort before the window.
- **P12 Stray processes/ports.** No other process listening on `:3001`; no leftover sandbox/test server on 3001; the debug server from lane-L8.8 (if present) is on a different port and not used. Expected: clean. Stop: anything else on 3001 → abort.

---

## 6. Cutover steps (C1–C11), ordered, idempotent, reversible

Convention: `$ROOT=/home/euphoria/euphoria-v2`, `$LIVE_CODE=$ROOT/work/leadjin/main-ci/app`, `$OLD_DB=$ROOT/work/leadjin/app/leadjin.db`, `$LIVE_DB=$LIVE_CODE/leadjin.db`, `$SERVICE=euphoria-leadjin.service`, `$BACKUP_TIMER=euphoria-leadjin-backup.timer`, `$TARGET=553483cd9d58a5d4a80ebd41f89eeeb945cf3dff`, `$ROLLBACK=e18d0690e5f6b5c7345d1eb3182d6078a529f0f2`, `$TS=$(date -u +%Y%m%dT%H%M%SZ)`, `$PRE=$ROOT/work/leadjin/backups/leadjin-pre-cutover-$TS.db`, `$RUN=$ROOT/work/leadjin/backups`.

### C1 — Freeze and stop the backup timer
- **Action:** announce the window; `systemctl --user stop "$BACKUP_TIMER"`.
- **Expected:** timer inactive; app still up; last `backup.log` line OK.
- **Stop/Abort:** if a backup is running and will not finish in <1 min, let it finish or stop it after it finishes (do not kill a mid-backup SQLite write); if the timer cannot be stopped, abort. Reversible: start the timer after C11 or on rollback.

### C2 — Stop the app
- **Action:** `systemctl --user stop "$SERVICE"`; loop up to 30 s until `is-active` != active, `:3001` free, and no PID has the DB fds.
- **Expected:** inactive; port free; fds closed; no writes.
- **Stop/Abort:** still active after TERM→99, or port still bound, or a process still has the DB fds → **STOP and escalate**; do not leave a half-open process writing. If a `kill -9` was needed, note the WAL; SQLite recovers on the next open, but the app must be gone before C3. Reversible: start in C8 (or R7 on rollback).

### C3 — DB pre-snapshot (the rollback basis)
- **Action:** `sqlite3 "$OLD_DB" ".timeout 20000" ".backup '$PRE'"`; then `sha256sum "$PRE"`, `sqlite3 "$PRE" "PRAGMA integrity_check;"`, counts/rowids/schema (`sessions.token_hash` 0, `password_reset_tokens.token_hash` 0, `leads.tenant_id` 0, `schema_migrations` 0), and the old file's trio sizes.
- **Expected:** integrity `ok`; counts equal the P6 live counts (262/22/269/0 at measurement); old schema 0/0/0; `PRE` is a single self-contained file (no live WAL dependency); size reasonable (<1 GB).
- **Stop/Abort:** integrity fail, counts differ from the live copy taken at the same time, schema not old, or `PRE` empty/0 bytes → **abort, no code change**; delete `PRE` and re-take after fixing the cause. Do not proceed with a snapshot you cannot restore. Reversible: `PRE` is a copy; deleting it after the window is fine only after the post-checks and retention policy; during the window keep it for rollback.

### C4 — Record the old state
- **Action:** `git -C "$LIVE_CODE/.." rev-parse HEAD` (expect `e18d069…`); `git -C "$LIVE_CODE" status --porcelain` (expect clean except ignored `dist/`/DB); `systemctl --user show "$SERVICE" -p MainPID -p ExecMainStartPID -p Restart`; `readlink /proc/$PID/cwd`; `ls -l /proc/$PID/fd | grep leadjin.db`; `sha256sum` the old DB (optional, for the record).
- **Expected:** code `e18d069`, clean tree, PID `2912402`, cwd `main-ci/app`, fds on `app/leadjin.db{-wal,-shm}`.
- **Stop/Abort:** HEAD != `e18d069`, dirty tree (non-ignored), different PID/cwd/fds, or the unit is not the expected unit → **abort and investigate**; do not cut over to a tree/process you did not record. Reversible: record only.

### C5 — Tree unification (the shape change)
Order matters: install the pre-snapshot at the new path, verify, then retire the old trio, then fix the unit/backup, then smoke backup. Do not start the app until the backup smoke passes.

1. **Install:** `install -m 600 "$PRE" "$LIVE_DB"` (or `cp` from `PRE`; it is a verified copy, not the live file). **Expected:** `LIVE_DB` exists, integrity ok, counts equal `PRE`, old schema 0/0/0. **Stop:** `install`/verify fails → abort before touching the old path.
2. **Retire old trio:** `mv "$OLD_DB" "$OLD_DB.retired-$TS"`; `mv "$OLD_DB-wal" "$OLD_DB.retired-$TS-wal"`; `mv "$OLD_DB-shm" "$OLD_DB.retired-$TS-shm"` (keep the trio for forensics; the primary rollback uses `PRE`, not the old trio). **Expected:** old trio present under the retired suffix; `LIVE_DB` intact. **Stop:** any `mv` fails or the old trio is incomplete → restore what moved (`mv` back), abort. Do not delete the old trio.
3. **Remove/rename decoys:** `mv "$LIVE_CODE/leadjin.db" "$LIVE_CODE/leadjin.db.stale-$TS"` (if present) and `mv "$LIVE_CODE/../leadjin.db" "$LIVE_CODE/../leadjin.db.empty-$TS"` (if present and zero/short). Confirm no fd/backup/unit points at them. **Expected:** only `LIVE_DB` remains as a DB in the served tree (plus retired files outside the tree if you prefer). **Stop:** a decoy is open by a process or referenced by the backup script → abort.
4. **Unit drop-in:** write `/home/euphoria/.config/systemd/user/euphoria-leadjin.service.d/10-cutover.conf` with `[Service]` and `Environment=DATABASE_PATH=$LIVE_DB` (only that key; do not rewrite the whole Environment; do not print it). `systemctl --user daemon-reload`. **Expected:** the drop-in exists and contains the new path; `systemctl --user show "$SERVICE" -p MainPID` still shows the old PID (stopped; the new PID after start). **Stop:** the drop-in/SED is wrong, or daemon-reload fails → restore the old unit state (`rm` the drop-in, daemon-reload) and abort; the app is stopped, so no user impact beyond the window.
5. **Backup SRC:** `cp -p "$BACKUP_SCRIPT" "$BACKUP_SCRIPT.pre-cutover"`; replace the `SRC=` line with `SRC="$LIVE_DB"` (use the exact assignment the script uses — confirm with `grep '^SRC='` before editing). **Expected:** `grep '^SRC='` shows the new path; the `.pre-cutover` copy exists. **Stop:** no `SRC=` line, or the grep after edit is wrong → restore the backup script from `.pre-cutover`, abort.
6. **Smoke backup:** `bash "$BACKUP_SCRIPT"`. **Expected:** an OK line in `backup.log`; the new backup has the pre-snapshot counts (262/22/269/0) and integrity ok. **Stop:** smoke backup fails or the log shows the old path/counts → restore the unit/backup script, abort **before C8** (the app is still stopped). This is the last cheap chance to fix the data/backup path.

**Idempotent/reversible:** C5 is a file swap; if interrupted, stop and use the rollback (R) — the old trio and `PRE` are intact. Do not re-run C5 after the old trio is retired and `PRE` is gone; re-take a fresh pre-snapshot only with the app stopped and the old data still available (or restore the old trio first).

### C6 — Code update (by SHA, never a branch)
- **Action:**
  ```
  git -C "$LIVE_CODE/.." fetch --quiet origin
  git -C "$LIVE_CODE" rev-parse --verify "$TARGET^{commit}"
  git -C "$LIVE_CODE" checkout --detach "$TARGET"
  test "$(git -C "$LIVE_CODE" rev-parse HEAD)" = "$TARGET"
  ```
  If the SHA is not present after fetch, fetch the branch that has it (`git fetch origin refs/heads/transform/L10.3:refs/remotes/origin/transform/L10.3`) and retry the SHA; **never** `git checkout transform/L10.3` (a branch move would make “the deployed SHA” ambiguous).
- **Gate (all must pass; if any fails, STOP and restore `e18d069`):**
  - `test -f "$LIVE_CODE/src/db/bootColumns.ts"`
  - `grep -q "ensureBootColumns" "$LIVE_CODE/server.ts"`
  - `grep -q "deriveReplacementTableSQL" "$LIVE_CODE/src/services/tokenHash.ts"`
  - `grep -q "assertRebuildIntegrity" "$LIVE_CODE/src/services/tokenHash.ts"`
  - `test -f "$LIVE_CODE/src/db/migrations/0006_boot_required_columns.ts"`
  - `test -f "$LIVE_CODE/dist/index.html"` after build (see below)
- **Build:** `cd "$LIVE_CODE" && npm run build` (frontend `dist`; the unit runs `tsx server.ts`, so the server build is not required at runtime, but run `npm run build:server` if the unit/CI uses compiled JS; the gate is `dist/index.html`). **Expected:** build green; `dist/index.html` exists. **Stop:** build fails → do not start; the old code is recoverable via `git checkout --detach $ROLLBACK` and a rebuild; abort if you cannot restore a known-good build.
- **Expected after C6:** HEAD == `$TARGET`, gate passes, `dist/index.html` present, the tree is at a detached SHA (record it). **Stop:** HEAD != target, gate fails, build fails → stop; restore `$ROLLBACK` (detached) and rebuild; do not start unbuilt/unverified code. Reversible: checkout `$ROLLBACK`, rebuild; `PRE` and the old trio are untouched.

**Note on “same-tree” and git:** the DB is gitignored and outside the checkout; checking out a SHA does not move it. The drop-in (C5) is what points the service at it. If a deploy pipeline checks out a branch or runs `git clean`, it can delete the ignored DB — the guard is the prohibition/preflight, not git.

### C7 — WAL handling
- **Unified (this cutover):** `LIVE_DB` is a standalone `.backup` copy; it has no live WAL/SHM (the `.backup` is consistent). The old `-wal`/`-shm` belong to the retired old trio and are retired with it. **Do not** copy the old WAL into `LIVE_DB` (the `.backup` already includes committed content; a WAL replay onto a different file/header can corrupt or double-apply). Check `LIVE_DB-wal`/`-shm` do not exist or are empty/0; if a `-wal` exists from the copy, checkpoint/verify before start (`sqlite3 "$LIVE_DB" "PRAGMA wal_checkpoint(TRUNCATE);"` only with the app stopped).
- **Code-only (if you choose to keep the split):** do **not** `cp` the live DB; use the pre-snapshot as the rollback basis and leave the live WAL alone. The running app's WAL is not a backup. Never delete the WAL while the app runs.
- **Expected:** no live WAL deleted; the new DB integrity ok; the old trio retired with its WAL/SHM. **Stop:** app still running when touching WAL/SHM, or the new DB has an unrecoverable WAL/integrity issue → stop/rollback. Reversible: restore the old trio with its WAL/SHM (before any start).

### C8 — Start and health
- **Action:** `systemctl --user start "$SERVICE"`; wait up to 30 s for `is-active` == active, `curl -fsS localhost:3001/api/health` 200 and `/api/health/ready` 200 (`ready: true`); check `journalctl --user -u "$SERVICE" -n 100`.
- **Expected:** active; both health endpoints 200; the log shows the boot DDL/rebuild or no-op and no `FATAL`/integrity refusal; the process PID is new and its cwd is `main-ci/app`.
- **Stop/Abort:** unit fails to start, health not 200 in 30 s, or the log shows FATAL/integrity refusal → **rollback (R)**. Do not assume `Restart=always` means healthy; check the actual PID/port/log. If the unit is crash-looping, stop it before R to avoid a loop writing to the DB. Reversible: stop + R.

### C9 — Boot DDL / integrity / counts / fd
- **Action:** snapshot the new DB with `.backup` (never `cp`); check `integrity_check`, counts, and schema:
  - `sessions.token_hash` present/non-null-able as the target defines (expected 1 for the column), `password_reset_tokens.token_hash` 1, `leads.tenant_id` 1; `schema_migrations` has the applied target migrations (or the boot DDL applied them); `sessions` column count > 5.
  - counts equal the C3 pre-snapshot (262/22/269/0 at measurement) — the L10.3 rebuild is non-lossy; any count difference is a stop.
  - `journalctl` shows the L10.3 rebuild line (or “no rebuild” on a second boot) and no FATAL; L10.1’s bootColumns logs added/no-op.
  - `/proc/$NEWPID/fd` shows the DB on `$LIVE_DB` (not the old path); `ss` shows `:3001` on the new PID.
- **Expected:** all pass; schema 1/1/1; counts == pre; fd == new path; integrity ok.
- **Stop/Abort:** any count/schema/fd/integrity mismatch, FATAL, or the process not holding the new DB → **rollback (R)**. A boot that is slow but eventually ready is not a failure if health/ready pass and counts match; a boot that loops or refuses is. Reversible: stop + R.

### C10 — Functional verify (login, tenant read, optional send, backup smoke)
- **Action:**
  - `curl -fsS localhost:3001/` → 200 (frontend shell).
  - Login: `POST /api/auth/login` with a known-good account (credentials from the vault, never printed); expect 200 + a token/cookie. Then one tenant-scoped read (MCP `list_leads` with the workspace token, or the product's API equivalent) for a known workspace and assert the result contains that workspace's leads and not another tenant's. If the exact MCP path/params are not at hand, use the product's authenticated read; the requirement is a tenant-scoped read, not a specific transport.
  - Send: if a stub mode is available, send one message to a sandbox address in stub mode and record the queue row; if not available, record “not available” and do not fake it.
  - Backup smoke: `bash "$BACKUP_SCRIPT"` → OK line with the new SRC and the new counts.
- **Expected:** `/`, login, tenant read, and backup smoke pass; send passes if available. If login/read/backup smoke fails → **rollback (R)** (or fix forward only if the cause is unambiguous and the window is open; default rollback). Send failure alone: investigate; if it is a config/stub issue not data/schema, you may keep and fix, but record it; if it suggests data loss, roll back. Reversible: R.

### C11 — Post-cutover and next hour
- **Action:**
  - `systemctl --user is-active "$SERVICE"` → active; `curl -fsS localhost:3001/api/health/ready` → ready true.
  - Fresh `.backup` of `$LIVE_DB` → `integrity_check ok`; counts match the post-cutover snapshot; the backup is a single file.
  - `tail -50 "$ROOT/work/leadjin/backups/backup.log"` → an OK line with the new SRC and the new path; the hourly timer is running (`systemctl --user is-active "$BACKUP_TIMER"`).
  - Second boot no-op: if the window allows a planned restart, restart and confirm the log shows no rebuild line (L10.3 no-op) and counts/schema unchanged; if not, the sandbox dry-run proves the no-op and the next deploy's boot is the live check. The task's “second boot no-op” is proven by the script's sandbox rollback/cutover cycle; on live, a restart is optional and should be scheduled, not forced in the window.
  - Record the final SHA, DB path, counts, backup sha, and the outcome in the L10.4 report/board.
- **Expected:** service active, ready, backup OK with the new SRC, counts stable, no rebuild on the second boot (or the sandbox proof stands). **Stop:** the hourly backup fails or shows the old path → P1 fix immediately; repeated boot failures/count drift → rollback if before the next backup/write, otherwise escalate with the pre-snapshot and the new DB kept for forensics. Reversible: R (before the next backup/write) or a controlled restore with data-loss approval.

---

## 7. Rollback (R1–R8) — exact commands, when, and data loss

**When:** any C8–C10 failure, or a pre-start C5/C6 failure before the app starts (use the pre-start branch below), or a decision to abandon the cutover. The decision window is **before the next hourly backup / before any new user write**; after that, rolling back to the pre-snapshot discards writes and needs data-loss approval. If the new code was started and wrote (delayed queue, retry), stop the app and escalate before restoring.

Primary rollback (unified path, old SHA + pre-snapshot; the unit still points at the new path):

```
R1  systemctl --user stop "$SERVICE"
    # verify inactive, :3001 free, no pid with the new DB fd
R2  mv "$LIVE_DB" "$LIVE_DB.rolled-back-$TS"          # keep for forensics; never delete
R3  install -m 600 "$PRE" "$LIVE_DB"                   # pre = C3 pre-snapshot
R4  sqlite3 "$LIVE_DB" "PRAGMA integrity_check;"        # expect ok
    # restore the backup script and unit:
    cp -p "$BACKUP_SCRIPT.pre-cutover" "$BACKUP_SCRIPT"
    # primary: keep the drop-in (new path) and the pre-snapshot at the new path;
    # optional split restore: remove the drop-in, daemon-reload, and restore the old trio:
    #   rm -f /home/euphoria/.config/systemd/user/euphoria-leadjin.service.d/10-cutover.conf
    #   systemctl --user daemon-reload
    #   mv "$OLD_DB.retired-$TS" "$OLD_DB"; mv "$OLD_DB.retired-$TS-wal" "$OLD_DB-wal"; mv "$OLD_DB.retired-$TS-shm" "$OLD_DB-shm"
R5  git -C "$LIVE_CODE/.." fetch --quiet origin
    git -C "$LIVE_CODE" checkout --detach "$ROLLBACK"
    test "$(git -C "$LIVE_CODE" rev-parse HEAD)" = "$ROLLBACK"
    cd "$LIVE_CODE" && npm run build                    # rebuild dist for the old code
R6  systemctl --user start "$SERVICE"; wait for /api/health and /api/health/ready 200
R7  verify: counts == C3 pre, schema old (0/0/0 on the restored file; the old code may not rebuild),
    integrity ok, fd == "$LIVE_DB", / 200, login/tenant read if available
R8  if the old code will not boot on the pre-snapshot: stop; restore the retired old trio and the old
    unit/backup (or the pre-cutover unit state); escalate; do not force a start.
```

**Pre-start branch (C5/C6 failure before C8):** the app is still stopped; do not run R1. Restore the old unit/backup (remove the drop-in, daemon-reload, restore `backup-leadjin.sh` from `.pre-cutover`), move the old trio back (or leave it retired and start the old code on a copy of `PRE` at the old path if you prefer), checkout `$ROLLBACK`, rebuild, start, verify. The goal is the old code on the old schema, at whichever path the unit points; the pre-snapshot is the data.

**Data loss:** rolling back to `PRE` discards any writes after the pre-snapshot. In the intended window the app is stopped C2→R6, so user writes should be nil; the only writes are schema DDL. If the new code ran and wrote (queue/retry), stopping the app and escalating is required before R3; do not silently discard. The new DB (`*.rolled-back-$TS`) is kept for forensics and possible partial recovery; do not delete it until the incident is closed.

**Idempotent/reversible:** R2 keeps the new DB; R3 restores `PRE`; R4 restores the backup script/unit; R5 restores the old SHA and builds; R6/R7 verify. If R7 fails, use the pre-start branch or the old trio; do not loop restarts with `Restart=always` while diagnosing.

---

## 8. Abort / escalation table

| Condition | Action | Why |
|---|---|---|
| P1–P12 fails | No window; fix; re-run | cutting over on a bad baseline is the main risk |
| C3 snapshot integrity/counts/schema bad | Abort; no code change; re-take | the rollback basis must be trustworthy |
| C5 smoke backup fails | Stop/restore unit+backup; abort before C8 | the hourly backup must cover the new path before live traffic |
| C6 gate/build fails | Stop; restore `e18d069`; rebuild; do not start | never start unbuilt/unverified code |
| C8/C9 FATAL, count/schema/fd mismatch | Rollback R | the new code/DB is not the verified state |
| C10 login/tenant read/backup smoke fails | Rollback (or fix forward only if unambiguous and window open; default rollback) | functional verification is the acceptance test |
| Backup timer fails after start | Fix immediately; P1; rollback if the data path is wrong | a silent backup gap is a recovery risk |
| Repeated boot failures / crash loop | Stop the unit; keep the new DB + PRE; rollback or escalate | don’t loop-restart into the DB |
| Any doubt / unexpected process on :3001 / another deploy | Stop; escalate | one writer/one window |

---

## 9. The script: `deploy/cutover.sh`

**Location:** `work/leadjin/lane-L10.4/app/deploy/cutover.sh` (executable, `bash -n` clean). **Default is `--dry-run`.**

```
./cutover.sh --dry-run --target-sha 553483c --rollback-sha e18d069
./cutover.sh --execute --i-have-a-backup <verified-backup.db> \
             --target-sha 553483c --rollback-sha e18d069
```

**Guards**
- `--execute` without `--i-have-a-backup <path>` → prints `REFUSED: --execute requires --i-have-a-backup <path>.` and exits **2**. No backup flag = no production action.
- `--execute` verifies the backup before any live action: exists, non-empty, sha256 matches a `backup.log` OK line for that basename (or `--expected-sha256`), `PRAGMA integrity_check` ok, table count plausible. If verification fails → abort, exit 1, no stop/start/unit/DB change.
- `--execute` requires `--target-sha` and `--rollback-sha`; both must exist in the repo (`rev-parse --verify`), the target must pass the content gate (`bootColumns.ts`, `ensureBootColumns`, `deriveReplacementTableSQL`, `assertRebuildIntegrity`, migration `0006`), and the rollback must be the old SHA. If any is missing → abort before the stop.
- `--dry-run` never calls systemctl and never takes a live lock. It replaces the live process with a sandbox on an ephemeral port, uses copies (`.backup` of the old DB, old SHA code), and prints the live commands as `[would run]` / `[live: …]`.
- On any failed verification in `--execute`, the script auto-rolls back (stop, move the new DB aside, restore the pre-snapshot, restore the backup script/unit, checkout the rollback SHA, start, verify) and exits non-zero. If `--rollback-sha` is not supplied, it stops after the failed verification and prints the manual rollback commands instead of guessing.
- The script does not print secrets; it does not handle credentials (login/MCP/send are SKIP with an operator step unless `--login-file`/`--workspace-token-file` are supplied; there is no send endpoint in the script). It does not run a live restore drill; the restore rehearsal is the input.
- The dry-run includes a **rollback proof**: after the sandbox cutover/verify, it restores the pre-snapshot, checks out the rollback SHA, starts, and asserts counts/schema/integrity — so the script proves the rollback path, not just the forward path.

**Dry-run proof (quoted, exit 0):**

```
== PREFLIGHT
  PASS  live process readable: pid=2912402 cwd=.../main-ci/app db=.../app/leadjin.db
  PASS  dry run is copy-only: no systemctl calls, no live writes, live process untouched
  PASS  backup gate: sha256=... integrity=ok tables=53  (the dry-run uses a copy)
...
== START AND BOOT DDL
  PASS  service up; first /api/health 200 and /api/health/ready 200
  PASS  legacy sessions rebuild logged (non-lossy path)
  PASS  no FATAL / integrity refusal in boot
== VERIFY
  PASS  health ok; ready true
  PASS  GET / 200
  PASS  integrity ok: post-cutover snapshot (1015808 bytes)
  post-cutover: sessions.token_hash=1 password_reset_tokens.token_hash=1 leads.tenant_id=1
  PASS  schema columns present on post-cutover
  PASS  row counts on post-cutover: 262|22|269|0
08:30:30Z post-cutover counts = 262|22|269|0 (must equal pre-snapshot)
  PASS  sandbox process is serving the sandbox DB
  SKIP login: no --login-file; operator step ...
  SKIP tenant-scoped read: no --workspace-token-file; operator step ...
  SKIP stub send: not requested (operator step in the plan ...)
== POST-CUTOVER
  ... next-hour commands ...
  PASS  cutover complete at 2026-12-12T08:30:30Z
== DRY-RUN ROLLBACK PROOF
== ROLLBACK
  PASS  integrity ok: restored pre-snapshot (831488 bytes)
  rollback restore (before start): sessions.token_hash=0 password_reset_tokens.token_hash=0 leads.tenant_id=0
  PASS  schema columns present on rollback restore (before start)
  PASS  row counts on rollback target: 262|22|269|0
  PASS  code rolled back to e18d0690e5f6b5c7345d1eb3182d6078a529f0f2
  PASS  integrity ok: rollback snapshot (831488 bytes)
  08:30:33Z post-rollback schema flags (old code may re-add token_hash on boot): 0 0 0
  PASS  row counts on rollback counts: 262|22|269|0
  PASS  rollback verified: counts equal the pre-snapshot; restored schema was old before start
  PASS  dry-run rollback proof: pre-snapshot restored, e18d069… checked out, old schema, counts equal
```

Full logs: `/tmp/l104-dryrun-final2.log` (final dry-run, exit 0). Earlier logs are scratch. The sandbox is removed after the dry-run unless `--keep-sandbox`; the run dir keeps the copies/logs.

**Refusal proof:**

```
$ ./cutover.sh --execute --target-sha 553483c --rollback-sha e18d069
REFUSED: --execute requires --i-have-a-backup <path>.
No backup flag = no production action. Nothing was changed.
exit=2

$ ./cutover.sh --execute --i-have-a-backup /tmp/does-not-exist.db --target-sha 553483c --rollback-sha e18d069
== PREFLIGHT
ABORT: backup missing or empty: /tmp/does-not-exist.db
exit=1

$ ./cutover.sh --execute --i-have-a-backup <the 11:00 backup> --target-sha deadbeef --rollback-sha e18d069
  PASS  backup verified: sha256=e292fe2b… integrity=ok tables=53
ABORT: target SHA not present in the repo: deadbeef
exit=1
```

The third test proves the backup verifier works and the target guard stops before any stop/start; the first two prove no execution without a verified backup. In all three, the live service stayed active, the old DB path was untouched, and no unit drop-in/backup-script backup was created (checked after the tests: service active, PID 2912402, no `10-cutover.conf`, no `backup-leadjin.sh.pre-cutover`, code HEAD `e18d069`).

**What the script does not do:** it does not prove the live restore drill, does not take a live login/send, does not push/merge, does not modify the live unit/backup in dry-run, and does not replace the human's pre-flight P1–P12. It is a driver for the steps in section 6, with the same stop rules; the plan remains the executable document.

---

## 10. Verification matrix

**Checked (this session, read-only on live):**
- Process facts: PID 2912402, start 2026-12-09 06:58:54, cwd `main-ci/app`, fds on `app/leadjin.db{-wal,-shm}`, listener `:3001`, unit active/`Restart=always`.
- Trees: `main-ci` @ `e18d069` == origin/main, clean; `app` @ `5078391` on `archive/live-flat-20261128`, 313 behind/20 ahead; lane-L10.3 @ `553483c` includes L10.1; lane-L10.4 @ `e18d069` has the script/plan.
- Live DB via fresh `.backup`: 262/22/269/0, newest 08:24:29, old schema 0/0/0, 0 migrations, sessions 5 cols/no token_hash, leads no tenant_id, WAL 4,136,512, SHM 32,768, journal `wal`.
- Backups: 11:00 `e292fe2b…` 794,624 bytes, 220/227/13, max rowid 688/947/13, max `created_at` 07:18:39; 10:00 `90351c6d…` (log); lag 42/42/9 and ~70 min.
- Restore rehearsal: PASS, RTO 1.58 s (input).
- Script: `bash -n` clean; dry-run exit 0 through sandbox cutover + rollback proof; execute refusal exit 2 (no backup), exit 1 (missing backup), exit 1 (bogus target after backup verify); after the tests, live service active/PID 2912402, no drop-in/backup-script backup, old DB path untouched, code HEAD `e18d069`.

**Not done / not verified:**
- No `--execute` against live (correctly blocked; no production action).
- No live restore drill (the rehearsal is the input; the dry-run proves the script on copies, not a live restore).
- No live login/MCP/send (credentials/endpoint not supplied; the script prints SKIP/operator steps).
- No full test suite run by this lane; the L10.1/L10.3 reports are the code evidence, and the script's content gate verifies the target files locally.
- No push/merge/PR; the target must be published by its owner before the window. No production cutover was performed.
- The dry-run's sandbox serves the live built `dist` via symlink (static shell) and does not rebuild the live frontend in dry-run; `--execute` builds the target and checks `dist/index.html`.

---

## 11. Files and commit

- Plan master: `work/leadjin/docs/transformation/CUTOVER-PLAN.md`
- Plan lane copy: `work/leadjin/lane-L10.4/docs/transformation/CUTOVER-PLAN.md` (committed on `transform/L10.4`)
- Script: `work/leadjin/lane-L10.4/app/deploy/cutover.sh` (executable; committed)
- Report: `work/leadjin/lane-L10.4/docs/transformation/evidence/L10.4/report.md` (committed)
- Branch: `transform/L10.4` off `origin/main` @ `e18d069`; commit message records the L10.4 cutover plan/script/report. **No push** (per scope); the parent/owner pushes after review.

**Evidence leash:** nothing above was executed against production. The live service was read-only throughout; after the refusal tests it was still `active` with PID `2912402`, the old DB path untouched, and no cutover artifacts. The dry-run runs on copies in `/tmp`; the rollback proof restores the pre-snapshot and checks out `e18d069` in the sandbox only.
