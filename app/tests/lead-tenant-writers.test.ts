/**
 * L11.1 — every lead-creating writer must stamp the authenticated tenant,
 * and a tenant-less lead must be impossible.
 *
 * Writers driven through the public API:
 *   1. CSV upload confirm (POST /api/leads/upload-csv/confirm)
 *   2. CRM sync / manual create (POST /api/leads/sync)
 *   3. public form submission (POST /api/public/form/:slug, owner from the form)
 * MCP is read-only (list/get/search) — asserted by source scan below.
 *
 * The schema test runs migration 0007 on a scratch copy: with the opt-in it
 * backfills NULL tenants and rebuilds leads with tenant_id NOT NULL; without
 * it (the live-DB path) it refuses and leaves the schema untouched.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'fs';
import Database from 'better-sqlite3';
import { copyFileSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { ensurePublicInboundTables } from '../src/services/publicInbound.js';
import { MIGRATIONS } from '../src/db/migrations/index.js';
import { runMigrations } from '../src/db/migrate.js';

const API = process.env.LEADJIN_TEST_API_URL as string;
const DB_PATH = process.env.LEADJIN_TEST_DB_PATH as string;
const FIXTURE = resolve(__dirname, '..', 'data', 'test-gate1.db');

let seq = 0;
const uniq = (p: string) => `${p}-${Date.now()}-${seq++}`;

async function api(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function register(email: string) {
  const r = await api('POST', '/api/auth/register', undefined, { email, password: 'password123' });
  expect(r.status).toBe(200);
  return { id: r.body.user.id as number, token: r.body.token as string };
}

function db(): Database.Database {
  return new Database(DB_PATH);
}

function workspaceFor(userId: number): number {
  const d = db();
  const row = d.prepare('SELECT id FROM client_workspaces WHERE user_id = ? ORDER BY id LIMIT 1').get(userId) as
    | { id: number }
    | undefined;
  d.close();
  if (!row) throw new Error(`no workspace for user ${userId}`);
  return row.id;
}

function leadRow(leadId: string) {
  const d = db();
  const row = d.prepare('SELECT lead_id, user_id, tenant_id FROM leads WHERE lead_id = ?').get(leadId) as
    | { lead_id: string; user_id: number; tenant_id: number | null }
    | undefined;
  d.close();
  return row;
}

async function csvUpload(token: string, csv: string): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([csv], { type: 'text/csv' }), 'leads.csv');
  const r = await fetch(`${API}/api/leads/upload-csv`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  expect(r.status).toBe(200);
  return (await r.json()).uploadId as string;
}

describe('L11.1 lead tenant writers', () => {
  let a: { id: number; token: string };
  let b: { id: number; token: string };
  let csvLeadId: string;
  let syncLeadId: string;
  let formLeadId: string;
  let bLeadId: string;

  beforeAll(async () => {
    a = await register(uniq(`tenant-a-${Date.now()}@leadjin.test`));
    b = await register(uniq(`tenant-b-${Date.now()}@leadjin.test`));

    // 1. CSV import
    const uploadId = await csvUpload(a.token, 'name,company,email\nCSV Tenant Lead,csv-tenant-co,csv-tenant@leadjin.test\n');
    const conf = await api('POST', '/api/leads/upload-csv/confirm', a.token, { uploadId, enrichEnabled: false });
    expect(conf.status).toBe(200);
    expect(conf.body.imported).toBe(1);
    const listed = await api('GET', '/api/leads', a.token);
    csvLeadId = (listed.body as Array<{ lead_id: string; email: string }>).find((l) => l.email === 'csv-tenant@leadjin.test')!.lead_id;

    // 2. CRM sync / manual create
    const sync = await api('POST', '/api/leads/sync', a.token, {
      leads: [{ name: 'Sync Tenant Lead', company: 'sync-tenant-co', email: 'sync-tenant@leadjin.test' }],
    });
    expect(sync.status).toBe(200);
    const syncListed = await api('GET', '/api/leads', a.token);
    syncLeadId = (syncListed.body as Array<{ lead_id: string; email: string }>).find((l) => l.email === 'sync-tenant@leadjin.test')!.lead_id;

    // 3. public form: the form owns the lead, so the submission is tenanted
    const formSlug = `l111-form-${Date.now()}`;
    ensurePublicInboundTables(db());
    const d = db();
    d.prepare('INSERT INTO public_forms (slug, title, fields, user_id) VALUES (?, ?, ?, ?)').run(formSlug, 'L11.1 test form', '[]', a.id);
    d.close();
    const form = await api('POST', `/api/public/form/${formSlug}`, undefined, {
      values: { name: 'Form Lead', email: 'form-tenant@leadjin.test', company: 'form-tenant-co' },
      consent_basis: 'form_submit_optin',
    });
    expect(form.status).toBe(200);
    formLeadId = form.body.leadId as string;

    // a lead for tenant B, to prove it is untouched
    const bUpload = await csvUpload(b.token, 'name,company,email\nB Tenant Lead,b-tenant-co,b-tenant@leadjin.test\n');
    await api('POST', '/api/leads/upload-csv/confirm', b.token, { uploadId: bUpload, enrichEnabled: false });
    const bListed = await api('GET', '/api/leads', b.token);
    bLeadId = (bListed.body as Array<{ lead_id: string; email: string }>).find((l) => l.email === 'b-tenant@leadjin.test')!.lead_id;
  });

  it('CSV import writes the authenticated tenant, never NULL', () => {
    const row = leadRow(csvLeadId)!;
    expect(row.tenant_id).not.toBeNull();
    expect(row.tenant_id).toBe(workspaceFor(a.id));
    expect(row.user_id).toBe(a.id);
  });

  it('CRM sync writes the authenticated tenant, never NULL', () => {
    const row = leadRow(syncLeadId)!;
    expect(row.tenant_id).not.toBeNull();
    expect(row.tenant_id).toBe(workspaceFor(a.id));
  });

  it('public form submission writes the form owner tenant, never NULL', () => {
    const row = leadRow(formLeadId)!;
    expect(row.tenant_id).not.toBeNull();
    expect(row.tenant_id).toBe(workspaceFor(a.id));
  });

  it('tenant B never sees tenant A lead in its list or tenant-scoped view', async () => {
    const bList = await api('GET', '/api/leads', b.token);
    expect((bList.body as Array<{ lead_id: string }>).some((l) => l.lead_id === csvLeadId)).toBe(false);
    const d = db();
    expect(d.prepare('SELECT lead_id FROM leads WHERE tenant_id = ? AND lead_id = ?').get(workspaceFor(b.id), csvLeadId)).toBeUndefined();
    expect(d.prepare('SELECT COUNT(*) AS c FROM leads WHERE tenant_id = ? AND lead_id = ?').get(workspaceFor(a.id), csvLeadId)).toEqual({ c: 1 });
    d.close();
  });

  it('privacy erasure on A removes the CSV lead; B lead untouched', async () => {
    const req = await api('POST', '/api/privacy/requests', a.token, { lead_id: csvLeadId, type: 'deletion' });
    expect(req.status).toBe(200);
    const del = await api('POST', `/api/privacy/requests/${req.body.id}/delete`, a.token);
    expect(del.status).toBe(200);
    // App erasure semantics (same as the seeded-tenant deletion in the
    // acceptance): the row is retained as a tombstone with PII nulled and the
    // contact suppressed, not physically deleted.
    const d = db();
    const tomb = d.prepare('SELECT name, email, company, do_not_contact FROM leads WHERE lead_id = ?').get(csvLeadId) as
      | { name: string | null; email: string | null; company: string | null; do_not_contact: number }
      | undefined;
    expect(tomb).toBeDefined();
    expect(tomb!.name).toBeNull();
    expect(tomb!.email).toBeNull();
    expect(tomb!.do_not_contact).toBe(1);
    expect(leadRow(bLeadId)).toBeDefined();
    const bRow = d.prepare('SELECT name, email FROM leads WHERE lead_id = ?').get(bLeadId) as { name: string; email: string };
    expect(bRow.name).toBe('B Tenant Lead');
    d.close();
  });

  it('deleting another tenant lead is refused with the same status as before (404)', async () => {
    const r = await api('DELETE', `/api/leads/${bLeadId}`, a.token);
    expect(r.status).toBe(404);
    expect(leadRow(bLeadId)).toBeDefined();
  });

  it('MCP exposes no lead-create tool (read-only list/get/search)', () => {
    const src = readFileSync(resolve(__dirname, '..', 'src', 'mcp', 'tools.ts'), 'utf8');
    expect(src).not.toMatch(/INSERT\s+INTO\s+leads/i);
  });

  it('migration 0007 backfills and enforces NOT NULL on a scratch copy with the opt-in', () => {
    const dir = mkdtempSync(join(tmpdir(), 'l111-mig-'));
    const p = join(dir, 'scratch.db');
    copyFileSync(FIXTURE, p);
    const d = new Database(p);
    d.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
    d.prepare('DELETE FROM schema_migrations WHERE version = 7').run();
    const old = process.env.LEADJIN_ALLOW_TENANT_BACKFILL;
    process.env.LEADJIN_ALLOW_TENANT_BACKFILL = '1';
    try {
      const res = runMigrations(d, MIGRATIONS);
      expect(res.applied.map((m) => m.version)).toContain(7);
      const cols = d.prepare('PRAGMA table_info(leads)').all() as Array<{ name: string; notnull: number }>;
      expect(cols.find((c) => c.name === 'tenant_id')!.notnull).toBe(1);
      expect(d.prepare('SELECT COUNT(*) AS c FROM leads WHERE tenant_id IS NULL').get()).toEqual({ c: 0 });
    } finally {
      if (old === undefined) delete process.env.LEADJIN_ALLOW_TENANT_BACKFILL;
      else process.env.LEADJIN_ALLOW_TENANT_BACKFILL = old;
      d.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migration 0007 refuses (no schema change) on a live-like copy without the opt-in', () => {
    const dir = mkdtempSync(join(tmpdir(), 'l111-live-'));
    const p = join(dir, 'live.db');
    copyFileSync(FIXTURE, p);
    const d = new Database(p);
    d.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
    d.prepare('DELETE FROM schema_migrations WHERE version = 7').run();
    const old = process.env.LEADJIN_ALLOW_TENANT_BACKFILL;
    delete process.env.LEADJIN_ALLOW_TENANT_BACKFILL;
    try {
      expect(() => runMigrations(d, MIGRATIONS)).toThrow(/Refusing to add NOT NULL/);
      const cols = d.prepare('PRAGMA table_info(leads)').all() as Array<{ name: string; notnull: number }>;
      expect(cols.find((c) => c.name === 'tenant_id')!.notnull).toBe(0);
    } finally {
      if (old === undefined) delete process.env.LEADJIN_ALLOW_TENANT_BACKFILL;
      else process.env.LEADJIN_ALLOW_TENANT_BACKFILL = old;
      d.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});