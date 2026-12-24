import { describe, it, expect } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { resolve } from 'path';
import { ADMIN_SECRET } from './admin-secret';

/**
 * R-12b — the unscoped routes part A did not close.
 *
 * One case per route lane E listed but part A left open. Every case makes two
 * real users (A, B) through /api/auth/register, gives A an object of the right
 * kind through the app's own write path where one exists (otherwise the same
 * columns the app writes), and asserts B gets 403/404 and cannot observe or
 * mutate A's data. A's own access is asserted in the same test so a route that
 * refuses everyone, or an empty table, cannot pass by accident.
 *
 * Fixtures for tables the product has no public write path for
 * (crm_sync_log, brand_mentions, voice_calls) are inserted through SQLite with
 * the app's own columns; the assertion is about the HTTP authorisation.
 *
 * Port for API_URL: 3231. Harness DB: the one global-setup starts the server
 * with (TEST_DB_PATH || DATABASE_PATH || app/data/test-gate1.db) - never a
 * private scratch path.
 */

const API_URL = process.env.LEADJIN_TEST_API_URL || process.env.API_URL || 'http://localhost:3231';
const DB_PATH =
  process.env.LEADJIN_TEST_DB_PATH || process.env.TEST_DB_PATH ||
  process.env.DATABASE_PATH ||
  resolve(__dirname, '../data/test-gate1.db');

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

type Session = { token: string; id: number; email: string };

async function register(): Promise<Session> {
  const email = `r12b_${unique()}@example.test`;
  const password = `pw-${unique()}-Ab9!`;
  const res = await request(API_URL).post('/api/auth/register').send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  const token = res.body?.token;
  expect(token, 'register must return a token').toBeTruthy();
  const me = await request(API_URL).get('/api/auth/me').set(auth(token));
  const user = me.body?.user ?? me.body;
  expect(user?.id, '/api/auth/me must expose the user id').toBeTruthy();
  return { token, id: Number(user.id), email };
}

function openDb(): Database.Database {
  return new Database(DB_PATH);
}

/** Lead through the real write path (it has one). */
async function createLead(token: string, marker: string): Promise<string> {
  const leadId = `r12b-lead-${marker}`;
  const res = await request(API_URL)
    .post('/api/leads/sync')
    .set(auth(token))
    .send({
      leads: [
        {
          lead_id: leadId,
          name: 'A Lead Name',
          title: 'CTO',
          company: 'Acme Lead',
          email: `a-lead-${marker}@example.test`,
          lead_score: 70,
        },
      ],
    });
  expect(res.status, `lead sync -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  return leadId;
}

/** Social post through the real write path (it has one). */
async function createPost(token: string, marker: string): Promise<number> {
  const res = await request(API_URL)
    .post('/api/social/posts')
    .set(auth(token))
    .send({ platform: 'x', body: `A social post marker ${marker}` });
  expect(res.status, `social post create -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  return Number(res.body.post.id);
}

function rowsOf(body: unknown, key: string): Array<Record<string, any>> {
  const bag = body as any;
  const list = Array.isArray(bag) ? bag : bag?.[key];
  return Array.isArray(list) ? list : [];
}

describe('R-12b tenant isolation: the routes part A did not close', () => {
  it('1. POST /api/social/posts/:id/publish refuses another tenant\'s post', async () => {
    const A = await register();
    const B = await register();
    const marker = unique();
    const postId = await createPost(A.token, marker);

    // B publishing A's post by id: the route must resolve the post against the
    // session tenant before it touches the publisher, so a foreign post is a
    // 404, not a 503 from the unconfigured publisher.
    const attack = await request(API_URL)
      .post(`/api/social/posts/${postId}/publish`)
      .set(auth(B.token))
      .send({});
    expect(
      attack.status,
      `B published A's post -> ${attack.status} ${JSON.stringify(attack.body)}`,
    ).toBe(404);
    expect(JSON.stringify(attack.body)).not.toContain(marker);

    // Positive control: the owner reaches the publish handler (the publisher is
    // unconfigured in this harness, so the honest status is 503, not a 404).
    const own = await request(API_URL)
      .post(`/api/social/posts/${postId}/publish`)
      .set(auth(A.token))
      .send({});
    expect(own.status, `owner publish -> ${own.status} ${JSON.stringify(own.body)}`).toBe(503);

    // A's post is still there and still A's.
    const aList = await request(API_URL).get('/api/social/posts').set(auth(A.token));
    expect(rowsOf(aList.body, 'posts').some((r) => String(r.body).includes(marker))).toBe(true);
  });

  it('2. GET /api/crm/history returns only the caller\'s lead history', async () => {
    const A = await register();
    const B = await register();
    const marker = unique();
    const aLead = await createLead(A.token, `${marker}-a`);
    const bLead = await createLead(B.token, `${marker}-b`);

    const db = openDb();
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS crm_sync_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          lead_id TEXT NOT NULL,
          adapter TEXT NOT NULL,
          stage TEXT NOT NULL,
          status TEXT NOT NULL,
          external_id TEXT,
          error TEXT,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(lead_id, adapter, stage)
        )`);
      db.prepare(
        `INSERT INTO crm_sync_log (lead_id, adapter, stage, status, external_id)
         VALUES (?, 'internal', 'new', 'pushed', ?)`,
      ).run(aLead, `A CRM HISTORY ${marker}`);
      db.prepare(
        `INSERT INTO crm_sync_log (lead_id, adapter, stage, status, external_id)
         VALUES (?, 'internal', 'new', 'pushed', ?)`,
      ).run(bLead, `B CRM HISTORY ${marker}`);
    } finally {
      db.close();
    }

    // B asking about A's lead by id: 404 and no data.
    const byId = await request(API_URL)
      .get(`/api/crm/history?lead_id=${encodeURIComponent(aLead)}`)
      .set(auth(B.token));
    expect(byId.status, `B read A's crm history -> ${byId.status} ${JSON.stringify(byId.body)}`).toBe(404);

    // B asking for everything: the caller's own rows only.
    const all = await request(API_URL).get('/api/crm/history').set(auth(B.token));
    expect(all.status).toBe(200);
    const leaked = rowsOf(all.body, 'history').filter((r) => String(r.external_id).includes(marker) && String(r.external_id).startsWith('A '));
    expect(leaked, `B saw A's crm history row ${JSON.stringify(leaked)}`).toEqual([]);
    expect(rowsOf(all.body, 'history').some((r) => String(r.external_id).includes('B CRM HISTORY'))).toBe(true);

    // Positive control: A sees its own row.
    const aOwn = await request(API_URL)
      .get(`/api/crm/history?lead_id=${encodeURIComponent(aLead)}`)
      .set(auth(A.token));
    expect(aOwn.status).toBe(200);
    expect(rowsOf(aOwn.body, 'history').some((r) => String(r.external_id).includes('A CRM HISTORY'))).toBe(true);
  });

  it('3. GET /api/cohorts does not return another tenant\'s saved cohorts', async () => {
    const A = await register();
    const B = await register();
    const marker = unique();
    const aName = `A cohort ${marker}`;
    const bName = `B cohort ${marker}`;

    const aSave = await request(API_URL).post('/api/cohorts').set(auth(A.token)).send({ name: aName, filters: {} });
    expect(aSave.status).toBe(200);
    const bSave = await request(API_URL).post('/api/cohorts').set(auth(B.token)).send({ name: bName, filters: {} });
    expect(bSave.status).toBe(200);

    const aList = await request(API_URL).get('/api/cohorts').set(auth(A.token));
    expect(aList.status).toBe(200);
    expect(rowsOf(aList.body, 'cohorts').some((r) => r.name === aName)).toBe(true);

    const bList = await request(API_URL).get('/api/cohorts').set(auth(B.token));
    expect(bList.status).toBe(200);
    const leaked = rowsOf(bList.body, 'cohorts').filter((r) => r.name === aName);
    expect(leaked, `B saw A's saved cohort ${JSON.stringify(leaked)}`).toEqual([]);
    expect(rowsOf(bList.body, 'cohorts').some((r) => r.name === bName)).toBe(true);
  });

  it('4. POST /api/cohorts preview does not include another tenant\'s signals', async () => {
    const A = await register();
    const B = await register();
    const marker = unique();
    const aLead = await createLead(A.token, marker);
    const company = `Acme Cohort ${marker}`;

    const db = openDb();
    try {
      db.prepare(
        `INSERT INTO intent_signals
           (lead_id, company, signal_type, title, description, source, url, confidence, dismissed, user_id)
         VALUES (?, ?, 'hiring', 'A cohort signal', ?, 'test', '', 90, 0, ?)`,
      ).run(aLead, company, `A cohort signal body ${marker}`, A.id);
    } finally {
      db.close();
    }

    const bPreview = await request(API_URL)
      .post('/api/cohorts')
      .set(auth(B.token))
      .send({ filters: { signalType: 'hiring' } });
    expect(bPreview.status).toBe(200);
    const leaked = JSON.stringify(bPreview.body.preview).includes(company);
    expect(leaked, `B's cohort preview included A's signal: ${JSON.stringify(bPreview.body)}`).toBe(false);

    const aPreview = await request(API_URL)
      .post('/api/cohorts')
      .set(auth(A.token))
      .send({ filters: { signalType: 'hiring' } });
    expect(aPreview.status).toBe(200);
    expect(JSON.stringify(aPreview.body.preview).includes(company)).toBe(true);
  });

  it('5. GET /api/mentions returns only the caller\'s mentions', async () => {
    const A = await register();
    const B = await register();
    const marker = unique();
    const db = openDb();
    try {
      // Ensure the table carries an owner before a row can be attributed.
      const cols = db.prepare('PRAGMA table_info(brand_mentions)').all() as Array<{ name: string }>;
      if (cols.length === 0) {
        db.exec(`
          CREATE TABLE brand_mentions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER,
            brand TEXT NOT NULL,
            title TEXT NOT NULL,
            url TEXT NOT NULL UNIQUE,
            source TEXT NOT NULL,
            snippet TEXT,
            published_at TEXT,
            seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
          )`);
      } else if (!cols.some((c) => c.name === 'user_id')) {
        db.exec('ALTER TABLE brand_mentions ADD COLUMN user_id INTEGER');
      }
      db.prepare(
        `INSERT INTO brand_mentions (user_id, brand, title, url, source, snippet)
         VALUES (?, ?, ?, ?, 'google-news', ?)`,
      ).run(A.id, `A brand ${marker}`, `A mention ${marker}`, `https://example.test/a-${marker}`, `A mention snippet ${marker}`);
      db.prepare(
        `INSERT INTO brand_mentions (user_id, brand, title, url, source, snippet)
         VALUES (?, ?, ?, ?, 'google-news', ?)`,
      ).run(B.id, `B brand ${marker}`, `B mention ${marker}`, `https://example.test/b-${marker}`, `B mention snippet ${marker}`);
    } finally {
      db.close();
    }

    const bList = await request(API_URL).get('/api/mentions').set(auth(B.token));
    expect(bList.status).toBe(200);
    const leaked = rowsOf(bList.body, 'mentions').filter((r) => String(r.title).includes('A mention'));
    expect(leaked, `B saw A's mention ${JSON.stringify(leaked)}`).toEqual([]);
    expect(rowsOf(bList.body, 'mentions').some((r) => String(r.title).includes('B mention'))).toBe(true);

    const aList = await request(API_URL).get('/api/mentions').set(auth(A.token));
    expect(aList.status).toBe(200);
    expect(rowsOf(aList.body, 'mentions').some((r) => String(r.title).includes('A mention'))).toBe(true);
  });

  it('6. GET /api/voice/calls returns only the caller\'s calls', async () => {
    const A = await register();
    const B = await register();
    const marker = unique();
    const db = openDb();
    try {
      const cols = db.prepare('PRAGMA table_info(voice_calls)').all() as Array<{ name: string }>;
      if (cols.length === 0) {
        db.exec(`
          CREATE TABLE voice_calls (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER,
            call_id TEXT NOT NULL UNIQUE,
            locale TEXT NOT NULL DEFAULT 'ar',
            transcript TEXT NOT NULL DEFAULT '',
            turns INTEGER NOT NULL DEFAULT 0,
            outcome TEXT,
            lead_id TEXT,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
          )`);
      } else if (!cols.some((c) => c.name === 'user_id')) {
        db.exec('ALTER TABLE voice_calls ADD COLUMN user_id INTEGER');
      }
      db.prepare(
        `INSERT INTO voice_calls (user_id, call_id, locale, transcript, turns, outcome)
         VALUES (?, ?, 'ar', 'A voice transcript marker ${marker}', 2, 'clarify')`,
      ).run(A.id, `A-call-${marker}`);
      db.prepare(
        `INSERT INTO voice_calls (user_id, call_id, locale, transcript, turns, outcome)
         VALUES (?, ?, 'ar', 'B voice transcript marker ${marker}', 1, 'clarify')`,
      ).run(B.id, `B-call-${marker}`);
    } finally {
      db.close();
    }

    const bList = await request(API_URL).get('/api/voice/calls').set(auth(B.token));
    expect(bList.status).toBe(200);
    const leaked = rowsOf(bList.body, 'calls').filter((r) => String(r.transcript).includes('A voice transcript'));
    expect(leaked, `B saw A's voice call ${JSON.stringify(leaked)}`).toEqual([]);
    expect(rowsOf(bList.body, 'calls').some((r) => String(r.transcript).includes('B voice transcript'))).toBe(true);

    const aList = await request(API_URL).get('/api/voice/calls').set(auth(A.token));
    expect(aList.status).toBe(200);
    expect(rowsOf(aList.body, 'calls').some((r) => String(r.transcript).includes('A voice transcript'))).toBe(true);
  });

  it('7. POST /api/signals/hiring/scan does not let a non-admin trigger a scan', async () => {
    const A = await register();
    const B = await register();
    // The harness supplies the test-only admin secret (tests/admin-secret.ts),
    // so the positive control below works with a clean environment too.
    const adminSecret = ADMIN_SECRET;

    // A is the admin positive control; B is the non-admin who must be refused
    // before any board fetch or signal write happens.
    const db = openDb();
    try {
      db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(A.id);
    } finally {
      db.close();
    }

    const bAttack = await request(API_URL)
      .post('/api/signals/hiring/scan')
      .set(auth(B.token))
      .send({ kind: 'greenhouse', handle: `r12b-${unique()}` });
    expect(
      bAttack.status,
      `non-admin triggered a hiring scan -> ${bAttack.status} ${JSON.stringify(bAttack.body)}`,
    ).toBe(403);

    const count = openDb();
    let bSignals = 0;
    try {
      bSignals = (count.prepare('SELECT COUNT(*) AS n FROM intent_signals WHERE user_id = ?').get(B.id) as { n: number }).n;
    } finally {
      count.close();
    }
    expect(bSignals, 'a non-admin scan wrote a signal row').toBe(0);

    // Positive control: an admin reaches the handler and gets the input
    // validation (no fetch, no write), so the route is not refusing everyone.
    const aAdmin = await request(API_URL)
      .post('/api/signals/hiring/scan')
      .set({ ...auth(A.token), 'x-admin-secret': adminSecret })
      .send({});
    expect(aAdmin.status, `admin scan validation -> ${aAdmin.status} ${JSON.stringify(aAdmin.body)}`).toBe(400);
  });

  it('8. POST /api/privacy/requests cannot be opened on another tenant\'s lead', async () => {
    const A = await register();
    const B = await register();
    const marker = unique();
    const aLead = await createLead(A.token, marker);

    const attack = await request(API_URL)
      .post('/api/privacy/requests')
      .set(auth(B.token))
      .send({ lead_id: aLead, type: 'access' });
    expect(
      attack.status,
      `B opened a privacy request on A's lead -> ${attack.status} ${JSON.stringify(attack.body)}`,
    ).toBe(404);

    const db = openDb();
    try {
      const rows = db.prepare('SELECT * FROM privacy_requests WHERE lead_id = ? AND user_id = ?').all(aLead, B.id);
      expect(rows, `B's privacy request on A's lead was stored: ${JSON.stringify(rows)}`).toEqual([]);
    } finally {
      db.close();
    }

    const own = await request(API_URL)
      .post('/api/privacy/requests')
      .set(auth(A.token))
      .send({ lead_id: aLead, type: 'access' });
    expect(own.status).toBe(200);
    expect(own.body.id).toBeTruthy();
  });

  it('9. POST /api/privacy/requests/:id/fulfil refuses another tenant\'s request and leaves it open', async () => {
    const A = await register();
    const B = await register();
    const marker = unique();
    const aLead = await createLead(A.token, marker);
    const created = await request(API_URL)
      .post('/api/privacy/requests')
      .set(auth(A.token))
      .send({ lead_id: aLead, type: 'access' });
    expect(created.status).toBe(200);
    const requestId = created.body.id;

    const attack = await request(API_URL)
      .post(`/api/privacy/requests/${requestId}/fulfil`)
      .set(auth(B.token))
      .send({});
    expect(
      attack.status,
      `B fulfilled A's privacy request -> ${attack.status} ${JSON.stringify(attack.body)}`,
    ).toBe(404);

    const db = openDb();
    let row: any;
    try {
      row = db.prepare('SELECT status, fulfilled_at FROM privacy_requests WHERE id = ?').get(requestId);
    } finally {
      db.close();
    }
    expect(row?.status, `A's request was fulfilled by B: ${JSON.stringify(row)}`).toBe('received');
    expect(row?.fulfilled_at ?? null).toBeNull();

    // Positive control: the owner can still fulfil their own request.
    const own = await request(API_URL)
      .post(`/api/privacy/requests/${requestId}/fulfil`)
      .set(auth(A.token))
      .send({});
    expect(own.status).toBe(200);
    expect(own.body.ok).toBe(true);
    const after = openDb();
    try {
      const fulfilled = after.prepare('SELECT status, fulfilled_at FROM privacy_requests WHERE id = ?').get(requestId) as any;
      expect(fulfilled.status).toBe('fulfilled');
      expect(fulfilled.fulfilled_at).toBeTruthy();
    } finally {
      after.close();
    }
  });

  it('10. the privacy schema adds fulfilled_at to a legacy table (the 500 lane E saw)', async () => {
    // Lane E's pristine DB had the pre-G8 privacy_requests shape without
    // fulfilled_at, so fulfil 500'd before any tenant logic ran. The service
    // must migrate that column idempotently, not assume a fresh schema.
    const { ensurePrivacyRequestsSchema, fulfilRequest } = await import('../src/services/privacyRequests.js');
    const db = new Database(':memory:');
    try {
      db.exec(`
        CREATE TABLE privacy_requests (
          id TEXT PRIMARY KEY,
          lead_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          type TEXT NOT NULL,
          status TEXT NOT NULL,
          requested_at TEXT NOT NULL,
          resolved_at TEXT,
          resolution TEXT,
          created_at TEXT
        )`);
      db.prepare(
        `INSERT INTO privacy_requests (id, lead_id, user_id, type, status, requested_at)
         VALUES ('legacy-1', 'lead-1', 'user-1', 'access', 'received', '2026-01-01T00:00:00.000Z')`,
      ).run();
      ensurePrivacyRequestsSchema(db);
      const cols = db.prepare('PRAGMA table_info(privacy_requests)').all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === 'fulfilled_at'), 'fulfilled_at was not added to the legacy table').toBe(true);

      const result = fulfilRequest(db, 'legacy-1', 'user-1');
      expect(result.ok).toBe(true);
      const row = db.prepare('SELECT status, fulfilled_at FROM privacy_requests WHERE id = ?').get('legacy-1') as any;
      expect(row.status).toBe('fulfilled');
      expect(row.fulfilled_at).toBeTruthy();
    } finally {
      db.close();
    }
  });
});