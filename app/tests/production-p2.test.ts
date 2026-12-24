/**
 * production-p2.test.ts — P2 model/Jin spine (P2-01..13).
 * Mock provider capture is redacted: only url/model/hasAuth are recorded,
 * never a key value.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import {
  createJinModelClient, runWithUserAiPreferences, isCallerModelConfigured,
  resolveCallerRoute, canonicalModelFor, NOUS_FREE_MODEL, SUPPORTED_PROVIDERS,
  ModelNotConfiguredError, getHuntCallerRoute, runWithHuntCallerSettings,
} from '../src/services/userBrainClient.js';
import { createModelSettingsRouter, readCallerModelSettings } from '../src/services/modelSettingsRoutes.js';
import { createModelCatalogRouter } from '../src/services/modelCatalogRoutes.js';
import { evaluateCallerProviderHealth } from '../src/services/providerHealth.js';
import { resolveBrainSlot, describeBrainSlot } from '../src/services/brainSlot.js';
import { validateLocalUserEndpoint, detectUserLocalEndpoint } from '../src/services/localModelDetector.js';
import { dispatchJinCommand, executeJinTool } from '../src/services/jinTools.js';
import { createJinRuntime, createInMemoryUserSpaceMemory } from '../src/services/jinRuntime.js';
import { JIN_PROFILE } from '../src/jin/profile.js';

const KEY = 'p2-user-key-do-not-echo';
type Capture = { url: string; model: string; hasAuth: boolean; stream: boolean };
let captures: Capture[] = [];

function mockFetch(replyText = 'hello from mock') {
  return vi.fn(async (input: any, init: any = {}) => {
    const url = String(input);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const headers = new Headers(init.headers);
    captures.push({ url, model: body.model, hasAuth: Boolean(headers.get('authorization')), stream: Boolean(body.stream) });
    if (body.stream) {
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: replyText } }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (url.endsWith('/api/tags')) {
      return new Response(JSON.stringify({ models: [{ name: 'gemma4:e4b' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: replyText } }], model: body.model, usage: { prompt_tokens: 3, completion_tokens: 2 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
}

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, preferences TEXT DEFAULT '{}');
    CREATE TABLE leads (lead_id TEXT PRIMARY KEY, user_id INTEGER, tenant_id INTEGER, name TEXT, title TEXT,
      company TEXT, industry TEXT, email TEXT, phone TEXT, linkedin TEXT, twitter TEXT, website TEXT,
      lead_score REAL, email_source TEXT, created_at TEXT, provenance_url TEXT,
      email_verified INTEGER DEFAULT 0, verified_real INTEGER DEFAULT 0);`);
  db.prepare('INSERT INTO users (id, preferences) VALUES (1, ?), (2, ?)').run('{}', '{}');
  return db;
}
function settingsApp(db: any, fetchImpl?: any) {
  const app = express();
  app.use(express.json());
  app.use('/api/settings', createModelSettingsRouter(db, (req: any) => ({ id: Number(req.headers['x-user'] || 1) }), { fetchImpl }));
  app.use('/api/settings', createModelCatalogRouter());
  return app;
}

beforeEach(() => { captures = []; process.env.LEADJIN_ADMIN_SECRET = 'p2-test-secret'; });
afterEach(() => { vi.unstubAllGlobals(); delete process.env.NOUS_API_KEY; delete process.env.API_SERVER_KEY; delete process.env.OPENROUTER_API_KEY; });

describe('P2-01/05/10/12 model settings persistence + allowlist + Nous', () => {
  it('persists baseUrl/model, reloads them, never returns key', async () => {
    const db = makeDb(); const app = settingsApp(db);
    const put = await request(app).put('/api/settings/model').send({
      mode: 'byok', provider: 'custom', baseUrl: 'https://mock.provider.test/v1', model: 'my-model-1', apiKey: KEY,
    });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ provider: 'custom', baseUrl: 'https://mock.provider.test/v1', model: 'my-model-1', hasKey: true });
    expect(JSON.stringify(put.body)).not.toContain(KEY);
    const get = await request(app).get('/api/settings/model');
    expect(get.body).toMatchObject({ baseUrl: 'https://mock.provider.test/v1', model: 'my-model-1', hasKey: true });
    expect(JSON.stringify(get.body)).not.toContain(KEY);
    const caller = readCallerModelSettings(db, 1);
    expect(caller).toMatchObject({ provider: 'custom', baseUrl: 'https://mock.provider.test/v1', model: 'my-model-1' });
    expect(caller?.apiKey).toBe(KEY);
  });

  it('rejects gateway/anthropic/typo providers at save (no paid gateway fallback)', async () => {
    const db = makeDb(); const app = settingsApp(db);
    for (const provider of ['gateway', 'anthropic', 'typo-provider']) {
      const res = await request(app).put('/api/settings/model').send({ mode: 'byok', provider, apiKey: KEY });
      expect(res.status, provider).toBe(400);
      expect(res.body.error).toMatch(/unsupported_provider/);
    }
    expect(SUPPORTED_PROVIDERS).not.toContain('gateway');
  });

  it('Nous guided signup defaults to free Solar, then $20 subscription state is labelled mock/user-declared', async () => {
    const db = makeDb(); const app = settingsApp(db);
    const put = await request(app).put('/api/settings/model').send({ mode: 'byok', provider: 'nous', apiKey: KEY });
    expect(put.status).toBe(200);
    expect(put.body.model).toBe(NOUS_FREE_MODEL);
    expect(put.body.model).toMatch(/solar/i);
    expect(put.body.nous).toMatchObject({ state: 'free_solar', payer: 'user', subscriptionVerified: false });
    expect(put.body.nous.mechanism).toMatch(/guided_signup/);
    expect(put.body.nous.mechanism).toMatch(/api_key/);
    const sub = await request(app).put('/api/settings/model').send({
      mode: 'byok', provider: 'nous', model: 'user-chosen-stronger-model', nousState: 'subscribed_20',
    });
    expect(sub.status).toBe(200);
    expect(sub.body.nous).toMatchObject({ state: 'subscribed_20', monthlyUsd: 20, payer: 'user', subscriptionVerified: false });
    expect(sub.body.model).toBe('user-chosen-stronger-model');
  });
});

describe('P2-01/02/03/05/06/07 jinmodel routing', () => {
  const prefs = { mode: 'byok' as const, provider: 'custom', baseUrl: 'https://mock.provider.test/v1', model: 'my-model-1', apiKey: KEY };

  it('routes generate + stream to saved base/model with caller key', async () => {
    const fetchImpl = mockFetch();
    await runWithUserAiPreferences(prefs, async () => {
      const client = createJinModelClient(undefined, { fetchImpl: fetchImpl as any });
      const out = await client.models.generateContent({ model: 'fast', contents: 'hi' });
      expect(out.text).toBe('hello from mock');
      const stream = await client.models.generateContentStream({ model: 'fast', contents: 'hi' });
      let text = ''; for await (const c of stream) text += c.text;
      expect(text).toBe('hello from mock');
    });
    expect(captures).toEqual([
      { url: 'https://mock.provider.test/v1/chat/completions', model: 'my-model-1', hasAuth: true, stream: false },
      { url: 'https://mock.provider.test/v1/chat/completions', model: 'my-model-1', hasAuth: true, stream: true },
    ]);
    expect(JSON.stringify(captures)).not.toContain(KEY);
  });

  it('no caller settings + host env keys set => model_not_configured, zero calls', async () => {
    process.env.NOUS_API_KEY = 'host-env-key'; process.env.API_SERVER_KEY = 'host-gateway-key'; process.env.OPENROUTER_API_KEY = 'host-or-key';
    const fetchImpl = mockFetch();
    await runWithUserAiPreferences(undefined, async () => {
      expect(isCallerModelConfigured()).toBe(false);
      expect(() => createJinModelClient(undefined, { fetchImpl: fetchImpl as any })).toThrowError(ModelNotConfiguredError);
      // legacy explicit key alone is not caller settings (hunt legacy-key rule)
      expect(() => createJinModelClient('legacy-key', { fetchImpl: fetchImpl as any })).toThrowError(/model_not_configured/);
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('unknown/gateway provider makes zero calls', async () => {
    const fetchImpl = mockFetch();
    for (const provider of ['gateway', 'anthropic', 'typo']) {
      await runWithUserAiPreferences({ mode: 'byok', provider, apiKey: KEY }, async () => {
        expect(isCallerModelConfigured()).toBe(false);
        expect(() => createJinModelClient(undefined, { fetchImpl: fetchImpl as any })).toThrowError(/model_not_configured|unsupported_provider/);
      });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('canonical model id is single source; hunt caller route carries saved settings', async () => {
    expect(canonicalModelFor('nous')).toBe(NOUS_FREE_MODEL);
    expect(resolveCallerRoute({ mode: 'byok', provider: 'nous', apiKey: KEY }).model).toBe(NOUS_FREE_MODEL);
    await runWithHuntCallerSettings({ ...prefs, userId: 1, tenantId: 't1' }, async () => {
      const route = getHuntCallerRoute();
      expect(route).toMatchObject({ provider: 'custom', baseUrl: 'https://mock.provider.test/v1', model: 'my-model-1', payer: 'user' });
    });
    await runWithUserAiPreferences(undefined, async () => {
      expect(() => getHuntCallerRoute()).toThrowError(/model_not_configured/);
    });
  });

  it('catalogue has no gateway and no env-key presence; health has 4 truthful states', async () => {
    process.env.NOUS_API_KEY = 'host-env-key';
    const db = makeDb(); const app = settingsApp(db);
    const res = await request(app).get('/api/settings/models');
    expect(res.status).toBe(200);
    expect(res.body.map((r: any) => r.provider)).not.toContain('gateway');
    const nous = res.body.find((r: any) => r.provider === 'nous');
    expect(nous).toMatchObject({ model: NOUS_FREE_MODEL, keyPresent: false, payer: 'user' });
    expect(evaluateCallerProviderHealth(null, null).state).toBe('not_configured');
    expect(evaluateCallerProviderHealth({ mode: 'byok', provider: 'gateway', apiKey: KEY }, null).state).toBe('unknown_provider');
    expect(evaluateCallerProviderHealth(prefs, { ok: true })).toMatchObject({ state: 'configured_answering', model: 'my-model-1', payer: 'user', jinProfileVersion: JIN_PROFILE.version });
    expect(evaluateCallerProviderHealth(prefs, { ok: false, errorClass: 'HTTP_500' }).state).toBe('configured_failing');
  });
});

describe('P2-04/13 local user endpoint SSRF scope', () => {
  it('validates: metadata/private-by-default blocked, confirmed user endpoint scoped', () => {
    expect(validateLocalUserEndpoint('http://169.254.169.254/latest', { confirmedUserEndpoint: true }).ok).toBe(false);
    expect(validateLocalUserEndpoint('http://metadata.google.internal/', { confirmedUserEndpoint: true }).ok).toBe(false);
    expect(validateLocalUserEndpoint('http://192.168.1.20:11434', {}).ok).toBe(false);
    expect(validateLocalUserEndpoint('http://192.168.1.20:11434', { confirmedUserEndpoint: true }).ok).toBe(true);
    expect(validateLocalUserEndpoint('file:///etc/passwd', { confirmedUserEndpoint: true }).ok).toBe(false);
    expect(validateLocalUserEndpoint('http://user:pass@192.168.1.20:11434', { confirmedUserEndpoint: true }).ok).toBe(false);
  });

  it('detect + settings test only probe confirmed user endpoint', async () => {
    const fetchImpl = mockFetch();
    const refused = await detectUserLocalEndpoint({ baseUrl: 'http://127.0.0.1:11434', fetchImpl: fetchImpl as any });
    expect(refused.detected).toBe(false); expect(fetchImpl).not.toHaveBeenCalled();
    const ok = await detectUserLocalEndpoint({ baseUrl: 'http://127.0.0.1:11434', confirmedUserEndpoint: true, fetchImpl: fetchImpl as any });
    expect(ok).toMatchObject({ detected: true, models: ['gemma4:e4b'], topology: 'user_endpoint' });

    const db = makeDb(); const app = settingsApp(db, mockFetch());
    const unconfirmed = await request(app).post('/api/settings/model/test').send({ mode: 'local', baseUrl: 'http://127.0.0.1:11434', model: 'gemma4:e4b' });
    expect(unconfirmed.body.ok).toBe(false); expect(unconfirmed.body.reason).toBe('user_endpoint_not_confirmed');
    const confirmed = await request(app).post('/api/settings/model/test').send({ mode: 'local', baseUrl: 'http://127.0.0.1:11434', model: 'gemma4:e4b', confirmedUserEndpoint: true });
    expect(confirmed.body.ok).toBe(true);
    const meta = await request(app).post('/api/settings/model/test').send({ mode: 'local', baseUrl: 'http://169.254.169.254', confirmedUserEndpoint: true });
    expect(meta.body.ok).toBe(false); expect(meta.body.reason).toBe('blocked_target');
  });

  it('brainSlot ignores env/founder keys, uses caller settings only', async () => {
    const envOnly = resolveBrainSlot({ LEADJIN_BYOK_BASE_URL: 'https://x.test/v1', LEADJIN_BYOK_MODEL: 'm', LEADJIN_BYOK_API_KEY: KEY } as any);
    expect(envOnly.provider).toBe('unavailable');
    const fetchImpl = mockFetch();
    const slot = resolveBrainSlot({ mode: 'byok', provider: 'custom', baseUrl: 'https://mock.provider.test/v1', model: 'my-model-1', apiKey: KEY }, { fetchImpl: fetchImpl as any });
    expect(describeBrainSlot(slot)).toMatchObject({ provider: 'custom', model: 'my-model-1', base_url: 'https://mock.provider.test/v1' });
    await expect(slot.slot.chat([{ role: 'user', content: 'hi' }])).resolves.toBe('hello from mock');
    expect(JSON.stringify(describeBrainSlot(slot))).not.toContain(KEY);
  });
});

describe('P2-08/09/11 Jin tools + runtime', () => {
  it('keyword text never hijacks; structured discover enqueues async job idempotently', async () => {
    const db = makeDb();
    expect(await dispatchJinCommand('find me a good book about logistics', { db, userId: 1 })).toBeNull();
    expect(await dispatchJinCommand('save this thought to CRM please', { db, userId: 1 })).toBeNull();
    const jobs = new Map<string, any>();
    const enqueueHuntJob = vi.fn(async (intent: any) => {
      if (!jobs.has(intent.idempotencyKey)) jobs.set(intent.idempotencyKey, { jobId: 'job-1', status: 'queued' });
      return jobs.get(intent.idempotencyKey);
    });
    const prefs = { mode: 'byok' as const, provider: 'nous', apiKey: KEY };
    const args = { targetIndustry: 'logistics', geography: ['riyadh'], limit: 10, idempotencyKey: 'k-1' };
    const r1 = await runWithUserAiPreferences(prefs, () => executeJinTool('discover_leads', args, { db, userId: 1, enqueueHuntJob }));
    const r2 = await runWithUserAiPreferences(prefs, () => executeJinTool('discover_leads', args, { db, userId: 1, enqueueHuntJob }));
    expect(r1).toMatchObject({ tool: 'discover_leads', ok: true, data: { jobId: 'job-1', status: 'queued' } });
    expect((r2.data as any).jobId).toBe('job-1');
    const noModel = await runWithUserAiPreferences(undefined, () => executeJinTool('discover_leads', args, { db, userId: 1, enqueueHuntJob }));
    expect(noModel.ok).toBe(false); expect(noModel.error).toMatch(/model_not_configured/);
  });

  it('save_crm only verified provenance; duplicate named, no second row', async () => {
    const db = makeDb();
    const unverified = await executeJinTool('save_crm', { lead: { company: 'Acme', email: 'a@acme.test' } }, { db, userId: 1, tenantId: 10 });
    expect(unverified.ok).toBe(false); expect(unverified.error).toMatch(/unverified|provenance/);
    expect((db.prepare('SELECT COUNT(*) c FROM leads').get() as any).c).toBe(0);
    const verified = {
      lead: { company: 'Acme', name: 'Jane', email: 'jane@acme.test', website: 'https://acme.test' },
      provenance: { sourceUrl: 'https://acme.test/team', verified: true, verificationId: 'ver-1' },
    };
    const saved = await executeJinTool('save_crm', verified, { db, userId: 1, tenantId: 10 });
    expect(saved.ok).toBe(true);
    const dup = await executeJinTool('save_crm', verified, { db, userId: 1, tenantId: 10 });
    expect(dup.ok).toBe(true); expect((dup.data as any).duplicate).toBe(true);
    expect((dup.data as any).leadId).toBe((saved.data as any).leadId);
    expect((db.prepare('SELECT COUNT(*) c FROM leads').get() as any).c).toBe(1);
    const row = db.prepare('SELECT * FROM leads').get() as any;
    expect(row.provenance_url).toBe('https://acme.test/team');
    expect(row.email_source).toMatch(/verified/);
  });

  it('JinRuntime tool loop: memory write/recall/delete tenant-scoped, profile versioned', async () => {
    const memory = createInMemoryUserSpaceMemory();
    const script = [
      JSON.stringify({ tool_call: { name: 'memory_write', args: { key: 'icp', value: 'logistics Riyadh' } } }),
      JSON.stringify({ tool_call: { name: 'memory_recall', args: { key: 'icp' } } }),
      JSON.stringify({ final: 'Remembered your ICP.' }),
    ];
    let i = 0;
    const modelClient = { models: { generateContent: async () => ({ text: script[i++] }), generateContentStream: async () => { throw new Error('unused'); } } };
    const rtA = createJinRuntime({ tenantId: 'tA', userId: 1, memory, modelClient: modelClient as any });
    const out = await rtA.chat({ message: 'remember my ICP' });
    expect(out).toMatchObject({ text: 'Remembered your ICP.', profileVersion: JIN_PROFILE.version });
    expect(out.toolCalls.map((t: any) => t.tool)).toEqual(['memory_write', 'memory_recall']);
    expect(await memory.recall({ tenantId: 'tA', userId: 1 }, 'icp')).toBe('logistics Riyadh');
    expect(await memory.recall({ tenantId: 'tB', userId: 2 }, 'icp')).toBeNull();
    expect(await memory.delete({ tenantId: 'tB', userId: 2 }, 'icp')).toBe(false);
    expect(await memory.delete({ tenantId: 'tA', userId: 1 }, 'icp')).toBe(true);
    expect(await memory.recall({ tenantId: 'tA', userId: 1 }, 'icp')).toBeNull();
    expect(rtA.health()).toMatchObject({ profileVersion: JIN_PROFILE.version, payer: 'user' });
  });
});
