/**
 * L4.5 proofs (a), (b), (c) for POST /api/calendar/book.
 *
 * (a) A booking naming a lead the caller does not own inserts nothing and is
 *     indistinguishable from a lead id that does not exist (same status, same
 *     body, no booking, no queue row, no mail).
 * (b) A request-supplied address that differs from the stored owner record
 *     never receives mail: the queue holds no row for it and the SMTP transport
 *     is never called with it.
 * (c) Positive control: a legitimate booking still inserts and still delivers
 *     exactly one confirmation to the stored lead address.
 *
 * In-process supertest against a temp copy of the fixture DB, with an SMTP sink
 * as the only transport. No live DB, no public port, no real email.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { join } from 'path';
import {
  createSmtpSink,
  createTempDir,
  copyFixtureDb,
  cleanupTempDirs,
  getFreePort,
  startInProcessServer,
  waitForHealth,
  type SmtpSink,
} from './test-utils.js';

// Test double for the product's send guard: the guard is an external delivery
// policy (office hours, DNS, pacing), not part of the booking route under test.
// The suite runs on a Saturday, outside the guard's office hours, and the sink
// is the only transport, so DNS is not exercised here. Everything else in the
// guard (warmup, cap, pacing) still runs, against a Wednesday midday clock.
vi.mock('../src/services/sendGuard.js', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    evaluateSendGate: async (db: any, input: any) =>
      actual.evaluateSendGate(db, { ...input, now: new Date('2026-12-09T12:00:00+03:00'), skipDns: true }),
  };
});

const FIXTURE_DB = join(__dirname, '..', 'data', 'test-gate1.db');
const STORED_LEAD_EMAIL = `stored-${Date.now()}@example.test`;

let port = 0;
let baseUrl = '';
let tmpDir = '';
let dbPath = '';
let sink: SmtpSink;
let server: { app: any; stopServer: () => void } | null = null;

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

const BOOK_START = '2026-12-08T10:00:00';
const BOOK_END = '2026-12-08T10:30:00';

async function register(): Promise<{ token: string; id: number }> {
  const email = `l45_${unique()}@example.test`;
  const password = `L45-${unique()}-Ab9!`;
  const res = await request(baseUrl).post('/api/auth/register').send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  const me = await request(baseUrl).get('/api/auth/me').set(auth(res.body.token));
  const user = me.body?.user ?? me.body;
  return { token: res.body.token as string, id: Number(user.id) };
}

async function makeLead(user: { token: string; id: number }, email: string): Promise<string> {
  const leadId = `L45-${unique()}`;
  const created = await request(baseUrl)
    .post('/api/leads/sync')
    .set(auth(user.token))
    .send({
      leads: [{ lead_id: leadId, name: 'L45 Owner', email, status: 'NEW', company: 'L45 Co' }],
    });
  expect(created.status, `create lead -> ${created.status} ${JSON.stringify(created.body)}`).toBe(200);
  // Synthetic temp-fixture basis so the confirmation is sendable through the
  // product's own PDPL gate (the fixture has these rows for its QA leads).
  const db = new Database(dbPath);
  try {
    db.prepare(
      `INSERT INTO outreach_basis
        (contact_id, basis, consent_key, evidence_ref, sender_identity, arabic_notice, purpose,
         permitted_channels, jurisdiction, created_at)
       VALUES (?, 'given', 'pdpl.consent', 'L4.5 proof fixture', 'LeadJin QA suite',
         'موافقة مسجلة لاختبار المنتج', 'service', '["email"]', 'SA', ?)`,
    ).run(leadId, new Date().toISOString());
  } finally {
    db.close();
  }
  return leadId;
}

function db() {
  return new Database(dbPath);
}

function queueRows(leadId: string, userId: number): any[] {
  const database = db();
  try {
    return database
      .prepare('SELECT id, to_email, subject, status FROM email_queue WHERE lead_id = ? AND user_id = ? ORDER BY id')
      .all(leadId, userId) as any[];
  } finally {
    database.close();
  }
}

function bookingRows(leadId: string, userId: number): any[] {
  const database = db();
  try {
    return database
      .prepare('SELECT id, lead_id, user_id, start_time, end_time, summary FROM bookings WHERE lead_id = ? AND user_id = ?')
      .all(leadId, userId) as any[];
  } finally {
    database.close();
  }
}

function pendingDraftId(queueId: number): number | null {
  const database = db();
  try {
    const row = database
      .prepare("SELECT id FROM draft_approvals WHERE email_queue_id = ? AND status = 'PENDING' ORDER BY id LIMIT 1")
      .get(queueId) as { id: number } | undefined;
    return row ? Number(row.id) : null;
  } finally {
    database.close();
  }
}

function sinkRecipients(message: { raw: string }): string[] {
  const toLine = /^To:\s*(.+)$/im.exec(message.raw);
  return toLine ? toLine[1].split(',').map((part) => part.trim().toLowerCase()) : [];
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Let the product worker draft the confirmation, approve it through the API,
 * and let it deliver over the SMTP sink. Returns the queue row. */
async function deliverConfirmation(
  user: { token: string; id: number },
  leadId: string,
  expectedTo: string,
): Promise<any> {
  const row = await waitUntil(
    () => queueRows(leadId, user.id)[0],
    `a queue row for lead ${leadId}`,
  ).then(() => queueRows(leadId, user.id)[0]);

  await waitUntil(
    () => pendingDraftId(Number(row.id)) !== null,
    `a pending approval for queue row ${row.id}`,
  );
  const draftId = pendingDraftId(Number(row.id))!;
  const approved = await request(baseUrl).post(`/api/drafts/${draftId}/approve`).set(auth(user.token)).send({});
  expect(approved.status, `approve draft ${draftId} -> ${approved.status} ${JSON.stringify(approved.body)}`).toBe(200);

  await waitUntil(
    () => sink.messages.some((message) => sinkRecipients(message).includes(expectedTo.toLowerCase())),
    `one delivered message to ${expectedTo}`,
  );
  return row;
}

beforeAll(async () => {
  tmpDir = createTempDir('leadjin-l45-');
  dbPath = join(tmpDir, 'test.db');
  await copyFixtureDb(dbPath);
  sink = await createSmtpSink();
  port = await getFreePort();
  server = await startInProcessServer(port, dbPath, {
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(sink.port),
    SMTP_USER: 'l45-sink',
    SMTP_PASS: 'l45-sink-pass',
    EMAIL_WORKER_INTERVAL_MS: '200',
  });
  baseUrl = `http://127.0.0.1:${port}`;
  await waitForHealth(port);
}, 120_000);

afterAll(() => {
  server?.stopServer();
  cleanupTempDirs([tmpDir]);
});

describe('L4.5 /api/calendar/book ownership and recipient', () => {
  it('(a) foreign lead id: no insert, no queue row, no mail; identical to an unknown id', async () => {
    const owner = await register();
    const other = await register();
    const leadId = await makeLead(owner, `owner-${unique()}@example.test`);

    const foreign = await request(baseUrl)
      .post('/api/calendar/book')
      .set(auth(other.token))
      .send({
        lead_id: leadId,
        start_time: BOOK_START,
        end_time: BOOK_END,
        summary: 'cross-tenant booking attempt',
        email: `attacker-${unique()}@example.test`,
      });

    const unknown = await request(baseUrl)
      .post('/api/calendar/book')
      .set(auth(other.token))
      .send({
        lead_id: `L45-missing-${unique()}`,
        start_time: BOOK_START,
        end_time: BOOK_END,
        summary: 'unknown lead attempt',
        email: `attacker-${unique()}@example.test`,
      });

    expect(foreign.status, `foreign lead -> ${foreign.status} ${JSON.stringify(foreign.body)}`).toBe(404);
    expect(unknown.status, `unknown lead -> ${unknown.status} ${JSON.stringify(unknown.body)}`).toBe(404);
    // Indistinguishable: same status and same body.
    expect(foreign.body).toEqual(unknown.body);

    // A missing lead_id is malformed, not a lead: it must not insert a
    // NULL-lead booking or queue the body address either.
    const noLeadId = await request(baseUrl)
      .post('/api/calendar/book')
      .set(auth(other.token))
      .send({
        start_time: BOOK_START,
        end_time: BOOK_END,
        summary: 'missing lead id attempt',
        email: `attacker-${unique()}@example.test`,
      });
    expect(noLeadId.status, `missing lead_id -> ${noLeadId.status} ${JSON.stringify(noLeadId.body)}`).toBe(400);

    expect(bookingRows(leadId, owner.id), 'no booking may be written on the owner\'s lead').toHaveLength(0);
    expect(queueRows(leadId, owner.id), 'no queue row may be written on the owner\'s lead').toHaveLength(0);
    expect(queueRows(leadId, other.id), 'no queue row may be written for the caller').toHaveLength(0);
    expect(sink.messages, 'no mail may be sent for a refused booking').toHaveLength(0);
  });

  it('(b) request-supplied address that differs from the stored lead never receives mail', async () => {
    const owner = await register();
    const leadId = await makeLead(owner, STORED_LEAD_EMAIL);
    const attacker = `attacker-${unique()}@example.test`;

    const res = await request(baseUrl)
      .post('/api/calendar/book')
      .set(auth(owner.token))
      .send({
        lead_id: leadId,
        start_time: BOOK_START,
        end_time: BOOK_END,
        summary: 'booking with a caller-chosen recipient',
        email: attacker,
      });

    expect(res.status, `booking -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);

    // The booking itself is legitimate: it belongs to the owner and the lead.
    expect(bookingRows(leadId, owner.id), 'the legitimate booking must still be inserted').toHaveLength(1);

    const rows = queueRows(leadId, owner.id);
    expect(rows, 'exactly one confirmation may be queued').toHaveLength(1);
    expect(rows[0].to_email, 'the queue must target the stored lead address').toBe(STORED_LEAD_EMAIL);
    expect(rows.some((row) => row.to_email === attacker), 'the caller-supplied address must never be queued').toBe(false);

    // Drive the worker through draft + approval so the confirmation actually
    // leaves the process; the sink is the only transport.
    await deliverConfirmation(owner, leadId, STORED_LEAD_EMAIL);

    const toAttacker = sink.messages.filter((message) =>
      sinkRecipients(message).some((recipient) => recipient === attacker.toLowerCase()),
    );
    expect(toAttacker, 'the transport must not be called with the request-supplied address').toHaveLength(0);
    const toStored = sink.messages.filter((message) =>
      sinkRecipients(message).some((recipient) => recipient === STORED_LEAD_EMAIL.toLowerCase()),
    );
    expect(toStored, 'exactly one confirmation to the stored address').toHaveLength(1);
  });

  it('(c) positive control: legitimate booking inserts and delivers one confirmation to the stored address', async () => {
    const owner = await register();
    const leadId = await makeLead(owner, STORED_LEAD_EMAIL);

    // No caller-supplied address at all: the recipient must come from the lead.
    const res = await request(baseUrl)
      .post('/api/calendar/book')
      .set(auth(owner.token))
      .send({
        lead_id: leadId,
        start_time: BOOK_START,
        end_time: BOOK_END,
        summary: 'positive control booking',
      });

    expect(res.status, `booking -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
    expect(bookingRows(leadId, owner.id), 'the booking must be inserted').toHaveLength(1);

    const rows = queueRows(leadId, owner.id);
    expect(rows, 'exactly one confirmation may be queued').toHaveLength(1);
    expect(rows[0].to_email).toBe(STORED_LEAD_EMAIL);

    await deliverConfirmation(owner, leadId, STORED_LEAD_EMAIL);
    expect(sink.messages, 'exactly one message over the transport').toHaveLength(1);
    expect(sinkRecipients(sink.messages[0])).toEqual([STORED_LEAD_EMAIL.toLowerCase()]);
  });
});