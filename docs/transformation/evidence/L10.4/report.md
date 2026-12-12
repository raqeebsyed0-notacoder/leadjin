# L10.4 — cutover driver report

**Status:** plan + guarded script + dry-run evidence. **No production action was taken.** No `--execute` against live, no stop/start/unit change, no deploy, no push.
**Date:** 2026-12-12 (~11:35 +03) · **Lane:** `transform/L10.4` off `origin/main` @ `e18d069`
**Deliverables:** `work/leadjin/docs/transformation/CUTOVER-PLAN.md` (master), `work/leadjin/lane-L10.4/app/deploy/cutover.sh`, this report. The plan copy is committed on `transform/L10.4` along with the script and this report.
**Target / rollback:** `553483cd9d58a5d4a80ebd41f89eeeb945cf3dff` (L10.3 tip, includes L10.1) / `e18d0690e5f6b5c7345d1eb3182d6078a529f0f2` (origin/main).

---

## 1. What I did

- Re-measured the live process and DB (read-only): PID `2912402`, cwd `work/leadjin/main-ci/app`, fds on `work/leadjin/app/leadjin.db{-wal,-shm}`, listener `0.0.0.0:3001`, unit `WorkingDirectory=…/main-ci/app`, started `2026-12-09 06:58:54`.
- Re-measured the live DB via a fresh `.backup` (never `cp`): 262 users / 22 leads / 269 sessions / 0 queue; old schema (no `sessions.token_hash`, no `leads.tenant_id`, no migration rows); 794,624-byte main file, 4,136,512-byte WAL, 32,768-byte SHM, journal `wal`.
- Re-measured the trees: `main-ci` @ `e18d069` == `origin/main`, clean, serves the code; `app` @ `5078391` on `archive/live-flat-20261128` (313 behind / 20 ahead) holds the data; lane-L10.3 @ `553483c` includes L10.1; lane-L10.4 @ `e18d069` holds the script/plan.
- Confirmed the served-tree decoys: `main-ci/app/leadjin.db` 667,648 bytes (3 users / 0 leads / 3 sessions), `main-ci/leadjin.db` 0 bytes; neither is an open fd of the live PID.
- Confirmed the newest backup (`leadjin-20261212T110003.db`, 794,624 bytes, sha `e292fe2b…`, 220/13/227, max rowid 688/13/947, max `created_at` 07:18:39) is 42 users / 9 leads / 42 sessions behind live and ~70 minutes behind the newest row.
- Wrote `CUTOVER-PLAN.md` (quick card, ordered C1–C11 with expected/stop/reversible, rollback R1–R8, abort table, script section, verification matrix).
- Wrote `deploy/cutover.sh` with `--dry-run` default, `--execute` guards (verified backup + SHAs + content gate), auto-rollback on failed verification, and a sandbox rollback proof.
- Ran the final dry-run end to end on copies: exit 0, cutover and rollback proof passed.
- Ran the refusal tests: `--execute` without backup → exit 2; with a missing backup → exit 1; with a real backup but bogus target → backup verified then exit 1 before any stop.
- After the refusal tests, confirmed no production action: service `active`, PID `2912402`, no `10-cutover.conf`, no `backup-leadjin.sh.pre-cutover`, old DB path untouched, code HEAD `e18d069`.

---

## 2. Measurements (re-measured this session)

| Fact | Value |
|---|---|
| Live PID / start | `2912402` / `Wed Dec 9 06:58:54 2026` |
| Live cwd | `/home/euphoria/euphoria-v2/work/leadjin/main-ci/app` |
| Live DB fds | fd 32 → `work/leadjin/app/leadjin.db`, fd 34 → `-wal` (4,136,512 B), fd 35 → `-shm` (32,768 B) |
| Listener | `0.0.0.0:3001`, pid `2912402`, fd 37 |
| Unit | `WorkingDirectory=…/main-ci/app`, `Restart=always`, `RestartSec=10`; `Environment` includes `PORT=3001`, `DATABASE_PATH=…/app/leadjin.db` (full block not printed — contains the admin secret) |
| Code tree | `main-ci` @ `e18d069` == `origin/main`, clean; `server.ts` mtime after process start (running code older than HEAD) |
| Data tree | `app` @ `5078391` on `archive/live-flat-20261128`, 313 behind / 20 ahead, flat layout, holds the DB, `*.db` gitignored |
| Target | `transform/L10.3` @ `553483c` includes L10.1 (`bootColumns.ts`, migration `0006`, guard) + derived rebuild |
| Live counts (fresh backup) | 262 / 22 / 269 / 0; newest user/session `2026-12-12 08:24:29` |
| Live schema | sessions 5 cols, `token TEXT NOT NULL`, no `token_hash`; `password_reset_tokens` no `token_hash`; `leads` no `tenant_id`; `schema_migrations` 0 rows; plain restart runs no migrations |
| 11:00 backup | 794,624 B, sha `e292fe2b45d597d667f4e35ce9932b226487b545e6b983def39f139da3a23436`, 220 / 13 / 227, max rowid 688 / 13 / 947, max `created_at` 07:18:39 |
| Backup lag | 42 users / 9 leads / 42 sessions; ~70 min behind newest row |
| Restore rehearsal | PASS, RTO 1.58 s (restore 0.0058 + boot + first 200 in 1.572 s) — input, not a live drill |
| Decoys | `main-ci/app/leadjin.db` 667,648 B (3/0/3); `main-ci/leadjin.db` 0 B |
| Disk | ~149 GB free on `/` |

The cutover plan's quick card and C1–C11 carry the executable detail; this report is the evidence record, not a second plan.

---

## 3. Shape decision: same-tree (DB into the served code tree)

**Chosen:** move the DB from `work/leadjin/app/leadjin.db` to `work/leadjin/main-ci/app/leadjin.db`, pin the path in a unit drop-in (`10-cutover.conf` → `Environment=DATABASE_PATH=<new>`), repoint `work/leadjin/ops/backup-leadjin.sh` `SRC=` (original saved as `.pre-cutover`), retire the old trio, remove/rename the two served-tree decoys.

**Why:** the split is the defect. The served tree has a stale decoy DB (3/0/3) and a zero-byte decoy; the data tree is a flat archive 313 behind `origin/main`; a `DATABASE_PATH` typo, a deploy copy, or a plain `cp` of the `.db` (dropping the 4.1 MB WAL) can serve the wrong data or lose writes since the last checkpoint. One tree = one answer for “what is serving / what is it writing to”.

**File changes:** new `main-ci/app/leadjin.db` (gitignored); unit drop-in; backup script SRC + `.pre-cutover`; retire `app/leadjin.db*` as `*.retired-<ts>`; rename the two decoys; update `docs/transformation/RESTORE-RUNBOOK.md` and `docs/RESTORE.md` paths; operational prohibition on `git clean -fdx` in `main-ci/app` (the DB is ignored, so `clean` would delete it) plus the script's `test -s` preflight.

**Risks:** `git clean`/deploy copy deleting the ignored DB (prohibition + preflight + pipeline fix); decoy selected by typo (C5 rename + fd/SRC verification); backup timer still on the old path (C5 repoint + smoke backup + next-hour log check); partial build (stop before start; rollback rebuilds); git worktree branch/clean operations (checkout by SHA only, no clean/reset in the window). The alternative (keep the split) keeps two divergent trees, a decoy in the served tree, a WAL that a plain copy drops, and a backup path that can disagree with the service — each a one-command way to serve the wrong data. Moving the code into the data tree was rejected: that tree is a flat pre-restructure archive 313 behind with 20 of its own commits, so it would change the tree layout for no benefit.

Full per-step risk table and the “why not move code into the data tree” rationale are in plan §4.

---

## 4. Script proof

### 4.1 Dry-run end to end (exit 0)

Command:

```
./cutover.sh --dry-run --target-sha 553483c --rollback-sha e18d069
```

Full log: `/tmp/l104-dryrun-final2.log` (112 lines). Key output (verbatim, timestamps condensed only where marked):

```
== SANDBOX
  PASS  integrity ok: sandbox old DB (831488 bytes)
  PASS  sandbox ready: old=.../old/leadjin.db new=.../new/leadjin.db code=.../code/app
== PREFLIGHT
  PASS  target contains bootColumns.ts, the wired guard, and the derived rebuild
  PASS  disk space ok (need 3543040K for three DB copies)
== FREEZE WINDOW
  [would run] systemctl --user stop euphoria-leadjin-backup.timer
  PASS  backup timer stop simulated
== STOP BOUNDARY
  PASS  service stop simulated (sandbox process stopped)
== DB PRE-SNAPSHOT
  PASS  integrity ok: pre-snapshot (831488 bytes)
  pre-snapshot counts users|leads|sessions|queue = 262|22|269|0
  pre-snapshot max(rowid) users|leads|sessions = 730|22|989
== TREE UNIFICATION
  PASS  integrity ok: sandbox new DB path (831488 bytes)
  PASS  row counts on sandbox new DB: 262|22|269|0
  PASS  unit drop-in written: .../unit/10-cutover.conf (DATABASE_PATH=.../new/leadjin.db)
  PASS  backup script SRC -> .../new/leadjin.db (original saved as .../backup-leadjin.sh.pre-cutover)
== CODE UPDATE (by SHA, never a branch)
  code before: e18d0690e5f6b5c7345d1eb3182d6078a529f0f2
  PASS  checked out detached 553483cd9d58a5d4a80ebd41f89eeeb945cf3dff (was e18d0690e5f6b5c7345d1eb3182d6078a529f0f2)
  PASS  target contains bootColumns.ts, the wired guard, and the derived rebuild
== FRONTEND BUILD
  PASS  sandbox serves the live built dist (static shell only; execute rebuilds it)
== WAL HANDLING
  unified: new DB is a standalone .backup copy; the old WAL was retired with the old file.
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
  PASS  sandbox process is serving the sandbox DB
  SKIP login: no --login-file; operator step (known-good account, credentials from the vault, never printed)
  SKIP tenant-scoped read: no --workspace-token-file; operator step (one list_leads call with a workspace credential)
  SKIP stub send: not requested (operator step in the plan if a stub mode is available)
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

The dry-run proves the forward path (freeze→stop→pre-snapshot→unification→code by SHA→build gate→boot/verify) **and** the rollback path on copies. It does not prove a live restore drill, a login, or a send; those are SKIP/operator steps (no credentials/endpoint supplied).

### 4.2 Refusal proof (no production action)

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

The third test proves the backup verifier works (sha/integrity/table count) and the target guard stops before any stop/start. The first two prove no execution without a verified backup. After all three: service `active`, PID `2912402`, no `10-cutover.conf`, no `backup-leadjin.sh.pre-cutover`, old DB path untouched, code HEAD `e18d069`.

### 4.3 Script behavior summary

- Default `--dry-run`; executes every safe step on copies in `/tmp` and prints live commands as `[would run]` / `[live: …]`.
- `--execute` requires `--i-have-a-backup <path>`; refuses exit 2 without it. Verifies sha256 against a `backup.log` OK line (or `--expected-sha256`), integrity, table count before any live action. `--target-sha`/`--rollback-sha` required and checked with `rev-parse --verify`; the target must pass the content gate (`bootColumns.ts`, `ensureBootColumns`, `deriveReplacementTableSQL`, `assertRebuildIntegrity`, migration `0006`).
- Auto-rollback on any failed verification after the pre-snapshot (stop, move the new DB aside, restore the pre-snapshot, restore the backup script/unit, checkout the rollback SHA, start, verify); if no rollback SHA, it stops and prints manual commands instead of guessing.
- Does not print secrets, does not handle login/MCP/send credentials (prints SKIP/operator steps), does not run a live restore drill, does not push/merge, and does not replace P1–P12.

---

## 5. Not verified / limits

- No `--execute` against live (correctly blocked; no production action).
- No live restore drill; the 2026-12-12T10:00Z rehearsal is the input. The dry-run proves the script on copies, not a live restore.
- No live login/MCP/send (credentials/endpoint not supplied; the script SKIPs them). The plan's C10 is the operator step.
- No full test suite run by this lane; L10.1/L10.3 reports are the code evidence; the script's gate verifies the target files locally, not a code review.
- No push/merge/PR; the target must be published by its owner before the window.
- The dry-run's sandbox serves the live built `dist` via symlink (static shell) and does not rebuild the live frontend in dry-run; `--execute` builds the target and checks `dist/index.html`.
- The plan/script assume the unit/backup paths and the two-tree layout measured here; if the deployment scales or the paths change, re-run P1–P12 and the dry-run.

---

## 6. Files, commit, reproduction

- Plan master: `work/leadjin/docs/transformation/CUTOVER-PLAN.md`
- Plan lane copy: `work/leadjin/lane-L10.4/docs/transformation/CUTOVER-PLAN.md`
- Script: `work/leadjin/lane-L10.4/app/deploy/cutover.sh` (executable, `bash -n` clean)
- Report: this file

Commit on `transform/L10.4` (off `origin/main` @ `e18d069`): script + plan copy + this report. **No push** (scope). Reproduction:

```
cd work/leadjin/lane-L10.4/app/deploy
bash -n cutover.sh
./cutover.sh --dry-run --target-sha 553483c --rollback-sha e18d069   # exit 0; log /tmp/l104-dryrun-final2.log
./cutover.sh --execute --target-sha 553483c --rollback-sha e18d069   # exit 2, refused
```

**Evidence leash:** nothing above was executed against production. The live service was read-only throughout; after the refusal tests it was still `active` with PID `2912402`, the old DB path untouched, and no cutover artifacts. The dry-run runs on copies in `/tmp`; the rollback proof restores the pre-snapshot and checks out `e18d069` in the sandbox only.
