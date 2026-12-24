/**
 * Spine gates: Jin chat runs through JinRuntime (profile + tools, hunt
 * enqueue) and the shipping gate blocks rows without role, mobile or a
 * direct email. Mock provider only, no network, no live send.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createCompleteJinRouter } from '../src/services/jinCompleteRoutes';
import { runWithUserAiPreferences } from '../src/services/userBrainClient';
import { shippingBlockReasons } from '../src/services/leadDiscoveryPipeline';
import { evaluateLeadProvenance } from '../src/services/verificationProviders';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('Gate 2: chat through JinRuntime', () => {
  it('discover_leads enqueues a harvest job, returns profileVersion and tool_calls, free lead charged 0', async () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE harvest_jobs (id TEXT PRIMARY KEY,user_id INTEGER,status TEXT,params TEXT,leads_json TEXT,leads_count INTEGER DEFAULT 0,engines_used TEXT,errors TEXT,started_at TEXT,finished_at TEXT,updated_at TEXT);
      CREATE TABLE users (id INTEGER PRIMARY KEY, preferences TEXT, monthly_searches_used INTEGER DEFAULT 0, monthly_searches_limit INTEGER DEFAULT 10);`);
    // Stored settings differ from the request ALS prefs: the hunt runner must
    // re-read caller settings by user id, not inherit request context.
    db.prepare('INSERT INTO users (id, preferences) VALUES (?,?)').run(1, JSON.stringify({
      mode: 'local', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'user-local-model', confirmedUserEndpoint: true,
    }));

    const replies = [
      JSON.stringify({ tool_call: { name: 'discover_leads', args: { targetIndustry: 'logistics', geography: ['Saudi Arabia'], limit: 5 } } }),
      JSON.stringify({ final: 'Hunt queued. Poll the job for shipped and blocked rows.' }),
    ];
    const fetchMock = vi.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content: replies.shift() } }] }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const runCalls: Array<{ jobId: string; settings: any }> = [];
    const app = express();
    app.use(express.json());
    app.use((_req, _res, next) => runWithUserAiPreferences(
      { mode: 'byok', provider: 'nous', apiKey: 'byok-test-key-123' }, () => next()));
    app.use('/', createCompleteJinRouter(
      db,
      () => ({ id: 1, email: 'tester@leadjin.test' }),
      { runHuntJob: async (_db: any, jobId: string, settings: any) => { runCalls.push({ jobId, settings }); } } as any,
    ));

    const res = await request(app).post('/chat').send({ message: 'Find logistics leads in Saudi Arabia' });
    expect(res.status).toBe(200);
    expect(res.body.profileVersion).toBeTruthy();
    expect(res.body.reply).toContain('Hunt queued');
    expect(Array.isArray(res.body.tool_calls)).toBe(true);
    expect(res.body.tool_calls[0]).toMatchObject({ tool: 'discover_leads', ok: true });
    const jobId = res.body.tool_calls[0].data.jobId;
    expect(jobId).toBeTruthy();
    expect(res.body.hunt_job).toMatchObject({ jobId, poll: `/api/leads/harvest/${jobId}` });

    const job = db.prepare('SELECT * FROM harvest_jobs WHERE id=?').get(jobId) as any;
    expect(job).toMatchObject({ user_id: 1, status: 'running' });
    expect(JSON.parse(job.params).targetIndustry).toBe('logistics');
    const ledger = db.prepare('SELECT * FROM harvest_quota_ledger WHERE job_id=?').get(jobId) as any;
    expect(ledger).toMatchObject({ charged: 0, free_lead: 1 });

    // Runner kicked with settings re-read by user id (local), not ALS (nous).
    await vi.waitFor(() => expect(runCalls).toHaveLength(1));
    expect(runCalls[0].jobId).toBe(jobId);
    expect(runCalls[0].settings).toMatchObject({ userId: 1, mode: 'local', model: 'user-local-model' });

    // The model saw the Jin profile contract, not a bare user message.
    const firstBody = JSON.parse(String((fetchMock.mock.calls[0] as any[])[1].body));
    expect(JSON.stringify(firstBody.messages)).toContain('discover_leads');
  });
});

describe('Gate 3: shipping gate role, mobile, direct email', () => {
  const good: any = {
    email: 'jane@example.com', name: 'Jane Example', title: 'Head of Sales',
    phone: '+966 55 123 4567', verified_real: 1, missing_provenance: [],
  };
  it('complete verified row ships', () => {
    expect(shippingBlockReasons(good)).toEqual([]);
  });
  it('missing title blocks with named reason', () => {
    expect(shippingBlockReasons({ ...good, title: '' })).toContain('missing_title');
    expect(shippingBlockReasons({ ...good, title: undefined })).toContain('missing_title');
  });
  it('missing phone blocks as missing_mobile', () => {
    expect(shippingBlockReasons({ ...good, phone: '' })).toContain('missing_mobile');
  });
  it('landline and 9200 numbers block as phone_not_mobile', () => {
    expect(shippingBlockReasons({ ...good, phone: '+966 11 234 5678' })).toContain('phone_not_mobile');
    expect(shippingBlockReasons({ ...good, phone: '9200 12345' })).toContain('phone_not_mobile');
    expect(shippingBlockReasons({ ...good, phone: '0112345678' })).toContain('phone_not_mobile');
  });
  it('Saudi mobile formats pass', () => {
    for (const phone of ['+966551234567', '0551234567', '551234567', '00966551234567']) {
      expect(shippingBlockReasons({ ...good, phone })).toEqual([]);
    }
  });
  it('generic inboxes block, direct email passes', () => {
    for (const email of ['info@example.com', 'sales@example.com', 'contact@example.com', 'hello@example.com', 'support@example.com']) {
      expect(shippingBlockReasons({ ...good, email })).toContain('generic_email_not_direct');
    }
    expect(shippingBlockReasons({ ...good, email: 'jane.smith@example.com' })).toEqual([]);
  });
});

describe('Gate 3: provenance covers title and phone', () => {
  const url = 'https://example.com/team';
  const page = 'Acme Jane Example Head of Sales jane@example.com +966 55 123 4567 example.com';
  const ctx = { fetched: () => true, pageText: () => page, verification: () => ({ found: true, reason: 'verified', row: {} as any }) };
  const input: any = {
    company: 'Acme', name: 'Jane Example', title: 'Head of Sales', email: 'jane@example.com',
    phone: '+966551234567', website: 'https://example.com',
    field_sources: { company: url, name: url, title: url, email: url, phone: url, website: url },
  };
  it('all six fields fetched and on page verifies (phone digit-normalised)', () => {
    const v = evaluateLeadProvenance(input, ctx as any);
    expect(v.verified_real).toBe(1);
    expect(v.missing_fields).toEqual([]);
  });
  it('missing title or phone source stays unverified and named', () => {
    const noTitle = evaluateLeadProvenance({ ...input, field_sources: { ...input.field_sources, title: null } }, ctx as any);
    expect(noTitle.verified_real).toBe(0);
    expect(noTitle.missing_fields).toContain('title');
    const noPhone = evaluateLeadProvenance({ ...input, field_sources: { ...input.field_sources, phone: null } }, ctx as any);
    expect(noPhone.verified_real).toBe(0);
    expect(noPhone.missing_fields).toContain('phone');
  });
  it('phone not on the fetched page proves nothing', () => {
    const v = evaluateLeadProvenance({ ...input, phone: '+966559999999' }, ctx as any);
    expect(v.verified_real).toBe(0);
    expect(v.reasons).toContain('phone:value_not_on_page');
  });
});
