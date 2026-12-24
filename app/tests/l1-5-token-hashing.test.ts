import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as http from 'http';
import Database from 'better-sqlite3';
import { createHash } from 'crypto';
import { existsSync, readFileSync, statSync, rmSync } from 'fs';
import { resolve } from 'path';
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'net';

/**
 * L1.5 — hashed sessions, reset tokens, and stream tickets.
 *
 * (a) End-to-end reset flow: forgot -> link (raw token in URL) -> the DB holds
 *     ONLY the token_hash (and the link token hashes to it) -> POST /api/auth/reset
 *     consumes it -> the same token a second time is rejected -> old sessions
 *     are revoked -> login with the new password works, with the old one fails.
 * (a2) An expired reset token is refused and does not change the password.
 * (a3) No clear token is stored: after the flow, sessions and
 *      password_reset_tokens have an empty plaintext token column and a
 *      token_hash column, and no row keeps a clear token.
 * (b) A legacy plaintext session row keeps working on first use and is
 *     rehashed in place (plaintext cleared) — never silently invalidated.
 * (c) A stream ticket minted with the session header opens the SSE feed,
 *     is stored hashed, expires, and grants nothing else; the legacy
 *     ?token=<session> URL form is rejected.
 * (d) The log surface (structured console redaction) never writes a raw token:
 *     a page URL carrying ?reset= is redacted before it is logged.
 *
 * The test owns its server: it starts app/server.ts on a free port with its own
 * scratch database in /tmp and its own log file, so the log assertion reads
 * the log this server wrote and never the live runtime (port 3001) or a repo
 * database. It must never use TEST_DB_PATH for that scratch database: in CI
 * that file is the shared gate database other services hold open in WAL mode,
 * and rmSync/spawn on it raced them (SQLITE_IOERR_SHORT_READ on boot, then an
 * empty file left for every later direct-DB test; runs 48925803743 and
 * 48940432343 — same pattern as tests/l7-2-rotating-refresh-oauth.test.ts).
 * A shared API_URL is used only when L15_EXTERNAL_API_URL is set explicitly,
 * because a shared server/log can be rotated or replaced underneath the
 * assertion; only then does this file read the shared TEST_DB_PATH.
 */

const APP_DIR = resolve(__dirname, '..');
const TSX_BIN = resolve(APP_DIR, 'node_modules/.bin/tsx');
const EXTERNAL_API_URL = process.env.L15_EXTERNAL_API_URL || '';
// Own-server runs always use a private scratch file (see header). The shared
// gate database is adopted only in explicit external-server mode, where
// beforeAll repoints DB_PATH at it before any direct DB read.
let DB_PATH = resolve(process.env.TMPDIR || '/tmp', `l15-db-${process.pid}-${Date.now()}.db`);

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const sha256 = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');

function openDb(): Database.Database {
  return new Database(DB_PATH);
}

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.on('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => res(port));
    });
  });
}

async function waitForHealth(url: string, timeoutMs = 30_000): Promise<void> {
  const started = Date.now();
  let lastErr: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      const r = await fetch(`${url}/api/health`);
      if (r.ok) return;
      lastErr = new Error(`health ${r.status}`);
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server did not become healthy at ${url}: ${String(lastErr)}`);
}

const TEST_ADMIN_SECRET = process.env.LEADJIN_ADMIN_SECRET || 'leadjin-unsubscribe-fallback';
let base = '';
let serverProc: ChildProcess | undefined;
let logPath = '';
let logOffset = 0;

beforeAll(async () => {
  let externalHealthy = false;
  if (EXTERNAL_API_URL) {
    try {
      externalHealthy = (await fetch(`${EXTERNAL_API_URL}/api/health`)).ok;
    } catch {
      externalHealthy = false;
    }
  }

  if (externalHealthy) {
    base = EXTERNAL_API_URL;
    // Explicit external mode only: read the shared gate database the external
    // server is serving. Own-server runs never touch it (see header).
    DB_PATH = process.env.LEADJIN_TEST_DB_PATH || process.env.TEST_DB_PATH || process.env.DATABASE_PATH || DB_PATH;
    logPath = process.env.LEADJIN_LOG_FILE || resolve(__dirname, '../../../logs/leadjin/server.jsonl');
  } else {
    // Own isolated server: fresh database + fresh log, never the live runtime.
    // Clear WAL/journal sidecars with the main file so a reused path can
    // never boot against a stale -wal (SQLITE_IOERR_SHORT_READ).
    rmSync(DB_PATH, { force: true });
    rmSync(`${DB_PATH}-wal`, { force: true });
    rmSync(`${DB_PATH}-shm`, { force: true });
    rmSync(`${DB_PATH}-journal`, { force: true });
    const port = await freePort();
    logPath = resolve(process.env.TMPDIR || '/tmp', `l15-server-${process.pid}-${Date.now()}.jsonl`);
    const env = {
      ...process.env,
      DATABASE_PATH: DB_PATH,
      PORT: String(port),
      NODE_ENV: 'test',
      LEADJIN_LOG_FILE: logPath,
      LEADJIN_ADMIN_SECRET: TEST_ADMIN_SECRET,
      LEADJIN_TRUSTED_PROXIES: '127.0.0.2',
    };
    serverProc = spawn(TSX_BIN, ['server.ts'], { cwd: APP_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
    serverProc.stdout?.on('data', () => undefined);
    serverProc.stderr?.on('data', (d) => process.stderr.write(d));
    base = `http://127.0.0.1:${port}`;
    await waitForHealth(base);
  }
  logOffset = existsSync(logPath) ? statSync(logPath).size : 0;
}, 60_000);

afterAll(async () => {
  if (serverProc) {
    serverProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 500));
    if (!serverProc.killed) serverProc.kill('SIGKILL');
  }
});

async function registerUser(): Promise<{ token: string; id: number; email: string; password: string }> {
  const email = `l15_${unique()}@example.test`;
  const password = `L15-${unique()}-Ab9!`;
  const res = await request(base).post('/api/auth/register').send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  const me = await request(base).get('/api/auth/me').set(auth(res.body.token));
  const user = me.body?.user ?? me.body;
  return { token: res.body.token, id: Number(user.id), email, password };
}

function rawGet(path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resP) => {
    const url = new URL(path, base);
    const req = http.request(
      { host: url.hostname, port: url.port, path: url.pathname + url.search, method: 'GET', headers },
      (res) => {
        let body = '';
        res.on('data', (c) => {
          body += c;
          if (body.length > 512) req.destroy();
        });
        res.on('end', () => resP({ status: res.statusCode || 0, body }));
        res.on('error', () => resP({ status: res.statusCode || 0, body }));
      },
    );
    req.on('error', () => resP({ status: 0, body: '' }));
    req.setTimeout(3000, () => req.destroy());
    req.end();
  });
}

function tokenColumns(): { sessions: string[]; resets: string[] } {
  const db = openDb();
  try {
    const cols = (t: string) =>
      (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((r) => r.name);
    return { sessions: cols('sessions'), resets: cols('password_reset_tokens') };
  } finally {
    db.close();
  }
}

describe('L1.5 hashed tokens', () => {
  it('a) reset flow end to end: hashed at rest, link token hashes to the hash, consumed once, replay refused', async () => {
    const user = await registerUser();

    const forgot = await request(base).post('/api/auth/forgot').send({ email: user.email });
    expect([200, 503]).toContain(forgot.status);

    const db = openDb();
    let rows: any[];
    let cols: string[];
    try {
      rows = db
        .prepare('SELECT * FROM password_reset_tokens WHERE user_id = ? ORDER BY id DESC')
        .all(user.id) as any[];
      cols = tokenColumns().resets;
    } finally {
      db.close();
    }
    expect(cols, 'password_reset_tokens must carry a token_hash column').toContain('token_hash');
    expect(rows.length, 'forgot must issue a reset token row').toBeGreaterThan(0);
    const row = rows[0];
    // Raw token is never stored; only its SHA-256.
    expect(row.token ?? '', 'reset token must not be stored in plaintext').toBe('');
    expect(row.token_hash, 'reset token must be stored as token_hash').toMatch(/^[0-9a-f]{64}$/);

    // Recover the raw token from the queued mail body (the only place it exists).
    const db2 = openDb();
    let rawToken = '';
    try {
      const mail = db2
        .prepare('SELECT body FROM email_queue WHERE to_email = ? ORDER BY id DESC')
        .get(user.email) as any;
      const storedBody = String(mail?.body || '');
      expect(storedBody.startsWith('enc:v1:'), 'queued reset body must be ciphertext at rest').toBe(true);
      expect(storedBody, 'raw reset link must not be readable in the queue row').not.toContain('reset=');
      const { createDecipheriv, scryptSync } = await import('crypto');
      const [ivHex, tagHex, cipherHex] = storedBody.slice('enc:v1:'.length).split(':');
      const decipher = createDecipheriv('aes-256-gcm', scryptSync(TEST_ADMIN_SECRET, 'salt', 32), Buffer.from(ivHex, 'hex'));
      decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
      const plainBody = decipher.update(cipherHex, 'hex', 'utf8') + decipher.final('utf8');
      const m = plainBody.match(/reset=([0-9a-f]+)/);
      expect(m, 'decrypted reset mail must carry the raw token link').not.toBeNull();
      rawToken = m![1];
      expect(sha256(rawToken), 'link token hashes to the stored token_hash').toBe(row.token_hash);
    } finally {
      db2.close();
    }

    const newPassword = `New-${unique()}-Ab9!`;
    const reset = await request(base)
      .post('/api/auth/reset')
      .send({ token: rawToken, password: newPassword });
    expect(reset.status, `reset -> ${reset.status} ${JSON.stringify(reset.body)}`).toBe(200);

    // Second use of the same token is rejected.
    const again = await request(base)
      .post('/api/auth/reset')
      .send({ token: rawToken, password: `Again-${unique()}-Ab9!` });
    expect(again.status, 'second use of a consumed reset token must be rejected').toBe(400);

    // The pre-reset session is revoked.
    const meOld = await request(base).get('/api/auth/me').set(auth(user.token));
    expect(meOld.status, 'pre-reset session must be revoked').toBe(401);

    // New password logs in; old password does not.
    const loginNew = await request(base)
      .post('/api/auth/login')
      .send({ email: user.email, password: newPassword });
    expect(loginNew.status, 'login with the new password').toBe(200);
    const loginOld = await request(base)
      .post('/api/auth/login')
      .send({ email: user.email, password: user.password });
    expect(loginOld.status, 'login with the old password must fail').toBe(401);

    // The session minted by that login is stored hashed only.
    const db3 = openDb();
    try {
      const s = db3
        .prepare('SELECT token, token_hash FROM sessions WHERE token_hash = ?')
        .get(sha256(loginNew.body.token)) as any;
      expect(s, 'session must be findable by token_hash').toBeTruthy();
      expect(s.token ?? '', 'session token must not be stored in plaintext').toBe('');
    } finally {
      db3.close();
    }
  });

  it('a2) expired reset token is refused and does not change the password', async () => {
    const user = await registerUser();
    const expiredRaw = `expired_${unique()}_rawtoken`;
    const newPassword = `Expired-${unique()}-Ab9!`;

    const db = openDb();
    try {
      db
        .prepare(
          "INSERT INTO password_reset_tokens (user_id, token, token_hash, expires_at) VALUES (?, '', ?, datetime('now','-1 minute'))",
        )
        .run(user.id, sha256(expiredRaw));
    } finally {
      db.close();
    }

    const res = await request(base).post('/api/auth/reset').send({ token: expiredRaw, password: newPassword });
    expect(res.status, `expired reset -> ${res.status} ${JSON.stringify(res.body)}`).toBe(400);

    // Password untouched: old works, the new one does not.
    const oldLogin = await request(base).post('/api/auth/login').send({ email: user.email, password: user.password });
    expect(oldLogin.status, 'old password must still work after an expired reset attempt').toBe(200);
    const newLogin = await request(base).post('/api/auth/login').send({ email: user.email, password: newPassword });
    expect(newLogin.status, 'new password must not work after an expired reset attempt').toBe(401);

    // The expired row is untouched (not consumed/deleted) and still hash-only.
    const db2 = openDb();
    try {
      const row = db2
        .prepare('SELECT token, token_hash, used FROM password_reset_tokens WHERE token_hash = ?')
        .get(sha256(expiredRaw)) as any;
      expect(row, 'expired token row must still exist and be refused by hash').toBeTruthy();
      expect(row.token ?? '', 'expired token must not be stored in plaintext').toBe('');
    } finally {
      db2.close();
    }
  });

  it('a3) no clear token is stored in any token table after the flow', async () => {
    const user = await registerUser();
    const forgot = await request(base).post('/api/auth/forgot').send({ email: user.email });
    expect([200, 503]).toContain(forgot.status);

    const db = openDb();
    try {
      const sessionsPlain = db
        .prepare("SELECT COUNT(*) AS n FROM sessions WHERE token IS NOT NULL AND token != ''")
        .get() as { n: number };
      const resetsPlain = db
        .prepare("SELECT COUNT(*) AS n FROM password_reset_tokens WHERE token IS NOT NULL AND token != ''")
        .get() as { n: number };
      expect(tokenColumns().sessions, 'sessions must carry a token_hash column').toContain('token_hash');
      expect(sessionsPlain.n, 'no session may keep a clear token').toBe(0);
      expect(resetsPlain.n, 'no reset token may keep a clear token').toBe(0);

      // Every stored digest is a real SHA-256 (64 hex chars) and is not the clear value.
      const bad = db
        .prepare("SELECT COUNT(*) AS n FROM sessions WHERE token_hash IS NOT NULL AND token_hash != '' AND (length(token_hash) != 64 OR token_hash GLOB '*[^0-9a-f]*')")
        .get() as { n: number };
      expect(bad.n, 'session hashes must be 64-char hex digests').toBe(0);
    } finally {
      db.close();
    }
  });

  it('b) legacy plaintext session row survives first use and is rehashed in place', async () => {
    const user = await registerUser();
    const legacyToken = `legacy-${unique()}-rawtoken`;
    const db = openDb();
    try {
      db.prepare("INSERT INTO sessions (token, token_hash, user_id, expires_at) VALUES (?, NULL, ?, datetime('now','+1 day'))").run(
        legacyToken,
        user.id,
      );
    } finally {
      db.close();
    }

    const me = await request(base).get('/api/auth/me').set(auth(legacyToken));
    expect(me.status, `legacy session first use -> ${me.status} ${JSON.stringify(me.body)}`).toBe(200);

    const db2 = openDb();
    try {
      const row = db2
        .prepare('SELECT token, token_hash FROM sessions WHERE token_hash = ?')
        .get(sha256(legacyToken)) as any;
      expect(row, 'legacy row must be rehashed in place on first use').toBeTruthy();
      expect(row.token ?? '', 'plaintext must be cleared after rehash').toBe('');
    } finally {
      db2.close();
    }
    // Remove the synthetic legacy row so later global scans see only hashed rows.
    const db3 = openDb();
    try {
      db3.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(legacyToken));
    } finally {
      db3.close();
    }
  });

  it('c) stream ticket: minted hashed, opens SSE, session-in-URL rejected', async () => {
    const user = await registerUser();

    const mint = await request(base).post('/api/auth/stream-ticket').set(auth(user.token)).send({});
    expect(mint.status, `mint -> ${mint.status} ${JSON.stringify(mint.body)}`).toBe(200);
    const ticket = mint.body.ticket as string;
    expect(ticket).toBeTruthy();
    expect(mint.body.expires_in).toBe(120);

    const db = openDb();
    try {
      const row = db
        .prepare('SELECT ticket_hash, user_id, expires_at FROM stream_tickets WHERE ticket_hash = ?')
        .get(sha256(ticket)) as any;
      expect(row, 'ticket must be stored by hash').toBeTruthy();
      expect(Number(row.user_id)).toBe(user.id);
      expect(Number(row.expires_at), 'ticket must be short-lived').toBeGreaterThan(Date.now());
      expect(Number(row.expires_at)).toBeLessThanOrEqual(Date.now() + 121_000);
      const rawRow = db.prepare('SELECT * FROM stream_tickets WHERE ticket_hash = ?').get(ticket);
      expect(rawRow, 'raw ticket must never be the stored value').toBeUndefined();
    } finally {
      db.close();
    }

    const ok = await rawGet(`/api/jin/hunt/stream?ticket=${encodeURIComponent(ticket)}`);
    expect(ok.status, `ticket stream -> ${ok.status}`).toBe(200);

    // The legacy full-session-token-in-URL form is rejected.
    const legacy = await rawGet(`/api/jin/hunt/stream?token=${encodeURIComponent(user.token)}`);
    expect(legacy.status, 'session token in URL must be rejected').toBe(401);

    // A ticket is not a session: it grants nothing on API routes.
    const misuse = await request(base).get('/api/auth/me').set(auth(ticket));
    expect(misuse.status, 'stream ticket must not authenticate as a session').toBe(401);
  });

  it('d) access-log surface writes no raw token', async () => {
    const user = await registerUser();
    const marker = `secretmarker${unique().replace(/\W/g, '')}`;
    // Drive the surfaces that log URLs: the stream with a ticket, and a page
    // URL carrying ?reset= (the SPA fallback logs the request URL, and the
    // redaction runs before it reaches the log).
    const mint = await request(base).post('/api/auth/stream-ticket').set(auth(user.token)).send({});
    const ticket = String(mint.body?.ticket || marker);
    await rawGet(`/api/jin/hunt/stream?ticket=${ticket}`);
    await rawGet(`/reset?reset=${marker}`, { Accept: 'text/html' });

    expect(existsSync(logPath), `log file must exist at ${logPath}`).toBe(true);
    const log = readFileSync(logPath, 'utf8').slice(logOffset);
    expect(log.length, 'the log surface must have produced a line for this request').toBeGreaterThan(0);
    expect(log.includes(user.token), 'raw session token must not appear in the access log').toBe(false);
    expect(log.includes(ticket), 'raw stream ticket must not appear in the access log').toBe(false);
    expect(log.includes(marker), 'raw reset token must not appear in the access log').toBe(false);
  });
});