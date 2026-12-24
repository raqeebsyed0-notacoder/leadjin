/**
 * model-connection-test.test.ts — POST /api/settings/model/test.
 *
 * LJ-037: the baseUrl is caller-supplied, so the outbound guard refuses
 * loopback and link-local targets before any request is made. The stub servers
 * below bind 127.0.0.1 — exactly the SSRF surface this lane closes — so every
 * reachable-path assertion is now a refusal assertion with zero stub requests.
 *
 * The legitimate-public pass-through and the named refusal codes are covered by
 * tests/safe-fetch-canary.test.ts, which runs without the app server.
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

const GOOD_KEY = 'test-key-good-do-not-echo';

function encryptTestKey(plain: string): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', scryptSync(TEST_SECRET, 'salt', 32), iv);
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
  it('byok: a loopback baseUrl is refused with a named error and no request', async () => {
    const stub = await useStub((_req, res) => sendJson(res, 200, completion));
    const app = makeApp({ id: 1 });

    const res = await request(app)
      .post('/api/settings/model/test')
      .send({ mode: 'byok', provider: 'openai', apiKey: GOOD_KEY, baseUrl: stub.url, model: 'gpt-test' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: false, status: 0, model: 'gpt-test' });
    expect(res.body.error).toContain('outbound guard');
    expect(res.body.error).toContain('BLOCKED_ADDRESS');
    expect(stub.requests).toHaveLength(0);
  });

  it('byok: the cloud metadata address is refused before any request', async () => {
    const app = makeApp({ id: 1 });

    const res = await request(app)
      .post('/api/settings/model/test')
      .send({
        mode: 'byok',
        provider: 'openai',
        apiKey: GOOD_KEY,
        baseUrl: 'http://169.254.169.254',
        model: 'gpt-test',
      });

    expect(res.body).toMatchObject({ ok: false, status: 0 });
    expect(res.body.error).toContain('BLOCKED_ADDRESS');
  });

  it('local: an unconfirmed loopback baseUrl is refused before any request', async () => {
    const stub = await useStub((_req, res) => sendJson(res, 200, { models: [{ name: 'llama3' }] }));
    const app = makeApp({ id: 1 });

    // User local model is allowed only as the user's own confirmed endpoint;
    // an unconfirmed loopback target (host Ollama assumption) never dispatches.
    const res = await request(app)
      .post('/api/settings/model/test')
      .send({ mode: 'local', baseUrl: stub.url, model: 'llama3' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: false, kind: 'local', reason: 'user_endpoint_not_confirmed' });
    expect(res.body.error).toContain('confirm');
    expect(stub.requests).toHaveLength(0);

    // Metadata targets stay blocked even when the user confirms the endpoint.
    const meta = await request(app)
      .post('/api/settings/model/test')
      .send({ mode: 'local', baseUrl: 'http://169.254.169.254', model: 'llama3', confirmedUserEndpoint: true });
    expect(meta.body).toMatchObject({ ok: false, kind: 'local', reason: 'blocked_target' });
    expect(meta.body.error).toContain('outbound guard');
    expect(stub.requests).toHaveLength(0);
  });

  it('uses the stored key but still refuses a loopback baseUrl without returning it', async () => {
    const stub = await useStub((_req, res) => sendJson(res, 200, completion));
    const app = makeApp({ id: 1 }, { mode: 'byok', provider: 'openai', apiKey: encryptTestKey(GOOD_KEY) });

    const res = await request(app)
      .post('/api/settings/model/test')
      .send({ mode: 'byok', provider: 'openai', baseUrl: stub.url, model: 'gpt-test' });

    expect(res.body).toMatchObject({ ok: false, status: 0 });
    expect(res.body.error).toContain('BLOCKED_ADDRESS');
    expect(JSON.stringify(res.body)).not.toContain(GOOD_KEY);
    expect(stub.requests).toHaveLength(0);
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