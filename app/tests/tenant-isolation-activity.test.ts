/**
 * R-04c: every activity_log write must be scoped to the lead's owner.
 *
 * The routes below take a lead id from the request. A caller who does not own
 * the lead must get a 404 before any side effect (booking, queue row, activity
 * row). The activity row itself is written by the background email worker from
 * the queue row's user_id, so the queue insert is the door that has to be shut:
 * a foreign queue row is a foreign activity row one worker tick later.
 *
 * DB: TEST_DB_PATH || DATABASE_PATH, else app/data/test-gate1.db — the same
 * database global-setup starts the server with.
 */
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { resolve } from 'path';

const API_URL = process.env.LEADJIN_TEST_API_URL || process.env.API_URL || 'http://localhost:3231';
const DB_PATH = process.env.LEADJIN_TEST_DB_PATH || process.env.TEST_DB_PATH || process.env.DATABASE_PATH || resolve(__dirname, '../data/test-gate1.db');

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function register(): Promise<{ token: string; id: number }> {
  const email = `r04c_${unique()}@example.test`;
  const password = `pw-${unique()}-Ab9!`;
  const res = await request(API_URL).post('/api/auth/register').send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  const token = res.body?.token;
  const me = await request(API_URL).get('/api/auth/me').set(auth(token));
  const user = me.body?.user ?? me.body;
  return { token, id: Number(user.id) };
}

async function makeLead(a: { token: string }, prefix: string): Promise<string> {
  const leadId = `${prefix}-${unique()}`;
  const created = await request(API_URL)
    .post('/api/leads/sync')
    .set(auth(a.token))
    .send({
      leads: [
        {
          lead_id: leadId,
          name: 'Owner A',
          email: `owner_${unique()}@probe.test`,
          status: 'NEW',
          company: 'A Co',
        },
      ],
    });
  expect(created.status, `create lead -> ${created.status} ${JSON.stringify(created.body)}`).toBe(200);
  return leadId;
}

function db() {
  return new Database(DB_PATH);
}

function leadRow(leadId: string): any {
  const database = db();
  try {
    return database.prepare('SELECT lead_id, name, status, user_id FROM leads WHERE lead_id = ?').get(leadId);
  } finally {
    database.close();
  }
}

function activityCount(leadId: string, userId?: number): number {
  const database = db();
  try {
    const row = userId === undefined
      ? database.prepare('SELECT COUNT(*) AS n FROM activity_log WHERE lead_id = ?').get(leadId)
      : database.prepare('SELECT COUNT(*) AS n FROM activity_log WHERE lead_id = ? AND user_id = ?').get(leadId, userId);
    return Number((row as any).n);
  } finally {
    database.close();
  }
}

function queueCount(leadId: string, userId: number): number {
  const database = db();
  try {
    const row = database
      .prepare('SELECT COUNT(*) AS n FROM email_queue WHERE lead_id = ? AND user_id = ?')
      .get(leadId, userId);
    return Number((row as any).n);
  } finally {
    database.close();
  }
}

function bookingCount(leadId: string, userId: number): number {
  const database = db();
  try {
    const row = database
      .prepare('SELECT COUNT(*) AS n FROM bookings WHERE lead_id = ? AND user_id = ?')
      .get(leadId, userId);
    return Number((row as any).n);
  } finally {
    database.close();
  }
}

// A time that clears the Riyadh prayer windows in any server timezone: the
// route parses the wall-clock string as server-local, so 10:00 local is safe.
const BOOK_START = '2026-12-08T10:00:00';
const BOOK_END = '2026-12-08T10:30:00';

describe('R-04c: activity_log writes are scoped to the lead owner', () => {
  it('B cannot book A\'s lead: 404 before any booking, queue or activity row', async () => {
    const a = await register();
    const b = await register();
    const leadId = await makeLead(a, 'r04c-book');

    const before = leadRow(leadId);
    expect(Number(before.user_id)).toBe(a.id);

    const attempt = await request(API_URL)
      .post('/api/calendar/book')
      .set(auth(b.token))
      .send({
        lead_id: leadId,
        start_time: BOOK_START,
        end_time: BOOK_END,
        summary: 'cross-tenant booking attempt',
        email: `b_${unique()}@probe.test`,
      });

    // A foreign lead id is a 404, not a 200 with a silently detached booking.
    expect(attempt.status, `B's booking -> ${attempt.status} ${JSON.stringify(attempt.body)}`).toBe(404);

    expect(bookingCount(leadId, b.id), 'no booking may be written for A\'s lead').toBe(0);
    expect(queueCount(leadId, b.id), 'no confirmation email may be queued for A\'s lead').toBe(0);
    expect(activityCount(leadId), 'no activity row may be written for A\'s lead').toBe(0);

    const after = leadRow(leadId);
    expect(Number(after.user_id), 'lead still belongs to A').toBe(a.id);
    expect(after.status, 'A\'s lead status unchanged').toBe(before.status);
    expect(after.name, 'A\'s lead name unchanged').toBe(before.name);
  });

  it('B cannot queue an email on A\'s lead: 404 before any queue or activity row', async () => {
    const a = await register();
    const b = await register();
    const leadId = await makeLead(a, 'r04c-queue');

    const attempt = await request(API_URL)
      .post('/api/email/queue')
      .set(auth(b.token))
      .send({
        lead_id: leadId,
        to_email: `b_${unique()}@probe.test`,
        subject: 'cross-tenant queue attempt',
        body: 'This must never be queued against A\'s lead.',
      });

    // The queue insert is what hands the worker a foreign lead + B's user_id,
    // which it turns into an EMAIL_SENT activity row. Refuse at the door.
    expect(attempt.status, `B's queue -> ${attempt.status} ${JSON.stringify(attempt.body)}`).toBe(404);

    expect(queueCount(leadId, b.id), 'no queue row may be written for A\'s lead').toBe(0);
    expect(activityCount(leadId), 'no activity row may be written for A\'s lead').toBe(0);

    expect(Number(leadRow(leadId).user_id), 'lead still belongs to A').toBe(a.id);
  });

  it('B cannot log an interaction on A\'s lead; A\'s own interaction still writes', async () => {
    const a = await register();
    const b = await register();
    const leadId = await makeLead(a, 'r04c-int');

    const before = activityCount(leadId);

    const attempt = await request(API_URL)
      .post(`/api/leads/${leadId}/interactions`)
      .set(auth(b.token))
      .send({ type: 'note', summary: 'B forged note on A\'s lead' });

    expect(attempt.status, `B's interaction -> ${attempt.status} ${JSON.stringify(attempt.body)}`).toBe(404);
    expect(activityCount(leadId), 'no activity row for the foreign lead').toBe(before);

    const own = await request(API_URL)
      .post(`/api/leads/${leadId}/interactions`)
      .set(auth(a.token))
      .send({ type: 'note', summary: 'A real note' });

    expect(own.status, `A's own interaction -> ${own.status} ${JSON.stringify(own.body)}`).toBe(200);
    expect(activityCount(leadId, a.id), 'A\'s interaction is logged as A').toBe(before + 1);
    expect(activityCount(leadId, b.id), 'B has no activity row').toBe(0);
  });

  it('B cannot update A\'s lead; A\'s own update still writes an activity row', async () => {
    const a = await register();
    const b = await register();
    const leadId = await makeLead(a, 'r04c-update');

    const before = activityCount(leadId);
    const beforeName = leadRow(leadId).name;

    const attempt = await request(API_URL)
      .put(`/api/leads/${leadId}`)
      .set(auth(b.token))
      .send({ name: 'Hijacked by B' });

    expect(attempt.status, `B's update -> ${attempt.status} ${JSON.stringify(attempt.body)}`).toBe(404);
    expect(leadRow(leadId).name, 'A\'s lead name unchanged').toBe(beforeName);
    expect(activityCount(leadId), 'no activity row for the foreign update').toBe(before);

    const own = await request(API_URL)
      .put(`/api/leads/${leadId}`)
      .set(auth(a.token))
      .send({ name: 'Owner A Updated' });

    expect(own.status, `A's own update -> ${own.status} ${JSON.stringify(own.body)}`).toBe(200);
    expect(leadRow(leadId).name, 'A\'s update applied').toBe('Owner A Updated');
    expect(activityCount(leadId, a.id), 'A\'s update is logged as A').toBe(before + 1);
    expect(activityCount(leadId, b.id), 'B has no activity row').toBe(0);
  });

  it('B cannot change A\'s lead status; A\'s own status change still writes an activity row', async () => {
    const a = await register();
    const b = await register();
    const leadId = await makeLead(a, 'r04c-status');

    const before = activityCount(leadId);

    const attempt = await request(API_URL)
      .post('/api/leads/status')
      .set(auth(b.token))
      .send({ id: leadId, status: 'CLOSED' });

    expect(attempt.status, `B's status -> ${attempt.status} ${JSON.stringify(attempt.body)}`).toBe(404);
    expect(leadRow(leadId).status, 'A\'s status unchanged').toBe('NEW');
    expect(activityCount(leadId), 'no activity row for the foreign status').toBe(before);

    const own = await request(API_URL)
      .post('/api/leads/status')
      .set(auth(a.token))
      .send({ id: leadId, status: 'CONTACTED' });

    expect(own.status, `A's own status -> ${own.status} ${JSON.stringify(own.body)}`).toBe(200);
    expect(leadRow(leadId).status, 'A\'s status applied').toBe('CONTACTED');
    expect(activityCount(leadId, a.id), 'A\'s status change is logged as A').toBe(before + 1);
    expect(activityCount(leadId, b.id), 'B has no activity row').toBe(0);
  });
});