/**
 * email-send-gate.test.ts — proves one gate in front of every queued outbound
 * send, and that a refusal never reaches the transport.
 *
 * The send function is a vi.fn() spy: a blocked row must leave it uncalled.
 * All data is in-memory; no live DB, no network, no real mail, no secrets.
 *
 * Run: npx vitest run tests/email-send-gate.test.ts
 */

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { assertEmailSendable, isEmailSendDenial, resolveTenantId, type EmailSendDenial } from '../src/services/emailSendGate.js';
import { sendQueueRow, type EmailTransports, type QueueRow } from '../src/services/emailSend.js';
import { ensureConsentSchema, recordBasis } from '../src/services/pdplGate.js';
import { ensureSuppressionSchema, suppress } from '../src/services/suppressionGate.js';
import { optOut } from '../src/services/optOuts.js';

const OPT_OUT_KEY = 'lane-L2.4-test-key-0123456789';

const BASIS = {
  basis: 'given' as const,
  evidence_ref: 'https://example.org/optin/email-l2-4',
  consent_at: '2026-12-01T09:00:00Z',
  sender_identity: 'LEADJIN | CR 1234567890 | Riyadh',
  arabic_notice: 'أنت تتلقى هذه الرسالة بموافقتك. يمكنك إلغاء الاشتراك في أي وقت.',
};

let db: Database.Database;

function createDb(): Database.Database {
  const database = new Database(':memory:');
  database.exec(`
    CREATE TABLE client_workspaces (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE leads (
      lead_id TEXT PRIMARY KEY,
      email TEXT,
      do_not_contact INTEGER DEFAULT 0,
      user_id INTEGER
    );
    CREATE TABLE email_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id TEXT,
      user_id INTEGER,
      to_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT DEFAULT 'PENDING',
      attempt_count INTEGER DEFAULT 0,
      last_error TEXT,
      sent_at TEXT,
      agentmail_message_id TEXT
    );
    CREATE TABLE email_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email_queue_id INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      metadata TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE opt_outs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      email_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (tenant_id, email_hash)
    );
  `);
  ensureSuppressionSchema(database);
  ensureConsentSchema(database);
  return database;
}

function workspace(userId: number): number {
  const info = db.prepare('INSERT INTO client_workspaces (slug, name, user_id) VALUES (?, ?, ?)').run(
    `ws-${userId}`,
    `Tenant ${userId}`,
    userId,
  );
  return Number(info.lastInsertRowid);
}

function lead(leadId: string, email: string, userId: number, doNotContact = 0): void {
  db.prepare('INSERT INTO leads (lead_id, email, do_not_contact, user_id) VALUES (?, ?, ?, ?)').run(
    leadId,
    email,
    doNotContact,
    userId,
  );
}

function row(leadId: string, userId: number, email: string): number {
  const info = db
    .prepare('INSERT INTO email_queue (lead_id, user_id, to_email, subject, body) VALUES (?, ?, ?, ?, ?)')
    .run(leadId, userId, email, 'Hello', '<p>Hello</p>');
  return Number(info.lastInsertRowid);
}

function queueRow(id: number): QueueRow {
  const row = db.prepare('SELECT * FROM email_queue WHERE id = ?').get(id) as any;
  return {
    id: row.id,
    lead_id: row.lead_id,
    user_id: row.user_id,
    to_email: row.to_email,
    subject: row.subject,
    body: row.body,
    access_token: null,
    refresh_token: null,
    user_email: null,
  };
}

function statusOf(id: number): string {
  return (db.prepare('SELECT status FROM email_queue WHERE id = ?').get(id) as { status: string }).status;
}

function eventsFor(id: number): Array<{ event_type: string; metadata: string }> {
  return db
    .prepare('SELECT event_type, metadata FROM email_events WHERE email_queue_id = ? ORDER BY id')
    .all(id) as Array<{ event_type: string; metadata: string }>;
}

function transports(spy: (...args: any[]) => any): EmailTransports {
  return {
    sendSmtp: async (message) => {
      spy(message);
    },
    sendAgentMail: async () => {
      throw new Error('agentmail must not be used in this test');
    },
    sendGmail: async () => {
      throw new Error('gmail must not be used in this test');
    },
  };
}

function baseOptions(overrides: Partial<Parameters<typeof sendQueueRow>[2]> = {}) {
  return {
    transports: transports(vi.fn()),
    mode: 'smtp' as const,
    optOutKey: OPT_OUT_KEY,
    pdpl: 'apply' as const,
    resolveTenant: (userId: number | null) => (userId ? resolveTenantId(db, userId) : undefined),
    ...overrides,
  };
}

beforeEach(() => {
  db = createDb();
});

afterEach(() => {
  db.close();
});

describe('one send gate for queued outbound email', () => {
  it('(a) an address on the tenant opt-out list is not sent and its row is BLOCKED_OPT_OUT', async () => {
    const tenantA = workspace(1);
    lead('lead-a', 'opted-out@a.test', 1);
    recordBasis(db, { contact_id: 'lead-a', ...BASIS });
    optOut(db, tenantA, 'opted-out@a.test', OPT_OUT_KEY);

    const id = row('lead-a', 1, 'opted-out@a.test');
    const spy = vi.fn();
    const outcome = await sendQueueRow(db, queueRow(id), baseOptions({ transports: transports(spy) }));

    expect(outcome.status).toBe('blocked');
    if (outcome.status !== 'blocked') throw new Error('expected blocked');
    expect(outcome.denial.code).toBe('opted_out');
    expect(outcome.denial.source).toBe('opt_out');
    expect(outcome.denial.queueStatus).toBe('BLOCKED_OPT_OUT');
    expect(spy).not.toHaveBeenCalled();
    expect(statusOf(id)).toBe('BLOCKED_OPT_OUT');
    expect(statusOf(id)).not.toBe('SENT');
    expect(statusOf(id)).not.toBe('PENDING');
    const events = eventsFor(id);
    expect(events.length).toBe(1);
    expect(events[0].event_type).toBe('blocked_by_optout');
    expect(JSON.parse(events[0].metadata)).toMatchObject({ code: 'opted_out', source: 'opt_out' });
  });

  it('(b) an address on the suppression list is not sent and its row is BLOCKED_SUPPRESSION', async () => {
    workspace(1);
    lead('lead-b', 'suppressed@b.test', 1);
    recordBasis(db, { contact_id: 'lead-b', ...BASIS });
    suppress(db, 'suppressed@b.test', 'complaint', 'test');

    const id = row('lead-b', 1, 'suppressed@b.test');
    const spy = vi.fn();
    const outcome = await sendQueueRow(db, queueRow(id), baseOptions({ transports: transports(spy) }));

    expect(outcome.status).toBe('blocked');
    if (outcome.status !== 'blocked') throw new Error('expected blocked');
    expect(outcome.denial.code).toBe('suppressed');
    expect(outcome.denial.source).toBe('suppression');
    expect(spy).not.toHaveBeenCalled();
    expect(statusOf(id)).toBe('BLOCKED_SUPPRESSION');
    expect(eventsFor(id)[0].event_type).toBe('blocked_by_suppression');
  });

  it('(c) a clean address still sends (positive control)', async () => {
    workspace(1);
    lead('lead-c', 'clean@c.test', 1);
    recordBasis(db, { contact_id: 'lead-c', ...BASIS });

    const id = row('lead-c', 1, 'clean@c.test');
    const spy = vi.fn();
    const outcome = await sendQueueRow(db, queueRow(id), baseOptions({ transports: transports(spy) }));

    expect(outcome.status).toBe('sent');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0].to).toBe('clean@c.test');
    expect(statusOf(id)).toBe('SENT');
  });

  it('(d) the check is per tenant: an opt-out for tenant A does not block tenant B', async () => {
    const tenantA = workspace(1);
    const tenantB = workspace(2);
    lead('lead-a2', 'shared@x.test', 1);
    lead('lead-b2', 'shared@x.test', 2);
    recordBasis(db, { contact_id: 'lead-a2', ...BASIS });
    recordBasis(db, { contact_id: 'lead-b2', ...BASIS });
    optOut(db, tenantA, 'shared@x.test', OPT_OUT_KEY);

    const idA = row('lead-a2', 1, 'shared@x.test');
    const idB = row('lead-b2', 2, 'shared@x.test');

    const spyA = vi.fn();
    const outcomeA = await sendQueueRow(db, queueRow(idA), baseOptions({ transports: transports(spyA) }));
    expect(outcomeA.status).toBe('blocked');
    if (outcomeA.status === 'blocked') expect(outcomeA.denial.code).toBe('opted_out');
    expect(spyA).not.toHaveBeenCalled();
    expect(statusOf(idA)).toBe('BLOCKED_OPT_OUT');

    const spyB = vi.fn();
    const outcomeB = await sendQueueRow(db, queueRow(idB), baseOptions({ transports: transports(spyB) }));
    expect(outcomeB.status).toBe('sent');
    expect(spyB).toHaveBeenCalledTimes(1);
    expect(spyB.mock.calls[0][0].to).toBe('shared@x.test');
    expect(statusOf(idB)).toBe('SENT');
  });

  it('the gate consults PDPL and blocks a lead with no consent basis', async () => {
    workspace(1);
    lead('lead-d', 'nobasis@d.test', 1);
    // No recordBasis for lead-d.

    const id = row('lead-d', 1, 'nobasis@d.test');
    const spy = vi.fn();
    const outcome = await sendQueueRow(db, queueRow(id), baseOptions({ transports: transports(spy) }));

    expect(outcome.status).toBe('blocked');
    if (outcome.status !== 'blocked') throw new Error('expected blocked');
    expect(outcome.denial.source).toBe('pdpl');
    expect(spy).not.toHaveBeenCalled();
    expect(statusOf(id)).toBe('BLOCKED_PDPL');
  });

  it('applies the three checks in order: opt-out wins over suppression', async () => {
    const tenantA = workspace(1);
    lead('lead-e', 'both@e.test', 1);
    recordBasis(db, { contact_id: 'lead-e', ...BASIS });
    optOut(db, tenantA, 'both@e.test', OPT_OUT_KEY);
    suppress(db, 'both@e.test', 'complaint', 'test');

    const id = row('lead-e', 1, 'both@e.test');
    const spy = vi.fn();
    const outcome = await sendQueueRow(db, queueRow(id), baseOptions({ transports: transports(spy) }));

    expect(outcome.status).toBe('blocked');
    if (outcome.status !== 'blocked') throw new Error('expected blocked');
    expect(outcome.denial.code).toBe('opted_out');
    expect(spy).not.toHaveBeenCalled();
    expect(statusOf(id)).toBe('BLOCKED_OPT_OUT');
  });

  it('returns a typed denial a caller can log, never a silent skip', async () => {
    workspace(1);
    lead('lead-f', 'typed@f.test', 1);
    recordBasis(db, { contact_id: 'lead-f', ...BASIS });
    optOut(db, 1, 'typed@f.test', OPT_OUT_KEY);

    const check = assertEmailSendable(db, {
      db,
      email: 'typed@f.test',
      tenantId: resolveTenantId(db, 1),
      leadId: 'lead-f',
      optOutKey: OPT_OUT_KEY,
      pdpl: 'apply',
    });

    expect(check.ok).toBe(false);
    if (!isEmailSendDenial(check)) throw new Error('expected denial');
    const denial: EmailSendDenial = check;
    expect(denial.code).toBe('opted_out');
    expect(typeof denial.reason).toBe('string');
    expect(denial.queueStatus).toBe('BLOCKED_OPT_OUT');
    expect(JSON.parse(JSON.stringify(denial))).toEqual(denial); // serializable for the audit log
  });
});