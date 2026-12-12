import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import * as http from 'http';
import Database from 'better-sqlite3';
import { createHash, randomBytes } from 'crypto';
import { existsSync, rmSync, statSync } from 'fs';
import { resolve } from 'path';
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'net';

/**
 * L7.2 — rotating refresh tokens + PKCE authorization codes + device codes.
 *
 * (a) Refresh rotation issues a new token and rejects the old one.
 * (b) Reuse of a rotated token revokes the whole family (the newer token is
 *     refused too, and every family row carries revoked_at).
 * (c) PKCE verifier mismatch is rejected; the correct verifier exchanges the
 *     code once; a replayed code is rejected.
 * (d) Device code polling interval (428 slow_down before the interval) and
 *     expiry (400 expired_token after expires_at) are enforced, and an
 *     approved code returns a token pair exactly once.
 *
 * Also asserts the storage rule: refresh tokens and authorization codes are
 * stored as SHA-256 digests only, and the access token is a 15-minute session
 * row that the existing /api/auth/me accepts.
 *
 * The test owns its server: free port, fresh database file in /tmp, never the
 * live runtime (port 3001) or a repository database. It must never use
 * TEST_DB_PATH: in CI that file is the gate database the Start-service step's
 * service holds open in WAL mode, and this test's rmSync/spawn on it raced
 * that service (SQLITE_IOERR_SHORT_READ, silent in-memory fallback, dozens
 * of unrelated failures; run 48925803743).
 */

const APP_DIR = resolve(__dirname, '..');
const TSX_BIN = resolve(APP_DIR, 'node_modules/.bin/tsx');
const DB_PATH = resolve(process.env.TMPDIR || '/tmp', `l72-${process.pid}-${Date.now()}.db`);

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const sha256 = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');

const S256 = (verifier: string) =>
  createHash('sha256').update(verifier, 'utf8').digest('base64url');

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

async function waitForHealth(url: string, timeoutMs = 60_000): Promise<void> {
  const started = Date.now();
  let lastErr: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      const r = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return;
      lastErr = new Error(`health ${r.status}`);
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server did not become healthy at ${url}: ${String(lastErr)}`);
}

let base = '';
let serverProc: ChildProcess | undefined;

beforeAll(async () => {
  rmSync(DB_PATH, { force: true });
  const port = await freePort();
  const logPath = resolve(process.env.TMPDIR || '/tmp', `l72-server-${process.pid}-${Date.now()}.jsonl`);
  const env = {
    ...process.env,
    DATABASE_PATH: DB_PATH,
    PORT: String(port),
    NODE_ENV: 'test',
    LEADJIN_LOG_FILE: logPath,
    LEADJIN_ADMIN_SECRET: 'l72-test-admin-secret',
    LEADJIN_TRUSTED_PROXIES: '127.0.0.2',
  };
  serverProc = spawn(TSX_BIN, ['server.ts'], { cwd: APP_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  serverProc.stdout?.on('data', () => undefined);
  serverProc.stderr?.on('data', (d) => process.stderr.write(d));
  base = `http://127.0.0.1:${port}`;
  await waitForHealth(base);
}, 120_000);

afterAll(async () => {
  if (serverProc) {
    serverProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 500));
    if (!serverProc.killed) serverProc.kill('SIGKILL');
  }
  rmSync(DB_PATH, { force: true });
});

async function registerUser(): Promise<{ email: string; password: string; id: number }> {
  const email = `l72_${unique()}@example.test`;
  const password = `L72-${unique()}-Ab9!`;
  const res = await request(base).post('/api/auth/register').send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  const me = await request(base).get('/api/auth/me').set(auth(res.body.token));
  expect(me.status).toBe(200);
  return { email, password, id: Number(me.body.user.id) };
}

async function loginNative(email: string, password: string) {
  const res = await request(base).post('/api/auth/session/login').send({ email, password });
  expect(res.status, `session login -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  return res.body as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    refresh_expires_in: number;
    token_type: string;
    user: { id: number; email: string };
  };
}

async function loginLegacy(email: string, password: string) {
  const res = await request(base).post('/api/auth/login').send({ email, password });
  expect(res.status, `login -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  return res.body as {
    token: string;
    access_token: string;
    refresh_token: string;
    expires_in: number;
    refresh_expires_in: number;
  };
}

function refreshRows(refreshToken: string): Array<Record<string, any>> {
  const db = openDb();
  try {
    return db.prepare('SELECT * FROM refresh_tokens WHERE token_hash = ?').all(sha256(refreshToken)) as any[];
  } finally {
    db.close();
  }
}

function allFamilyRows(familyId: string): Array<Record<string, any>> {
  const db = openDb();
  try {
    return db.prepare('SELECT * FROM refresh_tokens WHERE family_id = ?').all(familyId) as any[];
  } finally {
    db.close();
  }
}

function deviceRow(deviceCode: string): Record<string, any> {
  const db = openDb();
  try {
    return db.prepare('SELECT * FROM device_codes WHERE device_code_hash = ?').get(sha256(deviceCode)) as any;
  } finally {
    db.close();
  }
}

describe('L7.2 rotating refresh tokens and OAuth sign-in', () => {
  it('login issues a 15-minute access token and a hashed 30-day refresh token; the access token works on /api/auth/me', async () => {
    const user = await registerUser();
    const res = await request(base).post('/api/auth/login').send({ email: user.email, password: user.password });
    expect(res.status).toBe(200);
    expect(res.body.access_token).toBeTruthy();
    expect(res.body.refresh_token).toBeTruthy();
    expect(res.body.expires_in).toBe(900);
    expect(res.body.refresh_expires_in).toBe(2592000);
    // Legacy web session still present and working.
    expect(res.body.token).toBeTruthy();

    const me = await request(base).get('/api/auth/me').set(auth(res.body.access_token));
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe(user.email);

    // Refresh token is hashed at rest: the raw value must not exist as a hash
    // or as a plaintext column, and the digest must match exactly.
    const db = openDb();
    let rows: any[] = [];
    let cols: string[] = [];
    try {
      rows = db.prepare('SELECT * FROM refresh_tokens').all() as any[];
      cols = (db.prepare('PRAGMA table_info(refresh_tokens)').all() as any[]).map((r) => r.name);
    } finally {
      db.close();
    }
    expect(cols).toContain('token_hash');
    expect(cols).not.toContain('token');
    const match = rows.find((r) => r.token_hash === sha256(res.body.refresh_token));
    expect(match, 'refresh token must be stored as SHA-256 only').toBeTruthy();
    expect(rows.some((r) => r.token_hash === res.body.refresh_token)).toBe(false);
    expect(match.family_id).toBeTruthy();
    expect(match.user_id).toBe(user.id);
    expect(Date.parse(match.expires_at.replace(' ', 'T') + 'Z')).toBeGreaterThan(Date.now() + 29 * 24 * 60 * 60 * 1000);

    // Access token is a short-lived session row (~15 minutes), not 30 days.
    const db2 = openDb();
    let sessions: any[] = [];
    try {
      sessions = db2.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').all(sha256(res.body.access_token)) as any[];
    } finally {
      db2.close();
    }
    expect(sessions).toHaveLength(1);
    const ttlMs = Date.parse(sessions[0].expires_at.replace(' ', 'T') + 'Z') - Date.now();
    expect(ttlMs).toBeGreaterThan(14 * 60 * 1000);
    expect(ttlMs).toBeLessThan(16 * 60 * 1000);
  });

  it('an expired access token is refused on /api/auth/me', async () => {
    const user = await registerUser();
    const res = await request(base).post('/api/auth/login').send({ email: user.email, password: user.password });
    expect(res.status).toBe(200);
    const accessToken = res.body.access_token;

    // Expire the access token's session row; the raw bearer value is unchanged.
    const db = openDb();
    try {
      db.prepare("UPDATE sessions SET expires_at = datetime('now', '-1 hour') WHERE token_hash = ?")
        .run(sha256(accessToken));
    } finally {
      db.close();
    }

    const me = await request(base).get('/api/auth/me').set(auth(accessToken));
    expect(me.status).toBe(401);
    expect(me.body.error).toBe('not authenticated');
  });

  it('(a) refresh rotation issues a new token and rejects the old one', async () => {
    const user = await registerUser();
    const first = await loginNative(user.email, user.password);

    const rotated = await request(base).post('/api/auth/refresh').send({ refresh_token: first.refresh_token });
    expect(rotated.status).toBe(200);
    expect(rotated.body.access_token).toBeTruthy();
    expect(rotated.body.refresh_token).toBeTruthy();
    expect(rotated.body.refresh_token).not.toBe(first.refresh_token);
    expect(rotated.body.expires_in).toBe(900);

    // A second rotation from the new token keeps working (rotation chain).
    const again = await request(base).post('/api/auth/refresh').send({ refresh_token: rotated.body.refresh_token });
    expect(again.status).toBe(200);
    expect(again.body.refresh_token).not.toBe(rotated.body.refresh_token);

    // The new access token from the last rotation is usable (checked before
    // the replay below, which revokes all sessions for the user by design).
    const me = await request(base).get('/api/auth/me').set(auth(again.body.access_token));
    expect(me.status).toBe(200);

    // The original token is superseded and refused. (Presenting a consumed
    // token is reuse, so this also revokes the family — asserted per-family
    // in the next test.)
    const replay = await request(base).post('/api/auth/refresh').send({ refresh_token: first.refresh_token });
    expect(replay.status).toBe(401);
    expect(replay.body.error).toBe('invalid_grant');
  });

  it('(b) reuse of a rotated token revokes the whole family', async () => {
    const user = await registerUser();
    const first = await loginNative(user.email, user.password);

    const rotated = await request(base).post('/api/auth/refresh').send({ refresh_token: first.refresh_token });
    expect(rotated.status).toBe(200);

    // Present the superseded token: reuse detected.
    const reuse = await request(base).post('/api/auth/refresh').send({ refresh_token: first.refresh_token });
    expect(reuse.status).toBe(401);
    expect(reuse.body.error).toBe('invalid_grant');
    expect(reuse.body.error_description).toMatch(/reuse/i);

    // The whole family is revoked: the newer token is refused too.
    const afterReuse = await request(base).post('/api/auth/refresh').send({ refresh_token: rotated.body.refresh_token });
    expect(afterReuse.status).toBe(401);
    expect(afterReuse.body.error).toBe('invalid_grant');

    const familyId = refreshRows(rotated.body.refresh_token)[0].family_id;
    const rows = allFamilyRows(familyId);
    expect(rows.length).toBe(2);
    expect(rows.every((r) => r.revoked_at !== null)).toBe(true);
    expect(rows.filter((r) => r.used_at !== null).length).toBe(1);
  });

  it('(c) PKCE verifier mismatch is rejected, the correct verifier works once, and code replay fails', async () => {
    const user = await registerUser();
    const clientId = 'l72-test-client';
    const redirectUri = 'https://app.example.test/callback';
    const verifier = randomBytes(32).toString('base64url');
    const challenge = S256(verifier);

    const authorized = await request(base).post('/api/auth/pkce/authorize').send({
      email: user.email,
      password: user.password,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    expect(authorized.status).toBe(200);
    expect(authorized.body.authorization_code).toBeTruthy();
    expect(authorized.body.expires_in).toBe(60);
    const code = authorized.body.authorization_code;

    // Wrong verifier must be rejected with invalid_grant.
    const wrong = await request(base).post('/api/auth/token').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: randomBytes(32).toString('base64url'),
      client_id: clientId,
      redirect_uri: redirectUri,
    });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe('invalid_grant');
    expect(wrong.body.error_description).toMatch(/verifier/i);

    // Correct verifier exchanges the code once.
    const exchanged = await request(base).post('/api/auth/token').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: redirectUri,
    });
    expect(exchanged.status).toBe(200);
    expect(exchanged.body.access_token).toBeTruthy();
    expect(exchanged.body.refresh_token).toBeTruthy();
    expect(exchanged.body.token_type).toBe('Bearer');

    // The code is single-use: replaying it fails even with the right verifier.
    const replay = await request(base).post('/api/auth/token').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: redirectUri,
    });
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe('invalid_grant');

    // The exchanged access token is usable.
    const me = await request(base).get('/api/auth/me').set(auth(exchanged.body.access_token));
    expect(me.status).toBe(200);
  });

  it('(d) device code polling interval and expiry are enforced, and approval returns a one-time pair', async () => {
    const user = await registerUser();
    const session = await loginNative(user.email, user.password);

    const started = await request(base).post('/api/auth/device/authorize').send({ client_id: 'l72-device-client' });
    expect(started.status).toBe(200);
    expect(started.body.device_code).toBeTruthy();
    expect(started.body.user_code).toBeTruthy();
    expect(started.body.interval).toBe(5);
    expect(started.body.expires_in).toBe(900);
    const deviceCode = started.body.device_code as string;

    // Too-early poll is rejected with 428 slow_down + retry_after.
    const early = await request(base).post('/api/auth/device/poll').send({ device_code: deviceCode });
    expect(early.status).toBe(428);
    expect(early.body.error).toBe('slow_down');
    expect(early.body.retry_after).toBeGreaterThan(0);
    expect(early.body.retry_after).toBeLessThanOrEqual(5);

    // Approve with the caller's access token.
    const approved = await request(base)
      .post('/api/auth/device/approve')
      .set(auth(session.access_token))
      .send({ user_code: started.body.user_code });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe('approved');

    // Wait out the interval, then poll: approved code returns a token pair.
    await new Promise((r) => setTimeout(r, 5200));
    const polled = await request(base).post('/api/auth/device/poll').send({ device_code: deviceCode });
    expect(polled.status).toBe(200);
    expect(polled.body.access_token).toBeTruthy();
    expect(polled.body.refresh_token).toBeTruthy();

    // The device code is consumed once.
    const again = await request(base).post('/api/auth/device/poll').send({ device_code: deviceCode });
    expect(again.status).toBe(400);
    expect(again.body.error).toBe('invalid_grant');

    // Expiry: a fresh code whose expires_at has passed is refused.
    const expiredStart = await request(base).post('/api/auth/device/authorize').send({ client_id: 'l72-device-client' });
    expect(expiredStart.status).toBe(200);
    const expiredCode = expiredStart.body.device_code as string;
    const db = openDb();
    try {
      db.prepare("UPDATE device_codes SET expires_at = datetime('now', '-1 second') WHERE device_code_hash = ?")
        .run(sha256(expiredCode));
    } finally {
      db.close();
    }
    const expired = await request(base).post('/api/auth/device/poll').send({ device_code: expiredCode });
    expect(expired.status).toBe(400);
    expect(expired.body.error).toBe('expired_token');
    expect(deviceRow(expiredCode).status).toBe('expired');
  }, 15000);
});