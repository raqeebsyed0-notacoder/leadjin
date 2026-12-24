/**
 * L9.10 — regression proofs for the three security-invariant fixes.
 *
 * Boots the real app in-process (LJ-010 harness: no listener, no port, no
 * live DB — a throwaway file DB in the OS temp dir) and drives the public
 * HTTP surface with supertest. The only seam is the generative client: the
 * classification must not call a provider in these tests, so userBrainClient is
 * mocked with a canned reply. Everything else — routing, auth, ownership,
 * the seed route, the webhook token check — is production code.
 *
 * Run: npx vitest run --config vitest.l9-10.config.ts
 * Env: NODE_ENV=test (default) or NODE_ENV=production for the second seed run.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const jinmodel = vi.hoisted(() => ({
  calls: 0 as number,
  payload: {
    category: 'INTERESTED',
    confidence: 90,
    suggestedResponse: "Let's book a demo.",
  } as Record<string, unknown>,
}));

vi.mock('../src/services/userBrainClient.js', async (importOriginal) => {
  const actual: any = await importOriginal();
  // Keep every real export; only the model call is answered locally so the
  // harness never touches a provider. The client stand-in exposes the one
  // member the classification path uses; other app code keeps the real
  // module exports (this factory must not call the real getJinModel, which in
  // production throws when no model is configured).
  const fakeClient = {
    models: {
      generateContent: async () => {
        jinmodel.calls += 1;
        return { text: JSON.stringify(jinmodel.payload) };
      },
    },
  };
  return { ...actual, getJinModel: () => fakeClient };
});

// Spy on the MCP module's timing-safe hex comparator so the webhook test can
// prove the route routes through it (not that it happens to be fast).
vi.mock('../src/mcp/credentials.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/mcp/credentials.js')>();
  return { ...actual, safeEqualHex: vi.fn(actual.safeEqualHex) };
});

const tmpDir = mkdtempSync(join(tmpdir(), 'l9-10-'));
const DB_PATH = join(tmpDir, 'harness.db');

process.env.DATABASE_PATH = DB_PATH;
process.env.FOUNDER_EMAIL = 'founder@leadjin.test';
process.env.LEADJIN_ADMIN_SECRET = 'l910-harness-admin-secret-0123456789';
process.env.API_KEY = 'l910-harness-api-key';
process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'harness-wa-verify-token';

const { app } = await import('../server.js');
const credentials = await import('../src/mcp/credentials.js');

const sha256Hex = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');

let db: Database.Database;

beforeAll(() => {
  db = new Database(DB_PATH);
  // Pre-existing schema gap, unrelated to L9.10: the classify route selects
  // users.full_name but no CREATE TABLE or migration in this tree adds that
  // column, so a fresh DB 500s before the handler body. Add it for the fixture
  // only; the app's own migrations are untouched and not part of this lane.
  db.exec('ALTER TABLE users ADD COLUMN full_name TEXT');
});

afterAll(() => {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

async function register(email: string): Promise<{ token: string; id: number }> {
  const res = await request(app).post('/api/auth/register').send({ email, password: 'password123' });
  expect(res.status, `register ${email} -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  const user = res.body?.user ?? {};
  expect(user.id, 'register must return the user id').toBeTruthy();
  return { token: res.body.token as string, id: Number(user.id) };
}

function insertLead(userId: number, leadId: string, status = 'NEW'): void {
  db.prepare("INSERT INTO leads (lead_id, user_id, name, company, email, status) VALUES (?, ?, ?, ?, ?, ?)").run(
    leadId,
    userId,
    `Lead ${leadId}`,
    `Co ${leadId}`,
    `${leadId}@example.test`,
    status,
  );
}

function snapshot(leadId: string) {
  return db
    .prepare('SELECT lead_id, user_id, status, reply_category, outreach_status FROM leads WHERE lead_id = ?')
    .get(leadId);
}

function classify(token: string, leadId: string | number) {
  return request(app)
    .post('/api/classify-reply')
    .set(auth(token))
    .send({ emailBody: 'Thanks, I am interested in a demo.', originalOutreach: 'Hello', options: { lead_id: leadId } });
}

describe('L9.10 (a) cross-tenant classify-reply', () => {
  it('refuses another tenant lead with the unknown-id shape and writes nothing', async () => {
    const alice = await register(`alice-${Date.now()}@example.test`);
    const bob = await register(`bob-${Date.now()}@example.test`);
    insertLead(alice.id, 'alice-lead-1');
    const before = snapshot('alice-lead-1');

    const foreign = await classify(bob.token, 'alice-lead-1');
    expect(foreign.status, 'foreign lead must be refused').toBe(404);
    expect(foreign.body).toEqual({ error: 'Lead not found' });
    expect(snapshot('alice-lead-1'), 'foreign lead row must be unchanged').toEqual(before);
    expect(jinmodel.calls, 'no provider call for a foreign lead').toBe(0);

    const unknown = await classify(bob.token, 'lead-that-does-not-exist');
    expect(unknown.status, 'unknown id must match the foreign id status').toBe(foreign.status);
    expect(unknown.body, 'unknown id must match the foreign id body').toEqual(foreign.body);
  });

  it('(b) positive control: the caller own lead still processes', async () => {
    const alice = await register(`alice-own-${Date.now()}@example.test`);
    insertLead(alice.id, 'alice-own-1');
    const before = snapshot('alice-own-1');

    const res = await classify(alice.token, 'alice-own-1');
    expect(res.status).toBe(200);
    expect(res.body.intelligenceHub).toEqual({ processed: true, lead_id: 'alice-own-1' });
    expect(res.body.category).toBe('INTERESTED');
    const after = snapshot('alice-own-1');
    expect(after).not.toEqual(before);
    expect(after.reply_category).toBe('INTERESTED');

    // Variant: a JSON numeric lead_id must resolve to the same canonical TEXT
    // id and persist — 200 with processed:true and no write would be a defect.
    const aliceNum = await register(`alice-num-${Date.now()}@example.test`);
    insertLead(aliceNum.id, '5151');
    const beforeNum = snapshot('5151');

    const numeric = await classify(aliceNum.token, 5151);
    expect(numeric.status).toBe(200);
    expect(numeric.body.intelligenceHub).toEqual({ processed: true, lead_id: '5151' });
    expect(snapshot('5151')).not.toEqual(beforeNum);
    expect(snapshot('5151').reply_category).toBe('INTERESTED');
  });
});

describe('L9.10 (c) WhatsApp verify token uses the timing-safe helper', () => {
  const query = (token: string) =>
    request(app).get('/api/whatsapp/webhook').query({
      'hub.mode': 'subscribe',
      'hub.verify_token': token,
      'hub.challenge': 'challenge-123',
    });

  it('routes the comparison through safeEqualHex over sha256 hex digests', async () => {
    const spy = vi.mocked(credentials.safeEqualHex);
    spy.mockClear();

    const ok = await query('harness-wa-verify-token');
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('challenge-123');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(sha256Hex('harness-wa-verify-token'), sha256Hex('harness-wa-verify-token'));

    spy.mockClear();
    const bad = await query('wrong-token');
    expect(bad.status).toBe(403);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(sha256Hex('wrong-token'), sha256Hex('harness-wa-verify-token'));
  });
});

describe('L9.10 (d) demo seed is founder-only in every environment', () => {
  it('refuses a non-founder caller and mutates nothing', async () => {
    const bob = await register(`nonfounder-${Date.now()}@example.test`);
    insertLead(bob.id, 'bob-lead-1', 'OPEN');
    const before = snapshot('bob-lead-1');

    const res = await request(app).post('/api/test/seed').set(auth(bob.token));
    expect(res.status, 'non-founder must be refused').toBe(403);
    expect(res.body).toEqual({ error: 'Only founder can seed' });
    expect(snapshot('bob-lead-1'), 'non-founder seed must not touch their data').toEqual(before);
  });

  it('lets a founder seed and writes the case study to the founder', async () => {
    const founder = await register('founder@leadjin.test');
    const res = await request(app).post('/api/test/seed').set(auth(founder.token));
    expect(res.status, 'founder seed must succeed').toBe(200);
    const rows = db.prepare('SELECT COUNT(*) AS c FROM leads WHERE user_id = ?').get(founder.id) as { c: number };
    expect(rows.c).toBeGreaterThan(0);
  });
});