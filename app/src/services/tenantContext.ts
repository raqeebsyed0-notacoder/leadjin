/**
 * tenantContext.ts — several client workspaces under one login (F20).
 *
 * A workspace is a row; data is scoped by a tenant column that is added to the
 * tables we already have (leads, email_queue, email_sequences). Reads go
 * through `scopedWhere`, and `assertSameWorkspace` refuses a cross-workspace
 * row instead of returning it.
 *
 * Note: `db.exec` in this project is SQLite DDL execution, not child_process.
 */

import type Database from 'better-sqlite3';

type Db = Database.Database;

export interface Workspace {
  id: number;
  slug: string;
  name: string;
  user_id: number;
  created_at?: string;
}

export const TENANT_TABLES = ['leads', 'email_queue', 'email_sequences'] as const;

export function ensureTenantSchema(db: Db): { tables: string[]; added: string[] } {
  db.exec(`
    CREATE TABLE IF NOT EXISTS client_workspaces (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_workspaces_user ON client_workspaces (user_id);
  `);

  const added: string[] = [];
  for (const table of TENANT_TABLES) {
    const exists = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) as { name: string } | undefined;
    if (!exists) continue;
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'tenant_id')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN tenant_id INTEGER`);
      added.push(table);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_leads_tenant ON leads (tenant_id)');
  return { tables: [...TENANT_TABLES], added };
}

export function createWorkspace(db: Db, input: { slug: string; name: string; userId: number }): Workspace {
  ensureTenantSchema(db);
  const slug = String(input.slug || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(slug)) throw new Error('slug must be lowercase letters, digits or hyphens');
  db.prepare(
    `INSERT INTO client_workspaces (slug, name, user_id) VALUES (?, ?, ?)
     ON CONFLICT(slug) DO UPDATE SET name = excluded.name`,
  ).run(slug, input.name, input.userId);
  const row = db.prepare('SELECT * FROM client_workspaces WHERE slug = ?').get(slug) as Workspace;
  return row;
}

/** The user's workspace with this slug, or their first one, or a fresh default. */
export function resolveWorkspace(db: Db, userId: number, slug?: string): Workspace {
  ensureTenantSchema(db);
  if (slug) {
    const row = db
      .prepare('SELECT * FROM client_workspaces WHERE slug = ? AND user_id = ?')
      .get(slug, userId) as Workspace | undefined;
    if (!row) throw new Error('workspace_not_found');
    return row;
  }
  const existing = db
    .prepare('SELECT * FROM client_workspaces WHERE user_id = ? ORDER BY id LIMIT 1')
    .get(userId) as Workspace | undefined;
  if (existing) return existing;
  return createWorkspace(db, { slug: 'default', name: 'Default workspace', userId });
}

/**
 * The tenant (workspace) a lead must carry for a user. The tenant always comes
 * from the session user, never from the request body. A user with no workspace
 * yet gets a per-user default workspace (`u<id>-default`): the shared 'default'
 * slug is UNIQUE and would merge distinct callers into one tenant, so it is
 * never used here. Callers that need a deterministic tenant for a write use
 * this so the row and every scoped query agree.
 */
export function tenantIdForUser(db: Db, userId: number): number {
  ensureTenantSchema(db);
  const existing = db
    .prepare('SELECT id FROM client_workspaces WHERE user_id = ? ORDER BY id LIMIT 1')
    .get(userId) as { id: number } | undefined;
  if (existing) return existing.id;
  return createWorkspace(db, { slug: `u${userId}-default`, name: 'Default workspace', userId }).id;
}

/** A WHERE fragment plus its parameters, for any tenant-scoped read. */
export function scopedWhere(workspaceId: number, column = 'tenant_id'): { clause: string; params: number[] } {
  return { clause: `${column} = ?`, params: [workspaceId] };
}

export class CrossWorkspaceError extends Error {
  readonly code = 'cross_workspace_refused';
  constructor(message = 'row belongs to another workspace') {
    super(message);
    this.name = 'CrossWorkspaceError';
  }
}

/** Refuse a row that belongs to a different workspace. A null tenant is refused too. */
export function assertSameWorkspace(workspaceId: number, row: { tenant_id?: number | null } | null | undefined): void {
  if (!row) throw new CrossWorkspaceError('row_not_found');
  if (row.tenant_id === null || row.tenant_id === undefined) throw new CrossWorkspaceError('row_unassigned');
  if (Number(row.tenant_id) !== Number(workspaceId)) throw new CrossWorkspaceError();
}

export function assignLeadToWorkspace(db: Db, leadId: string, workspaceId: number): boolean {
  ensureTenantSchema(db);
  const info = db.prepare('UPDATE leads SET tenant_id = ? WHERE lead_id = ?').run(workspaceId, leadId);
  return info.changes === 1;
}

/** Scoped read: only rows that belong to this workspace. */
export function listWorkspaceLeads(db: Db, workspaceId: number, limit = 50): Array<{ lead_id: string; company: string | null }> {
  ensureTenantSchema(db);
  return db
    .prepare('SELECT lead_id, company FROM leads WHERE tenant_id = ? ORDER BY lead_id LIMIT ?')
    .all(workspaceId, Math.min(Math.max(limit, 1), 500)) as Array<{ lead_id: string; company: string | null }>;
}

export function workspaceSummary(db: Db, userId: number): Array<{ id: number; slug: string; name: string; leads: number }> {
  ensureTenantSchema(db);
  const rows = db.prepare('SELECT id, slug, name FROM client_workspaces WHERE user_id = ? ORDER BY id').all(userId) as Array<{
    id: number;
    slug: string;
    name: string;
  }>;
  return rows.map((row) => ({
    ...row,
    leads: Number(
      (db.prepare('SELECT COUNT(*) AS c FROM leads WHERE tenant_id = ?').get(row.id) as { c: number } | undefined)?.c ?? 0,
    ),
  }));
}
