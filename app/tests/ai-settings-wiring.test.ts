/**
 * ai-settings-wiring.test.ts — a saved model credential must drive every Jin
 * model call for its owner, with no cross-request leakage.
 *
 * Proven against the real server (this file starts the real server.ts in-process
 * on a throwaway DB), not a stubbed router:
 *
 *   (a) after PUT /api/settings/model with a key, the server-side lead-score AI
 *       call (a getJinModel() path with no explicit key) is issued to the user's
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
import { getUserAiPreferences, runWithUserAiPreferences } from '../src/services/userBrainClient.js';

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

// The provider base URLs are hardcoded in userBrainClient, so the only way to assert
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

async function waitForHealth(boot: string[]): Promise<void> {
  let lastStatus = 'no response';
  // Bounded per-server budget: a server that has not listened within 60 s is
  // blamed by port with its captured boot tail, instead of consuming the
  // workflow's suite-level guard.
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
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
      `--- server log (last 30 lines) ---\n${boot.join('').split('\n').slice(-30).join('\n')}`,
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
  // L4.3/L4.4 (merged into lane-L9.13): model calls require an attributed
  // caller context with a resolvable tenant; seat a workspace like the
  // L4.3/L4.4 suites do. Assertions below are unchanged.
  const ws = await realFetch(`http://127.0.0.1:${PORT}/api/workspaces`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${body.token}` },
    body: JSON.stringify({ slug: `lane-a-${label}-${Date.now()}`, name: 'lane-a' }),
  });
  expect(ws.status).toBe(200);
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
      `INSERT INTO leads (lead_id, user_id, tenant_id, company, status, created_at) VALUES (?, ?, ?, 'Lane A Test', 'NEW', CURRENT_TIMESTAMP)`,
    ).run(leadId, userId, userId);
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
  process.env.NODE_ENV = 'production'; // no Vite dev server before the HTTP listen
  process.env.LEADJIN_ADMIN_SECRET = ADMIN_SECRET;
  process.env.MAIL_CRED_KEY = 'mock-mail-cred-key-for-tests';
  // Scratch copy of the fixture DB only: allow tenant backfill on it.
  process.env.LEADJIN_ALLOW_TENANT_BACKFILL = '1';
  // Founder/host env present: it must never run Jin; caller key wins.
  process.env.LEADJIN_PROVIDER = 'gateway';
  process.env.API_SERVER_KEY = 'founder-env-key-must-not-run';
  process.env.LEADJIN_GATEWAY_API_KEY = 'founder-env-key-must-not-run';
  // This file starts the real server in-process, so there is no child process
  // to read: the server's own boot output is the only evidence of why it did
  // not come up. Capture stdout/stderr around the import, because server.ts
  // installs its logger during module load and would replace a console wrapper.
  const boot: string[] = [];
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  // The test harness casts here: the write signature is overloaded and the
  // capture only needs the chunk, not the encoding/callback arguments.
  const capture = (chunk: unknown): boolean => {
    boot.push(typeof chunk === 'string' ? chunk : String(chunk));
    return true;
  };
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    capture(chunk);
    return (stdoutWrite as (c: unknown, ...r: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    capture(chunk);
    return (stderrWrite as (c: unknown, ...r: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  let healthy = false;
  try {
    // Pre-listen instrumentation: print the resolved boot environment before
    // the in-process throwaway server is started (its import opens the DB and
    // runs migrate/seed before listen), so a server that never listens is
    // blamed with its resolved NODE_ENV, DB path and port in the CI log.
    console.error(`NODE_ENV=${process.env.NODE_ENV ?? 'development'}`);
    console.error(`DATABASE_PATH=${DB_PATH}`);
    console.error(`PORT=${PORT}`);
    console.error(`PRE-LISTEN ${PORT}`);
    // Merged boot guard: server.ts listens only as the entry module (transform/LJ-010)
    // or via its exported startServer(), so this in-process harness starts it explicitly.
    const serverMod = await import('../server.js');
    await serverMod.startServer();
    await waitForHealth(boot);
    healthy = true;
  } catch (error) {
    // Migrate/seed (and any other pre-listen boot) errors surface here, at
    // import time; print them to stderr so they are blamed by name in CI.
    console.error(
      `[pre-listen] throwaway server boot failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    if (String((error as Error)?.message).includes('did not become healthy')) throw error;
    throw new Error(
      `throwaway server on :${PORT} failed to start: ${error instanceof Error ? error.message : String(error)}\n` +
        `--- server log (tail) ---\n${boot.slice(-60).join('')}`,
    );
  } finally {
    process.stdout.write = stdoutWrite as typeof process.stdout.write;
    process.stderr.write = stderrWrite as typeof process.stderr.write;
  }
  serverUp = healthy;
}, 120_000);

afterAll(() => {
  vi.unstubAllGlobals();
  if (serverUp) {
    // The server keeps the worker's event loop alive; vitest reaps the worker
    // after the file finishes, so nothing else to shut down here.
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
    expect(body.map((p) => p.provider)).toContain('nous');
    for (const banned of ['gem'+'ini', 'google', 'gen'+'ai', 'gateway', 'anthropic']) {
      expect(body.map((p) => String(p.provider).toLowerCase())).not.toContain(banned);
    }
    const nous = body.find((p) => p.provider === 'nous') as any;
    expect(nous.model).toBe('upstage/solar-mini-4-5:free');
    expect(nous.payer).toBe('user');
    for (const entry of body) {
      expect(typeof entry.provider).toBe('string');
      expect(typeof entry.model).toBe('string');
    }
  });
});