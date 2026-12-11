/**
 * ai-settings-wiring.test.ts — a saved model credential must drive every Jin
 * model call for its owner, with no cross-request leakage.
 *
 * Proven against the real server (this file starts the real server.ts in-process
 * on a throwaway DB), not a stubbed router:
 *
 *   (a) after PUT /api/settings/model with a key, the server-side lead-score AI
 *       call (a getGenAI() path with no explicit key) is issued to the user's
 *       provider with that key in the Authorization header. The stub records a
 *       redacted label per request; the key itself is never logged or printed.
 *   (b) two concurrent requests from two users each carry their own key, and a
 *       direct overlapping-async-context check proves the store is per request.
 *   (c) PUT without apiKey keeps the stored key usable (re-save does not force
 *       a re-paste); an explicit empty string clears it.
 *   (d) GET /api/settings/models answers 200 with a provider list.
 *
 * Run with the temporary vitest.lane-a.config.ts (port 3761, per-run DB copy in
 * /tmp). The default vitest config targets the live service and must not be used.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { getUserAiPreferences, runWithUserAiPreferences } from '../src/services/genaiClient.js';

const PORT = 3761; // runbook: every test server above 3760
const FIXTURE_DB = fileURLToPath(new URL('../data/test-gate1.db', import.meta.url));
const TMP_DIR = mkdtempSync(join(tmpdir(), 'leadjin-lane-a-'));
const DB_PATH = join(TMP_DIR, 'test.db');
cpSync(FIXTURE_DB, DB_PATH);

const ADMIN_SECRET='lane-a-admin-do-not-echo';
const KEY_A='lane-a-key-user-a-do-not-echo';
const KEY_B='lane-a-key-user-b-do-not-echo';
const LABELS = new Map<string, string>([
  [KEY_A, 'A'],
  [KEY_B, 'B'],
]);

// The provider base URLs are hardcoded in genaiClient, so the only way to assert
// the exact Authorization header is to stub fetch in this process (the server
// runs in-process). Only the label is recorded; the key is never printed.
const realFetch = globalThis.fetch;
const calls: Array<{ label: string; url: string; authorization: string | null }> = [];

vi.stubGlobal('fetch', async (input: any, init?: any) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const headers = new Headers(init?.headers);
  const authorization = headers.get('authorization');
  if (url.includes('/chat/completions')) {
    const bearer = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
    calls.push({
      label: LABELS.get(bearer) ?? 'unknown',
      url,
      // Redacted on purpose: the test asserts the label, never the secret.
      authorization: authorization ? 'Bearer <redacted>' : null,
    });
    // Hold the response open so concurrent requests genuinely overlap.
    await new Promise((resolve) => setTimeout(resolve, 120));
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-lane-a',
        object: 'chat.completion',
        created: 0,
        model: 'stub',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: '{"hotLead":false,"keyInsight":"stub","priority":"low"}' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  return realFetch(input, init);
});

let serverUp = false;
let serverModule: typeof import('../server.js') | null = null;

async function waitForHealth(boot: string[]): Promise<void> {
  let lastStatus = 'no response';
  for (let i = 0; i < 240; i += 1) {
    try {
      const res = await realFetch(`http://127.0.0.1:${PORT}/api/health`);
      if (res.ok) return;
      lastStatus = `HTTP ${res.status}`;
    } catch (e) {
      lastStatus = `fetch failed: ${(e as Error).message}`;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `throwaway server on :${PORT} did not become healthy (last: ${lastStatus})\n` +
      `--- server log (tail) ---\n${boot.slice(-60).join('')}`,
  );
}

async function register(label: string): Promise<{ token: string; id: number }> {
  const res = await realFetch(`http://127.0.0.1:${PORT}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `lane-a-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`, password: 'pw' + Date.now() }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string; user: { id: number } };
  return { token: body.token, id: body.user.id };
}

async function api(path: string, token: string, init: RequestInit = {}): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PORT}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers as Record<string, string>) },
  });
}

function insertLead(userId: number): string {
  const db = new Database(DB_PATH);
  try {
    const leadId = `lane-a-lead-${userId}-${Date.now()}`;
    db.prepare(
      `INSERT INTO leads (lead_id, user_id, company, status, created_at) VALUES (?, ?, 'Lane A Test', 'NEW', CURRENT_TIMESTAMP)`,
    ).run(leadId, userId);
    return leadId;
  } finally {
    db.close();
  }
}

async function saveKey(token: string, provider: string, apiKey?: string): Promise<Response> {
  return api('/api/settings/model', token, {
    method: 'PUT',
    body: JSON.stringify(apiKey === undefined ? { mode: 'byok', provider } : { mode: 'byok', provider, apiKey }),
  });
}

beforeAll(async () => {
  process.env.PORT = String(PORT);
  process.env.DATABASE_PATH = DB_PATH;
  process.env.NODE_ENV = 'test';
  process.env.LEADJIN_ADMIN_SECRET = ADMIN_SECRET;
  process.env.LEADJIN_PROVIDER = 'ollama'; // process default; the caller's provider must win in BYOK
  // LJ-010/LJ-011: server.ts no longer starts on import (entry-module guard, and
  // no module-import timers). An in-process import starts the server explicitly.
  // This file starts the real server in-process, so there is no child process
  // to read: the server's own boot output is the only evidence of why it did
  // not come up. Capture it for the health timeout.
  const boot: string[] = [];
  const nativeLog = console.log;
  const nativeError = console.error;
  console.log = (...args: unknown[]) => {
    boot.push(args.map((a) => String(a)).join(' '));
    nativeLog(...args);
  };
  console.error = (...args: unknown[]) => {
    boot.push(args.map((a) => String(a)).join(' '));
    nativeError(...args);
  };
  let healthy = false;
  let captured = false;
  try {
    serverModule = await import('../server.js');
    // server.ts replaces console.log/error with its structured logger at module
    // load, so wrap the live logger: every boot line after this point is captured.
    const nativeLog = console.log;
    const nativeError = console.error;
    console.log = (...args: unknown[]) => {
      boot.push(args.map((a) => String(a)).join(' '));
      nativeLog(...args);
    };
    console.error = (...args: unknown[]) => {
      boot.push(args.map((a) => String(a)).join(' '));
      nativeError(...args);
    };
    captured = true;
    try {
      await serverModule.startServer();
      await waitForHealth(boot);
      healthy = true;
    } finally {
      if (captured) {
        console.log = nativeLog;
        console.error = nativeError;
      }
    }
  } catch (error) {
    if (String((error as Error)?.message).includes('did not become healthy')) throw error;
    throw new Error(
      `throwaway server on :${PORT} failed to start: ${error instanceof Error ? error.message : String(error)}
` +
        `--- server log (tail) ---
${boot.slice(-60).join('')}`,
    );
  }
  serverUp = healthy;
}, 120_000);

afterAll(() => {
  vi.unstubAllGlobals();
  if (serverUp) {
    // LJ-011: stop the tracked background timers; the listener itself is reaped
    // with the worker when the file finishes.
    serverModule?.stopServer();
  }
  rmSync(TMP_DIR, { recursive: true, force: true });
});

describe('saved model credential wiring', () => {
  it('(a) issues the Jin model call to the user provider with the saved key', async () => {
    const user = await register('a');
    const leadId = insertLead(user.id);

    const put = await saveKey(user.token, 'openrouter', KEY_A);
    expect(put.status).toBe(200);
    const saved = (await put.json()) as { hasKey: boolean };
    expect(saved.hasKey).toBe(true);

    // The key is never returned by the settings read.
    const settings = await api('/api/settings/model', user.token);
    expect(settings.status).toBe(200);
    const settingsBody = (await settings.json()) as Record<string, unknown>;
    expect(settingsBody.hasKey).toBe(true);
    expect(JSON.stringify(settingsBody)).not.toContain(KEY_A);

    const mark = calls.length;
    const score = await api(`/api/lead-score/${leadId}`, user.token, { method: 'POST' });
    expect(score.status).toBe(200);

    const own = calls.slice(mark);
    expect(own).toHaveLength(1);
    expect(own[0].label).toBe('A');
    expect(own[0].url).toContain('/chat/completions');
    expect(own[0].authorization).toBe('Bearer <redacted>');
  });

  it('(c) PUT without apiKey keeps the stored key; an explicit empty string clears it', async () => {
    const user = await register('keep');
    const leadId = insertLead(user.id);

    expect((await saveKey(user.token, 'openrouter', KEY_A)).status).toBe(200);

    // Re-save mode/provider with no apiKey: the stored key must survive.
    const resave = await saveKey(user.token, 'openrouter');
    expect(resave.status).toBe(200);
    expect(((await resave.json()) as { hasKey: boolean }).hasKey).toBe(true);

    const mark = calls.length;
    const score = await api(`/api/lead-score/${leadId}`, user.token, { method: 'POST' });
    expect(score.status).toBe(200);
    expect(calls.slice(mark).map((c) => c.label)).toEqual(['A']);

    // An explicit empty string clears the key.
    const clear = await api('/api/settings/model', user.token, {
      method: 'PUT',
      body: JSON.stringify({ mode: 'byok', provider: 'openrouter', apiKey: '' }),
    });
    expect(clear.status).toBe(200);
    expect(((await clear.json()) as { hasKey: boolean }).hasKey).toBe(false);

    const cleared = await api('/api/settings/model', user.token);
    expect(((await cleared.json()) as { hasKey: boolean }).hasKey).toBe(false);
  });

  it('(b) two concurrent requests from two users each carry their own key', async () => {
    const a = await register('conc-a');
    const b = await register('conc-b');
    const leadA = insertLead(a.id);
    const leadB = insertLead(b.id);

    expect((await saveKey(a.token, 'openrouter', KEY_A)).status).toBe(200);
    expect((await saveKey(b.token, 'openrouter', KEY_B)).status).toBe(200);

    const mark = calls.length;
    const [ra, rb] = await Promise.all([
      api(`/api/lead-score/${leadA}`, a.token, { method: 'POST' }),
      api(`/api/lead-score/${leadB}`, b.token, { method: 'POST' }),
    ]);
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(200);

    const labels = calls.slice(mark).map((c) => c.label).sort();
    expect(labels).toEqual(['A', 'B']);
    expect(new Set(labels).size).toBe(2);
  });

  it('(b2) the preference store is per async context, not module-global', async () => {
    async function inContext(key: string): Promise<string | undefined> {
    return runWithUserAiPreferences({ mode: 'byok', provider: 'openrouter', apiKey: key }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return getUserAiPreferences()?.apiKey;
    });
  }

    const [a, b] = await Promise.all([inContext(KEY_A), inContext(KEY_B)]);
    expect(a).toBe(KEY_A);
    expect(b).toBe(KEY_B);
    expect(getUserAiPreferences()).toBeUndefined();
  });

  it('(d) GET /api/settings/models answers 200 with a provider list', async () => {
    const user = await register('catalogue');
    const res = await api('/api/settings/models', user.token);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<Record<string, unknown>>;
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBeGreaterThan(0);
    expect(body.map((p) => p.provider)).toContain('openrouter');
    for (const entry of body) {
      expect(typeof entry.provider).toBe('string');
      expect(typeof entry.model).toBe('string');
    }
  });
});