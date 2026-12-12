import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createHash } from 'crypto';
import { ensureHashedTokenSchema, findByRawToken } from '../src/services/tokenHash.js';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

/**
 * L10.3 — the legacy session/reset table rebuild must be non-lossy.
 *
 * The pre-L1.5 `sessions` table is `token TEXT UNIQUE NOT NULL` plus the
 * columns that existed then. A later boot-DDL column (or a later migration)
 * is appended to that live table; the old rebuild hard-coded a six-column
 * list and DROPPED anything beyond it on the first boot after deploy. These
 * tests build that exact shape — two extra columns and a known row count —
 * run the real upgrade path (ensureHashedTokenSchema) and assert every extra
 * column and every row survived with its value intact.
 *
 * The extra columns are the point: they are not in the old fixed DDL, so a
 * regression that reintroduces a fixed column list fails here with the
 * dropped column names in the message.
 */

const SESSIONS_LEGACY = `
CREATE TABLE sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT UNIQUE NOT NULL,
  user_id INTEGER NOT NULL,
  expires_at DATETIME NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  user_agent TEXT,
  last_seen DATETIME
)`;

const RESETS_LEGACY = `
CREATE TABLE password_reset_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  token TEXT UNIQUE NOT NULL,
  expires_at DATETIME NOT NULL,
  used INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  channel TEXT
)`;

interface Row {
  id: number;
  token: string | null;
  token_hash: string | null;
  user_id: number;
  expires_at: string;
  created_at: string;
  user_agent: string | null;
  last_seen: string | null;
  used?: number;
  channel?: string | null;
}

const RESET_COLUMNS = [
  'id',
  'user_id',
  'token',
  'token_hash',
  'expires_at',
  'used',
  'created_at',
  'channel',
] as const;

function buildSessionsDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(SESSIONS_LEGACY);
  const insert = db.prepare(
    `INSERT INTO sessions (id, token, user_id, expires_at, created_at, user_agent, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (let id = 1; id <= 35; id += 1) {
    insert.run(
      id,
      `legacy-raw-${id}`,
      1000 + id,
      `2027-01-01 00:00:${String(id % 60).padStart(2, '0')}`,
      '2026-01-01 00:00:00',
      `ua-${id}`,
      `2026-06-01 12:${String(id % 60).padStart(2, '0')}:00`,
    );
  }

  // A row that already carries a digest (plaintext cleared) must survive as-is.
  db.exec('ALTER TABLE sessions ADD COLUMN token_hash TEXT');
  insert.run(36, '', 1036, '2027-01-02 00:00:00', '2026-01-02 00:00:00', 'ua-36', '2026-06-02 00:00:00');
  db.prepare('UPDATE sessions SET token_hash = ? WHERE id = 36').run(sha256('already-hashed-raw'));

  // A row with a NULL extra column: NULL must stay NULL, not become ''.
  insert.run(37, 'legacy-raw-37', 1037, '2027-01-03 00:00:00', '2026-01-03 00:00:00', null, '2026-06-03 00:00:00');
  return db;
}

function buildResetsDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(RESETS_LEGACY);
  db.prepare(
    `INSERT INTO password_reset_tokens
       (id, user_id, token, expires_at, used, created_at, channel)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(1, 10, 'reset-raw-1', '2027-01-01 00:00:00', 0, '2026-01-01 00:00:00', 'email');
  db.prepare(
    `INSERT INTO password_reset_tokens
       (id, user_id, token, expires_at, used, created_at, channel)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(2, 11, 'reset-raw-2', '2027-01-02 00:00:00', 1, '2026-01-02 00:00:00', 'sms');
  return db;
}

function columnNames(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

function nonNullCounts(
  db: Database.Database,
  table: string,
  columns: readonly string[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const column of columns) {
    counts[column] = (
      db
        .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE "${column}" IS NOT NULL`)
        .get() as { n: number }
    ).n;
  }
  return counts;
}

function missingColumns(source: readonly string[], current: readonly string[]): string[] {
  return source.filter((column) => !current.includes(column));
}

describe('L10.3 legacy token-table rebuild is non-lossy', () => {
  it('carries every extra column and every row through the sessions rebuild', () => {
    const db = buildSessionsDb();
    const before = db
      .prepare(
        `SELECT id, token, user_id, expires_at, created_at, user_agent, last_seen
         FROM sessions ORDER BY id`,
      )
      .all() as Array<Omit<Row, 'token_hash'>>;
    expect(before).toHaveLength(37);
    const beforeCounts = nonNullCounts(db, 'sessions', [
      'id',
      'token',
      'user_id',
      'expires_at',
      'created_at',
      'user_agent',
      'last_seen',
    ]);
    ensureHashedTokenSchema(db);

    const columns = columnNames(db, 'sessions');
    const missing = missingColumns(['token_hash', 'user_agent', 'last_seen'], columns);
    expect(missing, `upgrade dropped source column(s): ${missing.join(', ')}`).toEqual([]);

    const after = db
      .prepare(
        `SELECT id, token, token_hash, user_id, expires_at, created_at, user_agent, last_seen
         FROM sessions ORDER BY id`,
      )
      .all() as Row[];
    expect(after, 'row count must equal the source row count').toHaveLength(before.length);

    for (const source of before) {
      if (source.token === null) throw new Error(`row ${source.id} fixture has a NULL plaintext token`);
      const target = after.find((row) => row.id === source.id);
      expect(target, `row ${source.id} is missing after the upgrade`).toBeDefined();
      expect(target!.user_id, `row ${source.id} user_id`).toBe(source.user_id);
      expect(target!.expires_at, `row ${source.id} expires_at`).toBe(source.expires_at);
      expect(target!.created_at, `row ${source.id} created_at`).toBe(source.created_at);
      expect(target!.user_agent, `row ${source.id} user_agent (NULL must stay NULL)`).toBe(
        source.user_agent,
      );
      expect(target!.last_seen, `row ${source.id} last_seen`).toBe(source.last_seen);

      if (source.token === '') {
        // Already-hashed row: the digest is untouched, plaintext stays cleared.
        expect(target!.token_hash, `row ${source.id} token_hash`).toBe(sha256('already-hashed-raw'));
        expect(target!.token, `row ${source.id} plaintext must stay cleared`).toBe('');
      } else {
        expect(target!.token_hash, `row ${source.id} must be hashed from its plaintext`).toBe(
          sha256(source.token),
        );
        expect(target!.token, `row ${source.id} plaintext must be cleared`).toBe('');
      }
    }

    // Per-column non-NULL counts match the source on every original column:
    // the rebuild rewrites the plaintext token as '' (still non-NULL) rather
    // than dropping the value, and NULLs stay NULL.
    const originalColumns = [
      'id',
      'token',
      'user_id',
      'expires_at',
      'created_at',
      'user_agent',
      'last_seen',
    ] as const;
    expect(nonNullCounts(db, 'sessions', originalColumns)).toEqual(beforeCounts);
    expect(nonNullCounts(db, 'sessions', ['token_hash']).token_hash, 'every row must carry a digest').toBe(
      before.length,
    );

    // UNIQUE(token) was relaxed, NOT copied: a second empty token is allowed.
    expect(() =>
      db
        .prepare(
          `INSERT INTO sessions (token, user_id, expires_at, user_agent, last_seen)
           VALUES ('', 9999, '2027-01-01 00:00:00', 'ua-new', '2026-06-01 00:00:00')`,
        )
        .run(),
    ).not.toThrow();

    // AUTOINCREMENT and the primary key survived: the next id is 38.
    expect(Number((db.prepare('SELECT MAX(id) AS id FROM sessions').get() as { id: number }).id)).toBe(38);

    // No staging table left behind.
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions_l15'").get(),
    ).toBeUndefined();
  });

  it('carries every extra column and every row through the password_reset_tokens rebuild', () => {
    const db = buildResetsDb();
    const beforeCounts = nonNullCounts(db, 'password_reset_tokens', RESET_COLUMNS.filter((c) => c !== 'token_hash'));

    ensureHashedTokenSchema(db);

    const columns = columnNames(db, 'password_reset_tokens');
    const missing = missingColumns(['token_hash', 'channel'], columns);
    expect(missing, `upgrade dropped source column(s): ${missing.join(', ')}`).toEqual([]);

    const rows = db
      .prepare(
        `SELECT id, user_id, token, token_hash, expires_at, used, created_at, channel
         FROM password_reset_tokens ORDER BY id`,
      )
      .all() as Row[];
    expect(rows).toHaveLength(2);
    expect(rows[0].channel, 'row 1 channel').toBe('email');
    expect(rows[1].channel, 'row 2 channel').toBe('sms');
    expect(rows[0].token_hash).toBe(sha256('reset-raw-1'));
    expect(rows[0].token).toBe('');
    expect(rows[1].token_hash).toBe(sha256('reset-raw-2'));
    expect(rows[1].used, 'used flag must survive').toBe(1);

    expect(nonNullCounts(db, 'password_reset_tokens', RESET_COLUMNS.filter((c) => c !== 'token_hash'))).toEqual(
      beforeCounts,
    );
    expect(nonNullCounts(db, 'password_reset_tokens', ['token_hash']).token_hash).toBe(2);
  });

  it('rehashes a plaintext row in place on first use and clears the plaintext', () => {
    const db = buildSessionsDb();
    ensureHashedTokenSchema(db);

    // A row that still carries only plaintext (bypassed the back-fill): the
    // first use must rehash it and clear the plaintext, not reject it.
    const raw = 'late-legacy-raw';
    db.prepare(
      `INSERT INTO sessions (token, user_id, expires_at, user_agent, last_seen)
       VALUES (?, 4242, '2027-02-01 00:00:00', 'ua-late', '2026-06-01 00:00:00')`,
    ).run(raw);

    const found = findByRawToken(db, 'sessions', raw);
    expect(found, 'legacy plaintext row must resolve on first use').toBeDefined();
    expect(found!.token_hash).toBe(sha256(raw));

    const row = db
      .prepare('SELECT token, token_hash FROM sessions WHERE id = ?')
      .get(Number(found!.id)) as { token: string; token_hash: string };
    expect(row.token_hash).toBe(sha256(raw));
    expect(row.token, 'plaintext must be cleared after the rehash').toBe('');
  });

  it('refuses to rebuild when a trigger would be dropped, leaving the table untouched', () => {
    const db = new Database(':memory:');
    db.exec(`
      ${SESSIONS_LEGACY};
      CREATE TRIGGER sessions_keep_audit AFTER INSERT ON sessions
      BEGIN
        UPDATE sessions SET last_seen = datetime('now') WHERE id = NEW.id;
      END;
    `);
    db.prepare(
      `INSERT INTO sessions (token, user_id, expires_at, user_agent, last_seen)
       VALUES ('trigger-raw', 7, '2027-01-01 00:00:00', 'ua', '2026-01-01 00:00:00')`,
    ).run();

    expect(() => ensureHashedTokenSchema(db)).toThrow(/trigger/);

    const columns = columnNames(db, 'sessions');
    expect(columns, 'the refusal must not drop the extra column').toContain('user_agent');
    expect(columns, 'the refusal must not add token_hash before the rebuild').not.toContain(
      'token_hash',
    );
    expect(Number((db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n)).toBe(1);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions_l15'").get(),
    ).toBeUndefined();
  });
});