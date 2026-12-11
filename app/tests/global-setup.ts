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
    const proc = spawn('npx', ['tsx', SERVER_PATH], {
      env: {
        ...process.env,
        DATABASE_PATH: dbPath,
        PORT,
        NODE_ENV: 'test',
        LEADJIN_ADMIN_SECRET: ADMIN_SECRET,
        // Test-only trusted proxy hop (see the header comment on this file).
        LEADJIN_TRUSTED_PROXIES: process.env.LEADJIN_TRUSTED_PROXIES || '127.0.0.2',
      },
      stdio: 'ignore',
      detached: true,
    });
    // Wait for the throwaway service to accept connections.
    for (let i = 0; i < 80; i += 1) {
      try {
        const res = await fetch(`http://localhost:${PORT}/api/health`);
        if (res.ok) break;
      } catch {
        /* not ready yet */
      }
      await sleep(250);
    }
  }
  const email = `test_${Date.now()}_${Math.random().toString(36).slice(2)}@leadjin-test.com`;
  const password = 'TestPassword123!';

  // Bootstrap a shared test user for the suite. If the configured API is not
  // reachable (a harness may pass a placeholder URL it never serves), a
  // per-file test that starts its own server (e.g. L1.5) must still run:
  // skip the shared bootstrap instead of failing the whole run.
  let token = '';
  try {
    const reg = await request(API_URL)
      .post('/api/auth/register')
      .send({ email, password });
    token = reg.body?.token ?? '';
    if (!token) {
      const loginRes = await request(API_URL)
        .post('/api/auth/login')
        .send({ email, password });
      token = loginRes.body?.token ?? '';
    }
  } catch (e) {
    console.warn(`[global-setup] no API at ${API_URL} (${(e as Error).message}); skipping shared bootstrap`);
    return;
  }
  if (!token) {
    console.warn(`[global-setup] could not obtain a test token at ${API_URL}; skipping shared bootstrap`);
    return;
  }

  const cachePath = resolve(__dirname, '.auth-cache.json');
  writeFileSync(cachePath, JSON.stringify({ email, password, token }));
}
