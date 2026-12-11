/**
 * error-middleware.test.ts — L2.1: one error middleware with a stable
 * { error, code } JSON shape, and a JSON 404 (never the SPA HTML fallback)
 * for unknown /api/* paths.
 *
 * Proven against the real server (this file starts the real server.ts
 * in-process on a throwaway DB, like ai-settings-wiring.test.ts), with the
 * hardcoded Ollama base (localhost:11434) stubbed to reject, so the
 * /api/jin/chat model call fails fast (provider down) instead of hanging.
 *
 * Run: the file is part of both vitest include lists in vitest.config.ts.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = 3762; // runbook: every test server above 3760
const FIXTURE_DB = fileURLToPath(new URL('../data/test-gate1.db', import.meta.url));
const TMP_DIR = mkdtempSync(join(tmpdir(), 'leadjin-l2-1-'));
const DB_PATH = join(TMP_DIR, 'test.db');
cpSync(FIXTURE_DB, DB_PATH);

const BASE = `http://127.0.0.1:${PORT}`;
const realFetch = globalThis.fetch;

// Simulate a provider outage: any call to the (hardcoded) Ollama base
// (localhost:11434) fails immediately with a fetch TypeError.
// providerErrorMessage is mutable so a regression test can inject a sentinel
// that must never reach the wire body.
let providerErrorMessage = 'fetch failed';

vi.stubGlobal('fetch', (async (input: any, init?: any) => {
  const url = typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.href
      : String((input as any)?.url ?? '');
  if (url.includes(':11434')) {
    throw new TypeError(providerErrorMessage);
  }
  return realFetch(input, init);
}) as typeof fetch);

let serverModule: typeof import('../server.js') | null = null;
let baseUrl = '';

async function waitForHealth(): Promise<void> {
  for (let i = 0; i < 120; i += 1) {
    try {
      const res = await realFetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch {
      /* not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`throwaway server on :${PORT} did not become healthy`);
}

async function register(): Promise<string> {
  const res = await realFetch(`${BASE}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `l21-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`,
      password: 'pw' + Date.now(),
    }),
  });
  const body = (await res.json()) as { token: string };
  expect(body.token).toBeTruthy();
  return body.token;
}

async function assertJsonErrorShape(res: Response): Promise<Record<string, unknown>> {
  expect(res.headers.get('content-type')).toContain('application/json');
  const body = (await res.json()) as Record<string, unknown>;
  expect(body).toHaveProperty('code');
  expect(body).toHaveProperty('error');
  expect(typeof body.error).toBe('string');
  expect(typeof body.code).toBe('string');
  expect((body.code as string).length).toBeGreaterThan(0);
  return body;
}

beforeAll(async () => {
  process.env.PORT = String(PORT);
  process.env.DATABASE_PATH = DB_PATH;
  process.env.NODE_ENV = 'test';
  process.env.LEADJIN_ADMIN_SECRET = 'l21-admin-secret-do-not-echo';
  process.env.LEADJIN_PROVIDER = 'ollama';
  // LJ-010/LJ-011: server.ts no longer starts on import; start explicitly.
  serverModule = await import('../server.js');
  await serverModule.startServer();
  await waitForHealth();
  baseUrl = BASE;
}, 120_000);

afterAll(() => {
  vi.unstubAllGlobals();
  if (serverModule) {
    serverModule.stopServer();
  }
  rmSync(TMP_DIR, { recursive: true, force: true });
});

describe('L2.1 error middleware', () => {
  it('unknown /api/* path returns JSON 404 with the { error, code } shape', async () => {
    const res = await realFetch(`${baseUrl}/api/l21-not-a-route`);
    expect(res.status).toBe(404);
    await assertJsonErrorShape(res);
  });

  it('provider down on /api/jin/chat answers within 5 s with a coded error, not a hang', async () => {
    const token = await register();
    const started = Date.now();
    const res = await realFetch(`${baseUrl}/api/jin/chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hello world no tool match' }),
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(5000);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThanOrEqual(599);
    const body = await assertJsonErrorShape(res);
    expect(typeof body.code).toBe('string');
    expect((body.code as string).length).toBeGreaterThan(0);
  });

  it('provider failure body does not leak the raw provider message into detail', async () => {
    const sentinel = `SENTINEL-PROVIDER-$${Math.random().toString(36).slice(2)}`;
    const token = await register();
    const previous = providerErrorMessage;
    providerErrorMessage = `${sentinel} upstream said boom`;
    try {
      const res = await realFetch(`${baseUrl}/api/jin/chat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'hello world no tool match' }),
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThanOrEqual(599);
      const body = (await res.json()) as Record<string, unknown>;
      expect(JSON.stringify(body)).not.toContain(sentinel);
      expect(body).toHaveProperty('code');
      expect(body).toHaveProperty('error');
      expect(typeof body.code).toBe('string');
      expect(typeof body.error).toBe('string');
    } finally {
      providerErrorMessage = previous;
    }
  });

  it('malformed JSON body on an /api route returns 400 with the { error, code } shape', async () => {
    const res = await realFetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"email": "broken',
    });
    expect(res.status).toBe(400);
    const body = await assertJsonErrorShape(res);
    expect(body.code).toBe('bad_request');
    expect(body.error).toBe('Bad Request');
  });

  it('oversized JSON body on an /api route returns 413 with a truthful { error, code } shape', async () => {
    const res = await realFetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(300 * 1024) }),
    });
    expect(res.status).toBe(413);
    const body = await assertJsonErrorShape(res);
    expect(body.code).toBe('payload_too_large');
    expect(body.error).toBe('Payload Too Large');
  });
});
