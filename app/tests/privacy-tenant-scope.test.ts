/**
 * L1.12 — privacy-request tenant scope: five proofs.
 *
 * Every proof drives the real HTTP routes through in-process supertest against
 * a temp copy of the product fixture database (no listener, no live DB, no
 * secret). The service-level assertions call the privacy service directly with
 * the caller's user id so the primitive itself is proven scoped, not just the
 * route guard in front of it.
 *
 * (a) tenant A fulfilling tenant B's request id -> 404, B's request unchanged;
 * (b) tenant A fulfilling its own request -> 200 and the row fulfilled;
 * (c) list and status return only the caller's rows (including a request row
 *     on the caller's lead that belongs to another tenant);
 * (d) no admin bypass: anonymous 401, admin secret with a non-admin session
 *     still 404, no admin privacy route exists;
 * (e) a foreign id and a missing id are the same status, body and content type.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { correctData, deleteData, refuseRequest, fulfilRequest } from '../src/services/privacyRequests.js';
import { ADMIN_SECRET } from './admin-secret';

const FIXTURE_DB = resolve(__dirname, '../data/test-gate1.db');

let app: any;
let db: Database.Database;
let workDir: string;

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

type Session = { token: string; id: number; email: string };

async function register(): Promise<Session> {
  const email = `l112_${unique()}@example.test`;
  const password = `pw-${unique()}-Ab9!`;
  const res = await request(app).post('/api/auth/register').send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  const token = res.body?.token;
  expect(token, 'register must return a token').toBeTruthy();
  const me = await request(app).get('/api/auth/me').set(auth(token));
  const user = me.body?.user ?? me.body;
  expect(user?.id, '/api/auth/me must expose the user id').toBeTruthy();
  return { token, id: Number(user.id), email };
}

async function createLead(token: string, marker: string): Promise<string> {
  const leadId = `l112-lead-${marker}`;
  const res = await request(app)
    .post('/api/leads/sync')
    .set(auth(token))
    .send({
      leads: [
        {
          lead_id: leadId,
          name: `L112 ${marker}`,
          title: 'CTO',
          company: `L112 ${marker}`,
          email: `l112-${marker}@example.test`,
          lead_score: 70,
        },
      ],
    });
  expect(res.status, `lead sync -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  return leadId;
}

async function createRequest(token: string, leadId: string, type: string): Promise<string> {
  const res = await request(app)
    .post('/api/privacy/requests')
    .set(auth(token))
    .send({ lead_id: leadId, type });
  expect(res.status, `privacy request create -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  expect(res.body?.id, 'create must return a request id').toBeTruthy();
  return res.body.id as string;
}

function requestRow(id: string): any {
  return db
    .prepare('SELECT id, user_id, lead_id, type, status, fulfilled_at FROM privacy_requests WHERE id = ?')
    .get(id);
}

function leadName(leadId: string): string | null {
  return (db.prepare('SELECT name FROM leads WHERE lead_id = ?').get(leadId) as { name: string | null } | undefined)?.name ?? null;
}

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'lj-l1-12-'));
  const dbPath = join(workDir, 'test.db');
  copyFileSync(FIXTURE_DB, dbPath);
  process.env.DATABASE_PATH = dbPath;
  process.env.NODE_ENV = 'test';
  // ADMIN_SECRET (from ./admin-secret.js) has already set LEADJIN_ADMIN_SECRET
  // for the import below.
  ({ app } = await import('../server.js'));
  db = new Database(dbPath);
});

afterAll(() => {
  try { db?.close(); } catch { /* already closed */ }
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe('L1.12 privacy-request tenant scope', () => {
  it('(a) tenant A fulfilling tenant B\'s request id gets not-found and B\'s request stays unchanged', async () => {
    const A = await register();
    const B = await register();
    const aLead = await createLead(A.token, 'a1');
    const bLead = await createLead(B.token, 'b1');
    const reqA = await createRequest(A.token, aLead, 'access');
    const reqB = await createRequest(B.token, bLead, 'access');

    const byB = await request(app)
      .post(`/api/privacy/requests/${reqA}/fulfil`)
      .set(auth(B.token))
      .send({});
    const byA = await request(app)
      .post(`/api/privacy/requests/${reqB}/fulfil`)
      .set(auth(A.token))
      .send({});

    expect(byB.status, `B fulfilled A's request -> ${byB.status} ${JSON.stringify(byB.body)}`).toBe(404);
    expect(byA.status, `A fulfilled B's request -> ${byA.status} ${JSON.stringify(byA.body)}`).toBe(404);
    expect(byB.body).toEqual({ error: 'request_not_found' });
    expect(byA.body).toEqual({ error: 'request_not_found' });

    expect(String(requestRow(reqA).user_id)).toBe(String(A.id));
    expect(String(requestRow(reqB).user_id)).toBe(String(B.id));
    expect(requestRow(reqA)).toMatchObject({ status: 'received', fulfilled_at: null });
    expect(requestRow(reqB)).toMatchObject({ status: 'received', fulfilled_at: null });

    // The service primitive itself refuses a foreign id even when handed the
    // caller's user id: the scope is in the query, not only in the route.
    expect(fulfilRequest(db, reqB, String(A.id))).toEqual({ ok: false, reason: 'unknown_request' });
    expect(requestRow(reqB).status).toBe('received');
  });

  it('(b) tenant A fulfilling its own request succeeds', async () => {
    const A = await register();
    const aLead = await createLead(A.token, 'b2');
    const reqA = await createRequest(A.token, aLead, 'access');

    const own = await request(app)
      .post(`/api/privacy/requests/${reqA}/fulfil`)
      .set(auth(A.token))
      .send({});
    expect(own.status, `owner fulfil -> ${own.status} ${JSON.stringify(own.body)}`).toBe(200);
    expect(own.body).toEqual({ ok: true });
    expect(requestRow(reqA)).toMatchObject({ status: 'fulfilled' });
    expect(requestRow(reqA).fulfilled_at).toBeTruthy();

    // The already-fulfilled guard is intact.
    const again = await request(app)
      .post(`/api/privacy/requests/${reqA}/fulfil`)
      .set(auth(A.token))
      .send({});
    expect(again.status).toBe(400);
    expect(again.body).toEqual({ error: 'request_already_fulfilled' });
  });

  it('(c) list and status return only the caller\'s rows', async () => {
    const A = await register();
    const B = await register();
    const aLead = await createLead(A.token, 'c-a');
    const bLead = await createLead(B.token, 'c-b');
    const reqA = await createRequest(A.token, aLead, 'access');
    const reqB = await createRequest(B.token, bLead, 'access');

    const listA = await request(app).get('/api/privacy/requests').set(auth(A.token));
    const listB = await request(app).get('/api/privacy/requests').set(auth(B.token));
    expect(listA.status).toBe(200);
    expect(listB.status).toBe(200);
    const idsA = (listA.body.requests as Array<{ id: string }>).map((row) => row.id);
    const idsB = (listB.body.requests as Array<{ id: string }>).map((row) => row.id);
    expect(idsA).toContain(reqA);
    expect(idsA).not.toContain(reqB);
    expect(idsB).toContain(reqB);
    expect(idsB).not.toContain(reqA);

    // Status read: A's access report for A's lead returns A's request.
    const statusA = await request(app).get(`/api/privacy/access/${aLead}`).set(auth(A.token));
    expect(statusA.status).toBe(200);
    expect(statusA.body.request?.id ?? null).toBe(reqA);

    // A request row on A's lead that belongs to B (pre-scope/legacy shape)
    // must not be reachable by A through the status read.
    const foreign = `foreign-${unique()}`;
    db.prepare(
      `INSERT INTO privacy_requests (id, lead_id, user_id, type, status, requested_at, due_at, fulfilled_at, note, evidence_ref)
       VALUES (?, ?, ?, 'access', 'received', ?, ?, NULL, NULL, NULL)`,
    ).run(foreign, aLead, B.id, '2030-01-01T00:00:00.000Z', '2030-01-31T00:00:00.000Z');

    const statusA2 = await request(app).get(`/api/privacy/access/${aLead}`).set(auth(A.token));
    expect(statusA2.status).toBe(200);
    expect(statusA2.body.request?.id ?? null, `A's status read exposed ${statusA2.body.request?.id}`).toBe(reqA);
    expect(JSON.stringify(statusA2.body)).not.toContain(foreign);

    // B cannot read A's lead, and A cannot read B's lead.
    expect((await request(app).get(`/api/privacy/access/${aLead}`).set(auth(B.token))).status).toBe(404);
    expect((await request(app).get(`/api/privacy/access/${bLead}`).set(auth(A.token))).status).toBe(404);

    // The other mutations are scoped at the service too: A cannot correct,
    // delete or refuse B's request.
    const corrB = await createRequest(B.token, bLead, 'correction');
    const nameBefore = leadName(bLead);
    expect(correctData(db, { requestId: corrB, updates: { name: 'HACKED' } }, String(A.id))).toEqual({
      ok: false,
      reason: 'unknown_request',
    });
    expect(leadName(bLead)).toBe(nameBefore);

    const delB = await createRequest(B.token, bLead, 'deletion');
    expect(deleteData(db, delB, String(A.id))).toEqual({ ok: false, reason: 'unknown_request' });

    const refuseB = await createRequest(B.token, bLead, 'access');
    expect(refuseRequest(db, refuseB, String(A.id))).toEqual({ ok: false, reason: 'unknown_request' });
    expect(requestRow(refuseB).status).toBe('received');
  });

  it('(d) no admin bypass: anonymous 401, admin secret with a non-admin session still 404, no admin privacy route', async () => {
    const A = await register();
    const B = await register();
    const bLead = await createLead(B.token, 'd-b');
    const reqB = await createRequest(B.token, bLead, 'access');

    const anon = await request(app).post(`/api/privacy/requests/${reqB}/fulfil`).send({});
    expect(anon.status).toBe(401);

    const secretOnly = await request(app)
      .post(`/api/privacy/requests/${reqB}/fulfil`)
      .set(auth(A.token))
      .set('x-admin-secret', ADMIN_SECRET)
      .send({});
    expect(secretOnly.status, `secret-only fulfil -> ${secretOnly.status} ${JSON.stringify(secretOnly.body)}`).toBe(404);
    expect(secretOnly.body).toEqual({ error: 'request_not_found' });
    expect(requestRow(reqB).status).toBe('received');

    // There is no admin-only privacy fulfil route in the product; if one is
    // added later it must use requireAdmin and write an audit row naming the
    // admin, the target tenant and the request id.
    const adminRoute = await request(app)
      .post(`/api/admin/privacy/requests/${reqB}/fulfil`)
      .set(auth(A.token))
      .set('x-admin-secret', ADMIN_SECRET)
      .send({});
    expect(adminRoute.status).toBe(404);
  });

  it('(e) a foreign id and a missing id are indistinguishable', async () => {
    const A = await register();
    const B = await register();
    const aLead = await createLead(A.token, 'e-a');
    const bLead = await createLead(B.token, 'e-b');
    const reqA = await createRequest(A.token, aLead, 'access');
    const reqB = await createRequest(B.token, bLead, 'access');
    const missing = `no-such-${unique()}`;

    const foreignB = await request(app)
      .post(`/api/privacy/requests/${reqA}/fulfil`)
      .set(auth(B.token))
      .send({});
    const missingB = await request(app)
      .post(`/api/privacy/requests/${missing}/fulfil`)
      .set(auth(B.token))
      .send({});
    expect(foreignB.status).toBe(404);
    expect(missingB.status).toBe(404);
    expect(foreignB.body).toEqual(missingB.body);
    expect(foreignB.headers['content-type']).toBe(missingB.headers['content-type']);
    expect(requestRow(reqA).status).toBe('received');

    const foreignA = await request(app)
      .post(`/api/privacy/requests/${reqB}/fulfil`)
      .set(auth(A.token))
      .send({});
    const missingA = await request(app)
      .post(`/api/privacy/requests/${missing}/fulfil`)
      .set(auth(A.token))
      .send({});
    expect(foreignA.status).toBe(404);
    expect(missingA.status).toBe(404);
    expect(foreignA.body).toEqual(missingA.body);
    expect(foreignA.headers['content-type']).toBe(missingA.headers['content-type']);
    expect(requestRow(reqB).status).toBe('received');
  });
});