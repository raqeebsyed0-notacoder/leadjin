/**
 * L1.2 — Admin gate on Jin Telegram send and pre-crawl start, batch cap, and
 * per-user enrichment status scoping (LJ-038, LJ-042).
 *
 * The real app is imported in-process against a temp DB and driven through
 * supertest: no listening server and no shared runtime DB. The enrichment
 * queue lives in the app process, so the test enqueues a real item for user A
 * through the same engine module and then asserts B cannot read it.
 *
 * Run: npx vitest run tests/l1-2-admin-gate.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { enqueueEnrichment } from '../src/services/enrichmentEngine.js';

const ADMIN_SECRET = 'l1-2-admin-secret-do-not-use-in-prod';

// Keep the background enrichment deterministic and offline: the real
// enrichLead is replaced, but getQueueItem/enqueueEnrichment stay real so the
// queue and the HTTP route share the same in-memory state.
vi.mock('../src/services/enrichmentEngine.js', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    enrichLead: async (input: any) => ({
      leadId: input.leadId,
      email: null,
      emailConfidence: 0,
      emailSource: 'test',
      phone: null,
      phoneType: null,
      phoneSource: null,
      whatsappVerified: false,
      linkedinUrl: null,
      companyXHandle: null,
      companySnapchat: null,
      companyTiktok: null,
      confidenceLabel: '? Unverified',
      layersUsed: ['test'],
      durationMs: 0,
      enrichedAt: new Date().toISOString(),
    }),
  };
});

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'leadjin-l1-2-'));
const DB_PATH = path.join(TMP_DIR, 'test.db');
let app: any;
let db: Database.Database;
let A: { token: string; id: number };
let B: { token: string; id: number };

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const adminAuth = (token: string) => ({ ...auth(token), 'x-admin-secret': ADMIN_SECRET });

async function register(prefix: string): Promise<{ token: string; id: number }> {
  const email = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.test`;
  const password = `pw-${Date.now()}-Ab9!`;
  const res = await request(app).post('/api/auth/register').send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  return { token: res.body.token as string, id: Number(res.body.user.id) };
}

beforeAll(async () => {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_PATH = DB_PATH;
  process.env.PORT = '0';
  process.env.LEADJIN_ADMIN_SECRET = ADMIN_SECRET;
  process.env.USER_MODEL_API_KEY = '';
  const mod = await import('../server.js');
  app = mod.app;
  db = new Database(DB_PATH);

  A = await register('l12_admin');
  B = await register('l12_user');
  // Promote A before its first authenticated request: getUserFromTokenCached
  // caches the user row per token, so the update must land before the cache
  // entry exists.
  db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(A.id);
}, 30000);

afterAll(() => {
  db?.close();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

describe('L1.2 — admin gate, batch cap, and enrichment status scoping', () => {
  it('POST /api/jin/telegram/send returns 403 ADMIN_REQUIRED for a non-admin, with or without the secret', async () => {
    const noSecret = await request(app)
      .post('/api/jin/telegram/send')
      .set(auth(B.token))
      .send({ text: 'non-admin send' });
    expect(noSecret.status, `non-admin telegram send -> ${noSecret.status} ${JSON.stringify(noSecret.body)}`).toBe(403);
    expect(noSecret.body.code).toBe('ADMIN_REQUIRED');

    const withSecret = await request(app)
      .post('/api/jin/telegram/send')
      .set(adminAuth(B.token))
      .send({ text: 'non-admin send with secret' });
    expect(withSecret.status, `non-admin telegram send with secret -> ${withSecret.status} ${JSON.stringify(withSecret.body)}`).toBe(403);
    expect(withSecret.body.code).toBe('ADMIN_REQUIRED');
  });

  it('POST /api/precrawl/start returns 403 ADMIN_REQUIRED for a non-admin', async () => {
    const noSecret = await request(app)
      .post('/api/precrawl/start')
      .set(auth(B.token))
      .send({ cities: ['Riyadh'], industries: ['Software'] });
    expect(noSecret.status, `non-admin precrawl start -> ${noSecret.status} ${JSON.stringify(noSecret.body)}`).toBe(403);
    expect(noSecret.body.code).toBe('ADMIN_REQUIRED');

    const withSecret = await request(app)
      .post('/api/precrawl/start')
      .set(adminAuth(B.token))
      .send({ cities: ['Riyadh'], industries: ['Software'] });
    expect(withSecret.status, `non-admin precrawl start with secret -> ${withSecret.status} ${JSON.stringify(withSecret.body)}`).toBe(403);
    expect(withSecret.body.code).toBe('ADMIN_REQUIRED');
  });

  it('an admin passes the gate, and an oversized precrawl batch gets 400 PRECRAWL_BATCH_TOO_LARGE', async () => {
    // Positive control: the admin token clears the gate and reaches validation.
    // No chat id is a 400, not a 403, so nothing is sent.
    const adminSend = await request(app)
      .post('/api/jin/telegram/send')
      .set(adminAuth(A.token))
      .send({});
    expect(adminSend.status, `admin telegram send without chat_id -> ${adminSend.status} ${JSON.stringify(adminSend.body)}`).toBe(400);
    expect(adminSend.body.error).toBe('chat_id is required');

    const oversized = await request(app)
      .post('/api/precrawl/start')
      .set(adminAuth(A.token))
      .send({
        cities: Array.from({ length: 10 }, (_, i) => `City ${i}`),
        industries: Array.from({ length: 10 }, (_, i) => `Industry ${i}`),
      });
    expect(oversized.status, `oversized precrawl start -> ${oversized.status} ${JSON.stringify(oversized.body)}`).toBe(400);
    expect(oversized.body.code).toBe('PRECRAWL_BATCH_TOO_LARGE');
    expect(oversized.body.requested_jobs).toBe(100);
    expect(oversized.body.max_jobs).toBe(50);
  });

  it('GET /api/enrichment/status/:id is scoped to the caller: owners see their item, the other user gets 404 without their data', async () => {
    const aMarker = `l12-a-lead-${Date.now()}`;
    const bMarker = `l12-b-lead-${Date.now()}`;

    const syncA = await request(app)
      .post('/api/leads/sync')
      .set(auth(A.token))
      .send({
        leads: [
          {
            lead_id: aMarker,
            name: 'A Lead Name',
            title: 'CTO',
            company: 'Acme Private',
            email: `${aMarker}@example.test`,
            lead_score: 70,
          },
        ],
      });
    expect(syncA.status, `A lead sync -> ${syncA.status} ${JSON.stringify(syncA.body)}`).toBe(200);

    const syncB = await request(app)
      .post('/api/leads/sync')
      .set(auth(B.token))
      .send({
        leads: [
          {
            lead_id: bMarker,
            name: 'B Lead Name',
            title: 'CTO',
            company: 'Beta Private',
            email: `${bMarker}@example.test`,
            lead_score: 70,
          },
        ],
      });
    expect(syncB.status, `B lead sync -> ${syncB.status} ${JSON.stringify(syncB.body)}`).toBe(200);

    // Enqueue a real queue item for each user's lead through the app's engine.
    await enqueueEnrichment({ name: 'A Lead Name', company: 'Acme Private', leadId: aMarker });
    await enqueueEnrichment({ name: 'B Lead Name', company: 'Beta Private', leadId: bMarker });

    const ownA = await request(app).get(`/api/enrichment/status/${aMarker}`).set(auth(A.token));
    expect(ownA.status, `owner A enrichment status -> ${ownA.status} ${JSON.stringify(ownA.body)}`).toBe(200);
    expect(ownA.body.leadId).toBe(aMarker);
    expect(ownA.body.input?.company ?? ownA.body.company).toContain('Acme Private');

    const ownB = await request(app).get(`/api/enrichment/status/${bMarker}`).set(auth(B.token));
    expect(ownB.status, `owner B enrichment status -> ${ownB.status} ${JSON.stringify(ownB.body)}`).toBe(200);
    expect(ownB.body.leadId).toBe(bMarker);
    expect(ownB.body.input?.company ?? ownB.body.company).toContain('Beta Private');

    const foreignAB = await request(app).get(`/api/enrichment/status/${aMarker}`).set(auth(B.token));
    expect(foreignAB.status, `B reading A enrichment status -> ${foreignAB.status} ${JSON.stringify(foreignAB.body)}`).toBe(404);
    expect(JSON.stringify(foreignAB.body)).not.toContain(aMarker);
    expect(JSON.stringify(foreignAB.body)).not.toContain('Acme Private');

    const foreignBA = await request(app).get(`/api/enrichment/status/${bMarker}`).set(auth(A.token));
    expect(foreignBA.status, `A reading B enrichment status -> ${foreignBA.status} ${JSON.stringify(foreignBA.body)}`).toBe(404);
    expect(JSON.stringify(foreignBA.body)).not.toContain(bMarker);
    expect(JSON.stringify(foreignBA.body)).not.toContain('Beta Private');
  });
});