import Database from 'better-sqlite3';

/**
 * P1 (2026-12-24) tenancy/auth:
 *  - P1-01 client_workspaces slug unique per owner, not globally.
 *  - P1-02 leads primary key (tenant_id, lead_id): the same discovered lead
 *    may exist in two tenants; neither insert is silently dropped/merged.
 *  - P1-05/P1-07 google_oauth_states (hashed state, encrypted PKCE verifier)
 *    and email_verification_tokens (hashed) + users.email_verified_at.
 * Existing users are grandfathered verified at migration time (their accounts
 * predate verification); registrations after this migration start unverified
 * with no trial value. Null-tenant leads abort: tenant is never guessed.
 */
type Col = { name: string; type: string; notnull: number; dflt_value: string | null; pk: number };
const cols = (db: Database.Database, t: string) => db.prepare(`PRAGMA table_info("${t}")`).all() as Col[];
const exists = (db: Database.Database, t: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);

function rebuild(db: Database.Database, table: string, pkCols: string[], extraUnique?: string): void {
  const columns = cols(db, table);
  const indexes = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL",
  ).all(table) as Array<{ sql: string }>;
  const defs = columns.map((c) =>
    `"${c.name}" ${c.type || 'TEXT'}${c.notnull ? ' NOT NULL' : ''}${c.dflt_value != null ? ` DEFAULT ${c.dflt_value}` : ''}`,
  ).join(', ');
  const list = columns.map((c) => `"${c.name}"`).join(', ');
  const tmp = `${table}__p1_new`;
  db.exec(`CREATE TABLE "${tmp}" (${defs}, PRIMARY KEY (${pkCols.map((c) => `"${c}"`).join(', ')})${extraUnique ? `, UNIQUE (${extraUnique})` : ''})`);
  db.prepare(`INSERT INTO "${tmp}" (${list}) SELECT ${list} FROM "${table}"`).run();
  db.exec(`DROP TABLE "${table}"`);
  db.exec(`ALTER TABLE "${tmp}" RENAME TO "${table}"`);
  for (const idx of indexes) { try { db.exec(idx.sql); } catch { /* superseded index */ } }
}

export const migration = {
  version: 8,
  name: 'p1_tenancy_auth',
  up(db: Database.Database): void {
    if (exists(db, 'users')) {
      if (!cols(db, 'users').some((c) => c.name === 'email_verified_at')) db.exec('ALTER TABLE users ADD COLUMN email_verified_at TEXT');
      // One-time grandfathering: every account existing when this migration
      // first runs predates verification. Later registrations start NULL.
      db.prepare("UPDATE users SET email_verified_at = COALESCE(created_at, datetime('now')) WHERE email_verified_at IS NULL").run();
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS email_verification_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
        token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE IF NOT EXISTS google_oauth_states (
        id INTEGER PRIMARY KEY AUTOINCREMENT, state_hash TEXT NOT NULL UNIQUE,
        code_verifier_enc TEXT NOT NULL, expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')));
    `);
    if (exists(db, 'client_workspaces')) {
      const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='client_workspaces'").get() as { sql: string }).sql;
      if (/slug\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(sql)) rebuild(db, 'client_workspaces', ['id'], 'user_id, slug');
    }
    if (exists(db, 'leads')) {
      if (!cols(db, 'leads').some((c) => c.name === 'tenant_id')) db.exec('ALTER TABLE leads ADD COLUMN tenant_id INTEGER');
      const nulls = (db.prepare('SELECT COUNT(*) AS c FROM leads WHERE tenant_id IS NULL').get() as { c: number }).c;
      if (nulls > 0) throw new Error(`leads.tenant_id has ${nulls} NULL row(s); refusing composite-PK rebuild, tenant must be mapped explicitly (never guessed/merged)`);
      const pk = cols(db, 'leads').filter((c) => c.pk > 0).map((c) => c.name).sort();
      if (pk.join(',') !== 'lead_id,tenant_id') rebuild(db, 'leads', ['tenant_id', 'lead_id']);
    }
  },
  down(db: Database.Database): void {
    db.exec('DROP TABLE IF EXISTS google_oauth_states; DROP TABLE IF EXISTS email_verification_tokens;');
    // Reversing the composite PK fails loudly if two tenants share a lead_id.
    if (exists(db, 'leads')) rebuild(db, 'leads', ['lead_id']);
    if (exists(db, 'client_workspaces')) rebuild(db, 'client_workspaces', ['id'], 'slug');
  },
};
