import { beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import {
  ensureBounceSchema,
  getBounceCount,
  recordComplaint,
  recordHardBounce,
  recordSoftBounce,
  softBounceAllowsRetry,
  SOFT_BOUNCE_BOUND,
} from '../src/services/bounceHandling.js';
import { assertSendable, ensureSuppressionSchema, suppressionHash } from '../src/services/suppressionGate.js';
import { createHash } from 'node:crypto';

function freshDb(): Database.Database {
  const db = new Database(':memory:');
  ensureSuppressionSchema(db);
  ensureBounceSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id TEXT,
      user_id INTEGER,
      to_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT DEFAULT 'PENDING',
      attempt_count INTEGER DEFAULT 0,
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      sent_at DATETIME,
      scheduled_at DATETIME,
      last_attempt_at DATETIME
    );
  `);
  return db;
}

function insertPending(db: Database.Database, email: string): number {
  const info = db
    .prepare('INSERT INTO email_queue (lead_id, user_id, to_email, subject, body, status) VALUES (?,?,?,?,?,?)')
    .run('lead-1', 1, email, 'Outreach', '<p>body</p>', 'PENDING');
  return Number(info.lastInsertRowid);
}

function rowOf(db: Database.Database, email: string): any {
  return db.prepare('SELECT status, last_error FROM email_queue WHERE to_email = ? ORDER BY id DESC LIMIT 1').get(email);
}

// Zero retention: suppression is hash+date only. Reason/source are returned
// to the caller, never retained; no plain address row may exist.
function suppressionOf(db: Database.Database, email: string): any {
  const unkeyed = createHash('sha256').update(`leadjin-suppression:${email.trim().toLowerCase()}`).digest('hex');
  const hash = db.prepare('SELECT email_hash, created_at FROM suppression_hashes WHERE email_hash IN (?, ?)').get(suppressionHash(email), unkeyed);
  const plain = db.prepare('SELECT email FROM suppression_list WHERE email = ? COLLATE NOCASE').get(email);
  return hash ? { ...hash, plain } : undefined;
}

describe('L2.7 bounce and complaint routing into the existing suppression list', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = freshDb();
  });

  it('(b) a hard bounce suppresses with reason hard_bounce and a later enqueue is refused by the send gate', () => {
    const email = 'hard-bounce@example.test';
    insertPending(db, email);

    const result = recordHardBounce(db, email);
    expect(result.suppressed).toBe(true);
    expect(result.reason).toBe('hard_bounce');

    const suppression = suppressionOf(db, email);
    expect(suppression).toBeDefined();
    expect(suppression.plain).toBeUndefined();

    // The existing send gate refuses the address; no second list is consulted.
    const gate = assertSendable(db, email);
    expect(gate.ok).toBe(false);
    expect(gate.reason).toBe('suppressed');

    // Queued mail for the address is cancelled, not left to retry.
    const queued = rowOf(db, email);
    expect(queued.status).toBe('CANCELLED');
    expect(queued.last_error).toContain('hard_bounce');

    // A fresh enqueue through the send gate is refused, not accepted.
    expect(assertSendable(db, email)).toEqual({ ok: false, reason: 'suppressed' });
  });

  it('(c) a complaint suppresses with reason complaint', () => {
    const email = 'complaint@example.test';
    insertPending(db, email);

    const result = recordComplaint(db, email);
    expect(result.suppressed).toBe(true);
    expect(result.reason).toBe('complaint');

    const suppression = suppressionOf(db, email);
    expect(suppression).toBeDefined();
    expect(suppression.plain).toBeUndefined();
    expect(assertSendable(db, email)).toEqual({ ok: false, reason: 'suppressed' });
    expect(rowOf(db, email).status).toBe('CANCELLED');
  });

  it(`(d) a soft bounce retries to the bound of ${SOFT_BOUNCE_BOUND} and then suppresses, with the count stored`, () => {
    const email = 'soft-bounce@example.test';
    insertPending(db, email);

    const counts: number[] = [];
    for (let i = 1; i <= SOFT_BOUNCE_BOUND; i += 1) {
      const result = recordSoftBounce(db, email);
      counts.push(result.count);
      expect(result.count, `soft bounce report ${i}`).toBe(i);
      expect(result.bound).toBe(SOFT_BOUNCE_BOUND);

      if (i < SOFT_BOUNCE_BOUND) {
        expect(result.suppressed, `report ${i} must still be retryable`).toBe(false);
        expect(result.reason).toBeUndefined();
        expect(softBounceAllowsRetry(i, SOFT_BOUNCE_BOUND)).toBe(true);
        // Still queued and retryable: not suppressed, not cancelled.
        expect(rowOf(db, email).status).toBe('PENDING');
        expect(suppressionOf(db, email), `report ${i} must not create a suppression`).toBeUndefined();
      } else {
        expect(result.suppressed, `report ${i} must suppress at the bound`).toBe(true);
        expect(result.reason).toBe('soft_bounce_exhausted');
        expect(softBounceAllowsRetry(i, SOFT_BOUNCE_BOUND)).toBe(false);
        expect(assertSendable(db, email)).toEqual({ ok: false, reason: 'suppressed' });
        expect(rowOf(db, email).status).toBe('CANCELLED');
        expect(rowOf(db, email).last_error).toContain('soft_bounce_exhausted');
      }
    }

    expect(counts).toEqual([1, 2, 3]);
    const stored = getBounceCount(db, email);
    expect(stored.count).toBe(SOFT_BOUNCE_BOUND);
    expect(stored.bound).toBe(SOFT_BOUNCE_BOUND);
    expect(stored.last_reason).toBe('soft_bounce');
  });

  it('a soft bounce below the bound leaves a new enqueue possible through the gate', () => {
    const email = 'soft-retry@example.test';
    recordSoftBounce(db, email, 5);
    expect(softBounceAllowsRetry(getBounceCount(db, email).count, 5)).toBe(true);
    expect(assertSendable(db, email)).toEqual({ ok: true });
  });
});