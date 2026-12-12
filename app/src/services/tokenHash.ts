/**
 * tokenHash.ts — L1.5 hashed-token storage for sessions, password-reset
 * tokens, and SSE stream tickets.
 *
 * Raw values are high-entropy (32 random bytes, hex-encoded) bearer secrets
 * issued to clients. The database only ever stores their SHA-256 digest:
 *   session token  -> sessions.token_hash
 *   reset token    -> password_reset_tokens.token_hash
 *   stream ticket  -> stream_tickets.ticket_hash
 * Lookups hash the presented value and match on the digest column, so a
 * database read (backup, dump, SQL injection) yields no usable credential.
 * SHA-256 without salt is correct here: the inputs are unguessable random
 * values, not human-chosen passwords (those stay bcrypt).
 *
 * Legacy plaintext rows: on the SUCCESS path of a lookup the presented raw
 * value is still available, so a pre-L1.5 row is rehashed into its hash
 * column in place and its plaintext column cleared — the live session/reset
 * token is NOT invalidated on first use after the change. A raw value that
 * never comes back simply expires under the existing cleanup.
 */
import Database from 'better-sqlite3';
import { createHash, randomBytes } from 'crypto';

export const STREAM_TICKET_TTL_MS = 120_000; // 2 minutes, single-purpose

/**
 * Expiry timestamps written by this app are UTC rendered without a zone
 * ("2026-12-11 04:33:12", from toISOString().replace('T',' ')). `new Date()`
 * on that string applies the SERVER's local zone, which made tokens look
 * hours expired (and made sessions die early). Treat a zone-less value as UTC
 * and accept epoch millis / Date / full ISO strings as-is.
 */
const NAIVE_UTC_TS = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

export function parseExpiry(value: string | number | Date | null | undefined): number {
  if (value === null || value === undefined) return 0;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  const s = String(value).trim();
  if (!s) return 0;
  const normalized = NAIVE_UTC_TS.test(s) ? `${s.replace(' ', 'T')}Z` : s;
  return Date.parse(normalized);
}

export function isExpired(expiresAt: string | number | Date | null | undefined, nowMs = Date.now()): boolean {
  return !(parseExpiry(expiresAt) > nowMs);
}

export function hashToken(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function newRawToken(): string {
  return randomBytes(32).toString('hex');
}

function tableColumns(db: Database.Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

/**
 * Add the hash column to a legacy table if missing and back-fill it from any
 * plaintext rows still present (boot-time rehash migration). Rows that cannot
 * be back-filled (no plaintext left) are left untouched: their presented raw
 * value, when it next arrives, is matched by hashToken(raw).
 */
export function ensureTokenHashColumn(
  db: Database.Database,
  table: string,
  hashColumn: string,
): void {
  const cols = tableColumns(db, table);
  if (cols.size === 0) return; // table created by boot DDL later/elsewhere
  if (!cols.has(hashColumn)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${hashColumn} TEXT`);
  }
  if (cols.has('token')) {
    const rows = db
      .prepare(`SELECT id, token FROM ${table} WHERE token IS NOT NULL AND token != ''`)
      .all() as Array<{ id: number; token: string }>;
    const upd = db.prepare(`UPDATE ${table} SET ${hashColumn} = ? WHERE id = ?`);
    const backfill = db.transaction((items: Array<{ id: number; token: string }>) => {
      for (const row of items) upd.run(hashToken(row.token), row.id);
    });
    backfill(rows);
  }
  try {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${table}_${hashColumn} ON ${table}(${hashColumn})`);
  } catch {
    /* duplicate legacy rows: index creation is best-effort, lookups still work */
  }
}

/**
 * Legacy tables created before L1.5 declared `token TEXT UNIQUE NOT NULL`.
 * That constraint made the cleared/NULL placeholder impossible, so rebuild the
 * table in the new shape: token becomes nullable and non-unique, token_hash
 * becomes UNIQUE, and every row's plaintext token is dropped (its hash is
 * already back-filled by ensureTokenHashColumn). Runs once: the rebuilt SQL no
 * longer matches the old definition, so a later boot is a no-op.
 */
function rebuildLegacyTokenTable(
  db: Database.Database,
  table: 'sessions' | 'password_reset_tokens',
): void {
  const meta = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { sql?: string } | undefined;
  if (!meta?.sql) return;
  if (!/token\s+TEXT\s+UNIQUE\s+NOT NULL/i.test(meta.sql)) return;

  const isSessions = table === 'sessions';
  const newTable = `${table}_l15`;
  const ddl = isSessions
    ? `CREATE TABLE ${newTable} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token TEXT,
        token_hash TEXT UNIQUE,
        user_id INTEGER NOT NULL,
        expires_at DATETIME NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
    : `CREATE TABLE ${newTable} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        token TEXT,
        token_hash TEXT UNIQUE,
        expires_at DATETIME NOT NULL,
        used INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`;
  const copy = isSessions
    ? `INSERT INTO ${newTable} (id, token, token_hash, user_id, expires_at, created_at)
       SELECT id, NULL, token_hash, user_id, expires_at, created_at FROM ${table}`
    : `INSERT INTO ${newTable} (id, user_id, token, token_hash, expires_at, used, created_at)
       SELECT id, user_id, NULL, token_hash, expires_at, used, created_at FROM ${table}`;

  const rebuild = db.transaction(() => {
    db.exec(ddl);
    db.exec(copy);
    db.exec(`DROP TABLE ${table}`);
    db.exec(`ALTER TABLE ${newTable} RENAME TO ${table}`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${table}_token_hash ON ${table}(token_hash)`);
  });
  rebuild();
}

/** Boot-time schema for the hashed session/reset columns + stream tickets. */
export function ensureHashedTokenSchema(db: Database.Database): void {
  ensureTokenHashColumn(db, 'sessions', 'token_hash');
  ensureTokenHashColumn(db, 'password_reset_tokens', 'token_hash');
  // Convert pre-L1.5 tables (UNIQUE NOT NULL token) in place, preserving rows.
  rebuildLegacyTokenTable(db, 'sessions');
  rebuildLegacyTokenTable(db, 'password_reset_tokens');
  db.exec(`
    CREATE TABLE IF NOT EXISTS stream_tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_hash TEXT UNIQUE NOT NULL,
      user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_stream_tickets_expires ON stream_tickets(expires_at);
  `);
}

/**
 * Resolve a raw bearer token to its session row (or reset row) by hash.
 * Legacy fallback: a row whose hash column is empty but whose plaintext
 * column still equals the presented value is rehashed in place (plaintext
 * cleared) and returned — a live credential survives the upgrade.
 */
export function findByRawToken(
  db: Database.Database,
  table: string,
  raw: string,
): Record<string, any> | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const hash = hashToken(raw);
  const byHash = db
    .prepare(`SELECT * FROM ${table} WHERE token_hash = ?`)
    .get(hash) as Record<string, any> | undefined;
  if (byHash) return byHash;
  const cols = tableColumns(db, table);
  if (!cols.has('token')) return undefined;
  const legacy = db
    .prepare(`SELECT * FROM ${table} WHERE token = ?`)
    .get(raw) as Record<string, any> | undefined;
  if (!legacy) return undefined;
  // First use after the change: rehash the live row, drop the plaintext.
  try {
    db.prepare(`UPDATE ${table} SET token_hash = ?, token = '' WHERE id = ?`).run(hash, legacy.id);
  } catch {
    return undefined; // hash collision with another row — refuse, force re-login
  }
  return { ...legacy, token_hash: hash, token: '' };
}

/** Mint a short-lived stream ticket; only its hash is stored. */
export function issueStreamTicket(db: Database.Database, userId: number): string {
  const raw = newRawToken();
  db.prepare('INSERT INTO stream_tickets (ticket_hash, user_id, expires_at) VALUES (?, ?, ?)').run(
    hashToken(raw),
    userId,
    Date.now() + STREAM_TICKET_TTL_MS,
  );
  return raw;
}

/** Resolve a stream ticket by hash; expired tickets resolve to null. */
export function resolveStreamTicket(db: Database.Database, raw: string): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const row = db
    .prepare('SELECT user_id, expires_at FROM stream_tickets WHERE ticket_hash = ?')
    .get(hashToken(raw)) as { user_id: number; expires_at: number } | undefined;
  if (!row || row.expires_at <= Date.now()) return null;
  return Number(row.user_id);
}
