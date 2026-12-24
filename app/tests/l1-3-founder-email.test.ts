/**
 * L1.3 — No email-based founder elevation, no auth-limiter skip (LJ-039).
 *
 * FOUNDER_EMAIL is set in the environment before the app is imported. The
 * old code auto-elevated a signup with that email to founder+admin and
 * skipped the auth rate limiter for it. This test proves both are gone:
 * registering with the configured founder email yields a plain free user (no trial, no founder-funded value),
 * and repeated auth requests carrying that email are rate limited (429).
 *
 * NODE_ENV is deliberately not 'test' here: the auth limiter's production
 * ceiling (100 / 15 min) is what the old skip bypassed, and the test env
 * ceiling (10000) could never be exhausted. The app runs in-process against
 * a temp DB via supertest — no listening server, no shared runtime DB.
 *
 * Run: npx vitest run tests/l1-3-founder-email.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomBytes } from 'crypto';

const ADMIN_SECRET = randomBytes(24).toString('hex');

const FOUNDER_EMAIL = 'founder-l13@test.example';
const PASSWORD = randomBytes(18).toString('hex');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'leadjin-l13-'));
const DB_PATH = path.join(TMP_DIR, 'l13.db');

let app: any;
let db: any;

beforeAll(async () => {
  process.env.NODE_ENV = 'production';
  process.env.MAIL_CRED_KEY = 'ci-test-mail-cred-key-not-real';
  process.env.DATABASE_PATH = DB_PATH;
  process.env.PORT = '0';
  process.env.FOUNDER_EMAIL = FOUNDER_EMAIL;
  process.env.LEADJIN_ADMIN_SECRET = ADMIN_SECRET;
  process.env.USER_MODEL_API_KEY = '';
  const mod = await import('../server.js');
  app = mod.app;
  db = new Database(DB_PATH);
}, 60000);

afterAll(() => {
  db?.close();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

describe('L1.3 — configured founder email is a plain user', () => {
  it('registering with FOUNDER_EMAIL yields a plain free user with no admin/founder flags', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: FOUNDER_EMAIL, password: PASSWORD });
    expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
    expect(res.body.user.is_founder).toBeFalsy();
    expect(res.body.user.is_admin).toBeFalsy();
    expect(res.body.user.founder).toBe(false);
    expect(res.body.user.subscription_status).not.toBe('founder');
    expect(res.body.user.subscription_plan).toBe('free');
    expect(res.body.user.plan).toBe('free');

    const row = db
      .prepare('SELECT is_founder, is_admin, plan, subscription_plan, trial_ends_at FROM users WHERE email = ?')
      .get(FOUNDER_EMAIL);
    expect(row, 'user row persisted').toBeTruthy();
    expect(row.is_founder).toBe(0);
    expect(row.is_admin).toBe(0);
    expect(row.plan).toBe('free');
    expect(row.subscription_plan).toBe('free');
    expect(row.trial_ends_at ?? null).toBeNull();
  }, 30000);

  it('logging in as FOUNDER_EMAIL stays a plain free user', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: FOUNDER_EMAIL, password: PASSWORD });
    expect(res.status, `login -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
    expect(res.body.user.is_founder).toBeFalsy();
    expect(res.body.user.is_admin).toBeFalsy();
    expect(res.body.user.founder).toBe(false);
    expect(res.body.user.subscription_status).not.toBe('founder');
    expect(res.body.user.plan).toBe('free');
  }, 30000);

  it('the auth rate limiter applies to FOUNDER_EMAIL requests (no skip)', async () => {
    // Production ceiling is 100 auth requests / 15 min per IP. The old skip
    // let FOUNDER_EMAIL sail past it forever; now a 429 must arrive.
    let limited = false;
    for (let i = 0; i < 120 && !limited; i++) {
      const res = await request(app)
        .post('/api/auth/forgot')
        .send({ email: FOUNDER_EMAIL });
      if (res.status === 429) limited = true;
    }
    expect(limited, 'founder-email auth requests were never rate limited (skip still present)').toBe(true);
  }, 120000);

  it('explicit promotion CLI is the auditable elevation path', async () => {
    const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const out = execFileSync(
      'node',
      [path.join(appDir, 'scripts/promote-user.mjs'), FOUNDER_EMAIL],
      { cwd: appDir, env: { ...process.env, DATABASE_PATH: DB_PATH }, encoding: 'utf8' },
    );
    const parsed = JSON.parse(out);
    expect(parsed.before.is_founder).toBe(0);
    expect(parsed.after.is_founder).toBe(1);
    expect(parsed.after.is_admin).toBe(1);

    const row = db.prepare('SELECT is_founder, is_admin FROM users WHERE email = ?').get(FOUNDER_EMAIL);
    expect(row.is_founder).toBe(1);
    expect(row.is_admin).toBe(1);

    // The same CLI revokes explicitly; elevation is never implicit again.
    execFileSync('node', [path.join(appDir, 'scripts/promote-user.mjs'), FOUNDER_EMAIL, '--revoke'], {
      cwd: appDir,
      env: { ...process.env, DATABASE_PATH: DB_PATH },
      encoding: 'utf8',
    });
    const revoked = db.prepare('SELECT is_founder, is_admin FROM users WHERE email = ?').get(FOUNDER_EMAIL);
    expect(revoked.is_founder).toBe(0);
    expect(revoked.is_admin).toBe(0);
  }, 30000);
});
