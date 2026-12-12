# L10.3 — the legacy session-table rebuild is non-lossy (measured)

Lane: `transform/L10.3` (worktree `/home/euphoria/euphoria-v2/work/leadjin/lane-L10.3`)
Base: `origin/transform/L10.1` @ `6bcc5840017224db33311291882bba8b0df52fe2` (carries `bootColumns.ts` and migration 0006)
Commits: `5d6990b3412510ed6af2cca01980da199a16e151` (fix) + `9bea09008c186c2f7c2c28ff0ddca36f0d867536` (report) — **not pushed** (push owed to parent)
Date: 2026-12-12 (Asia/Riyadh, +03)

**Verdict:** the rebuild no longer uses a fixed column list. It derives the replacement
table from the source's own `PRAGMA table_info`/`PRAGMA index_list`, copies every row,
then verifies every cell, every per-column non-NULL count and the row count inside one
transaction before dropping and renaming. On a copy of the live DB the 5 original
`sessions` columns and all 228 rows survive with identical non-NULL counts; two columns
that a later boot DDL had added survive with their values; the old code drops them.
Regression test: **red 4/4 on the old code, green 4/4 on the new**. Both `tsc` configs
exit 0, the security-invariant suite is 9/9, the L1.5 token-hashing suite is 6/6, and the
real login/reset/legacy-fallback flows pass on the upgraded copy. The live DB main file
is byte-identical before/after (`md5` `01bddb500adb19d76c076e6c74281c6f`).

---

## 1. The defect (fixed-shape DDL, file:line)

`lane-L10.1/app/src/services/tokenHash.ts:103` — `rebuildLegacyTokenTable`:

```ts
// L10.1, line 103 — the fixed-shape rebuild that L10.3 replaces
function rebuildLegacyTokenTable(db: Database.Database, table: 'sessions' | 'password_reset_tokens') {
  // sessions:  id, token, user_id, expires_at, created_at, user_agent, last_seen  <-- the old list was 6
  // CREATE TABLE sessions_l15 (id, token, user_id, expires_at, created_at, token_hash, ...)
  // password_reset_tokens: id, user_id, token, expires_at, used, created_at, token_hash
}
```

The old code created `<table>_l15` from a **hard-coded six-column shape** (the six
pre-L1.5 columns plus `token_hash`), copied the rows, dropped the original and renamed.
Any column the live table had beyond that list — `user_agent`, `last_seen`, `ip`, or
anything added by a later boot DDL or migration — was destroyed by the
`DROP TABLE old` on the first boot after deploy. The live `sessions` table is the
product's own login state, so this was a live-data-loss risk on restart.

The old detector matched a literal SQL text, which is why it did not fire on the live
copy during L10.1 (no `[TokenHash] rebuilt` line in the L10.1 boot log). The defect is
latent until the legacy `UNIQUE(token)` shape is detected — and it fires the moment it
does. Measured on a copy with two extra columns: the old code dropped them.

---

## 2. What the live tables actually have (`PRAGMA table_info`, from a `.backup` copy)

Pristine copy of the live DB (`sqlite3 <live> ".backup /tmp/l103-final.db"`), before any boot:

```
== sessions: rows=228 columns=5
   id                     INTEGER    notnull=0 pk=1 default=None nonnull=228
   token                  TEXT       notnull=1 pk=0 default=None nonnull=228
   user_id                INTEGER    notnull=1 pk=0 default=None nonnull=228
   expires_at             DATETIME   notnull=1 pk=0 default=None nonnull=228
   created_at             DATETIME   notnull=0 pk=0 default='CURRENT_TIMESTAMP' nonnull=228
   index idx_sessions_expires unique=False origin=c columns=['expires_at']
   index idx_sessions_token unique=False origin=c columns=['token']
   index sqlite_autoindex_sessions_1 unique=True origin=u columns=['token']
== password_reset_tokens: rows=0 columns=6
   id INTEGER pk, user_id INTEGER NOT NULL, token TEXT NOT NULL,
   expires_at DATETIME NOT NULL, used INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP
```

Live row count: 228 `sessions`, 0 `password_reset_tokens`, 220 `users`
(the live row count moved 227→228 between backups; every lane process points
`DATABASE_PATH` at `/tmp` — see §5).

A copy with two later-DDL columns added (the shape that would have been destroyed):

```
== sessions: rows=228 columns=7   ... + user_agent TEXT nonnull=228
                                      + last_seen DATETIME nonnull=228
   (every row: user_agent = 'ua-' || id, last_seen = '2026-06-01 12:00:00')
```

---

## 3. The new implementation (derive-and-copy)

File: `lane-L10.3/app/src/services/tokenHash.ts` (L10.3 branch).

| Piece | Lines | What it does |
|---|---|---|
| `ColumnMeta` / `IndexMeta` | 62–74 | PRAGMA rows typed (name/type/notnull/default/pk; name/unique/origin/partial) |
| `copyExpression` | 111–115 | Per-column copy expression: every column verbatim; `token` is `''` when a digest exists and non-empty when it does not (the legacy first-use path still sees the plaintext) |
| `deriveReplacementTableSQL` | 125–165 | Builds the DDL from the source columns: every column with its type, NOT NULL and DEFAULT; primary key preserved (`INTEGER PRIMARY KEY AUTOINCREMENT` or a table-level PK); `token` is nullable and `UNIQUE(token)` is not copied |
| `canonicalValue` / `assertRebuildIntegrity` | 166–260 | Rebuilds the source row canonically, compares every cell of every column, compares per-column non-NULL counts and the row count; any mismatch throws → transaction rollback |
| `ensureTokenHashColumn` | 261–312 | Adds `token_hash` if absent (with its own transaction) before deriving |
| `rebuildLegacyTokenTable` | 313–447 | The upgrade flow (see below) |
| `ensureHashedTokenSchema` | 448–474 | Boot entry: rebuilds when the legacy `UNIQUE(token)` shape is detected, otherwise no-op |

Flow in `rebuildLegacyTokenTable` (313+):

1. **Detect** the legacy shape from the catalog, not SQL text: a unique index with a
   single column named `token` (`PRAGMA index_list` + `PRAGMA index_info`).
2. **Refuse before any write** if the table has triggers (`refusing to rebuild … N trigger(s)
   would be dropped (...)`), generated columns (`/GENERATED\s+ALWAYS/`), partial indexes
   (their `WHERE` clause is not restated), or a leftover `<table>_l15`.
3. **Ensure** `token_hash` exists (ADD COLUMN inside its own transaction; a refusal or
   failure there leaves the original untouched).
4. **One transaction**: create `<table>_l15` from the derived DDL, copy every row
   (`token` → `''` when a digest exists, else the original token), then
   `assertRebuildIntegrity` (all cells, per-column non-NULL counts, row count) — on any
   mismatch it throws and the transaction rolls back, leaving the original table intact.
5. **Swap**: `DROP TABLE old` (implicit DELETE would fire cascades, so `foreign_keys` is
   OFF only here and restored in `finally`), `ALTER TABLE …_l15 RENAME TO old`.
6. **Indexes**: recreate them from a snapshot taken **before** the swap
   (`indexPlans`, 375+) — SQLite index names are database-wide, so `PRAGMA index_info`
   after the rename would resolve to nothing and emit `CREATE INDEX "idx_x_" ON t ()`;
   the snapshot fixes that. The relaxed `UNIQUE(token)` autoindex is not recreated.
7. **Best-effort** unique index on `token_hash`; duplicate digests log a warn and still
   upgrade rather than block boot.
8. Logs `rebuilt legacy <table>: N rows, M columns carried forward (…), UNIQUE(token) relaxed`.

### Why `token` is nullable (not “relax only where it would block”)

Keeping `token NOT NULL` from the source rejected a write the product already performs:
`src/services/rotatingAuth.ts:117` inserts
`INSERT INTO sessions (token, token_hash, user_id, expires_at) VALUES (NULL, ?, ?, ?)`
(the rotating session slot). On the live copy that produced
`POST /api/auth/register → 500` (`internal_error`, 76 ms) because the new table
declared `token NOT NULL`. The pre-L1.5 DDL was nullable for exactly that reason, so
`token` is nullable in the replacement and the column is the one explicit exception;
every other column keeps its declared NOT NULL. Re-proven: register/login 200 and the
login row carries a 64-char digest with the plaintext cleared.

Failure modes are fail-safe: refusals happen before any write; verification happens
before the swap; a failed verification rolls the whole transaction back; the `_l15`
staging table never survives; `foreign_keys` is restored in `finally`.

---

## 4. Proofs

All on copies made with `sqlite3 <live> ".backup …"` (online backup API, never plain
`cp`, never the live file). Servers run on ephemeral ports (`PORT` chosen by the OS),
never 3001.

### (a) RED — the regression test fails on the current (old) implementation, naming the dropped columns

Command: `cd lane-L10.3/app && npx vitest run --config vitest.config.l10-3.json`
with `src/services/tokenHash.ts` = the L10.1 original:

```
AssertionError: upgrade dropped source column(s): user_agent, last_seen: expected [ 'user_agent', 'last_seen' ] to deeply equal []
    164|     expect(missing, `upgrade dropped source column(s): ${missing.join(…`)
AssertionError: upgrade dropped source column(s): channel: expected [ 'channel' ] to deeply equal []
    242|     expect(missing, `upgrade dropped source column(s): ${missing.join(…`)
      Tests  4 failed (4)
```

The two extra columns (`user_agent`, `last_seen`) on `sessions` and `channel` on
`password_reset_tokens` are named; a third failure is the missing `user_agent` column
on the post-rebuild insert, and the fourth is that the trigger refusal did not throw.

### (b) GREEN — same test file, new implementation

```
      Tests  4 passed (4)
```

(the test builds a legacy-shaped `sessions` with `user_agent`/`last_seen` and 37 rows,
asserts every extra column and every row value, the digest-per-row, plaintext cleared,
NULL stays NULL, row count, per-column non-NULL counts, `UNIQUE(token)` relaxed,
AUTOINCREMENT next id 38, no staging table; plus the `password_reset_tokens` equivalent
with `channel`, the plaintext first-use rehash in place, and the trigger refusal leaving
the table untouched.)

### (c) The copied live DB — row count and every pre-existing column

Paired test: two fresh copies of the live DB, each with `user_agent TEXT` and
`last_seen DATETIME` added and every row set to `ua-<id>` / `2026-06-01 12:00:00`.
Boot the **old** code on one, the **new** code on the other.

Old (`L10.1` fixed-shape) after boot — `rows=228 columns=6`, the two extras gone:

```
== sessions: rows=228 columns=6
   id INTEGER pk=1 nonnull=228
   token TEXT notnull=0 nonnull=0
   token_hash TEXT nonnull=228
   user_id INTEGER NOT NULL nonnull=228
   expires_at DATETIME NOT NULL nonnull=228
   created_at DATETIME default CURRENT_TIMESTAMP nonnull=228
   idx_sessions_expires, idx_sessions_token, idx_sessions_token_hash UNIQUE(token_hash)
```

New (`L10.3` derived) after boot — `rows=228 columns=8`, every source column present
with the same non-NULL counts and the values intact:

```
== sessions: rows=228 columns=8
   id INTEGER pk=1 nonnull=228
   token TEXT notnull=0 nonnull=228
   user_id INTEGER NOT NULL nonnull=228
   expires_at DATETIME NOT NULL nonnull=228
   created_at DATETIME default CURRENT_TIMESTAMP nonnull=228
   user_agent TEXT nonnull=228
   last_seen DATETIME nonnull=228
   token_hash TEXT nonnull=228
   idx_sessions_token_hash UNIQUE(token_hash), idx_sessions_token, idx_sessions_expires
```

Value integrity on the new copy: `SELECT COUNT(*) FROM sessions WHERE user_agent='ua-'||id
AND last_seen='2026-06-01 12:00:00' AND length(token_hash)=64` → **228**.

Pristine live copy (no extras): before boot 228 rows / 5 columns, all non-NULL 228;
after boot 228 rows / 6 columns, the 5 originals still non-NULL 228 plus
`token_hash` non-NULL 228. Log: `rebuilt legacy sessions: 228 rows, 6 columns carried
forward (id, token, user_id, expires_at, created_at, token_hash), UNIQUE(token) relaxed`.

### (d) A second boot is a no-op

Kill and re-boot the same `/tmp/l103-final.db` with the new build:

```
FINAL_SECOND_BOOT HEALTH=200
rebuild_lines=0
tokenhash_lines=0
sqlite_errors=0
```

No rebuild logged, no errors, row count unchanged (238, including the e2e-created
users/sessions from the first boot).

### (e) Login on the copy still returns 200; the session row is hashed and the plaintext cleared

`/tmp/l103-e2e.py` against the upgraded copy (register → login → legacy plaintext
session → `/me`):

```
register_status=200 has_token=True
login_status=200 has_token=True
login_session_row=token_hash_len=64 token_hash_is_sha256=True plaintext_cleared=True
legacy_plaintext_me_status=200
legacy_rehashed=token_hash_is_sha256=True plaintext_cleared=True
legacy_plaintext_row_still_present=0
```

The legacy plaintext row resolves on first use, its row is rehashed in place
(`token_hash = sha256(raw)`, `token` cleared), and no duplicate row is created. The
login row's digest equals `sha256(token)` and the plaintext is NULL (cleared).

### (f) Tooling gates on the final code

```
npx tsc --noEmit -p tsconfig.json        → exit 0
npx tsc --noEmit -p tsconfig.server.json → exit 0
npx vitest run --config vitest.security-invariants.config.ts → 9 passed (9)
npx vitest run --config vitest.config.l10-3-l15.json (tests/l1-5-token-hashing.test.ts) → 6 passed (6)
npx vitest run --config vitest.config.l10-3.json → 4 passed (4)
```

---

## 5. Live file integrity (read-only)

```
live md5 (main file) before: 01bddb500adb19d76c076e6c74281c6f
live md5 (main file) after:  01bddb500adb19d76c076e6c74281c6f
```

* All scratch databases were made with `sqlite3 <live> ".backup <tmp>"` (online backup
  API; the source is opened read-only), never plain `cp`.
* No lane process has the live path open: `lsof` on the live file shows only the live
  service (PID 2912402); every lane process lists `DATABASE_PATH=/tmp/...`
  (`l103-final.db`, `l103-paired-old.db`, `l103-paired-new.db`, …).
* Port 3001 was never bound; servers ran on OS-allocated ephemeral ports.
* The live service was not restarted or reconfigured; no migration was run against it.
* The live `sessions` count moved 227→228 between backups — live-service traffic
  (the live service is the only process holding the live DB), not this lane: every lane
  write went to `/tmp`, and the main-file md5 is unchanged.

---

## 6. Commit and push

```
5d6990b3412510ed6af2cca01980da199a16e151  fix(leadjin): non-lossy legacy session-table rebuild (L10.3)
9bea09008c186c2f7c2c28ff0ddca36f0d867536  docs(L10.3): evidence report — non-lossy rebuild proofs
```

Files in the fix commit: `app/src/services/tokenHash.ts`,
`app/tests/l10-3-legacy-session-upgrade.test.ts`,
`app/vitest.config.l10-3.json`; this report is committed separately.
**Not pushed — push owed to parent.**