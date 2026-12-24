/**
 * L2.2 — /api/jin/chat resolves the caller's provider per request (LJ-001)
 * and never leaves a rejection unhandled (LJ-002).
 *
 * Path A: a BYOK caller with a saved key reaches THEIR configured provider
 *         (mocked OpenAI-compatible endpoint) with THEIR credential and gets
 *         the provider's real completion — not the old '[STUBBED …]' text.
 * Path B: a caller whose resolved provider has no usable credential gets the
 *         coded 409 model_not_configured — never a stub string.
 * Path C: a provider failure surfaces as a coded JSON error response (the
 *         route never hangs and never leaks an unhandled rejection).
 *
 * Hermetic by design: in-memory SQLite, the router mounted on a bare express
 * app, and global fetch stubbed — no server, no live database, no network.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createCompleteJinRouter } from '../src/services/jinCompleteRoutes';
import { runWithUserAiPreferences, type UserAiPreferences } from '../src/services/userBrainClient';

const NOUS_BASE = 'https://inference-api.nousresearch.com/v1';
const BYOK_KEY = 'byok-test-key-123';

/** Env vars this suite toggles; saved/restored around every test. */
const ENV_KEYS = [
  'LEADJIN_AI_MODE',
  'LEADJIN_AI_PROVIDER',
  'LEADJIN_USER_API_KEY',
  'API_SERVER_KEY',
  'LEADJIN_GATEWAY_API_KEY',
] as const;

let savedEnv: Record<string, string | undefined> = {};

function buildApp(callerPrefs?: UserAiPreferences) {
  const db = new Database(':memory:');
  const app = express();
  app.use(express.json());
  // Mirror the host middleware in server.ts: the signed-in caller's stored
  // model preferences are published per request. Env/founder keys are never
  // a route, so tests set them and still expect caller-only behaviour.
  app.use((req, _res, next) => runWithUserAiPreferences(callerPrefs, () => next()));
  app.use(
    '/',
    createCompleteJinRouter(db, () => ({ id: 1, email: 'tester@leadjin.test' }))
  );
  return app;
}

function setFounderEnv() {
  // Founder/host keys present in env must never run or pay for Jin.
  process.env.LEADJIN_AI_MODE = 'byok';
  process.env.LEADJIN_AI_PROVIDER = 'gateway';
  process.env.LEADJIN_USER_API_KEY = 'founder-env-key-must-not-run';
  process.env.API_SERVER_KEY = 'founder-env-key-must-not-run';
  process.env.LEADJIN_GATEWAY_API_KEY = 'founder-env-key-must-not-run';
}

beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('POST /api/jin/chat (provider resolution)', () => {
  it('path A: a saved BYOK key reaches the configured provider with the caller credential and returns its real completion', async () => {
    setFounderEnv();

    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: 'Hello from the mock nous provider' } }],
        }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await request(buildApp({ mode: 'byok', provider: 'nous', apiKey: BYOK_KEY }))
      .post('/chat')
      .send({ message: 'hello Jin' });

    expect(res.status).toBe(200);
    expect(res.body.reply).toBe('Hello from the mock nous provider');
    expect(res.body.source).toBe('nous');
    expect(res.body.isStubbed).toBe(false);

    // The request hit the USER's provider with the USER's key.
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${NOUS_BASE}/chat/completions`);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${BYOK_KEY}`);
    expect(JSON.stringify(calls)).not.toContain('founder-env-key-must-not-run');
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.messages.some((m: { content: string }) => m.content.includes('hello Jin'))).toBe(true);

    // And no stub text anywhere in the response.
    expect(JSON.stringify(res.body)).not.toContain('STUBBED');
  });

  it('path B: no usable model configured returns coded 409 model_not_configured, not the stub', async () => {
    // Founder env keys exist, but the caller connected no model of their own.
    setFounderEnv();

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await request(buildApp())
      .post('/chat')
      .send({ message: 'hello Jin' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('model_not_configured');
    expect(res.body.action).toBe('open_ai_connection_settings');
    expect(res.body.reply).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('STUBBED');
    // Refusal happens before any provider dispatch.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('path C: a provider failure becomes a coded JSON error — no hang, no unhandled rejection', async () => {
    setFounderEnv();

    // Every provider leg (nous + the hermetic local fallback) rejects.
    const fetchMock = vi.fn(async () => {
      throw new Error('ECONNREFUSED mock provider down');
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await request(buildApp({ mode: 'byok', provider: 'nous', apiKey: BYOK_KEY }))
      .post('/chat')
      .send({ message: 'hello Jin' });

    expect(res.status).toBe(502);
    expect(res.body.code).toBe('model_unavailable');
    expect(res.body.reply).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('STUBBED');
    // The failure was the caller's provider leg, attempted with their key.
    expect(fetchMock).toHaveBeenCalled();
  });

  it('message is required', async () => {
    const res = await request(buildApp()).post('/chat').send({});
    expect(res.status).toBe(400);
  });
});
