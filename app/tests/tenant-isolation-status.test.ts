/**
 * R-04 follow-up: /api/leads/status must not let a stranger write activity
 * onto another tenant's lead. The UPDATE is already owner-scoped; the
 * activity_log INSERT was not, so B could forge STATUS_CHANGE rows on A's lead
 * and still receive {"status":"ok"}.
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
  const email = `r04s_${unique()}@example.test`;
  const password = `pw-${unique()}-Ab9!`;
  const res = await request(API_URL).post('/api/auth/register').send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  const token = res.body?.token;
  const me = await request(API_URL).get('/api/auth/me').set(auth(token));
  const user = me.body?.user ?? me.body;
  return { token, id: Number(user.id) };
}

describe('R-04 follow-up: lead status writes are tenant-scoped', () => {
  it('a stranger cannot change A\'s lead status or write activity onto it', async () => {
    const a = await register();
    const b = await register();
    const leadId = `r04s-lead-${unique()}`;

    const created = await request(API_URL)
      .post('/api/leads/sync')
      .set(auth(a.token))
      .send({ leads: [{ lead_id: leadId, name: 'Owner A', email: `o_${unique()}@probe.test`, status: 'NEW', company: 'A Co' }] });
    expect(created.status, `create -> ${created.status}`).toBe(200);

    const attempt = await request(API_URL)
      .post('/api/leads/status')
      .set(auth(b.token))
      .send({ id: leadId, status: 'CLOSED' });

    // A foreign id is a 404, not a 200 with a silent no-op.
    expect(attempt.status, `B's attempt -> ${attempt.status} ${JSON.stringify(attempt.body)}`).toBe(404);

    const db = new Database(DB_PATH);
    try {
      const row = db.prepare('SELECT status, user_id FROM leads WHERE lead_id = ?').get(leadId) as any;
      expect(row?.status, 'A\'s status must be unchanged').toBe('NEW');
      expect(Number(row?.user_id), 'lead still belongs to A').toBe(a.id);

      const forged = db.prepare('SELECT COUNT(*) AS n FROM activity_log WHERE lead_id = ?').get(leadId) as any;
      expect(Number(forged.n), 'no activity row may be written by the stranger').toBe(0);
    } finally {
      db.close();
    }

    // And A can still move their own lead.
    const own = await request(API_URL)
      .post('/api/leads/status')
      .set(auth(a.token))
      .send({ id: leadId, status: 'CONTACTED' });
    expect(own.status, `A's own move -> ${own.status} ${JSON.stringify(own.body)}`).toBe(200);
  });
});
