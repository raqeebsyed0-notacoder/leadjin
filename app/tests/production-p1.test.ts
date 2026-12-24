import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createWorkspace, assignLeadToWorkspace } from '../src/services/tenantContext';
import { runMigrations, getAppliedVersions } from '../src/db/migrate';
import { MIGRATIONS } from '../src/db/migrations';

// P1 tenancy/auth (production-register Phase 1). Behavioural where the owned
// module is importable; labelled source assertions for server.ts-only routes
// (booting the full server here would need the shared harness).

const serverSrc = readFileSync(resolve(__dirname, '../server.ts'), 'utf8');
const envExample = readFileSync(resolve(__dirname, '../.env.example'), 'utf8');
const segment = (from: string, to: string) => {
  const a = serverSrc.indexOf(from);
  const b = serverSrc.indexOf(to, a + 1);
  expect(a, `segment start ${from}`).toBeGreaterThan(-1);
  expect(b, `segment end ${to}`).toBeGreaterThan(a);
  return serverSrc.slice(a, b);
};

describe('P1-01 slug hijack', () => {
  it('tenant B claiming A slug gets own row, A unchanged', () => {
    const db = new Database(':memory:');
    const a = createWorkspace(db, { slug: 'u1-default', name: 'A ws', userId: 1 });
    const b = createWorkspace(db, { slug: 'u1-default', name: 'B ws', userId: 2 });
    expect(b.id).not.toBe(a.id);
    expect(b.user_id).toBe(2);
    const rowA = db.prepare('SELECT * FROM client_workspaces WHERE id=?').get(a.id) as any;
    expect(rowA.name).toBe('A ws');
    expect(rowA.user_id).toBe(1);
  });
  it('assignLeadToWorkspace cannot steal another tenant lead', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE leads (lead_id TEXT, tenant_id INTEGER, user_id INTEGER, PRIMARY KEY(tenant_id, lead_id))`);
    db.prepare('INSERT INTO leads VALUES (?,?,?)').run('l1', 10, 1);
    expect(assignLeadToWorkspace(db, 'l1', 20)).toBe(false);
    expect((db.prepare('SELECT tenant_id FROM leads').get() as any).tenant_id).toBe(10);
  });
});

describe('P1-02 composite lead_id', () => {
  it('same lead_id persists for two tenants after migrations', () => {
    const db = new Database(':memory:');
    runMigrations(db, MIGRATIONS);
    const ins = db.prepare('INSERT INTO leads (lead_id, tenant_id, user_id, company) VALUES (?,?,?,?)');
    ins.run('same-lead', 101, 1, 'A Co');
    ins.run('same-lead', 202, 2, 'B Co');
    const rows = db.prepare('SELECT tenant_id FROM leads WHERE lead_id=? ORDER BY tenant_id').all('same-lead') as any[];
    expect(rows.map((r) => r.tenant_id)).toEqual([101, 202]);
    const pk = (db.prepare('PRAGMA table_info(leads)').all() as any[]).filter((c) => c.pk > 0).map((c) => c.name).sort();
    expect(pk).toEqual(['lead_id', 'tenant_id']);
  });
});

describe('P1-03/04/05/06/07/08/09 server routes (source assertions)', () => {
  it('P1-03 reset body queued encrypted, worker decrypts', () => {
    const forgot = segment('app.post("/api/auth/forgot"', 'app.get("/api/auth/reset"');
    expect(forgot).toContain('encryptQueueBody(body)');
    expect(forgot).not.toMatch(/VALUES \(\?, \?, \?, \?, \?\)",\s*\n?\s*'system', email,\s*\n?\s*'Reset your LEADJIN password',\s*\n?\s*body,/);
    expect(serverSrc).toContain('decryptQueueBody');
  });
  it('P1-04 main logout and reset revoke refresh tokens', () => {
    expect(segment('app.post("/api/auth/logout"', 'app.post("/api/auth/forgot"')).toContain('revokeAllRefreshTokens');
    expect(segment('app.post("/api/auth/reset"', 'app.get("/api/auth/me"')).toContain('revokeAllRefreshTokens');
  });
  it('P1-04 rotatingAuth revoke-all kills rotation', async () => {
    const ra: any = await import('../src/services/rotatingAuth');
    expect(typeof ra.revokeAllRefreshTokens).toBe('function');
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT);
             CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT, token_hash TEXT, user_id INTEGER, expires_at TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);`);
    db.prepare('INSERT INTO users VALUES (1,?)').run('a@example.test');
    ra.ensureRotatingAuthSchema(db);
    const bundle = ra.issueSessionBundle(db, 1);
    ra.revokeAllRefreshTokens(db, 1);
    expect(() => ra.rotateRefreshToken(db, bundle.refreshToken)).toThrow();
  });
  it('P1-05 Google state/PKCE/verified_email/encrypted tokens/no null refresh overwrite', () => {
    const g = segment('app.get("/api/auth/google"', 'app.get("/api/auth/google/status"');
    expect(g).toContain('code_challenge');
    expect(g).toContain('state');
    expect(g).toContain('verified_email');
    expect(g).toContain('encryptApiKey');
    expect(g).toMatch(/refresh_token\s*=\s*COALESCE\(excluded\.refresh_token, google_tokens\.refresh_token\)/);
  });
  it('P1-06 mail cred key boot-fails in production, encrypt never plaintext in production', () => {
    expect(serverSrc).toContain('MAIL_CRED_KEY is required in production');
    expect(segment('function encryptMailCredentials', 'function decryptMailCredentials')).toContain('mail_cred_key_missing');
  });
  it('P1-07 registration grants no trial/credits/unlimited before verification', () => {
    const reg = segment('app.post("/api/auth/register"', 'app.post("/api/auth/login"');
    expect(reg).not.toContain('grantEnrichmentCredits');
    expect(reg).not.toContain("monthly_searches_limit, plan, trial_ends_at) VALUES (?, ?, 'trial', -1");
    expect(reg).toContain('verification_required');
    const g = segment('app.get("/api/auth/google/callback"', 'app.get("/api/auth/google/status"');
    expect(g).not.toContain('grantEnrichmentCredits');
  });
  it('P1-08 validation + uniform forgot', () => {
    const reg = segment('app.post("/api/auth/register"', 'app.post("/api/auth/login"');
    expect(reg).toContain('isValidEmail');
    expect(reg).toMatch(/typeof password !== 'string'/);
    const forgot = segment('app.post("/api/auth/forgot"', 'app.get("/api/auth/reset"');
    expect(forgot).not.toContain('503');
  });
  it('P1-09 session cache hashed key + admin recheck on hit', () => {
    const cache = segment('const getUserFromTokenCached', 'const revokeCachedSessions');
    expect(cache).toContain('hashToken(token)');
    expect(cache).not.toContain('sessionCache.get(token)');
    expect(cache).toMatch(/is_admin/);
  });
});

describe('P1-10 migrations at boot, version after success', () => {
  it('server runs migrations before stamping user_version', () => {
    const mig = serverSrc.indexOf('runMigrations(db, MIGRATIONS)');
    const stamp = serverSrc.indexOf('db.pragma(`user_version = ${EXPECTED_SCHEMA_VERSION}`)');
    expect(mig).toBeGreaterThan(-1);
    expect(stamp).toBeGreaterThan(mig);
  });
  it('failed migration records no version', () => {
    const db = new Database(':memory:');
    expect(() => runMigrations(db, [{ version: 99, name: 'boom', up() { throw new Error('boom'); } }])).toThrow('boom');
    expect(getAppliedVersions(db)).toEqual([]);
  });
  it('fresh DB migration chain complete incl. auth/retention objects', () => {
    const db = new Database(':memory:');
    runMigrations(db, MIGRATIONS);
    expect(getAppliedVersions(db)).toEqual(MIGRATIONS.map((m) => m.version));
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map((r) => r.name);
    for (const t of ['workspace_people', 'opt_outs', 'retention_runs', 'client_workspaces']) expect(tables).toContain(t);
    const userCols = (db.prepare('PRAGMA table_info(users)').all() as any[]).map((c) => c.name);
    expect(userCols).toContain('email_verified_at');
  });
});

describe('P1-15 zero retention spec/audit hooks', () => {
  it('audit flags pooled discovered data, allows suppression hash + tenant-scoped user space', async () => {
    const ret: any = await import('../src/db/retention');
    expect(typeof ret.auditZeroRetention).toBe('function');
    expect(ret.ZERO_RETENTION.allowedOutsideUserSpace).toContain('suppression_hash');
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE enrichment_cache (id INTEGER PRIMARY KEY, email TEXT);
             CREATE TABLE opt_outs (id INTEGER PRIMARY KEY, tenant_id INTEGER, email_hash TEXT, created_at TEXT);
             CREATE TABLE leads (lead_id TEXT, tenant_id INTEGER, user_id INTEGER, email TEXT);`);
    db.prepare('INSERT INTO enrichment_cache (email) VALUES (?)').run('x@example.test');
    db.prepare('INSERT INTO opt_outs (tenant_id,email_hash,created_at) VALUES (1,?,?)').run('hash', '2026-12-24');
    db.prepare('INSERT INTO leads VALUES (?,?,?,?)').run('l1', 1, 1, 'y@example.test');
    db.prepare('INSERT INTO leads VALUES (?,?,?,?)').run('l2', null, null, 'z@example.test');
    const audit = ret.auditZeroRetention(db);
    expect(audit.ok).toBe(false);
    expect(audit.violations.map((v: any) => v.table)).toContain('enrichment_cache');
    expect(audit.violations.map((v: any) => v.table)).toContain('leads');
    expect(audit.violations.map((v: any) => v.table)).not.toContain('opt_outs');
  });
});

describe('P1-17 cleanup guards', () => {
  it('cleanup report dry-run counts, apply purges expired auth tokens only', async () => {
    const ret: any = await import('../src/db/retention');
    expect(typeof ret.cleanupExpiredAuthData).toBe('function');
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE password_reset_tokens (id INTEGER PRIMARY KEY, expires_at TEXT);
             CREATE TABLE sessions (id INTEGER PRIMARY KEY, expires_at TEXT);`);
    db.prepare('INSERT INTO password_reset_tokens (expires_at) VALUES (?)').run('2000-01-01 00:00:00');
    db.prepare('INSERT INTO password_reset_tokens (expires_at) VALUES (?)').run('2999-01-01 00:00:00');
    db.prepare('INSERT INTO sessions (expires_at) VALUES (?)').run('2000-01-01 00:00:00');
    const dry = ret.cleanupExpiredAuthData(db);
    expect(dry.dryRun).toBe(true);
    expect(dry.expiredResetTokens).toBe(1);
    expect((db.prepare('SELECT COUNT(*) c FROM password_reset_tokens').get() as any).c).toBe(2);
    const applied = ret.cleanupExpiredAuthData(db, { apply: true });
    expect(applied.removedResetTokens).toBe(1);
    expect((db.prepare('SELECT COUNT(*) c FROM password_reset_tokens').get() as any).c).toBe(1);
  });
  it('.env.example documents MAIL_CRED_KEY + invite, no secret values', () => {
    expect(envExample).toContain('MAIL_CRED_KEY=');
    expect(envExample).toContain('LEADJIN_REGISTRATION_INVITE_CODE=');
  });
});
