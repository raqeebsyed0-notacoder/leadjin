import { describe, it, expect } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { resolve } from 'path';

/**
 * R-12a — cross-tenant isolation for the seven proven leak routes.
 *
 * Every case creates real users A and B through /api/auth/register, seeds one
 * A-owned object per route, and asserts that B gets 403/404 and cannot observe
 * or mutate A's data. A's own access is asserted in the same test so a route
 * that refuses everyone (or an empty table) cannot pass by accident.
 *
 * Fixtures that the product has no public write path for (draft_approvals rows
 * and intent_signals rows) are inserted through SQLite with the same columns
 * the app writes; the assertion is about the HTTP authorisation, not the insert.
 */

const API_URL = process.env.LEADJIN_TEST_API_URL || process.env.API_URL || 'http://localhost:3133';
// The harness (tests/global-setup.ts) starts the throwaway server with
// DATABASE_PATH=<app>/data/test-gate1.db. The fixture must open THAT database,
// never a path private to whoever wrote the test - a hardcoded scratch path made
// the suite pass only in its author's run.
const DB_PATH =
  process.env.LEADJIN_TEST_DB_PATH || process.env.TEST_DB_PATH ||
  process.env.DATABASE_PATH ||
  resolve(__dirname, '../data/test-gate1.db');

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

type Session = { token: string; id: number; email: string };

async function register(): Promise<Session> {
  const email = `r12a_${unique()}@example.test`;
  // Generated per run: nothing here is a reusable credential.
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

/** Mail account through the real write path (it has one). */
async function createMailAccount(token: string, marker: string): Promise<void> {
  // The mail_accounts table is not created by any migration in this tree, so a
  // fresh database 500s on this route before the tenant logic runs. The fixture
  // creates the app's own columns; that is a test prerequisite, not a fix.
  const db = openDb();
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mail_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        address TEXT NOT NULL,
        smtp_host TEXT NOT NULL,
        smtp_pass_enc TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`);
  } finally {
    db.close();
  }

  const res = await request(API_URL)
    .post('/api/mail/accounts')
    .set(auth(token))
    .send({
      address: `a-mail-${marker}@example.test`,
      smtp_host: 'smtp.a.example.test',
      smtp_pass: `smtp-${unique()}`,
    });
  expect(res.status, `mail account create -> ${res.status}`).toBe(200);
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

/** Lead through the real write path (it has one). */
async function createLead(token: string, marker: string): Promise<string> {
  const leadId = `r12a-lead-${marker}`;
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

function seedDraft(userId: number, marker: string): number {
  const db = openDb();
  try {
    const id = 9000000 + Math.floor(Math.random() * 900000);
    db.prepare(
      `INSERT INTO draft_approvals (id, email_queue_id, lead_id, user_id, subject, body, status)
       VALUES (?, ?, ?, ?, ?, ?, 'PENDING')`,
    ).run(id, 8000000 + id, `r12a-lead-${marker}`, userId, `A subject ${marker}`, `A PRIVATE BODY ${marker}`);
    return id;
  } finally {
    db.close();
  }
}

function seedSignal(userId: number, marker: string): void {
  const db = openDb();
  try {
    db.prepare(
      `INSERT INTO intent_signals
         (lead_id, company, signal_type, title, description, source, url, confidence, detected_at, dismissed, user_id)
       VALUES (?, ?, 'hiring', 'A hiring signal', ?, 'test', '', 95, CURRENT_TIMESTAMP, 0, ?)`,
    ).run(`r12a-signal-${marker}`, `Acme Signal ${marker}`, `A hiring signal body ${marker}`, userId);
  } finally {
    db.close();
  }
}

function activityRows(leadId: string, userId: number, description: string): Array<Record<string, unknown>> {
  const db = openDb();
  try {
    return db
      .prepare('SELECT * FROM activity_log WHERE lead_id = ? AND user_id = ? AND description = ?')
      .all(leadId, userId, description) as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

function telegramRow(): Record<string, unknown> | undefined {
  const db = openDb();
  try {
    return db.prepare('SELECT * FROM jin_telegram_config WHERE id = 1').get() as Record<string, unknown> | undefined;
  } finally {
    db.close();
  }
}

function rowsOf(body: unknown, key: string): Array<Record<string, any>> {
  const bag = body as any;
  const list = Array.isArray(bag) ? bag : bag?.[key];
  return Array.isArray(list) ? list : [];
}

describe('R-12a tenant isolation: the seven proven leak routes', () => {
  it('1. GET /api/mail/accounts returns only the caller accounts, with and without user_id', async () => {
    const A = await register();
    const B = await register();
    const marker = unique();
    await createMailAccount(A.token, marker);

    // Positive control: the owner sees its own account.
    const aOwn = await request(API_URL).get('/api/mail/accounts').set(auth(A.token));
    expect(aOwn.status).toBe(200);
    expect(rowsOf(aOwn.body, 'accounts').some((r) => String(r.address).includes(marker))).toBe(true);

    // B, no query string: this used to be a full-table dump.
    const bNoQuery = await request(API_URL).get('/api/mail/accounts').set(auth(B.token));
    expect(bNoQuery.status).toBe(200);
    const leakedNoQuery = rowsOf(bNoQuery.body, 'accounts').filter((r) => String(r.address).includes(marker));
    expect(leakedNoQuery, `B saw A's mail account ${JSON.stringify(leakedNoQuery)}`).toEqual([]);

    // B, with A's user id in the query string: tenant must come from the session only.
    const bWithQuery = await request(API_URL).get(`/api/mail/accounts?user_id=${A.id}`).set(auth(B.token));
    expect(bWithQuery.status).toBe(200);
    const leakedWithQuery = rowsOf(bWithQuery.body, 'accounts').filter((r) => String(r.address).includes(marker));
    expect(leakedWithQuery, `B read A's mail account via user_id ${JSON.stringify(leakedWithQuery)}`).toEqual([]);
  });

  it('2. POST /api/drafts/:id/approve refuses another tenant\'s draft and leaves it pending', async () => {
    const A = await register();
    const B = await register();
    // Ensure the app created the table with its own DDL before the fixture insert.
    expect((await request(API_URL).get('/api/drafts/pending').set(auth(A.token))).status).toBe(200);

    const id = seedDraft(A.id, unique());

    const attack = await request(API_URL)
      .post(`/api/drafts/${id}/approve`)
      .set(auth(B.token))
      .send({});
    expect(
      attack.status === 403 || attack.status === 404,
      `B approved A's draft -> ${attack.status} ${JSON.stringify(attack.body)}`,
    ).toBe(true);
    expect(JSON.stringify(attack.body)).not.toContain('A PRIVATE BODY');

    // No write happened: the draft is still pending for A.
    const aList = await request(API_URL).get('/api/drafts/pending').set(auth(A.token));
    const stillPending = rowsOf(aList.body, 'drafts').some((d) => Number(d.id) === id);
    expect(stillPending, 'A\'s draft must still be pending after B\'s approve attempt').toBe(true);

    // Positive control: the owner can still approve their own draft.
    const own = await request(API_URL).post(`/api/drafts/${id}/approve`).set(auth(A.token)).send({});
    expect(own.status).toBe(200);
    expect(own.body.draft.status).toBe('APPROVED');
  });

  it('3. POST /api/drafts/:id/reject refuses another tenant\'s draft and leaves it pending', async () => {
    const A = await register();
    const B = await register();
    expect((await request(API_URL).get('/api/drafts/pending').set(auth(A.token))).status).toBe(200);

    const id = seedDraft(A.id, unique());

    const attack = await request(API_URL)
      .post(`/api/drafts/${id}/reject`)
      .set(auth(B.token))
      .send({ reason: 'B rejected this' });
    expect(
      attack.status === 403 || attack.status === 404,
      `B rejected A's draft -> ${attack.status} ${JSON.stringify(attack.body)}`,
    ).toBe(true);
    expect(JSON.stringify(attack.body)).not.toContain('A PRIVATE BODY');

    const aList = await request(API_URL).get('/api/drafts/pending').set(auth(A.token));
    const stillPending = rowsOf(aList.body, 'drafts').some((d) => Number(d.id) === id);
    expect(stillPending, 'A\'s draft must still be pending after B\'s reject attempt').toBe(true);

    const own = await request(API_URL)
      .post(`/api/drafts/${id}/reject`)
      .set(auth(A.token))
      .send({ reason: 'A rejected it' });
    expect(own.status).toBe(200);
    expect(own.body.draft.status).toBe('REJECTED');
  });

  it('4. GET /api/signals/hiring returns only the caller\'s hiring signals', async () => {
    const A = await register();
    const B = await register();
    const marker = unique();
    seedSignal(A.id, marker);

    const aOwn = await request(API_URL).get('/api/signals/hiring').set(auth(A.token));
    expect(aOwn.status).toBe(200);
    expect(rowsOf(aOwn.body, 'signals').some((r) => String(r.company).includes(marker))).toBe(true);

    const b = await request(API_URL).get('/api/signals/hiring').set(auth(B.token));
    expect(b.status).toBe(200);
    const leaked = rowsOf(b.body, 'signals').filter((r) => String(r.company).includes(marker));
    expect(leaked, `B saw A's hiring signal ${JSON.stringify(leaked)}`).toEqual([]);
  });

  it('5. GET /api/social/posts returns only the caller\'s posts', async () => {
    const A = await register();
    const B = await register();
    const marker = unique();
    await createPost(A.token, marker);

    const aOwn = await request(API_URL).get('/api/social/posts').set(auth(A.token));
    expect(aOwn.status).toBe(200);
    expect(rowsOf(aOwn.body, 'posts').some((r) => String(r.body).includes(marker))).toBe(true);

    const b = await request(API_URL).get('/api/social/posts').set(auth(B.token));
    expect(b.status).toBe(200);
    const leaked = rowsOf(b.body, 'posts').filter((r) => String(r.body).includes(marker));
    expect(leaked, `B saw A's social post ${JSON.stringify(leaked)}`).toEqual([]);
  });

  it("6. POST /api/leads/:lead_id/interactions refuses to write on another tenant's lead", async () => {
    const A = await register();
    const B = await register();
    const marker = unique();
    const leadId = await createLead(A.token, marker);
    const summary = `B wrote on A lead ${marker}`;

    const attack = await request(API_URL)
      .post(`/api/leads/${leadId}/interactions`)
      .set(auth(B.token))
      .send({ type: 'note', summary });
    expect(
      attack.status === 403 || attack.status === 404,
      `B wrote on A's lead -> ${attack.status} ${JSON.stringify(attack.body)}`,
    ).toBe(true);

    const writtenByB = activityRows(leadId, B.id, summary);
    expect(writtenByB, `activity_log shows B's write on A's lead: ${JSON.stringify(writtenByB)}`).toEqual([]);

    // Positive control: A's own interaction lands on A's lead and is readable by A.
    const own = await request(API_URL)
      .post(`/api/leads/${leadId}/interactions`)
      .set(auth(A.token))
      .send({ type: 'note', summary: `A own interaction ${marker}` });
    expect(own.status).toBe(200);
    const aList = await request(API_URL).get(`/api/leads/${leadId}/interactions`).set(auth(A.token));
    expect(aList.status).toBe(200);
    expect(
      rowsOf(aList.body, 'interactions').some((r) => String(r.summary).includes(marker)),
      'A must see its own interaction',
    ).toBe(true);
  });

  it('7. POST /api/jin/telegram does not let a non-admin overwrite global bot state', async () => {
    const A = await register();
    const B = await register();
    // Ensure the app created the table with its own DDL, then plant global state.
    expect((await request(API_URL).get('/api/jin/telegram').set(auth(A.token))).status).toBe(200);
    const db = openDb();
    try {
      db.prepare(
        `INSERT INTO jin_telegram_config (id, allowed_users, home_channel)
         VALUES (1, '111', '@a-home')
         ON CONFLICT(id) DO UPDATE SET allowed_users = excluded.allowed_users, home_channel = excluded.home_channel`,
      ).run();
    } finally {
      db.close();
    }
    const before = telegramRow();
    expect(String(before?.allowed_users)).toBe('111');

    const attack = await request(API_URL)
      .post('/api/jin/telegram')
      .set(auth(B.token))
      .send({ allowed_users: ['222'], home_channel: '@b-home' });
    expect(
      attack.status === 401 || attack.status === 403,
      `B overwrote global Telegram config -> ${attack.status} ${JSON.stringify(attack.body)}`,
    ).toBe(true);

    const after = telegramRow();
    expect(String(after?.allowed_users), `global allowed_users changed to ${after?.allowed_users}`).toBe('111');
    expect(String(after?.home_channel), `global home_channel changed to ${after?.home_channel}`).toBe('@a-home');

    // And the read model still reports the untouched global state.
    const read = await request(API_URL).get('/api/jin/telegram').set(auth(B.token));
    expect(read.status).toBe(200);
    expect(read.body.status?.allowed_users).toEqual(['111']);
    expect(read.body.status?.home_channel).toBe('@a-home');
  });
});