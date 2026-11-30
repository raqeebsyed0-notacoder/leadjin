/** pdpl-reach.test.ts — acceptance tests for the 'reach' first-touch channel.
 *  Founder ruling (OUTREACH-RULE.md): a contact found by public research ('found'
 *  basis) gets exactly ONE first touch that asks permission to send details ('reach').
 *  All tests use an in-memory database; no live DB, no network, no secrets.
 */

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertSendAllowed,
  checkSendAllowed,
  ensureConsentSchema,
  recordBasis,
  releaseReach,
  withdrawConsent,
} from '../src/services/pdplGate.js';

let db: Database.Database;

const reachNotice = 'أنت تتلقى هذه الرسالة بموافقتك. يمكنك إلغاء الاشتراك في أي وقت.';

const foundBasis = {
  contact_id: 'lead-1',
  basis: 'found' as const,
  evidence_ref: 'https://example.org/research/linkedin-2026-11-29',
  discovered_at: '2026-11-29T08:00:00Z',
  sender_identity: 'LEADJIN | CR 1234567890 | Riyadh',
  arabic_notice: reachNotice,
};

const givenBasis = {
  contact_id: 'lead-2',
  basis: 'given' as const,
  evidence_ref: 'https://example.org/optin/whatsapp-2026-11-28',
  consent_at: '2026-11-28T12:30:00Z',
  sender_identity: 'LEADJIN | CR 0987654321 | Riyadh',
  arabic_notice: reachNotice,
};

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE IF NOT EXISTS leads (
      lead_id TEXT PRIMARY KEY,
      name TEXT, title TEXT, company TEXT, email TEXT, phone TEXT,
      linkedin TEXT, twitter TEXT, website TEXT, industry TEXT,
      email_source TEXT, do_not_contact INTEGER DEFAULT 0,
      vision_2030_program TEXT, vision_2030_alignment TEXT, provenance_url TEXT
    );
  `);
  db.prepare(
    `INSERT INTO leads
       (lead_id, name, title, company, email, phone, linkedin, email_source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('lead-1', 'Ahmed Alpha', 'CEO', 'Alpha Co', 'ahmed@example.test', '+966****0001', 'linkedin.com/in/ahmed', 'website');
  db.prepare(
    `INSERT INTO leads
       (lead_id, name, title, company, email, phone, linkedin, email_source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('lead-2', 'Sara Beta', 'CTO', 'Beta Inc', 'sara@example.test', '+966****0002', 'linkedin.com/in/sara', 'email');
});

afterEach(() => {
  db.close();
});

describe('ensureConsentSchema', () => {
  it('adds the nullable reach_used_at column to the basis table', () => {
    ensureConsentSchema(db);
    const columns = db.prepare('PRAGMA table_info(outreach_basis)').all() as Array<{ name: string }>;
    const names = columns.map((column) => column.name);
    expect(names).toContain('reach_used_at');
    // a freshly recorded basis row starts without a reach stamp
    expect(recordBasis(db, { ...foundBasis, basis: 'found' })).toEqual({ ok: true, contact_id: 'lead-1' });
    const reach = db.prepare('SELECT reach_used_at FROM outreach_basis WHERE contact_id = ?').get('lead-1') as { reach_used_at: string | null };
    expect(reach.reach_used_at).toBeNull();
  });
});

describe('reach channel — exactly one first touch', () => {
  it('allows found + reach the first time', () => {
    expect(recordBasis(db, { ...foundBasis, basis: 'found' })).toEqual({ ok: true, contact_id: 'lead-1' });
    expect(assertSendAllowed(db, 'lead-1', 'reach')).toEqual({ allowed: true });
    // stamped: reach_used_at is now set
    const stamped = db.prepare('SELECT reach_used_at FROM outreach_basis WHERE contact_id = ?').get('lead-1') as { reach_used_at: string | null };
    expect(stamped.reach_used_at).toBeTruthy();
  });

  it('refuses found + reach the second time with reach_already_used', () => {
    expect(recordBasis(db, { ...foundBasis, basis: 'found' })).toEqual({ ok: true, contact_id: 'lead-1' });
    assertSendAllowed(db, 'lead-1', 'reach'); // stamps it
    expect(assertSendAllowed(db, 'lead-1', 'reach')).toEqual({ allowed: false, reason: 'reach_already_used' });
  });

  it('refuses found + email (channel_not_permitted)', () => {
    expect(recordBasis(db, { ...foundBasis, basis: 'found' })).toEqual({ ok: true, contact_id: 'lead-1' });
    expect(assertSendAllowed(db, 'lead-1', 'email')).toEqual({ allowed: false, reason: 'channel_not_permitted' });
    expect(assertSendAllowed(db, 'lead-1', 'whatsapp')).toEqual({ allowed: false, reason: 'channel_not_permitted' });
  });

  it('allows given + email only', () => {
    expect(recordBasis(db, givenBasis)).toEqual({ ok: true, contact_id: 'lead-2' });
    expect(assertSendAllowed(db, 'lead-2', 'email')).toEqual({ allowed: true });
    expect(assertSendAllowed(db, 'lead-2', 'EMAIL')).toEqual({ allowed: true });
    expect(assertSendAllowed(db, 'lead-2', 'reach')).toEqual({ allowed: false, reason: 'channel_not_permitted' });
  });

  it('refuses given + reach (channel_not_permitted)', () => {
    expect(recordBasis(db, givenBasis)).toEqual({ ok: true, contact_id: 'lead-2' });
    expect(assertSendAllowed(db, 'lead-2', 'reach')).toEqual({ allowed: false, reason: 'channel_not_permitted' });
    expect(assertSendAllowed(db, 'lead-2', 'email')).toEqual({ allowed: true });
  });

  it('refuses found + reach when consent is withdrawn', () => {
    expect(recordBasis(db, { ...foundBasis, basis: 'found' })).toEqual({ ok: true, contact_id: 'lead-1' });
    expect(withdrawConsent(db, 'lead-1', 'founder-request')).toEqual({ ok: true, deleted_fields: expect.any(Number) });
    expect(assertSendAllowed(db, 'lead-1', 'reach')).toEqual({ allowed: false, reason: 'consent_withdrawn' });
  });

  it('refuses found + reach when arabic_notice is missing', () => {
    expect(recordBasis(db, { ...foundBasis, basis: 'found' })).toEqual({ ok: true, contact_id: 'lead-1' });
    db.prepare("UPDATE outreach_basis SET arabic_notice = '' WHERE contact_id = ?").run('lead-1');
    expect(assertSendAllowed(db, 'lead-1', 'reach')).toEqual({ allowed: false, reason: 'missing_arabic_notice' });
  });
});

describe('read-only check never consumes the single reach', () => {
  it('checkSendAllowed answers repeatedly without stamping', () => {
    expect(recordBasis(db, { ...foundBasis, basis: 'found' })).toEqual({ ok: true, contact_id: 'lead-1' });
    // a UI pre-check (GET /api/pdpl/check) must be free and repeatable
    expect(checkSendAllowed(db, 'lead-1', 'reach')).toEqual({ allowed: true });
    expect(checkSendAllowed(db, 'lead-1', 'reach')).toEqual({ allowed: true });
    const row = db.prepare('SELECT reach_used_at FROM outreach_basis WHERE contact_id = ?').get('lead-1') as { reach_used_at: string | null };
    expect(row.reach_used_at).toBeNull();
    // the real send still gets the one touch
    expect(assertSendAllowed(db, 'lead-1', 'reach')).toEqual({ allowed: true });
    expect(checkSendAllowed(db, 'lead-1', 'reach')).toEqual({ allowed: false, reason: 'reach_already_used' });
  });

  it('allows one reach over email (reach-email) and refuses the second', () => {
    expect(recordBasis(db, { ...foundBasis, basis: 'found' })).toEqual({ ok: true, contact_id: 'lead-1' });
    expect(checkSendAllowed(db, 'lead-1', 'reach-email')).toEqual({ allowed: true });
    expect(assertSendAllowed(db, 'lead-1', 'reach-email')).toEqual({ allowed: true });
    // the WhatsApp reach and the email reach are the same single touch
    expect(assertSendAllowed(db, 'lead-1', 'reach')).toEqual({ allowed: false, reason: 'reach_already_used' });
    // a found contact still may never be mailed as 'email'
    expect(assertSendAllowed(db, 'lead-1', 'email')).toEqual({ allowed: false, reason: 'channel_not_permitted' });
  });

  it('releaseReach gives the reach back after a transport failure', () => {
    expect(recordBasis(db, { ...foundBasis, basis: 'found' })).toEqual({ ok: true, contact_id: 'lead-1' });
    expect(assertSendAllowed(db, 'lead-1', 'reach')).toEqual({ allowed: true });
    expect(assertSendAllowed(db, 'lead-1', 'reach')).toEqual({ allowed: false, reason: 'reach_already_used' });
    releaseReach(db, 'lead-1'); // the bridge refused the message
    expect(assertSendAllowed(db, 'lead-1', 'reach')).toEqual({ allowed: true });
  });
});
