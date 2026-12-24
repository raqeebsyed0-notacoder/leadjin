/**
 * L4.6 — pre-crawl tenant scope, per-tenant caps, server-key entitlement.
 *
 * The real app is imported in-process against a temp DB and driven through
 * supertest: no listening server, no live DB. The provider HTTP boundary
 * (global fetch) is stubbed, so no real provider call can happen; the stub
 * returns one company entry whose domain resolves MX (google.com) and whose
 * person carries no email/phone, so no SMTP/WhatsApp network path runs.
 *
 * Caps under test (set in l4-6-offline.setup.ts, before server import):
 *   PRECRAWL_DAILY_TENANT_JOB_CEILING=3, PRECRAWL_MAX_CONCURRENT_PER_TENANT=1
 *
 * Gates (execution order is deliberate; tenant counters are cumulative):
 *   (a) tenant B acting on tenant A's crawl job (verify + harvest) is
 *       refused as not-found, indistinguishable from a missing job, and
 *       changes nothing (job row, usage rows, provider calls).
 *   (d) positive control: tenant B's legitimate crawl under the ceiling
 *       starts and completes, with spend attributed to B in the L4.2 ledger.
 *   (b) tenant A at the daily ceiling is refused with the 429 quota shape;
 *       no crawl row is written and nothing is spent.
 *   (e) burst: tenant B fires 3 concurrent starts; exactly 1 is admitted.
 *   (c) tenant C (authenticated, not admin, no server-key entitlement) is
 *       refused on start and cannot verify tenant A's job.
 *
 * Run: npx vitest run --config vitest.config.l4.6.json
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';

const ADMIN_SECRET = 'l4-6-admin-secret-do-not-use-in-prod';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'leadjin-l4-6-'));
const DB_PATH = path.join(TMP_DIR, 'test.db');
let app: any;
let db: Database.Database;
let A: { token: string; id: number };
let B: { token: string; id: number };
let C: { token: string; id: number };

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const adminAuth = (token: string) => ({ ...auth(token), 'x-admin-secret': ADMIN_SECRET });

let providerCalls = 0;
let fetchDelayMs = 0;

const CRAWL_CONTENT = JSON.stringify([
  {
    company: 'L46 Test Co',
    domain: 'google.com',
    person_name: 'Test Person',
    person_title: 'VP Sales',
    person_email: null,
  },
]);

function stubResponse(): Response {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-l46',
      object: 'chat.completion',
      created: 0,
      model: 'stub:free',
      choices: [{ index: 0, message: { role: 'assistant', content: CRAWL_CONTENT }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

async function register(prefix: string): Promise<{ token: string; id: number }> {
  const email = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.test`;
  const password = `pw-${Date.now()}-Ab9!`;
  const res = await request(app).post('/api/auth/register').send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  return { token: res.body.token as string, id: Number(res.body.user.id) };
}

async function waitFor(label: string, check: () => boolean, timeoutMs = 20000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function jobByCity(city: string): any {
  return db.prepare('SELECT * FROM crawl_jobs WHERE city = ?').get(city);
}

function usageCount(userId?: number): number {
  const row = userId === undefined
    ? db.prepare('SELECT COUNT(*) AS c FROM model_usage').get() as { c: number }
    : db.prepare('SELECT COUNT(*) AS c FROM model_usage WHERE user_id = ?').get(userId) as { c: number };
  return row.c;
}

const startCrawl = (who: { token: string; id: number }, city: string, admin = true) =>
  request(app)
    .post('/api/precrawl/start')
    .set(admin ? adminAuth(who.token) : auth(who.token))
    .send({ cities: [city], industries: ['L46 Industry'], delay_ms: 1 });

beforeAll(async () => {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_PATH = DB_PATH;
  process.env.PORT = '0';
  process.env.LEADJIN_ADMIN_SECRET = ADMIN_SECRET;
  process.env.USER_MODEL_API_KEY = '';

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
    const url = String(input?.url ?? input);
    if (url.includes('openrouter') || url.includes('/chat/completions')) {
      providerCalls += 1;
      if (fetchDelayMs > 0) await new Promise((r) => setTimeout(r, fetchDelayMs));
      return stubResponse();
    }
    // Any other outbound call (wa.me, LinkedIn, …) is refused offline.
    throw new Error(`offline stub: unexpected fetch to ${url}`);
  });

  const mod = await import('../server.js');
  app = mod.app;
  db = new Database(DB_PATH);

  A = await register('l46_tenant_a');
  B = await register('l46_tenant_b');
  C = await register('l46_tenant_c');
  // A and B are admins of their own tenants (entitled to the server key via
  // the admin gate); promote before first token use (the user cache is
  // populated on first authenticated request). C stays a plain user.
  db.prepare('UPDATE users SET is_admin = 1 WHERE id IN (?, ?)').run(A.id, B.id);
}, 60000);

afterAll(() => {
  vi.restoreAllMocks();
  db?.close();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

describe('L4.6 pre-crawl tenant scope and caps', () => {
  let jobA: any;

  it('(a) tenant B acting on tenant A job is refused as not-found and changes nothing', async () => {
    const started = await startCrawl(A, 'L46-A-City-1');
    expect(started.status, `A start -> ${started.status} ${JSON.stringify(started.body)}`).toBe(200);
    await waitFor('A job done', () => jobByCity('L46-A-City-1')?.status === 'done');
    jobA = jobByCity('L46-A-City-1');
    expect(jobA).toBeTruthy();

    const snapshot = {
      job: db.prepare('SELECT * FROM crawl_jobs WHERE id = ?').get(jobA.id),
      usage: usageCount(),
      providerCalls,
    };

    // Foreign verify → 404, indistinguishable from missing.
    const foreignVerify = await request(app)
      .post('/api/precrawl/verify')
      .set(auth(B.token))
      .send({ job_id: jobA.id, batch_size: 10 });
    expect(foreignVerify.status, `B verify foreign -> ${foreignVerify.status}`).toBe(404);

    const missingVerify = await request(app)
      .post('/api/precrawl/verify')
      .set(auth(B.token))
      .send({ job_id: 999999, batch_size: 10 });
    expect(missingVerify.status).toBe(404);
    expect(missingVerify.body).toEqual(foreignVerify.body);

    // Foreign harvest → 404, indistinguishable from missing.
    const foreignHarvest = await request(app)
      .get(`/api/precrawl/harvest?job_id=${jobA.id}`)
      .set(auth(B.token));
    expect(foreignHarvest.status, `B harvest foreign -> ${foreignHarvest.status}`).toBe(404);

    const missingHarvest = await request(app)
      .get('/api/precrawl/harvest?job_id=999999')
      .set(auth(B.token));
    expect(missingHarvest.status).toBe(404);
    expect(missingHarvest.body).toEqual(foreignHarvest.body);

    // Nothing changed: job row identical, no usage written, no provider call.
    expect(db.prepare('SELECT * FROM crawl_jobs WHERE id = ?').get(jobA.id)).toEqual(snapshot.job);
    expect(usageCount()).toBe(snapshot.usage);
    expect(providerCalls).toBe(snapshot.providerCalls);

    // The owner can verify and harvest its own job.
    const ownVerify = await request(app)
      .post('/api/precrawl/verify')
      .set(auth(A.token))
      .send({ job_id: jobA.id, batch_size: 10 });
    expect(ownVerify.status, `A verify own -> ${ownVerify.status} ${JSON.stringify(ownVerify.body)}`).toBe(200);

    const ownHarvest = await request(app)
      .get(`/api/precrawl/harvest?job_id=${jobA.id}`)
      .set(auth(A.token));
    expect(ownHarvest.status, `A harvest own -> ${ownHarvest.status}`).toBe(200);
    expect(ownHarvest.body.people.length).toBeGreaterThan(0);

    // An over-max verify batch is refused outright (400), never clamped silently.
    const bigVerify = await request(app)
      .post('/api/precrawl/verify')
      .set(auth(A.token))
      .send({ job_id: jobA.id, batch_size: 101 });
    expect(bigVerify.status, `oversized verify -> ${bigVerify.status}`).toBe(400);
  });

  it('(d) positive control: a legitimate crawl under the ceiling starts, completes, and is attributed to the caller', async () => {
    const callsBefore = providerCalls;
    const started = await startCrawl(B, 'L46-B-City-1');
    expect(started.status, `B start -> ${started.status} ${JSON.stringify(started.body)}`).toBe(200);
    await waitFor('B job done', () => jobByCity('L46-B-City-1')?.status === 'done');

    const jobB = jobByCity('L46-B-City-1');
    expect(jobB.companies_found).toBeGreaterThanOrEqual(1);
    expect(providerCalls).toBeGreaterThan(callsBefore);

    // Spend is attributed to B (user + tenant) in the L4.2 ledger — the
    // server-key call went through the same budget path, not around it.
    const rows = db.prepare('SELECT * FROM model_usage WHERE user_id = ?').all(B.id) as any[];
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.some((r) => r.status === 'recorded' && r.tenant_id !== null)).toBe(true);
  });

  it('(b) exceeding the per-tenant daily ceiling refuses with the quota error, writes no crawl row, spends nothing', async () => {
    // A today: job 1 (test a) + own verify op (test a) = 2 of ceiling 3.
    // One more start fits exactly; the next must be refused.
    const second = await startCrawl(A, 'L46-A-City-2');
    expect(second.status, `A second start -> ${second.status} ${JSON.stringify(second.body)}`).toBe(200);
    await waitFor('A second job done', () => jobByCity('L46-A-City-2')?.status === 'done');

    const jobsBefore = db.prepare('SELECT COUNT(*) AS c FROM crawl_jobs').get() as { c: number };
    const usageBefore = usageCount();
    const callsBefore = providerCalls;

    const refused = await startCrawl(A, 'L46-A-City-3');
    expect(refused.status, `over-ceiling start -> ${refused.status} ${JSON.stringify(refused.body)}`).toBe(429);
    expect(refused.body.error).toMatch(/quota exceeded/);
    expect(refused.body.limit).toBe(3);
    expect(typeof refused.body.used).toBe('number');

    expect(db.prepare('SELECT COUNT(*) AS c FROM crawl_jobs').get()).toEqual(jobsBefore);
    expect(jobByCity('L46-A-City-3')).toBeUndefined();
    expect(usageCount()).toBe(usageBefore);
    expect(providerCalls).toBe(callsBefore);
  });

  it('(e) concurrency cap holds under a burst: exactly one of three concurrent starts is admitted', async () => {
    // B today: 1 job (test d) of ceiling 3, so exactly one 1-job burst
    // start fits the daily ceiling; the concurrency cap (1) is the binding
    // constraint for the other two.
    fetchDelayMs = 500;
    try {
      const results = await Promise.all([
        startCrawl(B, 'L46-B-Burst-1'),
        startCrawl(B, 'L46-B-Burst-2'),
        startCrawl(B, 'L46-B-Burst-3'),
      ]);
      const admitted = results.filter((r) => r.status === 200);
      const refused = results.filter((r) => r.status === 429);
      expect(admitted).toHaveLength(1);
      expect(refused).toHaveLength(2);
      for (const r of refused) {
        expect(r.body.error).toMatch(/concurrency|quota/);
      }
    } finally {
      fetchDelayMs = 0;
    }
    await waitFor('burst job done', () =>
      ['L46-B-Burst-1', 'L46-B-Burst-2', 'L46-B-Burst-3'].some((c) => jobByCity(c)?.status === 'done'),
    );
    const written = ['L46-B-Burst-1', 'L46-B-Burst-2', 'L46-B-Burst-3'].filter((c) => jobByCity(c));
    expect(written).toHaveLength(1);
  });

  it('(c) a caller with no entitlement to the server key is refused, not served', async () => {
    const usageBefore = usageCount();
    const callsBefore = providerCalls;
    const jobsBefore = db.prepare('SELECT COUNT(*) AS c FROM crawl_jobs').get() as { c: number };

    // Start spends the server key: non-admin C is refused by the admin gate.
    const start = await startCrawl(C, 'L46-C-City-1', false);
    expect(start.status, `C start -> ${start.status} ${JSON.stringify(start.body)}`).toBe(403);

    const startWithSecret = await request(app)
      .post('/api/precrawl/start')
      .set(adminAuth(C.token))
      .send({ cities: ['L46-C-City-2'], industries: ['L46 Industry'] });
    expect(startWithSecret.status).toBe(403);

    // Verify on another tenant's job: refused as not-found, never served.
    const verify = await request(app)
      .post('/api/precrawl/verify')
      .set(auth(C.token))
      .send({ job_id: jobA.id, batch_size: 10 });
    expect(verify.status, `C verify foreign -> ${verify.status}`).toBe(404);

    expect(db.prepare('SELECT COUNT(*) AS c FROM crawl_jobs').get()).toEqual(jobsBefore);
    expect(usageCount()).toBe(usageBefore);
    expect(providerCalls).toBe(callsBefore);
  });
});
