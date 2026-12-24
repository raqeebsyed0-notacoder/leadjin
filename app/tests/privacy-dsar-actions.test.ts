/// <reference path="../src/types/better-sqlite3.d.ts" />
/**
 * privacy-dsar-actions.test.ts — the G8 DSAR actions over the HTTP surface.
 *
 * Regression for "a privacy request can be marked fulfilled with no data
 * changed". Before the fix the only mutation route was
 * POST /api/privacy/requests/:id/fulfil, which sets status='fulfilled' and
 * touches no data. These tests drive the owner-scoped action routes through
 * the real server (started by tests/global-setup.ts with the throwaway
 * database) and assert the data:
 *
 *   1. the owner's correction writes the person field;
 *   2. the owner's deletion scrubs the person row and tombstones the basis;
 *   3. another tenant gets 404 on every action and cannot change the row;
 *   4. a refusal closes the request as `refused` and changes no data.
 *
 * The basis row a deletion needs is the app's own consent row (pdplGate),
 * inserted through the service against the same harness database the server
 * opened, exactly as tests/tenant-isolation-b.test.ts does for its fixtures.
 */

import { describe, it, expect } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { resolve } from 'path';

import { recordBasis } from '../src/services/pdplGate.js';
import { suppressionHash } from '../src/services/suppressionGate.js';
import { createHash } from 'node:crypto';

/**
 * Same database resolution as tests/global-setup.ts: the server is started
 * with (TEST_DB_PATH || the throwaway fixture), never a private scratch path.
 */
const DB_PATH = (process.env.LEADJIN_TEST_DB_PATH || process.env.TEST_DB_PATH)
  ? resolve((process.env.LEADJIN_TEST_DB_PATH || process.env.TEST_DB_PATH) as string)
  : resolve(__dirname, '../data/test-gate1.db');

const API_URL = process.env.LEADJIN_TEST_API_URL || process.env.API_URL || 'http://localhost:3703';

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

type Session = { token: string; id: number; email: string };

async function register(): Promise<Session> {
  const email = `dsar_${unique()}@example.test`;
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

/** A lead through the real write path, with a person row on it. */
async function createLead(token: string, marker: string): Promise<string> {
  const leadId = `dsar-lead-${marker}`;
  const res = await request(API_URL)
    .post('/api/leads/sync')
    .set(auth(token))
    .send({
      leads: [
        {
          lead_id: leadId,
          name: `A ${marker}`,
          title: 'CTO',
          company: `Acme ${marker}`,
          email: `a-${marker}@example.test`,
          lead_score: 70,
        },
      ],
    });
  expect(res.status, `lead sync -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  return leadId;
}

/**
 * The consent basis a deletion tombstones. Without it deleteData has nothing
 * to withdraw, which is the service's contract (pdplGate.withdrawConsent
 * refuses with no_basis) — so the test gives the lead a real basis first.
 */
function seedBasis(leadId: string, marker: string): void {
  const db = new Database(DB_PATH);
  try {
    const result = recordBasis(db, {
      contact_id: leadId,
      basis: 'given',
      consent_at: '2026-01-01T00:00:00Z',
      evidence_ref: `https://example.test/optin/${marker}`,
      sender_identity: 'LEADJIN | CR 0000000001 | Riyadh',
      arabic_notice: 'أنت تتلقى هذه الرسالة بموافقتك.',
    });
    expect(result.ok, `recordBasis -> ${JSON.stringify(result)}`).toBe(true);
  } finally {
    db.close();
  }
}

function openDb(): Database.Database {
  return new Database(DB_PATH);
}

function readLead(leadId: string): Record<string, any> {
  const db = openDb();
  try {
    return db.prepare('SELECT * FROM leads WHERE lead_id = ?').get(leadId) as Record<string, any>;
  } finally {
    db.close();
  }
}

function readRequest(id: string): Record<string, any> {
  const db = openDb();
  try {
    return db.prepare('SELECT * FROM privacy_requests WHERE id = ?').get(id) as Record<string, any>;
  } finally {
    db.close();
  }
}

function readBasis(leadId: string): { withdrawn_at: string | null; withdrawn_action: string | null } {
  const db = openDb();
  try {
    return db
      .prepare('SELECT withdrawn_at, withdrawn_action FROM outreach_basis WHERE contact_id = ?')
      .get(leadId) as { withdrawn_at: string | null; withdrawn_action: string | null };
  } finally {
    db.close();
  }
}

// Zero retention: hash+date only, and no plain suppression row.
function readSuppression(email: string): { email_hash: string; plain: unknown } | undefined {
  const db = openDb();
  try {
    const unkeyed = createHash('sha256').update(`leadjin-suppression:${email.trim().toLowerCase()}`).digest('hex');
    const row = db
      .prepare('SELECT email_hash FROM suppression_hashes WHERE email_hash IN (?, ?) LIMIT 1')
      .get(suppressionHash(email), unkeyed) as { email_hash: string } | undefined;
    if (!row) return undefined;
    const plain = db.prepare('SELECT email FROM suppression_list WHERE email = ? COLLATE NOCASE').get(email);
    return { ...row, plain };
  } finally {
    db.close();
  }
}

/** Open a `correction` request as `token` on `leadId`; returns its id. */
async function openRequest(token: string, leadId: string, type: string): Promise<string> {
  const res = await request(API_URL)
    .post('/api/privacy/requests')
    .set(auth(token))
    .send({ lead_id: leadId, type });
  expect(res.status, `open ${type} -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  expect(res.body?.id, 'createRequest must return an id').toBeTruthy();
  return res.body.id;
}

describe('G8 DSAR actions over HTTP', () => {
  it('1. the owner correction writes the person field', async () => {
    const A = await register();
    const marker = unique();
    const leadId = await createLead(A.token, marker);
    expect(readLead(leadId).name).toBe(`A ${marker}`);

    const requestId = await openRequest(A.token, leadId, 'correction');

    const res = await request(API_URL)
      .post(`/api/privacy/requests/${requestId}/correct`)
      .set(auth(A.token))
      .send({ updates: { name: `A corrected ${marker}` } });

    expect(res.status, `owner correct -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.fields).toEqual(['name']);
    expect(res.body.request_id).toBe(requestId);

    // The row changed, not just the request status.
    expect(readLead(leadId).name).toBe(`A corrected ${marker}`);
    // ...and the change is visible through the app's own read path.
    const report = await request(API_URL).get(`/api/privacy/access/${leadId}`).set(auth(A.token));
    expect(report.status).toBe(200);
    expect(report.body.person.name).toBe(`A corrected ${marker}`);
  });

  it('2. the owner deletion scrubs the person row and tombstones the basis', async () => {
    const A = await register();
    const marker = unique();
    const leadId = await createLead(A.token, marker);
    seedBasis(leadId, marker);
    expect(readLead(leadId).email).toBe(`a-${marker}@example.test`);

    const requestId = await openRequest(A.token, leadId, 'deletion');

    const res = await request(API_URL)
      .post(`/api/privacy/requests/${requestId}/delete`)
      .set(auth(A.token))
      .send({});

    expect(res.status, `owner delete -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.suppressed).toBe(true);
    expect(res.body.deleted_fields).toBeGreaterThan(0);

    const lead = readLead(leadId);
    expect(lead.name).toBeNull();
    expect(lead.email).toBeNull();
    expect(lead.phone).toBeNull();
    expect(lead.linkedin).toBeNull();
    // company is not a person field and survives the scrub.
    expect(lead.company).toBe(`Acme ${marker}`);
    expect(lead.do_not_contact).toBe(1);

    const basis = readBasis(leadId);
    expect(basis.withdrawn_at).toBeTruthy();
    expect(basis.withdrawn_action).toBe('dsar-deletion');

    const suppressed = readSuppression(`a-${marker}@example.test`);
    expect(suppressed?.email_hash).toBeTruthy();
    expect(suppressed?.plain).toBeUndefined();
  });

  it('3. another tenant gets 404 on every action and cannot change the row', async () => {
    const A = await register();
    const B = await register();
    const marker = unique();
    const leadId = await createLead(A.token, marker);
    seedBasis(leadId, marker);

    const requestId = await openRequest(A.token, leadId, 'correction');

    const attackCorrect = await request(API_URL)
      .post(`/api/privacy/requests/${requestId}/correct`)
      .set(auth(B.token))
      .send({ updates: { name: `B ${marker}` } });
    expect(
      attackCorrect.status,
      `B corrected A's request -> ${attackCorrect.status} ${JSON.stringify(attackCorrect.body)}`,
    ).toBe(404);

    const attackDelete = await request(API_URL)
      .post(`/api/privacy/requests/${requestId}/delete`)
      .set(auth(B.token))
      .send({});
    expect(
      attackDelete.status,
      `B deleted A's request -> ${attackDelete.status} ${JSON.stringify(attackDelete.body)}`,
    ).toBe(404);

    const attackRefuse = await request(API_URL)
      .post(`/api/privacy/requests/${requestId}/refuse`)
      .set(auth(B.token))
      .send({});
    expect(
      attackRefuse.status,
      `B refused A's request -> ${attackRefuse.status} ${JSON.stringify(attackRefuse.body)}`,
    ).toBe(404);

    // Nothing was read, written or closed: A's row is untouched and still open.
    expect(readLead(leadId).name).toBe(`A ${marker}`);
    expect(readRequest(requestId).status).toBe('received');
  });

  it('4. a refusal closes the request as refused and changes no data', async () => {
    const A = await register();
    const marker = unique();
    const leadId = await createLead(A.token, marker);

    const requestId = await openRequest(A.token, leadId, 'correction');

    const res = await request(API_URL)
      .post(`/api/privacy/requests/${requestId}/refuse`)
      .set(auth(A.token))
      .send({});

    expect(res.status, `owner refuse -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
    expect(res.body.ok).toBe(true);

    expect(readRequest(requestId).status).toBe('refused');
    // A refusal is not an action: the person row is untouched.
    expect(readLead(leadId).name).toBe(`A ${marker}`);

    // Refusal is immutable.
    const again = await request(API_URL)
      .post(`/api/privacy/requests/${requestId}/refuse`)
      .set(auth(A.token))
      .send({});
    expect(again.status, `second refuse -> ${again.status} ${JSON.stringify(again.body)}`).toBe(400);
    expect(again.body.error).toBe('request_already_refused');
  });
});