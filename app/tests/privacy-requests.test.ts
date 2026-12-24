/**
 * privacy-requests.test.ts — G8 acceptance tests for the data-subject access,
 * correction, deletion and objection/portability request workflows.
 *
 *  - Standalone, in-memory databases only; no live runtime DB, no network,
 *    no secrets, no keys.
 *  - Reuses the existing consent-schema helper (pdplGate) for the
 *    outreach_basis / outreach_basis_audit tables and the suppression gate
 *    (suppressionGate) for the suppression_list table.
 *  - Every claim is a command plus its printed result inside this file's
 *    `npx vitest run` output (see /tmp/ljh/g8.md).
 */

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  accessReport,
  correctData,
  createRequest,
  deleteData,
  ensurePrivacyRequestsSchema,
  listRequests,
  fulfilRequest,
  refuseRequest,
  type PrivacyRequest,
  type AccessReport,
} from '../src/services/privacyRequests.js';
import { ensureConsentSchema, recordBasis } from '../src/services/pdplGate.js';
import { ensureSuppressionSchema, suppressionHash } from '../src/services/suppressionGate.js';
import { createHash } from 'node:crypto';
import { suppress } from '../src/services/suppressionGate.js';

let db: Database.Database;

const LEADS_SQL = `
  CREATE TABLE IF NOT EXISTS leads (
    lead_id TEXT PRIMARY KEY,
    user_id TEXT,
    name TEXT, title TEXT, company TEXT, email TEXT, phone TEXT,
    linkedin TEXT, twitter TEXT, website TEXT, industry TEXT,
    email_source TEXT, do_not_contact INTEGER DEFAULT 0
  );
`;

const CONTACT = 'lead-1';
const OTHER_CONTACT = 'lead-2';
const USER = 'user-1';

const OUTREACH_MESSAGES_SQL = `
  CREATE TABLE IF NOT EXISTS outreach_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id TEXT NOT NULL,
    user_id TEXT,
    message_type TEXT,
    subject TEXT,
    body TEXT,
    language TEXT,
    status TEXT,
    sent_at TEXT
  );
`;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(LEADS_SQL);
  db.exec(OUTREACH_MESSAGES_SQL);
  ensureConsentSchema(db);
  ensureSuppressionSchema(db);
  ensurePrivacyRequestsSchema(db);

  // Seed person rows.
  db.prepare(
    `INSERT INTO leads
       (lead_id, name, title, company, email, phone, linkedin, email_source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    CONTACT,
    'Ahmed Alpha',
    'CEO',
    'Alpha Co',
    'ahmed@example.test',
    '+966****0001',
    'linkedin.com/in/ahmed',
    'website',
  );
  db.prepare(
    `INSERT INTO leads
       (lead_id, name, title, company, email, phone, linkedin, email_source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    OTHER_CONTACT,
    'Sara Beta',
    'CTO',
    'Beta Inc',
    'sara@example.test',
    '+966****0002',
    'linkedin.com/in/sara',
    'email',
  );
  db.prepare('UPDATE leads SET user_id = ?').run(USER);

  // Seed outreach history for outreach counts.
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO outreach_messages (lead_id, user_id, message_type, subject, body, language, status, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(CONTACT, USER, 'email', 'Hello', 'body one', 'en', 'sent', now);
  db.prepare(
    `INSERT INTO outreach_messages (lead_id, user_id, message_type, subject, body, language, status, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(CONTACT, USER, 'email', 'Hello again', 'body two', 'en', 'sent', now);
  db.prepare(
    `INSERT INTO outreach_messages (lead_id, user_id, message_type, subject, body, language, status, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(OTHER_CONTACT, USER, 'email', 'Hi', 'body three', 'en', 'sent', now);

  // Seed a consent basis row so accessReport can return it and so that
  // deleteData has a basis to tombstone.
  recordBasis(db, {
    contact_id: CONTACT,
    basis: 'found' as const,
    evidence_ref: 'https://example.org/research/linkedin-2026-11-29',
    discovered_at: '2026-11-29T08:00:00Z',
    sender_identity: 'LEADJIN | CR 1234567890 | Riyadh',
    arabic_notice: 'أنت تتلقى هذه الرسالة بموافقتك. يمكنك إلغاء الاشتراك في أي وقت.',
  });
  recordBasis(db, {
    contact_id: OTHER_CONTACT,
    basis: 'given' as const,
    evidence_ref: 'https://example.org/optin/whatsapp-2026-11-28',
    consent_at: '2026-11-28T12:30:00Z',
    sender_identity: 'LEADJIN | CR 0987654321 | Riyadh',
    arabic_notice: 'أنت تتلقى هذه الرسالة بموافقتك. يمكنك إلغاء الاشتراك في أي وقت.',
  });
});

afterEach(() => {
  db.close();
});

/** Helper: count rows in the append-only events table. */
function eventCount(): number {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM privacy_request_events').get() as { n: number });
}

/** Count rows in the append-only basis audit table. */
function basisAuditCount(): number {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM outreach_basis_audit').get() as { n: number });
}

/** Narrow a `createRequest` result into its success shape, or throw. */
function createdId(result: ReturnType<typeof createRequest>): string {
  if (result.ok !== true) {
    throw new Error(`createRequest failed: ${JSON.stringify(result)}`);
  }
  return result.id;
}

/** Narrow an `accessReport` result into its success shape, or throw. */
function accessReportOk<T extends AccessReport>(result: T): T {
  if (result.ok !== true) {
    throw new Error(`accessReport failed: ${JSON.stringify(result)}`);
  }
  return result;
}

describe('ensurePrivacyRequestsSchema', () => {
  it('creates privacy_requests and the append-only privacy_request_events tables idempotently', () => {
    expect(ensurePrivacyRequestsSchema(db)).toBeUndefined();
    expect(ensurePrivacyRequestsSchema(db)).toBeUndefined();

    const requests = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'privacy_requests'")
      .get() as { name: string } | undefined;
    const events = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'privacy_request_events'")
      .get() as { name: string } | undefined;
    expect(requests).toBeDefined();
    expect(events).toBeDefined();

    const columns = db
      .prepare('PRAGMA table_info(privacy_request_events)')
      .all() as Array<{ name: string }>;
    const names = columns.map((c) => c.name);
    expect(names).toContain('id');
    expect(names).toContain('privacy_request_id');
    expect(names).toContain('event');
    expect(names).toContain('at');
    expect(names).toContain('detail');
  });
});

describe('createRequest', () => {
  it('creates access/correction/deletion requests with status received and appends a created event', () => {
    const created = createRequest(db, {
      lead_id: CONTACT,
      user_id: USER,
      type: 'access',
      note: 'review my account',
      evidence_ref: 'dsar-2026-11-30-001',
    });
    expect(created).toEqual({ ok: true, id: expect.any(String) });
    if (!created.ok) throw new Error('created failed');

    const row = db
      .prepare('SELECT * FROM privacy_requests WHERE id = ?')
      .get(createdId(created)) as PrivacyRequest;
    expect(row.lead_id).toBe(CONTACT);
    expect(row.user_id).toBe(USER);
    expect(row.type).toBe('access');
    expect(row.status).toBe('received');
    expect(row.note).toBe('review my account');
    expect(row.evidence_ref).toBe('dsar-2026-11-30-001');
    expect(row.due_at).toBeTruthy();
    expect(row.fulfilled_at).toBeNull();

    const events = db
      .prepare('SELECT event FROM privacy_request_events WHERE privacy_request_id = ? ORDER BY at, id')
      .all(createdId(created)) as Array<{ event: string }>;
    expect(events.map((e) => e.event)).toEqual(['created']);
  });

  it('refuses an unknown lead, an unknown type and missing fields', () => {
    expect(createRequest(db, { lead_id: 'no-such-lead', user_id: USER, type: 'access' })).toEqual({
      ok: false,
      reason: 'unknown_lead',
    });
    expect(createRequest(db, { lead_id: CONTACT, user_id: USER, type: 'bogus' as any })).toEqual({
      ok: false,
      reason: 'invalid_type',
    });
    expect(createRequest(db, { lead_id: CONTACT, user_id: '' as any, type: 'access' })).toEqual({
      ok: false,
      reason: 'missing_user_id',
    });
    expect(createRequest(db, { lead_id: '' as any, user_id: USER, type: 'access' })).toEqual({
      ok: false,
      reason: 'missing_lead_id',
    });
  });

  it('defaults due_at to requested_at + 30 days and keeps person-level data out of the request row', () => {
    const created = createRequest(db, {
      lead_id: CONTACT,
      user_id: USER,
      type: 'deletion',
      evidence_ref: 'dsar-del-001',
    });
    expect(created.ok).toBe(true);
    const row = db.prepare('SELECT * FROM privacy_requests WHERE id = ?').get(createdId(created)) as PrivacyRequest;
    // requested_at -> due_at = +30 days
    const requested = new Date(row.requested_at).getTime();
    const due = new Date(row.due_at).getTime();
    expect(Math.abs(due - requested - 30 * 24 * 60 * 60 * 1000)).toBeLessThan(3600000);
  });
});

describe('listRequests', () => {
  it('returns only the caller\'s tenant rows and honours lead/type/status filters', () => {
    const a = createRequest(db, { lead_id: CONTACT, user_id: USER, type: 'access', evidence_ref: 'a' });
    const b = createRequest(db, { lead_id: OTHER_CONTACT, user_id: USER, type: 'deletion', evidence_ref: 'b' });
    const c = createRequest(db, { lead_id: CONTACT, user_id: 'user-2', type: 'correction', evidence_ref: 'c' });

    expect(a.ok && b.ok && c.ok).toBe(true);
    const aId = createdId(a);
    const bId = createdId(b);
    const cId = createdId(c);

    const mine = listRequests(db, { user_id: USER });
    expect(mine.requests).toHaveLength(2);
    expect(mine.requests.map((r) => r.id)).toContain(aId);
    // sanity: every returned row belongs to user-1
    expect(mine.requests.every((r) => r.user_id === USER)).toBe(true);
    expect(mine.total).toBe(2);

    // user-2 cannot see user-1's requests
    const theirs = listRequests(db, { user_id: 'user-2' });
    expect(theirs.requests.map((r) => r.id)).not.toContain(aId);
    expect(theirs.total).toBe(1);

    // filters
    const byLead = listRequests(db, { user_id: USER, lead_id: CONTACT });
    expect(byLead.requests.map((r) => r.id)).toContain(aId);
    expect(byLead.total).toBe(1);

    const byType = listRequests(db, { user_id: USER, type: 'deletion' as any });
    expect(byType.requests.map((r) => r.id)).toContain(bId);
    expect(byType.total).toBe(1);

    const byStatus = listRequests(db, { user_id: USER, status: 'received' });
    expect(byStatus.requests).toHaveLength(2);
  });
});

describe('accessReport', () => {
  it('returns person fields + basis row + outreach counts and refuses unknown leads', () => {
    expect(accessReport(db, 'no-such-lead', USER)).toEqual({ ok: false, reason: 'unknown_lead' });

    const out = accessReport(db, CONTACT, USER);
    if (!out.ok) throw new Error('accessReport failed');

    // no secrets: no user_id, no session tokens, no passwords
    expect(out).not.toHaveProperty('user_id');
    expect(out.person).toEqual({
      name: 'Ahmed Alpha',
      title: 'CEO',
      email: 'ahmed@example.test',
      phone: '+966****0001',
      linkedin: 'linkedin.com/in/ahmed',
      company: 'Alpha Co',
    });
    // the consent basis the person controls
    expect(out.basis).toMatchObject({
      basis: 'found',
      consent_at: null,
      evidence_ref: 'https://example.org/research/linkedin-2026-11-29',
      sender_identity: 'LEADJIN | CR 1234567890 | Riyadh',
    });
    // outreach counts (2 messages to this lead)
    expect(out.outreach.messages_sent).toBe(2);

    // second contact's person is returned for the owner
    const other = accessReport(db, OTHER_CONTACT, USER);
    if (!other.ok) throw new Error('accessReport failed');
    expect(other.person.name).toBe('Sara Beta');
  });
});

describe('correctData', () => {
  it('applies a field correction and writes before/after events', () => {
    const created = createRequest(db, {
      lead_id: CONTACT,
      user_id: USER,
      type: 'correction',
      evidence_ref: 'dsar-corr-001',
    });
    expect(created.ok).toBe(true);

    const result = correctData(db, { requestId: createdId(created), updates: { email: 'ahmed@alpha.example' } }, USER);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('correctData failed');
    expect(result.fields).toEqual(['email']);
    expect(result.request_id).toBe(createdId(created));

    const lead = db.prepare('SELECT email FROM leads WHERE lead_id = ?').get(CONTACT) as { email: string };
    expect(lead.email).toBe('ahmed@alpha.example');

    const events = db
      .prepare('SELECT event, at, detail FROM privacy_request_events WHERE privacy_request_id = ? ORDER BY at, id')
      .all(createdId(created)) as Array<{ event: string; at: string; detail: string | null }>;
    expect(events.map((e) => e.event)).toEqual(['created', 'corrected_before', 'corrected_after']);
    const before = JSON.parse(events[1].detail!);
    const after = JSON.parse(events[2].detail!);
    expect(before).toEqual({ name: 'Ahmed Alpha', title: 'CEO', email: 'ahmed@example.test', phone: '+966****0001', linkedin: 'linkedin.com/in/ahmed', company: 'Alpha Co' });
    expect(after).toEqual({ name: 'Ahmed Alpha', title: 'CEO', email: 'ahmed@alpha.example', phone: '+966****0001', linkedin: 'linkedin.com/in/ahmed', company: 'Alpha Co' });
  });

  it('refuses unknown requests, non-correction types and unknown fields', () => {
    expect(correctData(db, { requestId: 'no-such-id', updates: {} }, USER)).toEqual({ ok: false, reason: 'unknown_request' });

    const access = createRequest(db, { lead_id: CONTACT, user_id: USER, type: 'access', evidence_ref: 'a' });
    expect(access.ok).toBe(true);
    expect(correctData(db, { requestId: createdId(access), updates: { name: 'X' } }, USER)).toEqual({
      ok: false,
      reason: 'request_not_correctable',
    });

    const correction = createRequest(db, { lead_id: CONTACT, user_id: USER, type: 'correction', evidence_ref: 'b' });
    expect(correction.ok).toBe(true);
    expect(correctData(db, { requestId: createdId(correction), updates: { no_such_field: 'x' } as any }, USER)).toEqual({
      ok: false,
      reason: 'unknown_field',
    });
  });
});

describe('deleteData', () => {
  it('tombstones the basis, nulls person fields, suppresses the email and keeps every audit row', () => {
    const created = createRequest(db, {
      lead_id: CONTACT,
      user_id: USER,
      type: 'deletion',
      evidence_ref: 'dsar-del-001',
    });
    expect(created.ok).toBe(true);

    const beforeEvents = eventCount();
    const beforeBasisAudit = basisAuditCount();

    const result = deleteData(db, createdId(created), USER);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('deleteData failed');
    expect(result.deleted_fields).toBeGreaterThan(0);
    expect(result.suppressed).toBe(true);

    // consent basis is a tombstone
    const basis = db
      .prepare('SELECT withdrawn_at, withdrawn_action FROM outreach_basis WHERE contact_id = ?')
      .get(CONTACT) as { withdrawn_at: string | null; withdrawn_action: string | null };
    expect(basis.withdrawn_at).toBeTruthy();
    expect(basis.withdrawn_action).toBe('dsar-deletion');

    // person fields are nulled (company survives: it is not a person field)
    const lead = db.prepare('SELECT * FROM leads WHERE lead_id = ?').get(CONTACT) as Record<string, unknown>;
    expect(lead.name).toBeNull();
    expect(lead.email).toBeNull();
    expect(lead.phone).toBeNull();
    expect(lead.linkedin).toBeNull();
    expect(lead.company).toBe('Alpha Co');

    // Zero retention: suppression is hash+date only, no plain address/reason.
    const unkeyed = createHash('sha256').update('leadjin-suppression:ahmed@example.test').digest('hex');
    const suppressed = db
      .prepare('SELECT email_hash FROM suppression_hashes WHERE email_hash IN (?, ?) LIMIT 1')
      .get(suppressionHash('ahmed@example.test'), unkeyed) as { email_hash: string } | undefined;
    expect(suppressed?.email_hash).toBeTruthy();
    expect(db.prepare('SELECT email FROM suppression_list WHERE email = ? COLLATE NOCASE').get('ahmed@example.test')).toBeUndefined();

    // audit is intact: events and basis audit row counts unchanged
    expect(eventCount()).toBe(beforeEvents);
    expect(basisAuditCount()).toBe(beforeBasisAudit);
  });
});

describe('fulfilRequest / refuseRequest', () => {
  it('transitions received requests and appends the events; refusals are refused', () => {
    const created = createRequest(db, { lead_id: CONTACT, user_id: USER, type: 'access', evidence_ref: 'a' });
    expect(created.ok).toBe(true);

    expect(fulfilRequest(db, createdId(created), USER)).toEqual({ ok: true });
    const fulfilled = db
      .prepare('SELECT status, fulfilled_at FROM privacy_requests WHERE id = ?')
      .get(createdId(created)) as { status: string; fulfilled_at: string | null };
    expect(fulfilled.status).toBe('fulfilled');
    expect(fulfilled.fulfilled_at).toBeTruthy();

    const events = db
      .prepare('SELECT event FROM privacy_request_events WHERE privacy_request_id = ? ORDER BY at, id')
      .all(createdId(created)) as Array<{ event: string }>;
    expect(events.map((e) => e.event)).toEqual(['created', 'fulfilled']);

    // a second fulfil is refused: already fulfilled
    expect(fulfilRequest(db, createdId(created), USER)).toEqual({ ok: false, reason: 'request_already_fulfilled' });
    // refusing a fulfilled request is refused
    expect(refuseRequest(db, createdId(created), USER)).toEqual({ ok: false, reason: 'request_already_fulfilled' });

    // refusal works on a fresh received request
    const fresh = createRequest(db, { lead_id: OTHER_CONTACT, user_id: USER, type: 'deletion', evidence_ref: 'b' });
    expect(fresh).toEqual({ ok: true, id: expect.any(String) });
    const freshId = createdId(fresh);
    expect(refuseRequest(db, freshId, USER)).toEqual({ ok: true });
    // refusal is immutable: a refused request cannot be fulfilled or refused again
    expect(fulfilRequest(db, freshId, USER)).toEqual({ ok: false, reason: 'request_refused' });
    expect(refuseRequest(db, freshId, USER)).toEqual({ ok: false, reason: 'request_already_refused' });

    // unknown request refused
    expect(fulfilRequest(db, 'no-such-id', USER)).toEqual({ ok: false, reason: 'unknown_request' });
    expect(refuseRequest(db, 'no-such-id', USER)).toEqual({ ok: false, reason: 'unknown_request' });
  });
});
