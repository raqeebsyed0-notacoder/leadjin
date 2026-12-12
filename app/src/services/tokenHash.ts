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

interface ColumnMeta {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

interface IndexMeta {
  name: string;
  unique: number;
  origin: string;
  partial: number;
}

/** PRAGMA table_info, typed: name/type/notnull/default/pk per column. */
function columnMeta(db: Database.Database, table: string): ColumnMeta[] {
  return db.prepare(`PRAGMA table_info(${table})`).all() as ColumnMeta[];
}

function tableIndexes(db: Database.Database, table: string): IndexMeta[] {
  return db.prepare(`PRAGMA index_list(${table})`).all() as IndexMeta[];
}

function indexColumnNames(db: Database.Database, index: string): string[] {
  return (db.prepare(`PRAGMA index_info(${index})`).all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

function quotedIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function tableExists(db: Database.Database, table: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) !== undefined
  );
}

/**
 * The value written for each column when copying a row into the replacement.
 * Every column is carried verbatim except `token`: where a digest exists the
 * plaintext is cleared (the digest is the credential and the lookup path), and
 * where it does not the plaintext is carried forward so the legacy first-use
 * fallback still works. Counts therefore stay comparable with the source.
 */
function copyExpression(column: ColumnMeta): string {
  if (column.name !== 'token') return quotedIdentifier(column.name);
  const token = quotedIdentifier('token');
  const hash = quotedIdentifier('token_hash');
  return `CASE WHEN ${token} IS NOT NULL AND ${token} <> '' AND ${hash} IS NOT NULL AND ${hash} <> '' THEN '' ELSE ${token} END`;
}

/**
 * Build the replacement table's DDL from the source columns. Only `token` is
 * relaxed (it is the column the rebuild rewrites); every other column keeps
 * its declared type, NOT NULL and DEFAULT. The primary key is preserved —
 * INTEGER PRIMARY KEY AUTOINCREMENT when the source had it, otherwise a table
 *-level PRIMARY KEY for composite keys.
 */
function deriveReplacementTableSQL(
  sourceTable: string,
  sourceSql: string,
  columns: ColumnMeta[],
): string {
  const pkColumns = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk);
  const autoIncrement = /AUTOINCREMENT/i.test(sourceSql);
  const singleIntegerPk =
    pkColumns.length === 1 && pkColumns[0].pk === 1 && pkColumns[0].type.toUpperCase() === 'INTEGER';

  const definitions = columns.map((column) => {
    let definition = `${quotedIdentifier(column.name)} ${column.type}`;
    if (column.name === 'token') {
      // Relaxed, and NOT NULL is dropped unconditionally rather than kept when
      // the source has no NULLs: the new shape must accept the NULL token that
      // rotatingAuth.ts:117 writes next to a digest (rotating session slot)
      // and the '' written when a legacy row is rehashed on first use. The
      // pre-L1.5 DDL was nullable for exactly that reason, so keeping NOT
      // NULL here would reject a write the product already performs.
      if (column.dflt_value !== null) definition += ` DEFAULT ${column.dflt_value}`;
      return definition;
    }
    if (column.notnull) definition += ' NOT NULL';
    if (column.dflt_value !== null) definition += ` DEFAULT ${column.dflt_value}`;
    return definition;
  });

  if (singleIntegerPk) {
    const pk = pkColumns[0];
    const index = columns.indexOf(pk);
    definitions[index] = `${quotedIdentifier(pk.name)} INTEGER PRIMARY KEY${
      autoIncrement ? ' AUTOINCREMENT' : ''
    }`;
  } else if (pkColumns.length > 0) {
    definitions.push(`PRIMARY KEY (${pkColumns.map((column) => quotedIdentifier(column.name)).join(', ')})`);
  }

  return `CREATE TABLE ${quotedIdentifier(`${sourceTable}_l15`)} (\n  ${definitions.join(',\n  ')}\n)`;
}

/** Stable, type-aware cell comparison so INTEGER 5 and TEXT '5' are not conflated. */
function canonicalValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Buffer.isBuffer(value)) return `buffer:${value.toString('hex')}`;
  if (typeof value === 'number') return `number:${String(value)}`;
  if (typeof value === 'bigint') return `bigint:${value.toString()}`;
  if (typeof value === 'string') return `string:${value}`;
  if (typeof value === 'boolean') return `boolean:${value}`;
  return `other:${JSON.stringify(value)}`;
}

type RowCursor = Iterator<unknown[]> & Iterable<unknown[]>;

/**
 * Fail-safe verification, run inside the rebuild transaction before DROP:
 * row count, every column's non-NULL count (using the same copy expression on
 * the source) and every cell of every row. Any mismatch throws, which rolls
 * the transaction back and leaves the original table untouched.
 */
function assertRebuildIntegrity(
  db: Database.Database,
  sourceTable: string,
  targetTable: string,
  columns: ColumnMeta[],
  expressions: string[],
  orderBy: string,
): void {
  const countOf = (table: string): number =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

  const sourceRows = countOf(sourceTable);
  const targetRows = countOf(targetTable);
  if (sourceRows !== targetRows) {
    throw new Error(`rebuild ${sourceTable} -> ${targetTable}: row count ${targetRows} != ${sourceRows}`);
  }

  for (let i = 0; i < columns.length; i += 1) {
    const column = columns[i];
    const sourceNulls = (
      db.prepare(`SELECT COUNT(*) AS n FROM ${sourceTable} WHERE ${expressions[i]} IS NULL`).get() as {
        n: number;
      }
    ).n;
    const targetNulls = (
      db
        .prepare(`SELECT COUNT(*) AS n FROM ${targetTable} WHERE ${quotedIdentifier(column.name)} IS NULL`)
        .get() as { n: number }
    ).n;
    if (sourceNulls !== targetNulls) {
      throw new Error(
        `rebuild ${sourceTable} -> ${targetTable}: column ${column.name} NULL count ${targetNulls} != ${sourceNulls}`,
      );
    }
  }

  const selectList = expressions
    .map((expression, i) => `${expression} AS ${quotedIdentifier(columns[i].name)}`)
    .join(', ');
  const targetList = columns.map((column) => quotedIdentifier(column.name)).join(', ');
  const sourceCursor = db
    .prepare(`SELECT ${selectList} FROM ${sourceTable} ORDER BY ${orderBy}`)
    .iterate() as unknown as RowCursor;
  const targetCursor = db
    .prepare(`SELECT ${targetList} FROM ${targetTable} ORDER BY ${orderBy}`)
    .iterate() as unknown as RowCursor;

  let row = 0;
  let sourceRow = sourceCursor.next();
  let targetRow = targetCursor.next();
  while (!sourceRow.done) {
    if (targetRow.done) {
      throw new Error(`rebuild ${sourceTable} -> ${targetTable}: row ${row} is missing after the copy`);
    }
    const values = targetRow.value as unknown[];
    for (let c = 0; c < columns.length; c += 1) {
      if (canonicalValue(sourceRow.value[c]) !== canonicalValue(values[c])) {
        throw new Error(
          `rebuild ${sourceTable} -> ${targetTable}: row ${row} column ${columns[c].name} did not survive the copy`,
        );
      }
    }
    row += 1;
    sourceRow = sourceCursor.next();
    targetRow = targetCursor.next();
  }
  if (!targetRow.done) {
    throw new Error(`rebuild ${sourceTable} -> ${targetTable}: target has more rows than the source`);
  }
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
 * That constraint made the cleared/NULL placeholder impossible, so the table
 * is rebuilt in the new shape: token becomes nullable and non-unique,
 * token_hash becomes UNIQUE, and every row's plaintext token is dropped (its
 * hash is already back-filled by ensureTokenHashColumn).
 *
 * The replacement shape is DERIVED from the source table's own
 * PRAGMA table_info, not from a fixed column list: every existing column is
 * carried forward with its type, default and NOT NULL, token_hash is added
 * when absent, and only the token column's UNIQUE/NOT NULL is relaxed (the
 * rebuild writes '' for a row that has a digest and may write NULL for a row
 * that has neither). Any column a later migration or boot DDL added — user
 * agent, ip, last_seen — therefore survives the upgrade instead of being
 * silently dropped.
 *
 * The copy is verified inside the same transaction before anything is
 * dropped: row count, every column's non-NULL count and every cell are
 * compared against the source, and any mismatch throws and rolls the
 * transaction back, leaving the original table intact (fail-safe, not
 * fail-open). Triggers on the table are refused outright because DROP TABLE
 * would drop them, and foreign keys are off for the duration so dropping the
 * table cannot cascade into child rows. Runs once: the rebuilt SQL no longer
 * matches the old definition, so a later boot is a no-op.
 */
function rebuildLegacyTokenTable(
  db: Database.Database,
  table: 'sessions' | 'password_reset_tokens',
): void {
  const meta = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { sql?: string } | undefined;
  if (!meta?.sql) return;
  const sourceSql = meta.sql;

  const beforeColumns = columnMeta(db, table);
  const token = beforeColumns.find((column) => column.name === 'token');
  if (!token) return;

  // The legacy constraint is UNIQUE(token), reported as a unique index with a
  // single column. Without it there is nothing to relax and nothing to rebuild.
  const indexes = tableIndexes(db, table);
  const tokenUnique = indexes.some(
    (index) =>
      index.unique === 1 &&
      indexColumnNames(db, index.name).length === 1 &&
      indexColumnNames(db, index.name)[0] === 'token',
  );
  if (!tokenUnique) return;

  // Refuse shapes the derived copy cannot reproduce faithfully: generated
  // columns cannot be written, and partial indexes carry a WHERE clause this
  // rebuild does not restate. Both would be silently lost by DROP TABLE.
  if (/GENERATED\s+ALWAYS/i.test(sourceSql)) {
    throw new Error(`refusing to rebuild ${table}: it contains generated columns`);
  }
  if (indexes.some((index) => index.partial === 1)) {
    throw new Error(`refusing to rebuild ${table}: it contains partial indexes`);
  }

  // All refusals happen before any write so a refused rebuild leaves the
  // original table completely untouched (not just row-wise intact).
  const triggers = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?")
    .all(table) as Array<{ name: string }>;
  if (triggers.length > 0) {
    throw new Error(
      `refusing to rebuild ${table}: ${triggers.length} trigger(s) would be dropped (${triggers
        .map((trigger) => trigger.name)
        .join(', ')})`,
    );
  }

  const newTable = `${table}_l15`;
  if (tableExists(db, newTable)) {
    throw new Error(`refusing to rebuild ${table}: leftover ${newTable} table exists`);
  }

  // DROP TABLE performs an implicit DELETE and would fire ON DELETE CASCADE on
  // referencing children. Foreign keys are off only for this synchronous
  // rebuild and restored in `finally`; the transaction still rolls back on error.
  const foreignKeysOn = (db.pragma('foreign_keys', { simple: true }) as number) !== 0;
  if (foreignKeysOn) db.pragma('foreign_keys = OFF');

  // Capture the source index definitions before the swap: after the old table
  // is dropped and the copy renamed into place, those index names no longer
  // resolve, and PRAGMA index_info would return an empty column list.
  const indexPlans = indexes.map((index) => ({
    name: index.name,
    unique: index.unique === 1,
    columns: indexColumnNames(db, index.name),
  }));

  const rebuild = db.transaction((): { columns: number; rows: number } => {
    // Inside the transaction so a failed verification rolls the token_hash
    // ADD COLUMN and back-fill back out too, not just the table swap.
    ensureTokenHashColumn(db, table, 'token_hash');

    const columns = columnMeta(db, table);
    const expressions = columns.map((column) => copyExpression(column));
    const ddl = deriveReplacementTableSQL(table, sourceSql, columns);
    const columnList = columns.map((column) => quotedIdentifier(column.name)).join(', ');
    const orderBy = quotedIdentifier(columns.find((column) => column.pk > 0)?.name ?? 'rowid');
    const sourceRows = (
      db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }
    ).n;

    db.exec(ddl);
    db.exec(`INSERT INTO ${newTable} (${columnList}) SELECT ${expressions.join(', ')} FROM ${table}`);
    assertRebuildIntegrity(db, table, newTable, columns, expressions, orderBy);

    // Swap first: SQLite index names are database-wide, so the replacement
    // table cannot carry the source's index names while the old table (and
    // its indexes) still exist. Dropping the old table frees them; the rename
    // puts the verified copy back under the live name. Any failure below
    // rolls the whole transaction back, original table and indexes intact.
    db.exec(`DROP TABLE ${table}`);
    db.exec(`ALTER TABLE ${newTable} RENAME TO ${table}`);

    // Recreate every index the source had, except the UNIQUE(token) constraint
    // that this rebuild deliberately relaxes. Autoindexes get a deterministic
    // name so the constraint is still enforced on the other columns.
    for (const index of indexPlans) {
      const isRelaxedTokenUnique =
        index.unique && index.columns.length === 1 && index.columns[0] === 'token';
      if (isRelaxedTokenUnique) continue;
      const name = index.name.startsWith('sqlite_autoindex_')
        ? `idx_${table}_${index.columns.join('_')}`
        : index.name;
      db.exec(
        `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${quotedIdentifier(name)} ON ${table} (${index.columns
          .map((column) => quotedIdentifier(column))
          .join(', ')})`,
      );
    }
    try {
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${table}_token_hash ON ${table}(token_hash)`);
    } catch (error) {
      // Duplicate digests: lookups still work, the index is best-effort. Data
      // is already copied and verified, so this must not abort the upgrade.
      console.log(`[TokenHash] warn: could not unique-index ${table}.token_hash: ${String(error)}`);
    }

    return { columns: columns.length, rows: sourceRows };
  });

  let result: { columns: number; rows: number };
  try {
    result = rebuild();
  } finally {
    if (foreignKeysOn) db.pragma('foreign_keys = ON');
  }

  console.log(
    `[TokenHash] rebuilt legacy ${table}: ${result.rows} rows, ${result.columns} columns carried ` +
      `forward (${columnMeta(db, table).map((column) => column.name).join(', ')}), UNIQUE(token) relaxed`,
  );
}

/** Boot-time schema for the hashed session/reset columns + stream tickets. */
export function ensureHashedTokenSchema(db: Database.Database): void {
  // Convert pre-L1.5 tables (UNIQUE NOT NULL token) in place, preserving rows
  // and every extra column. The rebuild is self-contained: it adds and
  // back-fills token_hash inside its own transaction, so a refusal or a failed
  // verification leaves the original table completely untouched.
  rebuildLegacyTokenTable(db, 'sessions');
  rebuildLegacyTokenTable(db, 'password_reset_tokens');
  ensureTokenHashColumn(db, 'sessions', 'token_hash');
  ensureTokenHashColumn(db, 'password_reset_tokens', 'token_hash');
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
