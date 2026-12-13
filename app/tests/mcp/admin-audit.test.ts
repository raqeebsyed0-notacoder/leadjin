import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { hashToken, ensureMcpSchema } from '../../src/mcp/credentials.js';
import { hashToken as hashResetToken } from '../../src/services/tokenHash.js';
import { tenantIdForUser } from '../../src/services/tenantContext.js';

/**
 * L9.15 — every destructive/privileged admin action writes exactly one atomic
 * audit row; refusals write a refusal row and nothing else; forcing the audit
 * insert to fail fails the action and leaves the target unchanged; no row
 * contains secret material.
 *
 * The server is spawned on an ephemeral port (PORT=0) against a throwaway
 * database in os.tmpdir(). No fixed port, no live DB, no provider calls.
 */

const APP_ROOT = path.resolve(__dirname, '../..');
const ADMIN_SECRET = 'admin-secret-sentinel-7f3c91';
const API_KEY_SENTINEL = 'api-key-sentinel-4d8f2b';
const NEW_PASSWORD_SENTINEL = 'new-password-sentinel-91ae';
const MCP_TOKEN = 'ljmcp_' + 'a'.repeat(32);
const MCP_TOKEN_TEXT = MCP_TOKEN;

let child: ChildProcess;
let base: string;

/** Pick a free ephemeral port, hand it to the server, and close the probe. */
async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}
let db: Database.Database;
let adminToken: string;
let user1Token: string;
let user2Token: string;
let user1FreshToken: string;
let adminId: number;
let user1Id: number;
let user2Id: number;
let workspaceId: number;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leadjin-l915-'));

const fetchJson = async (path: string, init: RequestInit & { token?: string; admin?: boolean } = {}) => {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.admin) headers['x-admin-secret'] = ADMIN_SECRET;
  const res = await fetch(`${base}${path}`, { ...init, headers: { ...headers, ...(init.body ? { 'content-type': 'application/json' } : {}) } });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, body };
};

const auditRows = (): any[] => db.prepare('SELECT * FROM mcp_admin_audit ORDER BY id').all() as any[];
const rowsFor = (action: string): any[] => auditRows().filter((r) => r.action === action);
const successesFor = (action: string, targetId?: string): any[] =>
  auditRows().filter((r) => r.action === action && r.outcome === 'success' && (targetId === undefined || r.target_id === targetId));
const refusalsFor = (action: string, targetId?: string): any[] =>
  auditRows().filter((r) => r.action === action && r.outcome === 'refused' && (targetId === undefined || r.target_id === targetId));
const lastId = (table: string, userId: number): number => {
  const row = db.prepare(`SELECT id FROM ${table} WHERE user_id = ? ORDER BY id DESC LIMIT 1`).get(userId) as { id: number };
  return row.id;
};
const countLeads = (userId: number): number =>
  (db.prepare('SELECT COUNT(*) as c FROM leads WHERE user_id = ?').get(userId) as { c: number }).c;

beforeAll(async () => {
  const dbPath = path.join(tmpDir, 'audit.db');
  const port = await freePort();
  process.env.MCP_TOKEN_PEPPER = 'l915-test-pepper';
  base = `http://127.0.0.1:${port}`;
  child = spawn('npx', ['tsx', 'server.ts'], {
    cwd: APP_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      DATABASE_PATH: dbPath,
      LEADJIN_ADMIN_SECRET: ADMIN_SECRET,
      FOUNDER_EMAIL: 'founder@leadjin.test',
      API_KEY: API_KEY_SENTINEL,
      APP_URL: 'http://localhost:3000',
      MCP_TOKEN_PEPPER: 'l915-test-pepper',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let logged = '';
  child.stdout?.on('data', (chunk) => { logged += chunk.toString(); });
  child.stderr?.on('data', (chunk) => process.stderr.write(chunk));

  const started = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start: ${logged.slice(-2000)}`)), 30000);
    child.stdout?.on('data', (chunk) => {
      if (logged.includes('LEADJIN Engine running')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => reject(new Error(`server exited ${code}: ${logged.slice(-2000)}`)));
  });
  await started;

  // Wait for the HTTP listener to answer (the listen log can precede readiness).
  let healthy = false;
  for (let i = 0; i < 200; i++) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) { healthy = true; break; }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  expect(healthy, 'server did not become healthy').toBe(true);

  db = new Database(dbPath);
  db.pragma('busy_timeout = 5000');

  // L9.15: a boot can leave client_workspaces uncreated if that migration is
  // skipped; the fixture owns its schema, so make the workspace insert
  // deterministic rather than depending on migration order.
  if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='client_workspaces'").get()) {
    db.exec(`CREATE TABLE IF NOT EXISTS client_workspaces (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id)
    )`);
  }

  const register = async (email: string, password: string) => {
    const res = await fetchJson('/api/auth/register', { method: 'POST', body: JSON.stringify({ email, password }) });
    expect(res.status, `register ${email}`).toBe(200);
    return res.body.token as string;
  };

  adminToken = await register('founder@leadjin.test', 'admin-password-1');
  user1Token = await register('user1@leadjin.test', 'user1-password-1');
  user2Token = await register('user2@leadjin.test', 'user2-password-1');

  adminId = (db.prepare('SELECT id FROM users WHERE email = ?').get('founder@leadjin.test') as { id: number }).id;
  user1Id = (db.prepare('SELECT id FROM users WHERE email = ?').get('user1@leadjin.test') as { id: number }).id;
  user2Id = (db.prepare('SELECT id FROM users WHERE email = ?').get('user2@leadjin.test') as { id: number }).id;

  // L1.3 removed email-based elevation: registering with FOUNDER_EMAIL now
  // yields a plain trial user (server.ts register handler), so the admin
  // routes below (requireAdmin: is_admin column; test/seed: is_founder
  // column) would answer 403 for this fixture. Promote the fixture founder
  // explicitly, mirroring scripts/promote-user.mjs, before any request
  // carrying adminToken populates the session cache.
  db.prepare(
    "UPDATE users SET is_founder = 1, is_admin = 1, subscription_plan = 'founder', plan = 'founder', monthly_searches_limit = -1, ramadan_override = 1 WHERE id = ?",
  ).run(adminId);

  // The MCP credential binds to a client workspace; the router requires it.
  const ws = db.prepare('INSERT INTO client_workspaces (slug, name, user_id) VALUES (?, ?, ?)').run('test-ws', 'Test Workspace', user1Id) as { lastInsertRowid: number };
  workspaceId = Number(ws.lastInsertRowid);

  // Known credential material for the no-secrets proof.
  db.prepare('UPDATE users SET api_key = ? WHERE id = ?').run(API_KEY_SENTINEL, user1Id);
  db.prepare('INSERT INTO google_tokens (user_id, user_email, access_token, refresh_token, expiry_date) VALUES (?, ?, ?, ?, ?)').run(
    user1Id,
    'user1@leadjin.test',
    'google-access-sentinel-1',
    'google-refresh-sentinel-2',
    2999999999,
  );
  // One MCP credential for the MCP surface tests (the router creates this
  // schema lazily on first use; create it here so the fixture is deterministic).
  ensureMcpSchema(db);
  const cred = db.prepare(
    'INSERT INTO mcp_credentials (user_id, workspace_id, label, token_hash, token_prefix) VALUES (?, ?, ?, ?, ?)'
  ).run(user1Id, workspaceId, 'test', hashToken(MCP_TOKEN), MCP_TOKEN.slice(0, 12));
  void cred;
}, 60000);

afterAll(() => {
  try { child?.kill('SIGTERM'); } catch { /* already down */ }
  try { db?.close(); } catch { /* already closed */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('L9.15 audit coverage for destructive/privileged admin actions', () => {
  it('admin plan set writes one success row with the five fields and one refusal row on a missing target', async () => {
    const before = auditRows().length;
    const res = await fetchJson('/api/admin/set-plan', {
      method: 'POST',
      token: adminToken,
      admin: true,
      body: JSON.stringify({ email: 'user1@leadjin.test', plan: 'pro' }),
    });
    expect(res.status).toBe(200);

    const rows = rowsFor('admin.plan.set');
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.outcome).toBe('success');
    expect(row.actor_type).toBe('admin');
    expect(row.actor_id).toBe(String(adminId));
    expect(row.target_type).toBe('user');
    expect(row.target_id).toBe('user1@leadjin.test');
    expect(row.occurred_at).toBeTruthy();
    expect(row.refusal_reason).toBeNull();

    // Refusal: unknown target → one refusal row, no success row, no change.
    const res2 = await fetchJson('/api/admin/set-plan', {
      method: 'POST',
      token: adminToken,
      admin: true,
      body: JSON.stringify({ email: 'nobody@leadjin.test', plan: 'pro' }),
    });
    expect(res2.status).toBe(404);
    const refusals = rowsFor('admin.plan.set').filter((r) => r.outcome === 'refused');
    expect(refusals).toHaveLength(1);
    expect(refusals[0].refusal_reason).toBe('user_not_found');
    expect(refusals[0].target_id).toBe('nobody@leadjin.test');
    // Refusal: zero success rows for that target, and the total is exactly the
    // one success plus the one refusal.
    expect(successesFor('admin.plan.set', 'nobody@leadjin.test')).toHaveLength(0);
    expect(auditRows().length).toBe(before + 2);
  });

  it('admin tier set writes exactly one success row (and one refusal row)', async () => {
    const res = await fetchJson('/api/admin/set-tier', {
      method: 'POST',
      token: adminToken,
      admin: true,
      body: JSON.stringify({ email: 'user1@leadjin.test', tier: 'pro' }),
    });
    expect(res.status).toBe(200);
    const rows = rowsFor('admin.tier.set');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'success', actor_type: 'admin', actor_id: String(adminId), target_type: 'user', target_id: 'user1@leadjin.test' });
    expect(rows[0].occurred_at).toBeTruthy();

    const res2 = await fetchJson('/api/admin/set-tier', {
      method: 'POST',
      token: adminToken,
      admin: true,
      body: JSON.stringify({ email: 'ghost@leadjin.test', tier: 'basic' }),
    });
    expect(res2.status).toBe(404);
    expect(rowsFor('admin.tier.set').filter((r) => r.outcome === 'refused')).toHaveLength(1);
  });

  it('admin credit grant writes one success row and moves the balance; refusal writes one row and moves nothing', async () => {
    const before = (db.prepare('SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?').get(user1Id) as any);
    const res = await fetchJson('/api/admin/grant-credits', {
      method: 'POST',
      token: adminToken,
      admin: true,
      body: JSON.stringify({ userId: user1Id, amount: 25, reason: 'test grant' }),
    });
    expect(res.status).toBe(200);
    const rows = rowsFor('admin.credit.grant');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'success', actor_id: String(adminId), target_type: 'user', target_id: String(user1Id) });
    expect(rows[0].occurred_at).toBeTruthy();

    const after = (db.prepare('SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?').get(user1Id) as any);
    expect((after.enrichment_credits ?? 0) - (after.enrichment_credits_used ?? 0))
      .toBe((before.enrichment_credits ?? 0) - (before.enrichment_credits_used ?? 0) + 25);

    const res2 = await fetchJson('/api/admin/grant-credits', {
      method: 'POST',
      token: adminToken,
      admin: true,
      body: JSON.stringify({ userId: 999999, amount: 5 }),
    });
    expect(res2.status).toBe(404);
    const refusals = rowsFor('admin.credit.grant').filter((r) => r.outcome === 'refused');
    expect(refusals).toHaveLength(1);
    expect(refusals[0].refusal_reason).toBe('user_not_found');
    // A refusal moves nothing: the balance after the refused grant is the
    // balance after the successful one, and the refused request is evidenced
    // by its audit row (outcome 'refused', reason 'user_not_found', target 999999).
    const after2 = (db.prepare('SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?').get(user1Id) as any);
    expect((after2.enrichment_credits ?? 0) - (after2.enrichment_credits_used ?? 0))
      .toBe((after.enrichment_credits ?? 0) - (after.enrichment_credits_used ?? 0));
    const refused = rowsFor('admin.credit.grant').filter((r) => r.outcome === 'refused');
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ outcome: 'refused', target_id: '999999', refusal_reason: 'user_not_found' });
  });

  it('lead delete writes one success row; deleting another tenant lead is a refusal row and changes nothing', async () => {
    // user1 gets a lead.
    db.prepare("INSERT INTO leads (lead_id, name, company, user_id, tenant_id) VALUES (?, ?, ?, ?, ?)").run('l1-audit', 'Audit Lead', 'Acme', user1Id, tenantIdForUser(db, user1Id));
    db.prepare("INSERT INTO leads (lead_id, name, company, user_id, tenant_id) VALUES (?, ?, ?, ?, ?)").run('l2-audit', 'Other Lead', 'Beta', user2Id, tenantIdForUser(db, user2Id));

    const res = await fetchJson('/api/leads/l1-audit', { method: 'DELETE', token: user1Token });
    expect(res.status).toBe(200);
    const rows = rowsFor('lead.delete');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'success', actor_type: 'user', actor_id: String(user1Id), target_type: 'lead', target_id: 'l1-audit' });
    expect(rows[0].occurred_at).toBeTruthy();
    expect((db.prepare('SELECT 1 AS one FROM leads WHERE lead_id = ?').get('l1-audit'))).toBeUndefined();

    // user1 deleting user2's lead: refused, row written, nothing deleted.
    const res2 = await fetchJson('/api/leads/l2-audit', { method: 'DELETE', token: user1Token });
    expect(res2.status).toBe(404);
    const refusals = rowsFor('lead.delete').filter((r) => r.outcome === 'refused');
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({ actor_id: String(user1Id), target_id: 'l2-audit', refusal_reason: 'lead_not_found' });
    expect(successesFor('lead.delete', 'l2-audit')).toHaveLength(0);
    expect((db.prepare('SELECT 1 AS one FROM leads WHERE lead_id = ?').get('l2-audit'))).toBeDefined();
  });

  const deleteFamilies: Array<{ name: string; action: string; create: () => Promise<any>; path: (id: number) => string }> = [
    {
      name: 'template',
      action: 'template.delete',
      create: async () => {
        const res = await fetchJson('/api/templates', { method: 'POST', token: user1Token, body: JSON.stringify({ name: 'T1', subject: 'S', body: 'B' }) });
        expect(res.status).toBe(200);
        return lastId('email_templates', user1Id);
      },
      path: (id) => `/api/templates/${id}`,
    },
    {
      name: 'mail account',
      action: 'mail_account.delete',
      create: async () => {
        const res = await fetchJson('/api/mail/accounts', {
          method: 'POST',
          token: user1Token,
          body: JSON.stringify({ address: 'audit@leadjin.test', smtp_host: 'smtp.example', smtp_pass: 'pw' }),
        });
        expect(res.status).toBe(200);
        return lastId('mail_accounts', user1Id);
      },
      path: (id) => `/api/mail/accounts/${id}`,
    },
    {
      name: 'proposal',
      action: 'proposal.delete',
      create: async () => {
        db.prepare("INSERT INTO leads (lead_id, name, company, user_id, tenant_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT(lead_id) DO NOTHING").run('lp-audit', 'Proposal Lead', 'Epsilon', user1Id, tenantIdForUser(db, user1Id));
        const res = await fetchJson('/api/proposals', {
          method: 'POST',
          token: user1Token,
          body: JSON.stringify({ lead_id: 'lp-audit', title: 'P', content: {} }),
        });
        expect(res.status).toBe(200);
        return lastId('proposals', user1Id);
      },
      path: (id) => `/api/proposals/${id}`,
    },
    {
      name: 'service',
      action: 'service.delete',
      create: async () => {
        const res = await fetchJson('/api/services', { method: 'POST', token: user1Token, body: JSON.stringify({ name: 'Svc', description: 'd' }) });
        expect(res.status).toBe(200);
        return lastId('service_catalog', user1Id);
      },
      path: (id) => `/api/services/${id}`,
    },
    {
      name: 'wa sequence',
      action: 'wa_sequence.delete',
      create: async () => {
        const res = await fetchJson('/api/wa-sequences', {
          method: 'POST',
          token: user1Token,
          body: JSON.stringify({ name: 'WA1', steps: [{ type: 'template', templateName: 'hello', language: 'en' }] }),
        });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return lastId('wa_sequences', user1Id);
      },
      path: (id) => `/api/wa-sequences/${id}`,
    },
    {
      name: 'email sequence',
      action: 'sequence.delete',
      create: async () => {
        const res = await fetchJson('/api/sequences', {
          method: 'POST',
          token: user1Token,
          body: JSON.stringify({ name: 'Seq1', steps: [{ subject: 'S', body: 'B', delay_hours: 0 }] }),
                });
                expect(res.status).toBe(201);
        return lastId('email_sequences', user1Id);
      },
      path: (id) => `/api/sequences/${id}`,
    },
  ];

  for (const family of deleteFamilies) {
    it(`deleting ${family.name} writes exactly one success row`, async () => {
      const id = await family.create();
      const res = await fetchJson(family.path(id), { method: 'DELETE', token: user1Token });
      expect(res.status).toBe(200);
      const rows = rowsFor(family.action);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        outcome: 'success',
        actor_type: 'user',
        actor_id: String(user1Id),
        target_type: family.name === 'wa sequence' ? 'wa_sequence' : family.name === 'email sequence' ? 'sequence' : family.name.replace(' ', '_'),
        target_id: String(id),
      });
      expect(rows[0].occurred_at).toBeTruthy();
    });
  }

  it('deleting a sequence with active enrollments is a 409 refusal row and keeps the sequence', async () => {
    const created = await fetchJson('/api/sequences', {
      method: 'POST',
      token: user1Token,
      body: JSON.stringify({ name: 'SeqActive', steps: [{ subject: 'S', body: 'B', delay_hours: 0 }] }),
    });
    expect(created.status).toBe(201);
    const id = lastId('email_sequences', user1Id);
    db.prepare("INSERT INTO leads (lead_id, name, company, user_id, tenant_id) VALUES (?, ?, ?, ?, ?)").run('lseq-audit', 'Seq Lead', 'Theta', user1Id, tenantIdForUser(db, user1Id));
    db.prepare("INSERT INTO sequence_enrollments (sequence_id, lead_id, user_id, status, current_step) VALUES (?, ?, ?, 'active', 0)").run(id, 'lseq-audit', user1Id);

    const res = await fetchJson(`/api/sequences/${id}`, { method: 'DELETE', token: user1Token });
    expect(res.status).toBe(409);
    const rows = rowsFor('sequence.delete').filter((r) => r.outcome === 'refused' && r.target_id === String(id));
    expect(rows).toHaveLength(1);
    expect(rows[0].refusal_reason).toMatch(/^active_enrollments:/);
    expect((db.prepare('SELECT 1 AS one FROM email_sequences WHERE id = ?').get(id))).toBeDefined();
  });

  it('API key revoke writes one credential row and clears the key', async () => {
    const res = await fetchJson('/api/user/api-key', { method: 'DELETE', token: user1Token });
    expect(res.status).toBe(200);
    const rows = rowsFor('api_key.revoke');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'success', actor_type: 'user', actor_id: String(user1Id), target_type: 'api_key', target_id: String(user1Id) });
    expect(rows[0].occurred_at).toBeTruthy();
    expect((db.prepare('SELECT api_key FROM users WHERE id = ?').get(user1Id) as { api_key: string | null }).api_key).toBeNull();
  });

  it('Google disconnect writes one credential row; a second call is a refusal row with nothing deleted', async () => {
    const res = await fetchJson('/api/auth/google/disconnect', { method: 'POST', token: user1Token });
    expect(res.status).toBe(200);
    const rows = rowsFor('google_account.disconnect');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'success', actor_type: 'user', actor_id: String(user1Id), target_type: 'oauth_credential', target_id: String(user1Id) });

    const res2 = await fetchJson('/api/auth/google/disconnect', { method: 'POST', token: user1Token });
    expect(res2.status).toBe(404);
    const refusals = rowsFor('google_account.disconnect').filter((r) => r.outcome === 'refused');
    expect(refusals).toHaveLength(1);
    expect(refusals[0].refusal_reason).toBe('google_token_not_found');
  });

  it('password reset writes one success row and a valid token works; a bad token writes one refusal row and changes nothing', async () => {
    // Valid token for user1.
    const rawToken = 'reset-token-sentinel-1';
    db.prepare('INSERT INTO password_reset_tokens (user_id, token, token_hash, expires_at, used) VALUES (?, NULL, ?, ?, 0)').run(
      user1Id,
      hashResetToken(rawToken),
      '2999-01-01 00:00:00',
    );

    const res = await fetchJson('/api/auth/reset', { method: 'POST', body: JSON.stringify({ token: rawToken, password: NEW_PASSWORD_SENTINEL }) });
    expect(res.status).toBe(200);
    const rows = rowsFor('auth.password.reset');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'success', actor_type: 'user', actor_id: String(user1Id), target_type: 'user', target_id: String(user1Id) });
    expect(rows[0].occurred_at).toBeTruthy();
    // The new password works and the old one does not.
    const loginNew = await fetchJson('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: 'user1@leadjin.test', password: NEW_PASSWORD_SENTINEL }) });
    expect(loginNew.status).toBe(200);
    const loginOld = await fetchJson('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: 'user1@leadjin.test', password: 'user1-password-1' }) });
    expect(loginOld.status).toBe(401);

    // Bad token for user2: refusal row, password unchanged.
    const res2 = await fetchJson('/api/auth/reset', { method: 'POST', body: JSON.stringify({ token: 'garbage-token', password: 'whatever-password-1' }) });
    expect(res2.status).toBe(400);
    const refusals = rowsFor('auth.password.reset').filter((r) => r.outcome === 'refused');
    expect(refusals).toHaveLength(1);
    expect(refusals[0].refusal_reason).toBe('invalid_or_expired_reset_token');
    expect(refusals[0].actor_id).toBe('unknown');
    const login2 = await fetchJson('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: 'user2@leadjin.test', password: 'user2-password-1' }) });
    expect(login2.status).toBe(200);
    // The reset revoked user1's session; later tests use a fresh token.
    user1FreshToken = (await fetchJson('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: 'user1@leadjin.test', password: NEW_PASSWORD_SENTINEL }) })).body.token;
    expect(user1FreshToken, 'fresh user1 token after reset').toBeTruthy();
  });

  it('privacy data deletion writes one success row and deletes the data', async () => {
    db.prepare("INSERT INTO leads (lead_id, name, company, email, user_id, tenant_id) VALUES (?, ?, ?, ?, ?, ?)").run('l3-audit', 'Privacy Lead', 'Gamma', 'privacy@leadjin.test', user1Id, tenantIdForUser(db, user1Id));
    // A lead inserted directly has no outreach_basis row; deleteData refuses
    // without one, so seed the basis the app's lead creation writes.
    const basisAt = new Date().toISOString();
    db.prepare(`INSERT INTO outreach_basis
      (contact_id, basis, consent_at, discovered_at, evidence_ref, sender_identity, arabic_notice,
       purpose, permitted_channels, jurisdiction, withdrawn_at, withdrawn_action, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`)
      .run('l3-audit', 'explicit_consent', basisAt, basisAt, 'audit-evidence', 'audit-sender', '', 'reach', '["email"]', '', basisAt);
    const created = await fetchJson('/api/privacy/requests', {
      method: 'POST',
      token: user1FreshToken,
      body: JSON.stringify({ lead_id: 'l3-audit', type: 'deletion' }),
    });
    expect(created.status).toBe(200);
    const id = created.body.id as string;

    const res = await fetchJson(`/api/privacy/requests/${id}/delete`, { method: 'POST', token: user1FreshToken });
    expect(res.status).toBe(200);
    const rows = rowsFor('privacy.delete_data');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'success', actor_type: 'user', actor_id: String(user1Id), target_type: 'privacy_request', target_id: id });
    expect(rows[0].occurred_at).toBeTruthy();
  });

  it('MCP operator revoke writes one admin row; a wrong secret writes one refusal row and revokes nothing', async () => {
    // A dedicated credential so the MCP_TOKEN used by the self-revoke test stays alive.
    const credRow = db.prepare(
      'INSERT INTO mcp_credentials (user_id, workspace_id, label, token_hash, token_prefix) VALUES (?, ?, ?, ?, ?)'
    ).run(user1Id, 1, 'test-revoke', hashToken('mcp-token-revoke-1'), 'mcp-token-revoke-1'.slice(0, 12)) as { lastInsertRowid: number };
    const cred = { id: Number(credRow.lastInsertRowid) };

    const res = await fetchJson(`/api/mcp/admin/credentials/${cred.id}/revoke`, { method: 'POST', admin: true });
    expect(res.status).toBe(200);
    const rows = rowsFor('mcp.admin.credential.revoke');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      outcome: 'success',
      actor_type: 'admin',
      actor_id: 'admin',
      target_type: 'credential',
      target_id: String(cred.id),
    });
    expect(rows[0].occurred_at).toBeTruthy();

    // A fresh credential for the refusal test.
    const cred2 = db.prepare(
      'INSERT INTO mcp_credentials (user_id, workspace_id, label, token_hash, token_prefix) VALUES (?, ?, ?, ?, ?)'
    ).run(user1Id, workspaceId, 'test2', hashToken('mcp-token-refusal-1'), 'mcp-token-refusal-1'.slice(0, 12)) as { lastInsertRowid: number };
    const cred2Id = Number(cred2.lastInsertRowid);

    const res2 = await fetchJson(`/api/mcp/admin/credentials/${cred2Id}/revoke`, { method: 'POST', admin: false, headers: { 'x-admin-secret': 'wrong-secret' } });
    expect(res2.status).toBe(403);
    const refusals = rowsFor('mcp.admin.credential.revoke').filter((r) => r.outcome === 'refused');
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({ refusal_reason: 'invalid_admin_secret', target_id: String(cred2Id) });
    // Refusal: zero success rows for that credential, and it is still live.
    expect(successesFor('mcp.admin.credential.revoke', String(cred2Id))).toHaveLength(0);
    // Nothing was revoked.
    const row = db.prepare('SELECT revoked_at FROM mcp_credentials WHERE id = ?').get(cred2Id) as { revoked_at: string | null };
    expect(row.revoked_at).toBeNull();
  });

  it('MCP self-revoke writes one credential row bound to that credential', async () => {
    const cred = db.prepare('SELECT id FROM mcp_credentials WHERE token_prefix = ?').get(MCP_TOKEN.slice(0, 12)) as { id: number };
    const res = await fetchJson('/api/mcp/credentials/self-revoke', {
      method: 'POST',
      headers: { authorization: `Bearer ${MCP_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const rows = rowsFor('mcp.credential.self_revoke');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      outcome: 'success',
      actor_type: 'credential',
      actor_id: `credential:${cred.id}`,
      target_type: 'credential',
      target_id: String(cred.id),
    });
    expect(rows[0].occurred_at).toBeTruthy();
  });

  it('test/seed writes one success row for a founder in production, and a refusal row for a non-founder', async () => {
    const res = await fetchJson('/api/test/seed', { method: 'POST', token: adminToken });
    expect(res.status).toBe(200);
    const rows = rowsFor('test.seed');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      outcome: 'success',
      actor_type: 'user',
      actor_id: String(adminId),
      target_type: 'workspace',
      target_id: String(adminId),
    });
    expect(rows[0].occurred_at).toBeTruthy();

    const leadsBefore = countLeads(user2Id);
    const res2 = await fetchJson('/api/test/seed', { method: 'POST', token: user2Token });
    expect(res2.status).toBe(403);
    const refusals = rowsFor('test.seed').filter((r) => r.outcome === 'refused');
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({ actor_id: String(user2Id), refusal_reason: 'production_non_foundor' });
    expect(countLeads(user2Id)).toBe(leadsBefore);
  });

  it('forcing the audit insert to fail fails the action and leaves the target unchanged (transaction proof)', async () => {
    db.exec("CREATE TRIGGER zz_block_audit BEFORE INSERT ON mcp_admin_audit BEGIN SELECT RAISE(ABORT, 'audit_disabled'); END;");
    try {
      db.prepare("INSERT INTO leads (lead_id, name, company, user_id, tenant_id) VALUES (?, ?, ?, ?, ?)").run('l4-audit', 'Tx Lead', 'Delta', user1Id, tenantIdForUser(db, user1Id));
      const res = await fetchJson('/api/leads/l4-audit', { method: 'DELETE', token: user1FreshToken });
      expect(res.status).toBeGreaterThanOrEqual(500);
      // The mutation rolled back with the failed audit insert.
      expect((db.prepare('SELECT 1 AS one FROM leads WHERE lead_id = ?').get('l4-audit'))).toBeDefined();
      // And no audit row was recorded.
      expect(rowsFor('lead.delete').filter((r) => r.target_id === 'l4-audit')).toHaveLength(0);
    } finally {
      db.exec('DROP TRIGGER zz_block_audit');
    }

    // With the audit writable again the same action succeeds and records one row.
    const res2 = await fetchJson('/api/leads/l4-audit', { method: 'DELETE', token: user1FreshToken });
    expect(res2.status).toBe(200);
    const rows = rowsFor('lead.delete').filter((r) => r.target_id === 'l4-audit');
    expect(rows).toHaveLength(1);
    expect(rows[0].outcome).toBe('success');
  });

  it('no audit row contains any secret or token material from the calls that produced them', async () => {
    const secrets = [ADMIN_SECRET, API_KEY_SENTINEL, NEW_PASSWORD_SENTINEL, MCP_TOKEN, MCP_TOKEN_TEXT, 'google-access-sentinel-1', 'google-refresh-sentinel-2', 'reset-token-sentinel-1', 'user1-password-1', 'user2-password-1'];
    const leaks = auditRows().flatMap((r) => {
      const haystack = [r.actor_id, r.action, r.target_id, r.refusal_reason, r.details, r.occurred_at].filter(Boolean).join('\n');
      return secrets.filter((s) => haystack.includes(s)).map((s) => `${s} in row ${r.id} (${r.action})`);
    });
    expect(leaks).toEqual([]);
  });
});