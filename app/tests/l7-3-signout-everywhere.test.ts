import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createHash, randomBytes } from 'crypto';
import { rmSync } from 'fs';
import { resolve } from 'path';
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'net';

import { rotateRefreshToken } from '../src/services/rotatingAuth';

/**
 * L7.3 — sign out everywhere (self + admin) and reuse-detection audit rows.
 *
 * (a) three device families for one user; sign-out-everywhere ends all three
 *     and a refresh with any of them is refused afterwards.
 * (b) a different user's families survive untouched (isolation).
 * (c) a second sign-out-everywhere ends zero and still succeeds (idempotent).
 * (d) the admin path on a named user writes exactly one audit row naming the
 *     admin, the target, the count and the time; a non-admin gets the product's
 *     existing 403 ADMIN_REQUIRED, not a 500; a second admin call is a no-op
 *     that still succeeds and adds no row.
 * (e) reuse detection writes its audit row in the same transaction as the
 *     revocation: the row exists and the family is revoked on the normal path,
 *     and a blocked audit insert rolls the revocation back (proved by driving
 *     the service directly, where the rollback is observable without the
 *     route's 401 mapping).
 *
 * The test owns its server: free port, fresh database file in /tmp, never the
 * live runtime or a repository database. The admin secret is generated per run
 * and never written into the source.
 */

const APP_DIR = resolve(__dirname, '..');
const TSX_BIN = resolve(APP_DIR, 'node_modules/.bin/tsx');
const DB_PATH = resolve(process.env.TMPDIR || '/tmp', `l73-${process.pid}-${Date.now()}.db`);
const ADMIN_SECRET = process.env.LEADJIN_ADMIN_SECRET || randomBytes(32).toString('hex');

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
  const logPath = resolve(process.env.TMPDIR || '/tmp', `l73-server-${process.pid}-${Date.now()}.jsonl`);
  const env = {
    ...process.env,
    DATABASE_PATH: DB_PATH,
    PORT: String(port),
    NODE_ENV: 'test',
    LEADJIN_LOG_FILE: logPath,
    LEADJIN_ADMIN_SECRET: ADMIN_SECRET,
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
  const email = `l73_${unique()}@example.test`;
  const password = `L73-${unique()}-Ab9!`;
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

async function refresh(raw: string) {
  return request(base).post('/api/auth/refresh').send({ refresh_token: raw });
}

async function signOutEverywhere(accessToken: string) {
  return request(base).post('/api/auth/session/signout-everywhere').set(auth(accessToken));
}

async function adminSignOutEverywhere(adminToken: string, userId: number) {
  return request(base)
    .post(`/api/admin/users/${userId}/signout-everywhere`)
    .set(auth(adminToken))
    .set('x-admin-secret', ADMIN_SECRET);
}

function familyOf(raw: string): string {
  const db = openDb();
  try {
    const row = db.prepare('SELECT family_id FROM refresh_tokens WHERE token_hash = ?').get(sha256(raw)) as
      | { family_id: string }
      | undefined;
    if (!row) throw new Error('refresh token row not found');
    return row.family_id;
  } finally {
    db.close();
  }
}

function familyRows(userId: number, familyId: string): Array<Record<string, any>> {
  const db = openDb();
  try {
    return db.prepare('SELECT * FROM refresh_tokens WHERE family_id = ? AND user_id = ?').all(familyId, userId) as any[];
  } finally {
    db.close();
  }
}

function auditRows(userId: number): Array<Record<string, any>> {
  const db = openDb();
  try {
    return db.prepare('SELECT * FROM auth_audit_events WHERE target_user_id = ? ORDER BY id').all(userId) as any[];
  } finally {
    db.close();
  }
}

function setAdmin(userId: number): void {
  const db = openDb();
  try {
    db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(userId);
  } finally {
    db.close();
  }
}

/** login + one rotation: returns the used token, the live token and the family. */
async function rotatedPair(email: string, password: string) {
  const first = await loginNative(email, password);
  const second = await refresh(first.refresh_token);
  expect(second.status, `rotate -> ${second.status}`).toBe(200);
  return { first, second: second.body, familyId: familyOf(first.refresh_token) };
}

describe('L7.3 sign out everywhere + reuse audit', () => {
  it('(a) sign-out-everywhere ends all three device families and every refresh is refused', async () => {
    const user = await registerUser();
    const sessions = [await loginNative(user.email, user.password)];
    sessions.push(await loginNative(user.email, user.password));
    sessions.push(await loginNative(user.email, user.password));

    const families = new Set(sessions.map((s) => familyOf(s.refresh_token)));
    expect(families.size).toBe(3);

    const res = await signOutEverywhere(sessions[0].access_token);
    expect(res.status, `sign-out-everywhere -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.ended).toBe(3);

    for (const s of sessions) {
      const r = await refresh(s.refresh_token);
      expect(r.status, `refresh after sign-out-everywhere -> ${r.status}`).toBe(401);
      expect(r.body.error).toBe('invalid_grant');
    }

    for (const familyId of families) {
      const rows = familyRows(user.id, familyId);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.revoked_at !== null), `family ${familyId} not fully revoked`).toBe(true);
    }
  });

  it('(b) a different user\'s families survive untouched (isolation)', async () => {
    const attacker = await registerUser();
    const victim = await registerUser();

    const attackerSessions = [await loginNative(attacker.email, attacker.password)];
    attackerSessions.push(await loginNative(attacker.email, attacker.password));
    const victimSessions = [await loginNative(victim.email, victim.password)];
    victimSessions.push(await loginNative(victim.email, victim.password));

    const res = await signOutEverywhere(attackerSessions[0].access_token);
    expect(res.status).toBe(200);
    expect(res.body.ended).toBe(2);

    // The attacker's own families are dead.
    for (const s of attackerSessions) {
      const r = await refresh(s.refresh_token);
      expect(r.status).toBe(401);
    }

    // The victim's two families are intact and one of them still rotates.
    const stillAlive = await refresh(victimSessions[0].refresh_token);
    expect(stillAlive.status).toBe(200);
    expect(stillAlive.body.refresh_token).toBeTruthy();
    expect(stillAlive.body.refresh_token).not.toBe(victimSessions[0].refresh_token);

    const victimFamilies = new Set(victimSessions.map((s) => familyOf(s.refresh_token)));
    expect(victimFamilies.size).toBe(2);
    for (const familyId of victimFamilies) {
      const rows = familyRows(victim.id, familyId);
      expect(rows.some((r) => r.revoked_at !== null), `victim family ${familyId} was revoked`).toBe(false);
    }
  });

  it('(c) a second sign-out-everywhere ends zero and still succeeds', async () => {
    const user = await registerUser();
    const first = await loginNative(user.email, user.password);
    await loginNative(user.email, user.password);

    const one = await signOutEverywhere(first.access_token);
    expect(one.status).toBe(200);
    expect(one.body.ended).toBe(2);

    const two = await signOutEverywhere(first.access_token);
    expect(two.status, `second call -> ${two.status} ${JSON.stringify(two.body)}`).toBe(200);
    expect(two.body.status).toBe('ok');
    expect(two.body.ended).toBe(0);

    const three = await signOutEverywhere(first.access_token);
    expect(three.status).toBe(200);
    expect(three.body.ended).toBe(0);
  });

  it('(d) admin path writes one audit row with actor and count; non-admin gets 403 ADMIN_REQUIRED', async () => {
    const admin = await registerUser();
    setAdmin(admin.id);
    const adminSession = await loginNative(admin.email, admin.password);

    const target = await registerUser();
    const targetSessions = [await loginNative(target.email, target.password)];
    targetSessions.push(await loginNative(target.email, target.password));

    const intruder = await registerUser();
    const intruderSession = await loginNative(intruder.email, intruder.password);

    // Non-admin: the product's existing forbidden response, not a 500.
    const denied = await adminSignOutEverywhere(intruderSession.access_token, target.id);
    expect(denied.status, `non-admin -> ${denied.status}`).toBe(403);
    expect(denied.status).not.toBe(500);
    expect(denied.body.error).toBe('forbidden');
    expect(denied.body.code).toBe('ADMIN_REQUIRED');

    // No audit row was written by the refused attempt.
    expect(auditRows(target.id)).toHaveLength(0);

    // Admin: ends both families and writes exactly one audit row.
    const ok = await adminSignOutEverywhere(adminSession.access_token, target.id);
    expect(ok.status, `admin -> ${ok.status} ${JSON.stringify(ok.body)}`).toBe(200);
    expect(ok.body.ended).toBe(2);
    expect(ok.body.target_user_id).toBe(target.id);
    expect(ok.body.target_email).toBe(target.email);

    const rows = auditRows(target.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].actor_type).toBe('admin');
    expect(rows[0].actor_id).toBe(admin.id);
    expect(rows[0].actor_email).toBe(admin.email);
    expect(rows[0].target_user_id).toBe(target.id);
    expect(rows[0].target_email).toBe(target.email);
    expect(rows[0].count).toBe(2);
    expect(rows[0].reason).toBe('admin_sign_out_everywhere');
    expect(Number.isNaN(Date.parse(rows[0].occurred_at))).toBe(false);

    // The target is signed out everywhere; the intruder is untouched.
    for (const s of targetSessions) {
      const r = await refresh(s.refresh_token);
      expect(r.status).toBe(401);
    }
    const intruderStillAlive = await refresh(intruderSession.refresh_token);
    expect(intruderStillAlive.status).toBe(200);

    // Idempotent: a second admin call ends zero, still succeeds, adds no row.
    const again = await adminSignOutEverywhere(adminSession.access_token, target.id);
    expect(again.status).toBe(200);
    expect(again.body.ended).toBe(0);
    expect(auditRows(target.id), JSON.stringify(auditRows(target.id), null, 1)).toHaveLength(1);
  });

  it('(e) reuse detection writes its audit row in the same transaction as the revocation', async () => {
    const user = await registerUser();
    const { first, second, familyId } = await rotatedPair(user.email, user.password);

    const reused = await refresh(first.refresh_token);
    expect(reused.status).toBe(401);
    expect(reused.body.error).toBe('invalid_grant');

    const rows = auditRows(user.id).filter((r) => r.reason === 'reuse_detected');
    expect(rows).toHaveLength(1);
    expect(rows[0].actor_type).toBe('system');
    expect(rows[0].actor_id).toBeNull();
    expect(rows[0].family_id).toBe(familyId);
    expect(rows[0].target_user_id).toBe(user.id);
    expect(rows[0].count).toBeGreaterThan(0);
    expect(familyRows(user.id, familyId).every((r) => r.revoked_at !== null)).toBe(true);

    // Atomicity: with the audit insert blocked, the revocation must roll back
    // with it. Driving the service directly observes the transaction boundary
    // (the route maps any reuse to 401, which would hide the rollback).
    const db = openDb();
    try {
      db.exec(`
        CREATE TRIGGER l73_no_audit BEFORE INSERT ON auth_audit_events
        BEGIN SELECT RAISE(ABORT, 'audit insert blocked'); END;
      `);

      const secondUser = await registerUser();
      const pair = await rotatedPair(secondUser.email, secondUser.password);
      const auditBefore = auditRows(secondUser.id).length;

      expect(() => rotateRefreshToken(openDb(), pair.first.refresh_token)).toThrow();

      expect(auditRows(secondUser.id)).toHaveLength(auditBefore);
      const revoked = familyRows(secondUser.id, pair.familyId).filter((r) => r.revoked_at !== null);
      expect(revoked, 'revocation must not commit without its audit row').toHaveLength(0);

      // The live token still rotates: the family was not revoked.
      const stillAlive = await refresh(pair.second.refresh_token);
      expect(stillAlive.status).toBe(200);
    } finally {
      db.exec('DROP TRIGGER IF EXISTS l73_no_audit');
      db.close();
    }

    // With the audit writable again, the same reuse revokes and audits.
    const third = await registerUser();
    const thirdPair = await rotatedPair(third.email, third.password);
    const blocked = await refresh(thirdPair.first.refresh_token);
    expect(blocked.status).toBe(401);
    expect(familyRows(third.id, thirdPair.familyId).every((r) => r.revoked_at !== null)).toBe(true);
    const thirdRows = auditRows(third.id).filter((r) => r.reason === 'reuse_detected');
    expect(thirdRows).toHaveLength(1);
    expect(thirdRows[0].family_id).toBe(thirdPair.familyId);
    expect(thirdRows[0].count).toBeGreaterThan(0);
  });
});