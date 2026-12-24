import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { parseStoredTime } from '../src/services/webhookDedupe';
import { suppressionHash } from '../src/services/suppressionGate';
import { createHash } from 'node:crypto';

/**
 * L2.10 webhook replay protection — proofs (a), (b), (c), (e), (g) and (h).
 * Proof (d), the rate limiter, lives in webhook-limiter.test.ts.
 *
 * Assertion order matters for the red-before run: each proof asserts the
 * observable defect first (counter, suppression row, cancellation, 429, log
 * line) and only then the new dedupe contract fields, so a base run fails on
 * the behaviour, not on a missing table or field.
 */

const FIXTURE_DB = resolve(__dirname, '../data/test-gate1.db');
const SECRET = 'l210_webhook_secret_do_not_use_in_prod';
const WRONG_SECRET = 'l210_wrong_secret_never_a_secret';
const DIR = mkdtempSync(join(tmpdir(), 'leadjin-l210-'));
const DB_PATH = join(DIR, 'test.db');

let app: any;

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

function count(sql: string, ...params: unknown[]): number {
  try {
    const row = query(sql, ...params) as { c: number } | undefined;
    return row?.c ?? 0;
  } catch (e: any) {
    if (String(e?.message).includes('no such table')) return 0;
    throw e;
  }
}

// Zero retention: suppression is hash+date only (keyed + unkeyed derivations),
// never a plain suppression_list row with reason/source.
function suppressionCount(email: string): number {
  const unkeyed = createHash('sha256').update(`leadjin-suppression:${email.trim().toLowerCase()}`).digest('hex');
  return count('SELECT COUNT(*) c FROM suppression_hashes WHERE email_hash IN (?, ?)', suppressionHash(email), unkeyed);
}
function plainSuppressionCount(email: string): number {
  return count('SELECT COUNT(*) c FROM suppression_list WHERE email = ?', email);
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

function bounceCount(email: string): { count: number; bound: number } {
  return query('SELECT count, bound FROM bounce_counts WHERE email = ?', email) ?? { count: 0, bound: 3 };
}

/** Seed a claim that another delivery owns, as a crash-free concurrent first call would. */
function seedClaim(
  key: string,
  email: string,
  type: string,
  receivedAt = 'now',
): void {
  const db = new Database(DB_PATH);
  try {
    db.prepare(
      `INSERT INTO webhook_events (dedupe_key, event_id, event_type, email, status, received_at)
       VALUES (?, NULL, ?, ?, 'processing', datetime('now', ?))` ,
    ).run(key, type, email, receivedAt);
  } finally {
    db.close();
  }
}

/** Age a claim in UTC, the way the database records time. */
function dbUpdateReceivedAt(key: string, modifier: string): void {
  const db = new Database(DB_PATH);
  try {
    db.prepare("UPDATE webhook_events SET received_at = datetime('now', ?) WHERE dedupe_key = ?")
      .run(modifier, key);
  } finally {
    db.close();
  }
}

async function registerUser(): Promise<{ token: string; email: string }> {
  const email = `l210_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.test`;
  const password = `L210-${Date.now()}-Ab9!`;
  const res = await request(app).post('/api/auth/register').send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  expect(res.body?.token).toBeTruthy();
  // Signup is free/no-trial; queue is subscription-gated before PDPL. Seed an
  // active plan so this suite exercises webhook idempotency, not the paywall.
  const db = new Database(DB_PATH);
  try { db.prepare("UPDATE users SET subscription_plan='pro', plan='pro' WHERE email=?").run(email); } finally { db.close(); }
  return { token: res.body.token as string, email };
}

/**
 * The queue route applies the PDPL send gate (L2.4) and refuses a basis-less
 * recipient with 409 address_blocked (server.ts gate at the queue route).
 * The fixture grants the recipient the same consented basis the L2.7 suite
 * grants its leads (tests/outreach-webhook.test.ts makeLead), keyed on the
 * address the gate checks when no lead_id is sent, so the webhook path is
 * exercised on an address the gate allows. The gate itself is untouched:
 * this only supplies the consent the product requires.
 */
function seedBasis(email: string): void {
  const db = new Database(DB_PATH);
  try {
    db.prepare(
      `INSERT OR IGNORE INTO outreach_basis
        (contact_id, basis, consent_key, evidence_ref, sender_identity, arabic_notice, purpose,
         permitted_channels, jurisdiction, created_at)
       VALUES (?, 'given', 'pdpl.consent', 'L2.10 proof fixture', 'LeadJin QA suite',
         'موافقة مسجلة لاختبار المنتج', 'service', '["email"]', 'SA', ?)`,
    ).run(email, new Date().toISOString());
  } finally {
    db.close();
  }
}

async function queueMail(token: string, toEmail: string): Promise<any> {
  seedBasis(toEmail);
  return request(app)
    .post('/api/email/queue')
    .set('Authorization', `Bearer ${token}`)
    .send({ to_email: toEmail, subject: 'L2.10 outreach', body: '<p>Hello</p>' });
}

/** An event with a real identity: provider-style message id + timestamp. */
function softEvent(email: string, messageId: string, timestamp: string): Record<string, unknown> {
  return { type: 'soft_bounce', email, message_id: messageId, timestamp };
}

function sendEvent(
  payload: Record<string, unknown>,
  secret: string = SECRET,
): Promise<any> {
  return request(app)
    .post('/api/webhooks/email-events')
    .set('x-email-webhook-secret', secret)
    .send(payload);
}

describe('L2.10 webhook idempotency and replay protection', () => {
  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    // Same hermetic opt-out key the L2.7 suite sets (outreach-webhook.test.ts):
    // the send gate fails closed without it, whatever the runner exports.
    process.env.LEADJIN_OPT_OUT_KEY = 'ci-test-opt-out-key-not-real-0123456789';
    process.env.DOTENV_CONFIG_PATH = '/nonexistent-l210.env';
    process.env.DATABASE_PATH = DB_PATH;
    process.env.EMAIL_WEBHOOK_SECRET = SECRET;
    copyFixture(DB_PATH);
    // Import after the env is set: server.ts opens its database at import time.
    ({ app } = await import('../server.ts'));
  }, 90000);

  afterAll(() => {
    rmSync(DIR, { recursive: true, force: true });
  });

  it('(a) replaying one identical soft bounce twice processes it once: count 1, no second suppression, no cancellation', async () => {
    const user = await registerUser();
    const email = `l210-a-${Date.now()}@example.test`;
    expect((await queueMail(user.token, email)).status).toBe(200);
    expect(queueRows(email)).toHaveLength(1);

    const payload = softEvent(email, 'msg-a-1', '2026-12-12T10:00:00Z');
    const first = await sendEvent(payload);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ ok: true, suppressed: false, count: 1 });

    const replay = await sendEvent(payload);
    expect(replay.status).toBe(200);

    // The defect: the replay must not increment the counter again. Base: 2.
    expect(bounceCount(email).count).toBe(1);
    expect(suppressionCount(email)).toBe(0);
    expect(plainSuppressionCount(email)).toBe(0);
    // No second cancellation: still one PENDING row.
    expect(queueRows(email)).toHaveLength(1);
    expect(queueRows(email)[0].status).toBe('PENDING');

    // The new contract: the replay is answered as already processed, with the
    // stored outcome, and exactly one dedupe row exists.
    expect(replay.body).toMatchObject({
      ok: true,
      deduplicated: true,
      already_processed: true,
      message: 'Event already processed; no changes applied.',
    });
    expect(replay.body.result).toMatchObject({ count: 1, suppressed: false });
    expect(
      count('SELECT COUNT(*) c FROM webhook_events WHERE dedupe_key = ?', 'evt:msg-a-1|soft_bounce|2026-12-12T10:00:00Z'),
    ).toBe(1);
  });

  it('(a2) replaying one identical hard bounce suppresses once and does not cancel a row queued after the first delivery', async () => {
    const user = await registerUser();
    const email = `l210-a2-${Date.now()}@example.test`;
    expect((await queueMail(user.token, email)).status).toBe(200);
    expect((await queueMail(user.token, email)).status).toBe(200);
    expect(queueRows(email)).toHaveLength(2);

    const payload = { type: 'hard_bounce', email, message_id: 'msg-hb-1', timestamp: '2026-12-12T10:05:00Z' };
    const first = await sendEvent(payload);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ suppressed: true, reason: 'hard_bounce' });
    expect(queueRows(email).every((row) => row.status === 'CANCELLED')).toBe(true);
    expect(suppressionCount(email)).toBeGreaterThan(0);
    expect(plainSuppressionCount(email)).toBe(0);

    // A row that arrives after the first delivery (a later campaign for the
    // same address) must not be cancelled by the replay.
    const db = new Database(DB_PATH);
    try {
      db.prepare("INSERT INTO email_queue (to_email, subject, body, status) VALUES (?, 'late', 'x', 'PENDING')")
        .run(email);
    } finally {
      db.close();
    }

    const replay = await sendEvent(payload);
    expect(replay.status).toBe(200);

    // The defect: the replay must not cancel the late row. Base: 0 PENDING, 3 CANCELLED.
    const rows = queueRows(email);
    expect(rows).toHaveLength(3);
    expect(rows.filter((row) => row.status === 'PENDING')).toHaveLength(1);
    expect(rows.filter((row) => row.status === 'CANCELLED')).toHaveLength(2);
    expect(suppressionCount(email)).toBeGreaterThan(0);
    expect(plainSuppressionCount(email)).toBe(0);

    // The new contract: the replay is answered as already processed.
    expect(replay.body).toMatchObject({ deduplicated: true, already_processed: true });
    expect(bounceCount(email).count).toBe(0);
  });

  it('(b) three distinct soft-bounce events reach the bound and suppress, each as its own dedupe key', async () => {
    const user = await registerUser();
    const email = `l210-b-${Date.now()}@example.test`;
    expect((await queueMail(user.token, email)).status).toBe(200);
    expect(queueRows(email)[0].status).toBe('PENDING');

    for (let i = 1; i <= 3; i += 1) {
      const res = await sendEvent(softEvent(email, `msg-b-${i}`, `2026-12-12T11:0${i}:00Z`));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ count: i });
      if (i < 3) {
        expect(res.body).toMatchObject({ suppressed: false });
        expect(queueRows(email)[0].status).toBe('PENDING');
      } else {
        expect(res.body).toMatchObject({
          suppressed: true,
          reason: 'soft_bounce_exhausted',
          count: 3,
        });
        expect(queueRows(email)[0].status).toBe('CANCELLED');
      }
    }

    // The anti-over-collapse control: three distinct events, three distinct
    // keys, counter 3. Base (no dedupe): no keys / no table, so this is red.
    expect(bounceCount(email).count).toBe(3);
    expect(suppressionCount(email)).toBeGreaterThan(0);
    expect(plainSuppressionCount(email)).toBe(0);
    expect(suppressionCount(email)).toBeGreaterThan(0);
    const keys = [
      'evt:msg-b-1|soft_bounce|2026-12-12T11:01:00Z',
      'evt:msg-b-2|soft_bounce|2026-12-12T11:02:00Z',
      'evt:msg-b-3|soft_bounce|2026-12-12T11:03:00Z',
    ];
    for (const key of keys) {
      expect(count('SELECT COUNT(*) c FROM webhook_events WHERE dedupe_key = ?', key)).toBe(1);
    }
    expect(count('SELECT COUNT(*) c FROM webhook_events WHERE email = ?', email)).toBe(3);
  });

  it('(c) the same third soft bounce replayed after suppression writes no second reason, increment or cancellation', async () => {
    const user = await registerUser();
    const email = `l210-c-${Date.now()}@example.test`;
    expect((await queueMail(user.token, email)).status).toBe(200);

    const third = softEvent(email, 'msg-c-3', '2026-12-12T12:03:00Z');
    for (let i = 1; i <= 3; i += 1) {
      const res = await sendEvent(softEvent(email, `msg-c-${i}`, `2026-12-12T12:0${i}:00Z`));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ count: i });
    }
    expect(suppressionCount(email)).toBeGreaterThan(0);

    const before = {
      count: bounceCount(email).count,
      suppressions: suppressionCount(email),
      queue: queueRows(email).length,
      cancelled: queueRows(email).filter((row) => row.status === 'CANCELLED').length,
    };

    // Replay the exact event that suppressed the address, then the first one.
    const replayThird = await sendEvent(third);
    expect(replayThird.status).toBe(200);
    const replayFirst = await sendEvent(softEvent(email, 'msg-c-1', '2026-12-12T12:01:00Z'));
    expect(replayFirst.status).toBe(200);

    // The defect: replays must not increment the counter or rewrite suppression.
    // Base: count 4 after the third replay.
    expect(bounceCount(email).count).toBe(3);
    expect(suppressionCount(email)).toBeGreaterThan(0);
    expect(plainSuppressionCount(email)).toBe(0);
    expect(suppressionCount(email)).toBeGreaterThan(0);
    const after = {
      count: bounceCount(email).count,
      suppressions: suppressionCount(email),
      queue: queueRows(email).length,
      cancelled: queueRows(email).filter((row) => row.status === 'CANCELLED').length,
    };
    expect(after).toEqual(before);

    // The new contract: both replays are answered as already processed, and no
    // second dedupe row was written.
    expect(replayThird.body).toMatchObject({ deduplicated: true, already_processed: true });
    expect(replayThird.body.result).toMatchObject({
      count: 3,
      suppressed: true,
      reason: 'soft_bounce_exhausted',
    });
    expect(replayFirst.body).toMatchObject({ deduplicated: true });
    expect(count('SELECT COUNT(*) c FROM webhook_events WHERE email = ?', email)).toBe(3);
  });

  it('(e) a wrong secret writes one audit-visible refusal and no event record, and the line carries no secret', async () => {
    const victim = `l210-e-${Date.now()}@example.test`;
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line));
    });

    try {
      const res = await sendEvent(
        { type: 'hard_bounce', email: victim, message_id: 'msg-e-1', timestamp: '2026-12-12T13:00:00Z' },
        WRONG_SECRET,
      );
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'unauthorized' });

      const refusalLines = lines
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter((entry): entry is Record<string, unknown> => entry?.event === 'webhook_auth_refused');

      // The defect: the base refuses silently (401, no line).
      expect(refusalLines).toHaveLength(1);
      expect(refusalLines[0]).toMatchObject({
        status: 401,
        code: 'webhook_auth_refused',
        route: '/api/webhooks/email-events',
      });

      const serialized = lines.join('\n');
      expect(serialized).not.toContain(WRONG_SECRET);
      expect(serialized).not.toContain(SECRET);
      // Nothing was processed: no counter, no suppression, no event record.
      expect(count('SELECT COUNT(*) c FROM bounce_counts WHERE email = ?', victim)).toBe(0);
      expect(suppressionCount(victim)).toBe(0);
      expect(plainSuppressionCount(victim)).toBe(0);
      expect(count('SELECT COUNT(*) c FROM webhook_events WHERE email = ?', victim)).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('(g) the bounce/bounceType alias and the provider event id dedupe on the canonical identity', async () => {
    // `bounce` + bounceType soft and `soft_bounce` must share one key: the key
    // uses the normalized type, so the same provider event cannot arrive twice
    // under two spellings.
    const aliased = `l210-g1-${Date.now()}@example.test`;
    const first = await sendEvent({
      type: 'bounce',
      bounceType: 'soft',
      email: aliased,
      message_id: 'msg-alias-1',
      timestamp: '2026-12-12T15:00:00Z',
    });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ deduplicated: false, count: 1, suppressed: false });

    const replay = await sendEvent({
      type: 'soft_bounce',
      email: aliased,
      message_id: 'msg-alias-1',
      timestamp: '2026-12-12T15:00:00Z',
    });
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ deduplicated: true, already_processed: true });
    expect(bounceCount(aliased).count).toBe(1);

    // Provider event id: one key per provider event, independent of the rest.
    const byProviderId = `l210-g2-${Date.now()}@example.test`;
    const complaint = await sendEvent({ event_id: 'provider-evt-9', type: 'complaint', email: byProviderId });
    expect(complaint.status).toBe(200);
    expect(complaint.body).toMatchObject({ suppressed: true, reason: 'complaint' });
    const replayed = await sendEvent({ event_id: 'provider-evt-9', type: 'complaint', email: byProviderId });
    expect(replayed.status).toBe(200);
    expect(replayed.body).toMatchObject({ deduplicated: true });
    expect(suppressionCount(byProviderId)).toBeGreaterThan(0);
    expect(plainSuppressionCount(byProviderId)).toBe(0);
  });

  it('e2) a missing secret is refused the same way, audited once, and writes nothing', async () => {
    const victim = `l210-e2-${Date.now()}@example.test`;
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line));
    });

    try {
      const res = await request(app)
        .post('/api/webhooks/email-events')
        .send({ type: 'complaint', email: victim, message_id: 'msg-e2-1', timestamp: '2026-12-12T13:05:00Z' });
      expect(res.status).toBe(401);
      expect(lines.filter((line) => line.includes('webhook_auth_refused'))).toHaveLength(1);
      expect(lines.join('\n')).not.toContain(SECRET);
      expect(count('SELECT COUNT(*) c FROM webhook_events WHERE email = ?', victim)).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('(h) a duplicate arriving while the first delivery owns the key is answered in flight and processes nothing; an abandoned claim is reclaimed', async () => {
    const user = await registerUser();
    const email = `l210-h-${Date.now()}@example.test`;
    expect((await queueMail(user.token, email)).status).toBe(200);

    const messageId = 'msg-h-1';
    const timestamp = '2026-12-12T16:00:00Z';
    const key = `evt:${messageId}|soft_bounce|${timestamp}`;

    // SQLite stores datetime('now') as UTC text. A non-UTC process zone makes
    // the old `Date.parse('YYYY-MM-DD HH:MM:SS')` misread that as local time:
    // a claim one minute old becomes five hours old and gets reclaimed, so the
    // duplicate would be processed a second time. The test pins the zone so it
    // fails on the old parser and passes on the UTC-aware one.
    const previousTZ = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      // Live claim: one minute old in UTC (four in local time). No second
      // suppression, counter or cancellation, and the response says so instead
      // of pretending the event was processed.
      seedClaim(key, email, 'soft_bounce', '-60 seconds');
      const inFlight = await sendEvent(softEvent(email, messageId, timestamp));
      expect(inFlight.status).toBe(200);
      expect(inFlight.body).toMatchObject({
        deduplicated: true,
        already_processed: false,
        in_flight: true,
      });
      expect(bounceCount(email).count).toBe(0);
      expect(suppressionCount(email)).toBe(0);
    expect(plainSuppressionCount(email)).toBe(0);
      expect(queueRows(email)[0].status).toBe('PENDING');

      // Once the claim is older than the in-flight grace it is abandoned, so
      // the event is still delivered exactly once rather than swallowed.
      dbUpdateReceivedAt(key, '-3 minutes');
      const retry = await sendEvent(softEvent(email, messageId, timestamp));
      expect(retry.status).toBe(200);
      expect(retry.body).toMatchObject({ deduplicated: false });
      expect(bounceCount(email).count).toBe(1);
      expect(count('SELECT COUNT(*) c FROM webhook_events WHERE email = ?', email)).toBe(1);
    } finally {
      if (previousTZ === undefined) delete process.env.TZ;
      else process.env.TZ = previousTZ;
    }
  });

  it('(i) the fixture grant does not weaken the PDPL gate: a basis-less recipient is still refused 409 and no row is queued', async () => {
    const user = await registerUser();
    const email = `l210-gate-${Date.now()}@example.test`;
    const res = await request(app)
      .post('/api/email/queue')
      .set('Authorization', `Bearer ${user.token}`)
      .send({ to_email: email, subject: 'L2.10 gate', body: '<p>Hello</p>' });
    // The fixture only grants basis to addresses it queues; the product gate
    // must still refuse a basis-less recipient. This fails if someone "fixes"
    // the L2.10 suite by removing or bypassing the L2.4 send gate.
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'address_blocked' });
    expect(queueRows(email)).toHaveLength(0);
  });
});

describe('L2.10 stored timestamp parsing', () => {
  const utc = '2026-12-12T09:01:35.000Z';

  it('reads a bare stored value as UTC and leaves an explicit offset alone', () => {
    // The shape SQLite writes: no designator, so it must be read as UTC.
    expect(parseStoredTime('2026-12-12 09:01:35')).toBe(Date.parse(utc));
    expect(parseStoredTime('2026-12-12T09:01:35Z')).toBe(Date.parse(utc));
    // An offset-bearing value must not get a second Z appended: that would be
    // invalid, parse as NaN, and age the claim into "abandoned".
    expect(parseStoredTime('2026-12-12 09:01:35+00:00')).toBe(Date.parse(utc));
    expect(parseStoredTime('2026-12-12T09:01:35+02:00')).toBe(
      Date.parse('2026-12-12T07:01:35.000Z'),
    );
    expect(parseStoredTime(null)).toBe(Number.POSITIVE_INFINITY);
  });
});