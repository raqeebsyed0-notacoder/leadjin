/**
 * Asynchronous harvest contract tests.
 *
 * The POST must answer 201 with a job id long before the pipeline finishes;
 * the GET tracks the persisted job and scopes it to its owner.
 *
 * Run with the temporary config (deleted after the run):
 *   npx vitest run --config vitest.harvest-async.config.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { reapStaleHarvestJobs, reserveHarvestQuota, refundHarvestQuota } from '../src/services/harvestJobs.js';

const mockPipeline = vi.hoisted(() => ({
  mode: 'ok' as 'ok' | 'throw',
  delayMs: 0,
  leads: [] as any[],
  calls: 0,
}));

vi.mock('../src/services/leadDiscoveryPipeline.js', () => ({
  runLeadDiscovery: async () => {
    if (mockPipeline.mode === 'throw') throw new Error('stub pipeline boom');
    if (mockPipeline.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, mockPipeline.delayMs));
    }
    mockPipeline.calls += 1;
    return { leads: mockPipeline.leads, engines_used: ['stub-engine'], errors: [] };
  },
}));

const PORT = 3791;
const BASE = `http://127.0.0.1:${PORT}`;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leadjin-harvest-'));
const dbPath = path.join(tmpDir, 'test.db');
let viewer: Database.Database;
let server: any;

type ApiResult = { status: number; body: any };

async function api(
  path: string,
  opts: { method?: string; token?: string; body?: any } = {},
): Promise<ApiResult> {
  const res = await fetch(`${BASE}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

function makeLead(id: string) {
  return {
    lead_id: id,
    name: `Lead ${id}`,
    title: 'CTO',
    company: `Company ${id}`,
    industry: 'Software',
    email: `${id}@example.com`,
    phone: '',
    linkedin: '',
    twitter: '',
    website: `https://${id}.example.com`,
    lead_score: 80,
    email_source: 'smtp_verified',
    source_engine: 'stub',
    confidence: 'high',
    verified_real: 1,
    provenance_url: `https://${id}.example.com/team`,
    field_sources: { email: `https://${id}.example.com/team` },
    discovered_at: new Date().toISOString(),
    raw: {},
  };
}

async function register(prefix: string) {
  const email = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}@test.local`;
  const password = ['Test', 'Pass', String(Date.now() % 100000), '!aA'].join('');
  const res = await api('/api/auth/register', { method: 'POST', body: { email, password } });
  if (res.status !== 200 || !res.body?.token) {
    throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  const row = viewer
    .prepare('SELECT id, email, monthly_searches_used, monthly_searches_limit FROM users WHERE email = ?')
    .get(email) as any;
  // Async mechanics are exercised as a paid (pro) user. The free-lead proof
  // before the paywall is asserted on the quota ledger below; wiring it into
  // the harvest route gate is a server.ts patch reported by team F2.
  const writer = new Database(dbPath);
  try {
    writer.prepare("UPDATE users SET subscription_plan = 'pro', plan = 'pro', monthly_searches_limit = 10, email_verified_at = datetime('now'), preferences = ? WHERE id = ?").run(JSON.stringify({mode:'byok',provider:'nous',model:'upstage/solar-mini-4-5:free',apiKey:'mock-user-key'}), row.id);
  } finally { writer.close(); }
  return { email, password, token: res.body.token, id: row.id, used: row.monthly_searches_used, limit: 10 };
}

function userUsed(userId: number): number {
  return (viewer.prepare('SELECT monthly_searches_used FROM users WHERE id = ?').get(userId) as any).monthly_searches_used;
}

function jobRow(jobId: string): any {
  return viewer.prepare('SELECT * FROM harvest_jobs WHERE id = ?').get(jobId);
}

async function pollJob(
  token: string,
  jobId: string,
  predicate: (body: any) => boolean,
  timeoutMs = 20000,
): Promise<any> {
  const started = Date.now();
  let last: any;
  while (Date.now() - started < timeoutMs) {
    const res = await api(`/api/leads/harvest/${jobId}`, { token });
    last = res.body;
    if (res.status === 200 && predicate(res.body)) return res.body;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`job ${jobId} did not reach expected state; last=${JSON.stringify(last)}`);
}

beforeAll(async () => {
  process.env.NODE_ENV = 'production';
  process.env.PORT = String(PORT);
  process.env.DATABASE_PATH = dbPath;
  process.env.LEADJIN_ADMIN_SECRET = 'test-admin_secret';
  process.env.MAIL_CRED_KEY = 'test-mail-key';
  process.env.GOOGLE_CLIENT_ID = 'test-client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';

  // This file imports `app` and opens the listener itself, so the module-level
  // boot must not also bind PORT (that would be EADDRINUSE on import).
  process.env.LEADJIN_NO_LISTEN = '1';

  const mod = await import('../server.js');
  // The flag is read once, at module evaluation. Clearing it afterwards keeps a
  // shared worker environment from inheriting the opt-out.
  delete process.env.LEADJIN_NO_LISTEN;
  server = mod.app.listen(PORT, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve());
    server.once('error', reject);
  });
  viewer = new Database(dbPath, { readonly: true });
}, 120000);

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  viewer.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('async lead harvest', () => {
  it('accepts the documented array body, returns 201 under 2 s, and reports running then done', async () => {
    const user = await register('async-ok');
    mockPipeline.mode = 'ok';
    mockPipeline.delayMs = 5000;
    mockPipeline.leads = [makeLead('lead-1')];

    const started = Date.now();
    const post = await api('/api/leads/harvest', {
      method: 'POST',
      token: user.token,
      body: {
        searchParams: {
          targetIndustry: ['software'],
          userServices: ['software'],
          userCaseStudy: ['case study'],
          userCompetitors: ['competitor'],
          geography: ['Riyadh'],
          job_titles: ['CTO'],
          company_size: ['10-200'],
          limit: [5],
          majlisMode: false,
          vision2030: false,
          engine: 'jin',
        },
      },
    });
    const elapsed = Date.now() - started;

    expect(post.status).toBe(201);
    expect(post.body).toMatchObject({ job_id: expect.any(String), status: 'running' });
    expect(elapsed).toBeLessThan(2000);

    const jobId = post.body.job_id as string;
    const row = jobRow(jobId);
    expect(row.status).toBe('running');
    expect(row.user_id).toBe(user.id);

    // First hunt is the free-lead proof: no quota charge.
    expect(userUsed(user.id)).toBe(user.used);

    // Params were normalised: arrays joined/scalarised, not passed through.
    const stored = JSON.parse(row.params);
    expect(stored.targetIndustry).toBe('software');
    expect(stored.userServices).toBe('software');
    expect(stored.geography).toEqual(['Riyadh']);
    expect(stored.job_titles).toEqual(['CTO']);
    expect(stored.company_size).toBe('10-200');
    expect(stored.limit).toBe(5);

    const immediate = await api(`/api/leads/harvest/${jobId}`, { token: user.token });
    expect(immediate.status).toBe(200);
    expect(immediate.body.status).toBe('running');
    expect(immediate.body.leads).toEqual([]);
    expect(immediate.body.leads_count).toBe(0);

    const done = await pollJob(user.token, jobId, (body) => body.status === 'done');
    expect(done.leads_count).toBe(1);
    expect(done.produced).toBe(1);
    expect(done.engines_used).toEqual(['stub-engine']);
    expect(done.errors).toEqual([]);
    expect(Array.isArray(done.leads)).toBe(true);
    expect(done.leads[0].lead_id).toBe('lead-1');
    expect(typeof done.started_at).toBe('string');
    expect(typeof done.finished_at).toBe('string');
    expect(new Date(done.finished_at).getTime()).toBeGreaterThanOrEqual(new Date(done.started_at).getTime());

    // Leads are persisted for the CRM as well as returned by the job.
    const persisted = viewer
      .prepare('SELECT COUNT(*) AS cnt FROM leads WHERE user_id = ? AND lead_id = ?')
      .get(user.id, 'lead-1') as any;
    expect(persisted.cnt).toBe(1);
  }, 20000);

  it('rejects a wrong-typed search param with 400 and does not charge the user', async () => {
    const user = await register('async-bad');
    const before = userUsed(user.id);

    const res = await api('/api/leads/harvest', {
      method: 'POST',
      token: user.token,
      body: { searchParams: { targetIndustry: 'software', userServices: 42 } },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_search_params');
    expect(userUsed(user.id)).toBe(before);
    expect(viewer.prepare('SELECT COUNT(*) AS cnt FROM harvest_jobs WHERE user_id = ?').get(user.id)).toEqual({ cnt: 0 });

    // A non-scalar list is equally invalid.
    const res2 = await api('/api/leads/harvest', {
      method: 'POST',
      token: user.token,
      body: { searchParams: { targetIndustry: 'software', userServices: ['a', 2] } },
    });
    expect(res2.status).toBe(400);
    expect(res2.body.error).toBe('invalid_search_params');
    expect(userUsed(user.id)).toBe(before);
  });

  it('marks the job failed with the pipeline message when the pipeline throws', async () => {
    const user = await register('async-fail');
    mockPipeline.mode = 'throw';
    mockPipeline.delayMs = 0;

    const post = await api('/api/leads/harvest', {
      method: 'POST',
      token: user.token,
      body: { searchParams: { targetIndustry: 'software', userServices: 'software', limit: 3 } },
    });
    expect(post.status).toBe(201);
    const jobId = post.body.job_id as string;

    const failed = await pollJob(user.token, jobId, (body) => body.status === 'failed');
    expect(failed.leads_count).toBe(0);
    expect(failed.errors.join(' ')).toContain('stub pipeline boom');
    expect(typeof failed.finished_at).toBe('string');
  });

  it('returns 404 for another user job and for unknown ids', async () => {
    const owner = await register('async-owner');
    const other = await register('async-other');
    mockPipeline.mode = 'ok';
    mockPipeline.delayMs = 300;
    mockPipeline.leads = [makeLead('lead-2')];

    const post = await api('/api/leads/harvest', {
      method: 'POST',
      token: owner.token,
      body: { searchParams: { targetIndustry: 'software', userServices: 'software' } },
    });
    expect(post.status).toBe(201);
    const jobId = post.body.job_id as string;
    await pollJob(owner.token, jobId, (body) => body.status === 'done');

    const foreign = await api(`/api/leads/harvest/${jobId}`, { token: other.token });
    expect(foreign.status).toBe(404);
    expect(foreign.body.error).toBe('job not found');

    const unknown = await api('/api/leads/harvest/does-not-exist', { token: owner.token });
    expect(unknown.status).toBe(404);

    const anonymous = await api(`/api/leads/harvest/${jobId}`);
    expect(anonymous.status).toBe(401);
  });

  it('keeps the subscription gate: a zero-limit user gets 429 without a job', async () => {
    const user = await register('async-quota');
    const writer = new Database(dbPath);
    try {
      writer.prepare('UPDATE users SET monthly_searches_limit = 0 WHERE id = ?').run(user.id);
      writer.exec('CREATE TABLE IF NOT EXISTS free_lead_ledger (user_id INTEGER PRIMARY KEY, job_id TEXT, granted_at TEXT)');
      writer.prepare('INSERT OR IGNORE INTO free_lead_ledger (user_id, job_id, granted_at) VALUES (?, ?, datetime(\'now\'))').run(user.id, 'prior-free');
    } finally {
      writer.close();
    }
    const res = await api('/api/leads/harvest', {
      method: 'POST',
      token: user.token,
      body: { searchParams: { targetIndustry: 'software', userServices: 'software' } },
    });
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('monthly search quota exceeded');
    expect(viewer.prepare('SELECT COUNT(*) AS cnt FROM harvest_jobs WHERE user_id = ?').get(user.id)).toEqual({ cnt: 0 });
  });

  it('free lead before paywall: first hunt reserves free with zero charge, later hunts charge once, refund once', () => {
    const mem = new Database(':memory:');
    mem.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, monthly_searches_used INTEGER DEFAULT 0, monthly_searches_limit INTEGER DEFAULT 0);
      INSERT INTO users (id, monthly_searches_used, monthly_searches_limit) VALUES (7, 0, 0);`);
    // Zero-limit free user: first hunt is the free-lead proof, no charge.
    const first = reserveHarvestQuota(mem, { jobId: 'job-free', userId: 7 });
    expect(first).toMatchObject({ ok: true, charged: false, freeLead: true });
    expect((mem.prepare('SELECT monthly_searches_used AS u FROM users WHERE id=7').get() as any).u).toBe(0);
    // Idempotent replay of the same job charges nothing again.
    expect(reserveHarvestQuota(mem, { jobId: 'job-free', userId: 7 })).toMatchObject({ ok: true, charged: false, freeLead: true });
    // Second hunt with zero limit is refused, not charged.
    expect(reserveHarvestQuota(mem, { jobId: 'job-2', userId: 7 })).toMatchObject({ ok: false, charged: false, reason: 'quota_exceeded' });
    // Paid allowance: charges exactly once per job, refund exactly once.
    mem.prepare('UPDATE users SET monthly_searches_limit = 5 WHERE id = 7').run();
    expect(reserveHarvestQuota(mem, { jobId: 'job-3', userId: 7 })).toMatchObject({ ok: true, charged: true, freeLead: false });
    expect(reserveHarvestQuota(mem, { jobId: 'job-3', userId: 7 })).toMatchObject({ ok: true, charged: true });
    expect((mem.prepare('SELECT monthly_searches_used AS u FROM users WHERE id=7').get() as any).u).toBe(1);
    expect(refundHarvestQuota(mem, 'job-3')).toEqual({ refunded: true });
    expect(refundHarvestQuota(mem, 'job-3')).toEqual({ refunded: false });
    expect((mem.prepare('SELECT monthly_searches_used AS u FROM users WHERE id=7').get() as any).u).toBe(0);
    mem.close();
  });

  it('reaps stale running jobs at the 30-minute boundary', async () => {
    const user = await register('async-reap');
    const db = new Database(dbPath);
    try {
      const jobId = 'stale-job_00000000-0000-0000-0000-000000000000';
      db.prepare(`
        INSERT INTO harvest_jobs (id, user_id, status, params, leads_count, started_at, finished_at, updated_at)
        VALUES (?, ?, 'running', '{}', 0, ?, NULL, ?)
      `).run(jobId, user.id, new Date(Date.now() - 31 * 60 * 1000).toISOString(), new Date().toISOString());

      const reaped = reapStaleHarvestJobs(db, 30 * 60 * 1000);
      expect(reaped).toBe(1);
      const row = db.prepare('SELECT status, errors, finished_at FROM harvest_jobs WHERE id = ?').get(jobId) as any;
      expect(row.status).toBe('failed');
      expect(JSON.parse(row.errors)[0]).toContain('reaper');
      expect(row.finished_at).toBeTruthy();
    } finally {
      db.close();
    }
  });
});