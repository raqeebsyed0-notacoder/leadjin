import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as http from 'http';
import { createHash } from 'crypto';
import Database from 'better-sqlite3';
import { waitForHealth } from './harness-health';
import { resolve } from 'path';
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, openSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * LeadJin hardening lane — audit blocks B (session revocation, rate limiting
 * behind a proxy) and K (CSRF surface, security headers).
 *
 * Every area has a positive control, so a route/limiter/header that refuses
 * everyone (or a control that never exercises the code) cannot pass silently.
 *
 * The rate-limit tests need a source address that is not the shared test client:
 * the limiter keys per IP, so exhausting the 127.0.0.1 bucket would poison the
 * rest of the suite. They bind 127.0.0.3 / 127.0.0.4 directly and drive the
 * "behind a proxy" direction through a test-only proxy on 127.0.0.2, which the
 * harness trusts as a proxy (LEADJIN_TRUSTED_PROXIES=127.0.0.2). Direct clients
 * from 127.0.0.1/3/4 are not trusted, which is exactly the property under test.
 */

const API_URL = process.env.LEADJIN_TEST_API_URL || process.env.API_URL || 'http://localhost:3291';
const BASE = new URL(API_URL);
const PORT = Number(BASE.port || 80);
const DIRECT_HOST = '127.0.0.1';
const PROXY_HOST = '127.0.0.2';
const PROXY_PORT = 20000 + (process.pid % 20000); // pid-scoped: parallel teams must not collide
const DB_PATH =
  process.env.LEADJIN_TEST_DB_PATH || process.env.TEST_DB_PATH ||
  process.env.DATABASE_PATH ||
  resolve(__dirname, '../data/test-gate1.db');

const unique = () => `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

type Res = { status: number; headers: Record<string, any>; body: any };

function rawRequest(opts: {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  localAddress?: string;
  viaProxy?: boolean;
  port?: number;
}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { ...(opts.headers || {}) };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(payload));
    }
    const req = http.request(
      {
        host: DIRECT_HOST, // proxy listens on 127.0.0.1; 127.0.0.2 as a destination is unrouted in this VM
        port: opts.viaProxy ? PROXY_PORT : (opts.port ?? upstreamPort),
        path: opts.path,
        method: opts.method,
        headers,
        localAddress: opts.localAddress,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          let body: any = text;
          try {
            body = text ? JSON.parse(text) : null;
          } catch {
            /* keep the raw text */
          }
          resolve({ status: res.statusCode || 0, headers: res.headers, body });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function registerUser(
  sourceIp = '127.0.0.5',
): Promise<{ token: string; id: number; email: string; password: string }> {
  const email = `sec_${unique()}@example.test`;
  const password = `TestPassword123!${unique().slice(0, 4)}`;
  const res = await rawRequest({
    method: 'POST',
    path: '/api/auth/register',
    localAddress: sourceIp,
    body: { email, password },
  });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  expect(res.body?.token, 'register must return a token').toBeTruthy();
  return { token: res.body.token, id: Number(res.body.user.id), email, password };
}

async function login(
  email: string,
  password: string,
  sourceIp = '127.0.0.5',
): Promise<Res> {
  return rawRequest({
    method: 'POST',
    path: '/api/auth/login',
    localAddress: sourceIp,
    body: { email, password },
  });
}

// ── Test-only reverse proxy: forwards to the API and preserves the real client
//    in X-Forwarded-For, the way a trusted edge would.
let proxy: http.Server | undefined;
// The rate-limit block runs against its own production-mode server (real 100
// requests / 15 min ceiling); the proxy follows it while that block is active.
let upstreamPort = PORT;

beforeAll(
  () =>
    new Promise<void>((resolve, reject) => {
      proxy = http.createServer((clientReq, clientRes) => {
        const peer = clientReq.socket.remoteAddress || '';
        const incoming = clientReq.headers['x-forwarded-for'];
        const first = incoming ? String(incoming).split(',')[0].trim() : '';
        // The edge already carries the real client IP in X-Forwarded-For; forward
        // that value (falling back to the immediate peer when absent) so the
        // trusted hop sees the client, not the test client's loopback address.
        const xff = first || peer;
        const headers: http.IncomingHttpHeaders = {
          ...clientReq.headers,
          'x-forwarded-for': xff,
        };
        const up = http.request(
          {
            host: DIRECT_HOST,
            port: upstreamPort,
            path: clientReq.url,
            method: clientReq.method,
            headers,
            // Present the proxy as its own loopback alias so the server sees the
            // trusted hop it is configured with (not 127.0.0.1).
            localAddress: PROXY_HOST,
          },
          (upRes) => {
            clientRes.writeHead(upRes.statusCode || 502, upRes.headers);
            upRes.pipe(clientRes);
          },
        );
        up.on('error', () => {
          if (!clientRes.headersSent) clientRes.writeHead(502).end();
          else clientRes.destroy();
        });
        clientReq.pipe(up);
      });
      proxy.on('error', reject);
      proxy.listen(PROXY_PORT, DIRECT_HOST, resolve); // upstream hop still presents PROXY_HOST as source
    }),
);

afterAll(
  () =>
    new Promise<void>((resolve) => {
      proxy?.close(() => resolve());
    }),
);

// ── 1. Session revocation ───────────────────────────────────────────────────
describe('1. Session revocation', () => {
  it('logout invalidates the bearer token immediately on the cached read path', async () => {
    const user = await registerUser('127.0.0.6');

    // Warm the 60 s session cache with the bearer token on a cached route.
    const warm = await rawRequest({
      method: 'GET',
      path: '/api/user/profile',
      localAddress: '127.0.0.6',
      headers: auth(user.token),
    });
    expect(warm.status, 'control: token is valid before logout').toBe(200);
    const warm2 = await rawRequest({
      method: 'GET',
      path: '/api/user/profile',
      localAddress: '127.0.0.6',
      headers: auth(user.token),
    });
    expect(warm2.status, 'cache warm on a second read').toBe(200);

    const out = await rawRequest({
      method: 'POST',
      path: '/api/auth/logout',
      localAddress: '127.0.0.6',
      headers: auth(user.token),
    });
    expect(out.status, 'logout').toBe(200);

    const after = await rawRequest({
      method: 'GET',
      path: '/api/user/profile',
      localAddress: '127.0.0.6',
      headers: auth(user.token),
    });
    expect(after.status, 'old bearer token after logout (cached path)').toBe(401);

    const me = await rawRequest({
      method: 'GET',
      path: '/api/auth/me',
      localAddress: '127.0.0.6',
      headers: auth(user.token),
    });
    expect(me.status, 'old bearer token after logout (/api/auth/me)').toBe(401);
  });

  it('password reset revokes every existing session, including tokens cached in the 60 s cache', async () => {
    const user = await registerUser('127.0.0.7');
    const second = await login(user.email, user.password, '127.0.0.7');
    expect(second.status, 'second login').toBe(200);
    const tokenB = second.body.token;

    // Populate the cache with the first token.
    const warm = await rawRequest({
      method: 'GET',
      path: '/api/user/profile',
      localAddress: '127.0.0.7',
      headers: auth(user.token),
    });
    expect(warm.status, 'cache warm').toBe(200);

    const db = new Database(DB_PATH);
    let resetToken = '';
    try {
      resetToken = `rs_${unique()}`;
      db.prepare(
        // L1.5 (transform): the merged server stores only the SHA-256 hash (token NULL).
        "INSERT INTO password_reset_tokens (user_id, token, token_hash, expires_at) VALUES (?, NULL, ?, datetime('now','+1 hour'))",
      ).run(user.id, createHash('sha256').update(resetToken, 'utf8').digest('hex'));
    } finally {
      db.close();
    }

    const rotatedPassword = `Rotated_${unique()}_Ab9!`;
    const reset = await rawRequest({
      method: 'POST',
      path: '/api/auth/reset',
      localAddress: '127.0.0.7',
      body: { token: resetToken, password: rotatedPassword },
    });
    expect(reset.status, `reset -> ${reset.status} ${JSON.stringify(reset.body)}`).toBe(200);

    const cachedAfter = await rawRequest({
      method: 'GET',
      path: '/api/user/profile',
      localAddress: '127.0.0.7',
      headers: auth(user.token),
    });
    expect(cachedAfter.status, 'cached token A after password reset').toBe(401);

    const freshAfter = await rawRequest({
      method: 'GET',
      path: '/api/user/profile',
      localAddress: '127.0.0.7',
      headers: auth(tokenB),
    });
    expect(freshAfter.status, 'uncached token B after password reset').toBe(401);
  });
});

// ── 2. Rate limiting behind a proxy ─────────────────────────────────────────
// The production ceiling (100 requests / 15 minutes) only exists outside test
// mode, so this block runs against its own production-mode server on a
// throwaway port and its own database copy. The shared harness stays on the
// test ceiling so a full-suite run does not spend the auth budget.
const RATE_PORT = Number(process.env.RATE_PORT || (21000 + (process.pid % 20000)));
function markStopping(child: ChildProcess | null): void {
  if (child) (child as unknown as { __stopping?: boolean }).__stopping = true;
}

let rateServer: ChildProcess | undefined;
let rateLog = '';

describe('2. Rate limiting behind a proxy', () => {
  let rateDb = '';

  beforeAll(async () => {
    rateDb = join(tmpdir(), `lj-rate-${process.pid}-${Date.now()}.db`);
    copyFileSync(DB_PATH, rateDb);
    rateLog = join(tmpdir(), `lj-rate-boot-${process.pid}.log`);
    const logFd = openSync(rateLog, 'w');
    // Pre-listen instrumentation: print the resolved boot environment before
    // the throwaway rate-limit server is started, so a child that never
    // listens is blamed with its resolved NODE_ENV, DB path and port visible
    // in the CI log.
    console.error(`NODE_ENV=production`);
    console.error(`DATABASE_PATH=${rateDb}`);
    console.error(`PORT=${RATE_PORT}`);
    console.error(`PRE-LISTEN ${RATE_PORT}`);
    // The throwaway server must boot for real. `VITEST` is set by the runner and
    // inherited by every child it spawns, so it is stripped here: a guard keyed
    // on the runner's own env would otherwise suppress the child's listen and
    // the health wait would expire with a live-but-not-listening process.
    const serverEnv: NodeJS.ProcessEnv = { ...process.env };
    delete serverEnv.VITEST;
    Object.assign(serverEnv, {
      NODE_ENV: 'production',
      PORT: String(RATE_PORT),
      DATABASE_PATH: rateDb,
      LEADJIN_TRUSTED_PROXIES: '127.0.0.2',
      MAIL_CRED_KEY: 'ci-test-mail-cred-key-not-real',
      LEADJIN_ALLOW_TENANT_BACKFILL: '1', // scratch copy only (migration 0007)
      LEADJIN_OPT_OUT_KEY: 'ci-test-opt-out-key-not-real-0123456789',
      // Production mode refuses to boot without this; the throwaway server
      // gets a test-only value so the real rate-limit ceiling can run.
      LEADJIN_ADMIN_SECRET:
        process.env.LEADJIN_ADMIN_SECRET || 'test-only-rate-limit-secret',
    });
    const server = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
      cwd: resolve(__dirname, '..'),
      env: serverEnv,
      stdio: ['ignore', logFd, logFd],
    });
    rateServer = server;
    server.on('exit', (code, signal) => {
      if ((server as unknown as { __stopping?: boolean }).__stopping) return;
      console.error(`[rate-server:${RATE_PORT}] exited early code=${code} signal=${signal}`);
    });
    upstreamPort = RATE_PORT;
    await waitForHealth(RATE_PORT, server, {
      timeoutMs: 120_000,
      intervalMs: 250,
      label: 'rate-limit server',
      logFile: rateLog,
    });
  }, 240000);

  afterAll(() => {
    upstreamPort = PORT;
    if (rateServer) {
      markStopping(rateServer);
      rateServer.kill('SIGKILL');
    }
  });

  it('behind a trusted proxy the limiter keys on the real client, not the proxy', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 101; i += 1) {
      const res = await rawRequest({
        method: 'POST',
        path: '/api/auth/login',
        viaProxy: true,
        headers: { 'x-forwarded-for': `203.0.113.${100 + i}` },
        body: { email: `rl_proxy_${i}_${unique()}@example.test`, password: 'x' },
      });
      statuses.push(res.status);
    }
    const limited = statuses.filter((s) => s === 429);
    expect(limited, `expected no 429 across 101 distinct clients, got ${limited.length}`).toHaveLength(0);
    expect(statuses.every((s) => s === 401), `statuses: ${statuses.join(',')}`).toBe(true);
  }, 180_000);

  it('one real client behind the proxy is still limited, and a different client is not', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 101; i += 1) {
      const res = await rawRequest({
        method: 'POST',
        path: '/api/auth/login',
        viaProxy: true,
        headers: { 'x-forwarded-for': '203.0.113.10' },
        body: { email: `rl_one_${i}_${unique()}@example.test`, password: 'x' },
      });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 100).every((s) => s === 401), 'first 100 allowed').toBe(true);
    expect(statuses[100], '101st request from the same client').toBe(429);

    const other = await rawRequest({
      method: 'POST',
      path: '/api/auth/login',
      viaProxy: true,
      headers: { 'x-forwarded-for': '203.0.113.11' },
      body: { email: 'rl_other@example.test', password: 'x' },
    });
    expect(other.status, 'different real client is not blocked by the first client').toBe(401);

    // A direct client that spoofs the proxy's client IP is not keyed by it.
    const spoofed = await rawRequest({
      method: 'POST',
      path: '/api/auth/login',
      localAddress: '127.0.0.4',
      headers: { 'x-forwarded-for': '203.0.113.10' },
      body: { email: 'rl_spoof@example.test', password: 'x' },
    });
    expect(spoofed.status, 'direct client spoofing the proxy key').not.toBe(429);
  }, 180_000);

  it('a direct client cannot bypass the limiter by rotating X-Forwarded-For', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 101; i += 1) {
      const res = await rawRequest({
        method: 'POST',
        path: '/api/auth/login',
        localAddress: '127.0.0.3',
        headers: { 'x-forwarded-for': `198.51.100.${i}` },
        body: { email: `rl_direct_${i}_${unique()}@example.test`, password: 'x' },
      });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 100).every((s) => s === 401), 'first 100 from one direct client').toBe(true);
    expect(statuses[100], '101st direct request, regardless of XFF').toBe(429);
  }, 180_000);
});

// ── 3. CSRF surface ─────────────────────────────────────────────────────────
describe('3. CSRF surface', () => {
  it('no state-changing route authenticates by cookie: a cross-origin cookie-only write is refused', async () => {
    const user = await registerUser('127.0.0.6');
    const cookie = `leadjin_session=${user.token}; sid=${user.token}`;

    const crossOrigin = await rawRequest({
      method: 'PUT',
      path: '/api/user/preferences',
      headers: { Origin: 'https://evil.example', Cookie: cookie },
      body: { company_name: 'CSRF Attacked' },
    });
    expect(crossOrigin.status, 'cookie-only cross-origin write').toBe(401);

    const noOrigin = await rawRequest({
      method: 'PUT',
      path: '/api/user/preferences',
      headers: { Cookie: cookie },
      body: { company_name: 'CSRF Attacked' },
    });
    expect(noOrigin.status, 'cookie-only same-origin-looking write').toBe(401);

    // Positive control: the same write with the bearer token succeeds, so the
    // 401 above is authentication, not a broken route.
    const ok = await rawRequest({
      method: 'PUT',
      path: '/api/user/preferences',
      headers: { Origin: 'https://app.example', Cookie: cookie, ...auth(user.token) },
      body: { company_name: 'Legit Update' },
    });
    expect(ok.status, 'bearer-authenticated write').toBe(200);

    // And the disallowed origin gets no CORS permission at all.
    const preflight = await rawRequest({
      method: 'OPTIONS',
      path: '/api/user/preferences',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
    });
    expect(
      preflight.headers['access-control-allow-origin'] || '',
      'evil origin must not receive an allow-origin',
    ).toBeFalsy();
  });
});

// ── 4. Security headers ─────────────────────────────────────────────────────
describe('4. Security headers', () => {
  it('sends the baseline hardening headers on a real response, and HSTS only over HTTPS', async () => {
    const httpRes = await rawRequest({ method: 'GET', path: '/api/health' });
    expect(httpRes.headers['x-content-type-options'], 'X-Content-Type-Options').toBe('nosniff');
    const frame = httpRes.headers['x-frame-options'];
    const csp = httpRes.headers['content-security-policy'] || '';
    expect(
      frame || /frame-ancestors/.test(csp),
      'X-Frame-Options or CSP frame-ancestors',
    ).toBeTruthy();
    expect(httpRes.headers['referrer-policy'], 'Referrer-Policy').toBeTruthy();
    expect(httpRes.headers['strict-transport-security'], 'HSTS must not be sent over plain HTTP').toBeFalsy();

    // Through the trusted proxy with https negotiated at the edge: HSTS is added.
    const httpsRes = await rawRequest({
      method: 'GET',
      path: '/api/health',
      viaProxy: true,
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(httpsRes.status, 'proxy health').toBe(200);
    expect(
      httpsRes.headers['strict-transport-security'] || '',
      'HSTS on an HTTPS request through the trusted proxy',
    ).toMatch(/max-age=/);

    // A direct client cannot forge the https scheme to earn HSTS.
    const spoofed = await rawRequest({
      method: 'GET',
      path: '/api/health',
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(spoofed.headers['strict-transport-security'], 'HSTS must not be spoofed by a direct client').toBeFalsy();
  });
});