# L1.5 — hashed sessions and reset tokens, with the reset flow proven

Lane: `transform/L1.5` · Worktree: `work/leadjin/lane-L1.5`
Scope: this worktree only. No push, no port 3001, no live or repository database
file. The test writes only `/tmp/l15.db` (or `TEST_DB_PATH`) and `/tmp` logs.

## Result

Session tokens and password-reset tokens are stored as SHA-256 digests only;
the plaintext value is never written to `sessions` or `password_reset_tokens`.
The reset flow was proven end to end: the token in the mail link hashes to the
stored `token_hash`, is accepted once, is refused on replay, and is refused
when expired. A pre-L1.5 database (old `UNIQUE NOT NULL` schema, plaintext
rows) converts on boot, keeps working, and stores no clear token.

Both gates below pass on the committed tree:

```
cd app && npx tsc --noEmit -p tsconfig.server.json
  exit 0 (no output)

TEST_DB_PATH=/tmp/l15.db API_URL=http://127.0.0.1:1 npx vitest run tests/l1-5-token-hashing.test.ts
  Test Files  1 passed (1)
       Tests  6 passed (6)
  VITEST_EXIT=0
```

## Schema before → after

`app/server.ts` (boot DDL) and `app/src/db/migrations/0001_initial_schema.ts`
before:

```sql
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT UNIQUE NOT NULL,
  user_id INTEGER NOT NULL,
  expires_at DATETIME NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  token TEXT UNIQUE NOT NULL,
  expires_at DATETIME NOT NULL,
  used INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
```

after (same files, plus a one-time rebuild for databases already on disk):

```sql
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- L1.5: the credential itself is never kept here. token holds only a
  -- cleared placeholder (NULL on new rows) and token_hash holds the SHA-256
  -- of the presented bearer value; token is deliberately not UNIQUE because
  -- every row now shares the empty/NULL sentinel.
  token TEXT,
  token_hash TEXT UNIQUE,
  user_id INTEGER NOT NULL,
  expires_at DATETIME NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  -- L1.5: same as sessions — the raw token is never stored, only its SHA-256
  -- in token_hash. token is nullable and not UNIQUE for the same reason.
  token TEXT,
  token_hash TEXT UNIQUE,
  expires_at DATETIME NOT NULL,
  used INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
```

`ensureHashedTokenSchema()` (`app/src/services/tokenHash.ts`) adds
`token_hash`, back-fills it from any plaintext row, and — for databases still
carrying the old definition — rebuilds the table (`rebuildLegacyTokenTable`):
`token` becomes nullable/non-unique, `token_hash` becomes UNIQUE, and every
row's plaintext token is dropped. The rebuild is a no-op after the first run
(the new SQL no longer matches the old `token TEXT UNIQUE NOT NULL` shape).

## Write path before → after

before:

```ts
db.prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)")
  .run(token, user.id, expires);                       // register / login / google
db.prepare("INSERT INTO password_reset_tokens (user_id, token, expires_at) VALUES (?, ?, ?)")
  .run(user.id, token, expires);                        // forgot
```

after (all four writers):

```ts
db.prepare("INSERT INTO sessions (token, token_hash, user_id, expires_at) VALUES (NULL, ?, ?, ?)")
  .run(hashToken(token), user.id, expires);
db.prepare("INSERT INTO password_reset_tokens (user_id, token, token_hash, expires_at) VALUES (?, NULL, ?, ?)")
  .run(user.id, hashToken(token), expires);
```

lookups before/after:

```ts
// before
db.prepare("SELECT * FROM password_reset_tokens WHERE token = ? AND used = 0 AND expires_at > datetime('now')").get(token)
// after
findByRawToken(db, 'password_reset_tokens', token)   // SELECT ... WHERE token_hash = ?
// + isExpired(row.expires_at) for the expiry check
```

`findByRawToken` hashes the presented value and matches `token_hash`; if a row
still has the old plaintext, it rehashes it in place on first use and clears
the plaintext (a live credential is not invalidated by the upgrade). A stream
ticket gets the same treatment: `POST /api/auth/stream-ticket` mints a 120 s
single-purpose ticket, stores only `stream_tickets.ticket_hash`, and the SSE
endpoint accepts `?ticket=` while rejecting the old `?token=<session>` form.

## Check that no clear token is stored

The new test `app/tests/l1-5-token-hashing.test.ts` asserts it directly
(`a3`): after a full register/forgot/reset/login cycle,

```sql
SELECT COUNT(*) FROM sessions            WHERE token IS NOT NULL AND token != ''  -- 0
SELECT COUNT(*) FROM password_reset_tokens WHERE token IS NOT NULL AND token != '' -- 0
```

and every `sessions.token_hash` is a 64-char hex digest. Observed test run: 6/6
passed. Direct inspection of the same database after the flow:

```
sessions:            token='' (or NULL), token_hash=<64 hex>
password_reset_tokens: token='' (or NULL), token_hash=<64 hex>
```

The test also proves the link token hashes to the stored digest:

```
expect(sha256(rawToken), 'link token hashes to the stored token_hash').toBe(row.token_hash)
```

### Pre-L1.5 database conversion (migration path)

Built `/tmp/old.db` with the old DDL and one plaintext session + one plaintext
reset token, booted the server against it, then inspected:

```
===AFTER BOOT: sessions schema===
CREATE TABLE IF NOT EXISTS "sessions" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token TEXT,
        token_hash TEXT UNIQUE,
        user_id INTEGER NOT NULL,
        expires_at DATETIME NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
CREATE UNIQUE INDEX idx_sessions_token_hash ON sessions(token_hash);
CREATE INDEX idx_sessions_token ON sessions(token);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);
===ROWS===
id|token|h16|user_id|expires_at
1|NULL|1ae1977e5cca6a61|1|2026-12-11 06:00:00
id|token|h16|used
1|NULL|59e984517be0b876|0
===HASHES===
expected session 1ae1977e5cca6a61
expected reset  59e984517be0b876
===REGISTER SECOND USER (would 500 on old UNIQUE)===
200
```

Legacy credential still works and is rehashed on first use (full schema,
`/tmp/l15-manual.db`):

```
BEFORE: 'legacy-full-raw2'|NULL
ME: 200
AFTER: ''|e9019fd9a7ce1534
expected e9019fd9a7ce1534
```

## Bugs found and fixed while proving this

1. **`sessions.token TEXT UNIQUE NOT NULL` blocked the fix.** The new writers
   inserted a cleared placeholder, so the second registration failed with
   `500 UNIQUE constraint failed: sessions.token`. Fixed by the new DDL plus
   the boot rebuild above; a pre-L1.5 database converts in place (evidence
   above) and registration succeeds again.
2. **Expiry strings were naive UTC.** Writers stored
   `toISOString().replace('T',' ')` (e.g. `2026-12-11 04:33:12`, UTC), but
   `new Date()` applied the server zone (UTC+3 here), so a 1-hour token looked
   ~2 hours expired and `/api/auth/me` rejected live sessions. Added
   `parseExpiry`/`isExpired` in `tokenHash.ts` (zone-less values are treated
   as UTC) and used them in the reset handler and both session resolvers.
   Before the fix the reset returned `400 invalid or expired token` one minute
   after issuance; after it, the same flow returns `200`.
3. **Log-redaction test was vacuous** (it hit `/api/auth/reset`, which does not
   log URLs). It now drives a page URL (`/reset?reset=…`), which the SPA
   fallback logs, and reads only bytes written after the test started. The log
   shows the redaction directly:
   `[VITE] Serving HTML for: /reset?reset=[redacted] (Accept: text/html)`.
4. **`global-setup.ts` crashed the whole run** when `API_URL` was an
   unbindable placeholder (port 1), reporting "No test files found". It now
   skips the shared bootstrap (with a warning) when the API is unreachable;
   the L1.5 test starts its own server on a free port with its own `/tmp` DB.

## Test output (exact task command)

```
$ cd app && TEST_DB_PATH=/tmp/l15.db API_URL=http://127.0.0.1:1 npx vitest run tests/l1-5-token-hashing.test.ts
[global-setup] no API at http://127.0.0.1:1 (ECONNREFUSED: Connection refused); skipping shared bootstrap
...
 Test Files  1 passed (1)
      Tests  6 passed (6)
   Duration  29.16s (transform 24ms, setup 0ms, import 70ms, tests 8.86s)

VITEST_EXIT=0
```

The test owns its server: it starts `app/server.ts` on an ephemeral free port
with `DATABASE_PATH=/tmp/l15.db` and a fresh `/tmp` log, and uses
`API_URL` only when it actually answers `/api/health`. It never contacts port
3001 or a repository database.

Regression run (existing reset/unsubscribe suite, isolated server on 3191 with
`/tmp/l15-manual.db`):

```
$ API_URL=http://127.0.0.1:3191 TEST_DB_PATH=/tmp/l15-manual.db npx vitest run tests/reset-and-unsubscribe.test.ts
 Test Files  1 passed (1)
      Tests  4 passed (4)
RESET_TEST_EXIT=0
```

`npx tsc --noEmit -p tsconfig.server.json` → exit 0, no output.