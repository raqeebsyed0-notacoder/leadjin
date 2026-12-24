import Database from 'better-sqlite3';

/**
 * L1.10 — PDPL data model (D7 / LJ-049 / T24).
 *
 * People data lives in the customer's workspace, never in a shared pool:
 *
 *   client_workspaces  the tenant (created by F20 tenantContext.ts; here we
 *                      ensure it exists and add the per-tenant retention_days
 *                      setting that D7 requires)
 *   workspace_people   people records, tenant-scoped, with the region derived
 *                      per country and an explicit retention_expires_at
 *   opt_outs           the minimal opt-out list: a per-tenant HMAC-SHA256 hash
 *                      of the normalized address, no address, no reason, no
 *                      person row required. Retention never touches it, so an
 *                      opt-out still blocks after the person row is deleted.
 *   retention_runs     audit trail of every retention run per tenant
 *
 * The table is deliberately separate from `leads`: a lead is a sales record,
 * a workspace person is a person record under PDPL, and the two have
 * different retention and deletion rules.
 *
 * Rollback (down) removes the objects this migration created. It does not
 * drop `leads.tenant_id`, which F20's tenantContext owns and which other
 * lanes read.
 */

const WORKSPACES_DDL = `
  CREATE TABLE IF NOT EXISTS client_workspaces (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (user_id, slug)
  );
  CREATE INDEX IF NOT EXISTS idx_workspaces_user ON client_workspaces (user_id);
`;

const PEOPLE_DDL = `
  CREATE TABLE IF NOT EXISTS workspace_people (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES client_workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    title TEXT,
    company TEXT,
    domain TEXT,
    email TEXT,
    phone TEXT,
    city TEXT,
    region TEXT NOT NULL,
    country TEXT NOT NULL,
    source TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    retention_expires_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_workspace_people_tenant ON workspace_people (tenant_id);
  CREATE INDEX IF NOT EXISTS idx_workspace_people_expiry ON workspace_people (retention_expires_at);
  CREATE INDEX IF NOT EXISTS idx_workspace_people_email ON workspace_people (tenant_id, email);
`;

const OPT_OUTS_DDL = `
  CREATE TABLE IF NOT EXISTS opt_outs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES client_workspaces(id) ON DELETE CASCADE,
    email_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (tenant_id, email_hash)
  );
  CREATE INDEX IF NOT EXISTS idx_opt_outs_tenant ON opt_outs (tenant_id);
`;

const RETENTION_RUNS_DDL = `
  CREATE TABLE IF NOT EXISTS retention_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES client_workspaces(id) ON DELETE CASCADE,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    deleted_people INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'running'
  );
  CREATE INDEX IF NOT EXISTS idx_retention_runs_tenant ON retention_runs (tenant_id);
`;

function columnNames(db: Database.Database, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function addColumnIfMissing(db: Database.Database, table: string, columnDef: string): void {
  const name = columnDef.split(' ')[0];
  if (!columnNames(db, table).includes(name)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`);
  }
}

export const migration = {
  version: 2,
  name: 'pdpl_workspace_data_model',

  up(db: Database.Database): void {
    // Tenant rows first: every PDPL table FKs to them.
    db.exec(WORKSPACES_DDL);
    // D7: retention is a per-tenant setting, not a process-wide constant.
    addColumnIfMissing(db, 'client_workspaces', 'retention_days INTEGER NOT NULL DEFAULT 90');

    db.exec(PEOPLE_DDL);
    db.exec(OPT_OUTS_DDL);
    db.exec(RETENTION_RUNS_DDL);

    // F20's tenant column on leads, so a lead and its people rows share one
    // tenant key even when the app boots without tenantContext.ts.
    addColumnIfMissing(db, 'leads', 'tenant_id INTEGER');
    db.exec('CREATE INDEX IF NOT EXISTS idx_leads_tenant ON leads (tenant_id)');
  },

  down(db: Database.Database): void {
    // Reverse order: children before parents.
    db.exec('DROP TABLE IF EXISTS retention_runs');
    db.exec('DROP TABLE IF EXISTS opt_outs');
    db.exec('DROP TABLE IF EXISTS workspace_people');

    // retention_days is this migration's addition to the F20 workspace row.
    if (columnNames(db, 'client_workspaces').includes('retention_days')) {
      db.exec('ALTER TABLE client_workspaces DROP COLUMN retention_days');
    }
  },
};