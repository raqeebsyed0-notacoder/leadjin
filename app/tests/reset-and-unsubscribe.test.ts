import { describe, it, expect } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createHash, createHmac } from 'crypto';
import { resolve } from 'path';
import { ADMIN_SECRET } from './admin-secret';
// keyDerivation reads LEADJIN_ADMIN_SECRET when it is first loaded, so the
// harness secret must be in this process' environment before the import.
process.env.LEADJIN_ADMIN_SECRET = process.env.LEADJIN_ADMIN_SECRET || ADMIN_SECRET;
type TokenLinks = typeof import('../src/services/tokenLinks.js');
let tokenLinksPromise: Promise<TokenLinks> | null = null;
async function tokenLinks(): Promise<TokenLinks> {
  tokenLinksPromise ??= import('../src/services/tokenLinks.js');
  return tokenLinksPromise;
}

/**
 * R-03 — the reset link and the unsubscribe path must both work end to end.
 *
 * (a) POST /api/auth/forgot must hand back a reset URL whose path is the reset
 *     handler, and GET of that path must not be the SPA shell.
 * (b) GET /unsubscribe must not mutate (prefetch-safe); POST confirmation
 *     withdraws consent as hash-only suppression (zero retention).
 * (c) The same URL with a bad token must not suppress anything.
 * (d) After unsubscribe, queueing mail to that address must be refused, not
 *     accepted into a queue that would deliver it anyway.
 *
 * The harness has no SMTP transport, so (a) asserts the queued/FAILED row and
 * the explicit delivery failure; the URL contract is asserted in both the
 * queued and the refused branches.
 */

const API_URL = process.env.LEADJIN_TEST_API_URL || process.env.API_URL || 'http://localhost:3191';
// The harness (tests/global-setup.ts) starts the throwaway server with
// DATABASE_PATH=<app>/data/test-gate1.db. Open THAT database, never a path
// private to the author.
const DB_PATH =
  process.env.LEADJIN_TEST_DB_PATH || process.env.TEST_DB_PATH ||
  process.env.DATABASE_PATH ||
  resolve(__dirname, '../data/test-gate1.db');

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

type User = { token: string; id: number; email: string; password: string };

async function registerUser(): Promise<User> {
  const email = `r03_${unique()}@example.test`;
  const password = `R03-${unique()}-Ab9!`;
  const res = await request(API_URL).post('/api/auth/register').send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  expect(res.body?.token, 'register must return a token').toBeTruthy();
  const me = await request(API_URL).get('/api/auth/me').set(auth(res.body.token));
  const user = me.body?.user ?? me.body;
  expect(user?.id, '/api/auth/me must expose the user id').toBeTruthy();
  return { token: res.body.token, id: Number(user.id), email, password };
}

function openDb(): Database.Database {
  return new Database(DB_PATH);
}

function queueRows(toEmail: string): Array<Record<string, any>> {
  const db = openDb();
  try {
    return db
      .prepare('SELECT * FROM email_queue WHERE to_email = ? ORDER BY id DESC')
      .all(toEmail) as Array<Record<string, any>>;
  } finally {
    db.close();
  }
}

async function decryptQueueBody(body: string): Promise<string> {
  // P1-03: system-mail bodies are ciphertext at rest (enc:v1:...); the raw
  // reset token must not be readable from the queue row. Decrypt in memory
  // with the same admin-secret derivation the worker uses.
  expect(body.startsWith('enc:v1:'), 'queued reset body must be encrypted at rest').toBe(true);
  expect(body).not.toContain('reset=');
  const { createDecipheriv, scryptSync } = await import('crypto');
  const [ivHex, tagHex, cipherHex] = body.slice('enc:v1:'.length).split(':');
  const decipher = createDecipheriv('aes-256-gcm', scryptSync(ADMIN_SECRET, 'salt', 32), Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return decipher.update(cipherHex, 'hex', 'utf8') + decipher.final('utf8');
}

function suppressionHashRow(db: Database.Database, email: string): any {
  // Zero retention: suppression is hash+date only, never a plain address row.
  const hash = createHash('sha256').update(`leadjin-suppression:${email.trim().toLowerCase()}`).digest('hex');
  const plain = db.prepare('SELECT 1 FROM suppression_list WHERE email = ?').get(email);
  expect(plain, 'plain suppression_list row must never be written').toBeUndefined();
  return db.prepare('SELECT email_hash FROM suppression_hashes WHERE email_hash = ?').get(hash);
}

function resetUrlFromBody(body: string): URL {
  const match = body.match(/href="([^"]*?reset=[^"]*)"/);
  expect(match, `queued body carries no reset link: ${body}`).not.toBeNull();
  const href = decodeURIComponent(match![1]);
  const url = new URL(href);
  expect(url.origin, 'reset link must be absolute').not.toBe('');
  return url;
}

async function validUnsubscribeToken(email: string): Promise<string> {
  // The production mint. The old helper returned a truncated 16-hex HMAC of the
  // address under the raw admin secret (retired D3): nothing in the app minted
  // it, and the footer minted a truncated shared key instead (D1), so real links
  // could not validate. Minting here pins the route to the same helper the
  // email footer uses.
  const { mintUnsubscribeToken } = await tokenLinks();
  return mintUnsubscribeToken(email);
}

describe('R-03 reset link and unsubscribe', () => {
  it('a) POST /api/auth/forgot queues a reset URL whose path is the reset handler, and GET is not the SPA shell', async () => {
    const user = await registerUser();
    const res = await request(API_URL).post('/api/auth/forgot').send({ email: user.email });

    const rows = queueRows(user.email);
    expect(rows.length, 'forgot must leave a queue row').toBeGreaterThan(0);
    const row = rows[0];

    const resetUrl = resetUrlFromBody(await decryptQueueBody(String(row.body)));
    expect(resetUrl.pathname, `reset URL pointed at ${resetUrl.pathname}`).toBe('/api/auth/reset');
    expect(resetUrl.searchParams.get('reset'), 'reset URL must carry the token').toBeTruthy();

    // The token in the reset link is accepted by hash lookup (L1.5): the DB
    // stores only token_hash, never the raw token — asserted here directly.
    const db = openDb();
    let tokenRow: any;
    try {
      const { createHash } = await import('crypto');
      const tokenHash = createHash('sha256').update(resetUrl.searchParams.get('reset')!, 'utf8').digest('hex');
      tokenRow = db
        .prepare('SELECT user_id, expires_at, token FROM password_reset_tokens WHERE token_hash = ?')
        .get(tokenHash);
      expect(tokenRow?.token ?? '', 'raw reset token must not be stored').toBe('');
      // and no row carries the raw token in the plaintext column
      const rawRow = db.prepare('SELECT user_id FROM password_reset_tokens WHERE token = ?').get(resetUrl.searchParams.get('reset'));
      expect(rawRow, 'no plaintext reset-token row may exist').toBeUndefined();
    } finally {
      db.close();
    }
    expect(tokenRow, 'the token in the reset link must exist in password_reset_tokens (by hash)').toBeTruthy();
    expect(Number(tokenRow.user_id)).toBe(user.id);

    // GET of the reset path must not fall through to the app shell.
    const got = await request(API_URL).get(resetUrl.pathname);
    expect(
      got.status,
      `GET ${resetUrl.pathname} returned ${got.status} ${String(got.headers['content-type'])} — the link is a shell, not the handler`,
    ).toBe(405);
    expect(String(got.headers['content-type'])).toContain('application/json');
    expect(String(got.text)).not.toMatch(/id="root"/);

    // The delivery outcome is explicit, not a silent 200 into a queue that
    // cannot send. Both branches are pinned: queued-and-sendable, or refused
    // with a FAILED row and a transport error.
    if (res.status === 200) {
      // Queued, or already attempted by the worker and explicitly FAILED
      // with a transport error (harness has no SMTP/AgentMail transport).
      expect(['PENDING', 'FAILED']).toContain(row.status);
      if (row.status === 'FAILED') {
        expect(String(row.last_error || '')).toMatch(/SMTP|transport|AgentMail|mail/i);
      }
    } else {
      expect(res.status).toBe(503);
      expect(String(res.body?.error || res.body?.message)).toMatch(/transport|deliver/i);
      expect(String(row.last_error || '')).toMatch(/SMTP|transport/i);
      expect(row.status).toBe('FAILED');
    }
  });

  it('b) GET /unsubscribe does not mutate; POST confirmation suppresses (hash only)', async () => {
    const user = await registerUser();
    const sync = await request(API_URL)
      .post('/api/leads/sync')
      .set(auth(user.token))
      .send({ leads: [{ lead_id: `r03-lead-${unique()}`, name: 'R03 Lead', title: 'CTO', company: 'Acme R03', email: user.email, lead_score: 70 }] });
    expect(sync.status, `lead sync -> ${sync.status} ${JSON.stringify(sync.body)}`).toBe(200);
    const email = user.email;
    const token = await validUnsubscribeToken(email);
    // Prefetch/scanner GET must never withdraw consent.
    const got = await request(API_URL).get('/unsubscribe').query({ email, token });
    expect(got.status, `GET /unsubscribe -> ${got.status}`).toBe(200);
    expect(String(got.headers['content-type'])).toContain('text/html');
    let db = openDb();
    try {
      const lead = db.prepare('SELECT do_not_contact FROM leads WHERE email = ?').get(email) as any;
      expect(Number(lead?.do_not_contact ?? 0), 'GET must not set do_not_contact').toBe(0);
      expect(suppressionHashRow(db, email), 'GET must not suppress').toBeUndefined();
    } finally { db.close(); }
    const posted = await request(API_URL).post('/api/unsubscribe').send({ email, token });
    expect(posted.status, `POST /api/unsubscribe -> ${posted.status} ${JSON.stringify(posted.body)}`).toBe(200);
    db = openDb();
    try {
      const lead = db.prepare('SELECT do_not_contact FROM leads WHERE email = ?').get(email) as any;
      expect(Number(lead?.do_not_contact)).toBe(1);
      expect(suppressionHashRow(db, email), 'POST must write hash-only suppression').toBeTruthy();
    } finally { db.close(); }
  });

  it('c) a bad token does not suppress on GET or POST', async () => {
    const user = await registerUser();
    const email = user.email;
    const got = await request(API_URL).get('/unsubscribe').query({ email, token: '0'.repeat(16) });
    expect(got.status).toBe(400);
    const posted = await request(API_URL).post('/api/unsubscribe').send({ email, token: '0'.repeat(16) });
    expect(posted.status).toBe(400);
    const db = openDb();
    try {
      expect(suppressionHashRow(db, email)).toBeUndefined();
    } finally { db.close(); }
  });

  it('d) after unsubscribe, queueing mail to that address is refused 409', async () => {
    const user = await registerUser();
    const email = user.email;
    const unsub = await request(API_URL).post('/api/unsubscribe')
      .send({ email, token: await validUnsubscribeToken(email) });
    expect(unsub.status).toBe(200);
    const before = queueRows(email).length;
    const res = await request(API_URL)
      .post('/api/email/queue')
      .set(auth(user.token))
      .send({ to_email: email, subject: 'R-03 must not be queued', body: '<p>this address unsubscribed</p>' });
    expect(res.status, `queue to an unsubscribed address -> ${res.status} ${JSON.stringify(res.body)}`).toBe(409);
    expect(queueRows(email).length, 'no queue row may be created for a suppressed address').toBe(before);
  });

  it('e) a production-minted link unsubscribes its own address and not another (POST)', async () => {
    const user = await registerUser();
    const email = user.email;
    const other = `r03-other-${unique()}@example.test`;
    const ownToken = await validUnsubscribeToken(email);
    const otherToken = await validUnsubscribeToken(other);
    expect(ownToken).toMatch(/^[0-9a-f]{64}$/);
    expect(ownToken).not.toBe(otherToken);
    const own = await request(API_URL).post('/api/unsubscribe').send({ email, token: ownToken });
    expect(own.status).toBe(200);
    const swapped = await request(API_URL).post('/api/unsubscribe').send({ email: other, token: ownToken });
    expect(swapped.status, "a link minted for A must not unsubscribe B").toBe(400);
    let db = openDb();
    try {
      expect(suppressionHashRow(db, email), 'A must be suppressed by its own link').toBeTruthy();
      expect(suppressionHashRow(db, other), "B must not be suppressed by A's link").toBeUndefined();
    } finally { db.close(); }
    const bOwn = await request(API_URL).post('/api/unsubscribe').send({ email: other, token: otherToken });
    expect(bOwn.status).toBe(200);
    db = openDb();
    try {
      expect(suppressionHashRow(db, other), 'B must be suppressed by its own link').toBeTruthy();
    } finally { db.close(); }
  });
});