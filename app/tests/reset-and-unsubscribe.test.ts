import { describe, it, expect } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createHmac } from 'crypto';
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
 * (b) The public GET /unsubscribe with a valid HMAC token must withdraw consent
 *     through the same suppression the token-gated /api/unsubscribe uses.
 * (c) The same URL with a bad token must not suppress anything.
 * (d) After unsubscribe, queueing mail to that address must be refused, not
 *     accepted into a queue that would deliver it anyway.
 *
 * The harness has no SMTP transport, so (a) asserts the queued/FAILED row and
 * the explicit delivery failure; the URL contract is asserted in both the
 * queued and the refused branches.
 */

const API_URL = process.env.API_URL || 'http://localhost:3191';
// The harness (tests/global-setup.ts) starts the throwaway server with
// DATABASE_PATH=<app>/data/test-gate1.db. Open THAT database, never a path
// private to the author.
const DB_PATH =
  process.env.TEST_DB_PATH ||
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

    const resetUrl = resetUrlFromBody(String(row.body));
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
      expect(row.status).toBe('PENDING');
    } else {
      expect(res.status).toBe(503);
      expect(String(res.body?.error || res.body?.message)).toMatch(/transport|deliver/i);
      expect(String(row.last_error || '')).toMatch(/SMTP|transport/i);
      expect(row.status).toBe('FAILED');
    }
  });

  it('b) GET /unsubscribe with a valid HMAC token returns 200 and suppresses the address', async () => {
    const user = await registerUser();
    // Create a lead for the address through the real write path so the
    // do_not_contact assertion is about a real lead row, not a bare string.
    const sync = await request(API_URL)
      .post('/api/leads/sync')
      .set(auth(user.token))
      .send({
        leads: [
          {
            lead_id: `r03-lead-${unique()}`,
            name: 'R03 Lead',
            title: 'CTO',
            company: 'Acme R03',
            email: user.email,
            lead_score: 70,
          },
        ],
      });
    expect(sync.status, `lead sync -> ${sync.status} ${JSON.stringify(sync.body)}`).toBe(200);

    const email = user.email;
    const res = await request(API_URL)
      .get('/unsubscribe')
      .query({ email, token: await validUnsubscribeToken(email) });

    expect(res.status, `GET /unsubscribe -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
    expect(String(res.headers['content-type'])).toContain('text/html');
    expect(String(res.text)).toMatch(/unsubscrib/i);

    const db = openDb();
    try {
      const lead = db.prepare('SELECT do_not_contact FROM leads WHERE email = ?').get(email) as any;
      expect(Number(lead?.do_not_contact), `do_not_contact for ${email} = ${lead?.do_not_contact}`).toBe(1);
      const suppression = db
        .prepare('SELECT reason, source FROM suppression_list WHERE email = ?')
        .get(email) as any;
      expect(suppression, `suppression_list has no row for ${email}`).toBeTruthy();
      expect(suppression.reason).toBe('unsubscribed');
    } finally {
      db.close();
    }
  });

  it('c) the same unsubscribe URL with a bad token does not suppress', async () => {
    const user = await registerUser();
    const email = user.email;
    const res = await request(API_URL)
      .get('/unsubscribe')
      .query({ email, token: '0'.repeat(16) });

    expect(res.status, `bad token -> ${res.status} ${JSON.stringify(res.body)}`).toBe(400);

    const db = openDb();
    try {
      const suppression = db.prepare('SELECT 1 FROM suppression_list WHERE email = ?').get(email);
      expect(suppression, 'a bad token must not add a suppression row').toBeUndefined();
      const lead = db.prepare('SELECT do_not_contact FROM leads WHERE email = ?').get(email) as any;
      expect(Number(lead?.do_not_contact ?? 0)).toBe(0);
    } finally {
      db.close();
    }
  });

  it('d) after unsubscribe, queueing mail to that address is refused', async () => {
    const user = await registerUser();
    const email = user.email;
    const unsub = await request(API_URL)
      .get('/unsubscribe')
      .query({ email, token: await validUnsubscribeToken(email) });
    expect(unsub.status).toBe(200);

    const before = queueRows(email).length;
    const res = await request(API_URL)
      .post('/api/email/queue')
      .set(auth(user.token))
      .send({
        to_email: email,
        subject: 'R-03 must not be queued',
        body: '<p>this address unsubscribed</p>',
      });

    expect(res.status, `queue to an unsubscribed address -> ${res.status} ${JSON.stringify(res.body)}`).toBe(409);
    expect(queueRows(email).length, 'no queue row may be created for a suppressed address').toBe(before);
  });

  it('e) a production-minted unsubscribe link unsubscribes its own address and not another (D1/D2 over HTTP)', async () => {
    const user = await registerUser();
    const email = user.email;
    const other = `r03-other-${unique()}@example.test`;

    // The same helper the email footer uses to build its link (unsubscribeUrl
    // -> mintUnsubscribeToken). The footer itself is applied by the email
    // worker at send time, so an offline queued row does not carry it; the
    // builder is unit-tested in l1-4b-token-and-key-fix.test.ts and this test
    // proves the route accepts that token and binds it to the address.
    const ownToken = await validUnsubscribeToken(email);
    const otherToken = await validUnsubscribeToken(other);

    expect(ownToken, 'the token must be the full 64-hex MAC, not the retired 16-hex truncated key').toMatch(/^[0-9a-f]{64}$/);
    expect(ownToken, 'tokens must differ across addresses').not.toBe(otherToken);

    const own = await request(API_URL).get('/unsubscribe').query({ email, token: ownToken });
    expect(own.status, `GET /unsubscribe with the minted link -> ${own.status} ${JSON.stringify(own.body)}`).toBe(200);

    const swapped = await request(API_URL).get('/unsubscribe').query({ email: other, token: ownToken });
    expect(swapped.status, "a link minted for A must not unsubscribe B").toBe(400);

    const db = openDb();
    try {
      expect(db.prepare('SELECT 1 FROM suppression_list WHERE email = ?').get(email), 'A must be suppressed by its own link').toBeTruthy();
      expect(db.prepare('SELECT 1 FROM suppression_list WHERE email = ?').get(other), 'B must not be suppressed by A\'s link').toBeUndefined();
    } finally {
      db.close();
    }

    // B's own token still works for B.
    const bOwn = await request(API_URL).get('/unsubscribe').query({ email: other, token: otherToken });
    expect(bOwn.status, `GET /unsubscribe with B's own link -> ${bOwn.status} ${JSON.stringify(bOwn.body)}`).toBe(200);

    const db2 = openDb();
    try {
      expect(db2.prepare('SELECT 1 FROM suppression_list WHERE email = ?').get(other), 'B must be suppressed by its own link').toBeTruthy();
    } finally {
      db2.close();
    }
  });
});