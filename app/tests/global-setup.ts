import request from 'supertest';
import { mkdirSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { ADMIN_SECRET } from './admin-secret';

const API_URL = process.env.API_URL || 'http://localhost:3001';
const ISOLATED = Boolean(process.env.API_URL);

export default async function setup() {
  if (ISOLATED) {
    // Start the throwaway LeadJin service with its own database (test-gate1.db)
    // on its own port so the acceptance tests never touch the live runtime DB.
    const { spawn } = await import('child_process');
    const { setTimeout: sleep } = await import('timers/promises');
    const SERVER_PATH = resolve(__dirname, '../server.ts');
    const PORT = new URL(API_URL).port;
    const healthUrl = `http://localhost:${PORT}/api/health`;
    const healthy = async (): Promise<boolean> => {
      try {
        const res = await fetch(healthUrl);
        return res.ok;
      } catch {
        return false;
      }
    };
    // CI starts the service in its own step and exports API_URL at it, so this
    // branch attaches to that service. A throwaway service is started only when
    // nothing answers on the target port; starting one anyway would race the
    // running service for the port and die with a swallowed EADDRINUSE.
    if (!(await healthy())) {
      // Honor TEST_DB_PATH when set (tests read the same path), else the
      // throwaway fixture database. The harness also declares 127.0.0.2 as a
      // trusted proxy so the hardening lane can drive a test-only reverse proxy
      // from that loopback alias; direct test clients use 127.0.0.1 and are not
      // trusted, which is what the proxy-rating test asserts.
      const dbPath = process.env.TEST_DB_PATH
        ? resolve(process.env.TEST_DB_PATH)
        : resolve(__dirname, '../data/test-gate1.db');
      // The fixture directory may be absent on a fresh checkout; the server exits
      // fatally when its DATABASE_PATH directory does not exist.
      mkdirSync(dirname(dbPath), { recursive: true });
      // `VITEST` is set by the runner and would be inherited by this child; it is
      // stripped so no runner-scoped flag can suppress the throwaway service's own
      // listen. `NODE_ENV=test` is the intended mode here and stays.
      // The harness owns the rate-limit ceiling explicitly: it boots a throwaway
      // test server, so it raises the ceiling with LEADJIN_RATE_LIMIT_MAX rather
      // than inferring a test ceiling from NODE_ENV inside server.ts. The flag
      // only ever raises the production default of 100; unset, production keeps
      // its own limit. The flag is read by the server at module load and cannot
      // be set by a request.
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        DATABASE_PATH: dbPath,
        PORT,
        NODE_ENV: 'test',
        LEADJIN_ADMIN_SECRET: ADMIN_SECRET,
        LEADJIN_RATE_LIMIT_MAX: process.env.LEADJIN_RATE_LIMIT_MAX || '100000',
        // Test-only trusted proxy hop (see the header comment on this file).
        LEADJIN_TRUSTED_PROXIES: process.env.LEADJIN_TRUSTED_PROXIES || '127.0.0.2',
        // Ensure the founder check can evaluate in test mode so the authLimiter
        // skip predicate does not throttle the suite when FOUNDER_EMAIL is unset.
        FOUNDER_EMAIL: process.env.FOUNDER_EMAIL || 'founder@leadjin.test',
        // Test-only opt-out key: the send gate fails closed without it, and the
        // shared harness server must be able to send (see tests/test-utils.ts).
        LEADJIN_OPT_OUT_KEY: process.env.LEADJIN_OPT_OUT_KEY || 'ci-test-opt-out-key-not-real-0123456789',
      };
      delete childEnv.VITEST;
      const proc = spawn('npx', ['tsx', SERVER_PATH], {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
      const log: string[] = [];
      proc.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
      proc.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
      // Wait for the throwaway service to accept connections, and fail loudly with
      // its own boot log if it never does: a silent proceed leaves the whole suite
      // authing against whatever else happens to hold the port.
      let up = false;
      for (let i = 0; i < 60 && !up; i += 1) {
        await sleep(500);
        up = await healthy();
      }
      if (!up) {
        try {
          if (proc.pid) process.kill(-proc.pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
        throw new Error(
          `throwaway service on ${healthUrl} did not become healthy in 30s\n` +
            `server log tail:\n${log.slice(-40).join('')}`,
        );
      }
    }
  }
  const email = `test_${Date.now()}_${Math.random().toString(36).slice(2)}@leadjin-test.com`;
  const password = 'TestPassword123!';

  const res = await request(API_URL)
    .post('/api/auth/register')
    .send({ email, password });

  let token = res.body.token;
  if (!token) {
    const loginRes = await request(API_URL)
      .post('/api/auth/login')
      .send({ email, password });
    token = loginRes.body.token;
  }

  const cachePath = resolve(__dirname, '.auth-cache.json');
  writeFileSync(cachePath, JSON.stringify({ email, password, token }));
}
