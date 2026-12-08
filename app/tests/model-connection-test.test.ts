/**
 * model-connection-test.test.ts — POST /api/settings/model/test.
 *
 * Stub HTTP servers on ephemeral loopback ports only: good key, bad key, and
 * local mode with a model that is not pulled. No real providers, no external
 * network. The stub records what the route sent so the test can assert the
 * one-token ping body and the bearer header without echoing the key.
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import request from 'supertest';
import express, { type Express } from 'express';
import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import Database from 'better-sqlite3';
import { createCipheriv, randomBytes, scryptSync } from 'crypto';
import { createModelSettingsRouter } from '../src/services/modelSettingsRoutes.js';

// The route module reads LEADJIN_ADMIN_SECRET once, at import time. vi.hoisted
// runs before the imports above are evaluated, so the route sees the same
// secret this file uses to build an encrypted stored key (same scheme).
vi.hoisted(() => {
  process.env.LEADJIN_ADMIN_SECRET = 'build-lane-test-secret';
});

const TEST_SECRET = 'build-lane-test-secret';
const adminKey = scryptSync(TEST_SECRET, 'salt', 32);

const GOOD_KEY = 'test-key-good-do-not-echo';

function encryptTestKey(plain: string): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', adminKey, iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted.toString('hex')}`;
}

type Stub = {
  url: string;
  requests: Array<{ method?: string; url?: string; headers: Record<string, any>; body: any }>;
  close: () => Promise<void>;
};

async function startStub(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<Stub> {
  const requests: Stub['requests'] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: raw ? JSON.parse(raw) : null,
      });
      handler(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
  res.end(JSON.stringify(body));
}

const stubs: Stub[] = [];
async function useStub(handler: Parameters<typeof startStub>[0]): Promise<Stub> {
  const stub = await startStub(handler);
  stubs.push(stub);
  return stub;
}

afterAll(async () => {
  await Promise.all(stubs.map((stub) => stub.close()));
});

function makeApp(user: { id: number } | null, preferences: object = { mode: 'byok', provider: 'openai' }) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, preferences TEXT)');
  db.prepare('INSERT INTO users (id, preferences) VALUES (1, ?)').run(JSON.stringify(preferences));

  const app: Express = express();
  app.use(express.json());
  app.use('/api/settings', createModelSettingsRouter(db, () => user));
  return app;
}

const completion = {
  id: 'chatcmpl-test',
  object: 'chat.completion',
  model: 'gpt-test',
  choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

describe('POST /api/settings/model/test', () => {
  it('byok: a good key returns ok with the model and latency, and never the key', async () => {
    const stub = await useStub((_req, res) => sendJson(res, 200, completion));
    const app = makeApp({ id: 1 });

    const res = await request(app)
      .post('/api/settings/model/test')
      .send({ mode: 'byok', provider: 'openai', apiKey: GOOD_KEY, baseUrl: stub.url, model: 'gpt-test' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, status: 200, model: 'gpt-test', error: null });
    expect(typeof res.body.latencyMs).toBe('number');
    expect(res.body.latencyMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(res.body)).not.toContain(GOOD_KEY);

    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0].method).toBe('POST');
    expect(stub.requests[0].url).toBe('/chat/completions');
    expect(stub.requests[0].headers.authorization).toBe(`Bearer ${GOOD_KEY}`);
    expect(stub.requests[0].body).toMatchObject({ model: 'gpt-test', max_tokens: 1 });
    expect(stub.requests[0].body.messages).toEqual([{ role: 'user', content: 'ping' }]);
  });

  it('byok: a bad key returns the provider message (401), not a generic failure', async () => {
    const stub = await useStub((_req, res) =>
      sendJson(res, 401, {
        error: {
          message: 'Incorrect API key provided: sk-test-bad-key',
          type: 'invalid_request_error',
          param: 'apiKey',
          code: 'invalid_api_key',
        },
      })
    );
    const app = makeApp({ id: 1 });

    const res = await request(app)
      .post('/api/settings/model/test')
      .send({ mode: 'byok', provider: 'openai', apiKey: GOOD_KEY, baseUrl: stub.url, model: 'gpt-test' });

    expect(res.status).toBe(200); // the call itself succeeded; the result carries ok:false
    expect(res.body).toMatchObject({ ok: false, status: 401, model: 'gpt-test' });
    expect(res.body.error).toContain('Incorrect API key provided');
    expect(typeof res.body.latencyMs).toBe('number');
    expect(JSON.stringify(res.body)).not.toContain(GOOD_KEY);
  });

  it('byok: a 403 without a JSON error still reports 403, not a generic failure', async () => {
    const stub = await useStub((_req, res) => sendJson(res, 403, { error: { message: 'Access denied for this project' } }));
    const app = makeApp({ id: 1 });

    const res = await request(app)
      .post('/api/settings/model/test')
      .send({ mode: 'byok', provider: 'openai', apiKey: GOOD_KEY, baseUrl: stub.url, model: 'gpt-test' });

    expect(res.body).toMatchObject({ ok: false, status: 403 });
    expect(res.body.error).toContain('Access denied for this project');
  });

  it('local: a model that is not pulled returns ok:false, reason model_not_pulled, with the list', async () => {
    const stub = await useStub((_req, res) =>
      sendJson(res, 200, {
        models: [
          { name: 'llama3', model: 'llama3' },
          { name: 'gemma4:e4b:latest', model: 'gemma4:e4b:latest' },
        ],
      })
    );
    const app = makeApp({ id: 1 });

    const res = await request(app)
      .post('/api/settings/model/test')
      .send({ mode: 'local', baseUrl: stub.url, model: 'llama3:8b' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: false,
      kind: 'local',
      reason: 'model_not_pulled',
      model: 'llama3:8b',
      models: ['llama3', 'gemma4:e4b:latest'],
    });
    expect(typeof res.body.latencyMs).toBe('number');
    expect(stub.requests[0].method).toBe('GET');
    expect(stub.requests[0].url).toBe('/api/tags');
    expect(JSON.stringify(res.body)).not.toContain(GOOD_KEY);
  });

  it('local: a pulled model returns ok:true with the full list', async () => {
    const stub = await useStub((_req, res) => sendJson(res, 200, { models: [{ name: 'llama3' }] }));
    const app = makeApp({ id: 1 });

    const res = await request(app)
      .post('/api/settings/model/test')
      .send({ mode: 'local', baseUrl: stub.url, model: 'llama3' });

    expect(res.body).toMatchObject({ ok: true, kind: 'local', model: 'llama3', models: ['llama3'] });
  });

  it('uses the stored key when the request omits apiKey, and never returns it', async () => {
    const stub = await useStub((_req, res) => sendJson(res, 200, completion));
    const app = makeApp({ id: 1 }, { mode: 'byok', provider: 'openai', apiKey: encryptTestKey(GOOD_KEY) });

    const res = await request(app)
      .post('/api/settings/model/test')
      .send({ mode: 'byok', provider: 'openai', baseUrl: stub.url, model: 'gpt-test' });

    expect(res.body).toMatchObject({ ok: true, status: 200 });
    expect(stub.requests[0].headers.authorization).toBe(`Bearer ${GOOD_KEY}`);
    expect(JSON.stringify(res.body)).not.toContain(GOOD_KEY);
  });

  it('rejects a non-http(s) baseUrl with 400 before calling anything', async () => {
    const stub = await useStub((_req, res) => sendJson(res, 200, completion));
    const app = makeApp({ id: 1 });

    const res = await request(app)
      .post('/api/settings/model/test')
      .send({ mode: 'byok', provider: 'openai', apiKey: GOOD_KEY, baseUrl: 'file:///etc/passwd', model: 'gpt-test' });

    expect(res.status).toBe(400);
    expect(stub.requests).toHaveLength(0);
  });

  it('requires an authenticated user', async () => {
    const stub = await useStub((_req, res) => sendJson(res, 200, completion));
    const app = makeApp(null);

    const res = await request(app)
      .post('/api/settings/model/test')
      .send({ mode: 'local', baseUrl: stub.url, model: 'llama3' });

    expect(res.status).toBe(401);
    expect(stub.requests).toHaveLength(0);
  });
});