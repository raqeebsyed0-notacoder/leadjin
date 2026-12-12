import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

/**
 * L2.7 webhook + enqueue gate, over HTTP.
 *
 * The app is imported in-process against a throwaway copy of the harness
 * fixture (never the live DB), on the test env's in-process database. The
 * only outbound path exercised is the suppression gate; no mail is sent.
 */

const FIXTURE_DB = resolve(__dirname, '../data/test-gate1.db');
const SECRET = 'l27-webhook_secret_do_not_use_in_prod';
const DIR = mkdtempSync(join(tmpdir(), 'leadjin-l27-'));
const DB_PATH = join(DIR, 'test.db');

let app: any;
let api: any;

async function copyFixture(dest: string): Promise<void> {
  const src = new Database(FIXTURE_DB, { readonly: true });
  const dst = new Database(dest);
  try {
    await src.backup(dest);
  } finally {
    dst.close();
    src.close();
  }
}

function query(sql: string, ...params: unknown[]): any {
  const db = new Database(DB_PATH);
  try {
    return db.prepare(sql).get(...params);
  } finally {
    db.close();
  }
}

function queueRows(email: string): Array<Record<string, any>> {
  const db = new Database(DB_PATH);
  try {
    return db
      .prepare('SELECT * FROM email_queue WHERE to_email = ? ORDER BY id ASC')
      .all(email) as Array<Record<string, any>>;
  } finally {
    db.close();
  }
}

async function registerUser(): Promise<{ token: string; email: string }> {
  const email = `l27_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.test`;
  const password = `L27-${Date.now()}-Ab9!`;
  const res = await request(app)
    .post('/api/auth/register')
    .send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  expect(res.body?.token).toBeTruthy();
  return { token: res.body.token as string, email };
}

async function makeLead(token: string, email: string): Promise<string> {
  const leadId = `l27-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const created = await request(app)
    .post('/api/leads/sync')
    .set('Authorization', `Bearer ${token}`)
    .send({ leads: [{ lead_id: leadId, name: 'L2.7 Lead', email, status: 'NEW', company: 'L2.7 Co' }] });
  expect(created.status, `create lead -> ${created.status} ${JSON.stringify(created.body)}`).toBe(200);
  // The queue route applies the PDPL gate; give the lead a synthetic basis so
  // the test exercises the opt-out/suppression behaviour, not a missing basis.
  const db = new Database(DB_PATH);
  try {
    db.prepare(
      `INSERT INTO outreach_basis
        (contact_id, basis, consent_key, evidence_ref, sender_identity, arabic_notice, purpose,
         permitted_channels, jurisdiction, created_at)
       VALUES (?, 'given', 'pdpl.consent', 'L2.7 proof fixture', 'LeadJin QA suite',
         'موافقة مسجلة لاختبار المنتج', 'service', '["email"]', 'SA', ?)`,
    ).run(leadId, new Date().toISOString());
  } finally {
    db.close();
  }
  return leadId;
}

async function queueMail(token: string, toEmail: string, leadId?: string): Promise<any> {
  return request(app)
    .post('/api/email/queue')
    .set('Authorization', `Bearer ${token}`)
    .send({ to_email: toEmail, subject: 'L2.7 outreach', body: '<p>Hello</p>', ...(leadId ? { lead_id: leadId } : {}) });
}

async function sendEvent(type: string, email: string, extra: Record<string, unknown> = {}): Promise<any> {
  return request(app)
    .post('/api/webhooks/email-events')
    .set('x-email-webhook-secret', SECRET)
    .send({ type, email, ...extra });
}

describe('L2.7 email event webhook and the send gate', () => {
  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.LEADJIN_OPT_OUT_KEY = 'ci-test-opt-out-key-not-real-0123456789';
    process.env.DOTENV_CONFIG_PATH = '/nonexistent-l27.env';
    process.env.DATABASE_PATH = DB_PATH;
    process.env.EMAIL_WEBHOOK_SECRET = SECRET;
    copyFixture(DB_PATH);
    // Import after the env is set: server.ts opens its database at import time.
    ({ app } = await import('../server.ts'));
    api = request(app);
  });

  afterAll(() => {
    rmSync(DIR, { recursive: true, force: true });
  });

  it('rejects a webhook without the shared secret', async () => {
    const user = await registerUser();
    const res = await request(app)
      .post('/api/webhooks/email-events')
      .send({ type: 'hard_bounce', email: user.email });
    expect(res.status).toBe(401);
    expect(query('SELECT 1 FROM suppression_list WHERE email = ?', user.email)).toBeUndefined();
  });

  it('(b) a hard bounce event suppresses, and a later enqueue is refused with 409', async () => {
    const user = await registerUser();
    const email = `l27-hard-${Date.now()}@example.test`;
    const leadId = await makeLead(user.token, email);

    const queued = await queueMail(user.token, email, leadId);
    console.log('DEBUG key=', JSON.stringify(process.env.LEADJIN_OPT_OUT_KEY), 'len=', process.env.LEADJIN_OPT_OUT_KEY?.length);
    expect(queued.status).toBe(200);
    expect(queueRows(email)).toHaveLength(1);

    const event = await sendEvent('hard_bounce', email);
    expect(event.status).toBe(200);
    expect(event.body).toMatchObject({ ok: true, suppressed: true, reason: 'hard_bounce' });

    const suppression = query('SELECT reason, source FROM suppression_list WHERE email = ?', email);
    expect(suppression).toEqual({ reason: 'hard_bounce', source: 'provider_bounce' });
    expect(queueRows(email)[0].status).toBe('CANCELLED');

    const refused = await queueMail(user.token, email);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: 'address_blocked', reason: 'suppressed' });
    expect(queueRows(email)).toHaveLength(1);
  });

  it('(c) a complaint event suppresses with reason complaint and a later enqueue is refused', async () => {
    const user = await registerUser();
    const email = `l27-complaint-${Date.now()}@example.test`;

    const leadId = await makeLead(user.token, email);
    expect((await queueMail(user.token, email, leadId)).status).toBe(200);
    const event = await sendEvent('complaint', email);
    expect(event.status).toBe(200);
    expect(event.body).toMatchObject({ ok: true, suppressed: true, reason: 'complaint' });
    expect(query('SELECT reason FROM suppression_list WHERE email = ?', email).reason).toBe('complaint');
    expect(queueRows(email)[0].status).toBe('CANCELLED');

    const refused = await queueMail(user.token, email, leadId);
    expect(refused.status).toBe(409);
    expect(queueRows(email)).toHaveLength(1);
  });

  it(`(d) soft bounces retry to the bound of ${3} and then cancel the queued row and suppress`, async () => {
    const user = await registerUser();
    const email = `l27-soft-${Date.now()}@example.test`;
    const leadId = await makeLead(user.token, email);
    expect((await queueMail(user.token, email, leadId)).status).toBe(200);
    expect(queueRows(email)[0].status).toBe('PENDING');

    for (let i = 1; i < 3; i += 1) {
      const event = await sendEvent('soft_bounce', email);
      expect(event.status).toBe(200);
      expect(event.body).toMatchObject({ ok: true, suppressed: false, count: i });
      expect(queueRows(email)[0].status, `after soft bounce ${i}`).toBe('PENDING');
      expect(query('SELECT count FROM bounce_counts WHERE email = ?', email).count).toBe(i);
    }

    const third = await sendEvent('soft_bounce', email);
    expect(third.status).toBe(200);
    expect(third.body).toMatchObject({ ok: true, suppressed: true, reason: 'soft_bounce_exhausted', count: 3 });
    expect(queueRows(email)[0].status).toBe('CANCELLED');
    expect(query('SELECT reason FROM suppression_list WHERE email = ?', email).reason).toBe('soft_bounce_exhausted');
    expect(query('SELECT count FROM bounce_counts WHERE email = ?', email).count).toBe(3);

    const refused = await queueMail(user.token, email, leadId);
    expect(refused.status).toBe(409);
    expect(queueRows(email)).toHaveLength(1);
  });

  it('an unknown event type is refused with 400 and suppresses nothing', async () => {
    const user = await registerUser();
    const res = await sendEvent('mystery', user.email);
    expect(res.status).toBe(400);
    expect(query('SELECT 1 FROM suppression_list WHERE email = ?', user.email)).toBeUndefined();
  });
});