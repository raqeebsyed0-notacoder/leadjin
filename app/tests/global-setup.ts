import request from 'supertest';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { ADMIN_SECRET } from './admin-secret';

import { getFreePort, copyFixtureDb, startTestServer, waitForHealth, killChildProcess } from './test-utils.js';

const API_URL = process.env.API_URL || 'http://localhost:3001';
const ISOLATED = Boolean(process.env.API_URL);

let isolatedServer: ReturnType<typeof startTestServer> | null = null;
let isolatedPort: number | null = null;
let isolatedDbPath: string | null = null;

export default async function setup() {
  if (ISOLATED) {
    // CI starts the service in its own step (Start service) on API_URL and
    // copies the fixture to TEST_DB_PATH once, before that service opens it.
    // When that service is healthy, attach to it: never copy the fixture over
    // TEST_DB_PATH and never spawn a second service on the same file. Doing
    // so raced the running service for its live WAL database (copy-over plus
    // stale -wal/-shm sidecars), which surfaced in the L7.2 gate run as
    // SQLITE_IOERR_SHORT_READ / "disk I/O error" and a silent in-memory
    // fallback in the second process (run 48925803743). Main attaches the
    // same way and stays green.
    let healthy = false;
    try {
      healthy = (await fetch(`${API_URL}/api/health`)).ok;
    } catch {
      healthy = false;
    }
    if (!healthy) {
      // Nothing answers on API_URL: start the throwaway service. Reopen the
      // path the tests read (TEST_DB_PATH when set, else the fixture path);
      // copy the fixture only when that file does not exist yet, never over
      // a file another process may be serving.
      const PORT = await getFreePort();
      const dbPath = process.env.TEST_DB_PATH
        ? resolve(process.env.TEST_DB_PATH)
        : resolve(__dirname, '../data/test-gate1.db');
      mkdirSync(dirname(dbPath), { recursive: true });
      if (!existsSync(dbPath)) {
        await copyFixtureDb(dbPath);
      }
      isolatedServer = startTestServer(PORT, dbPath, {
        LEADJIN_TRUSTED_PROXIES: process.env.LEADJIN_TRUSTED_PROXIES || '127.0.0.2',
      });
      isolatedPort = PORT;
      isolatedDbPath = dbPath;
      await waitForHealth(PORT);
      process.env.API_URL = `http://localhost:${PORT}`;
    }
  } else {
    // Non-isolated test run: start our own throwaway server on an ephemeral port
    // so tests never hit the live service on :3001.
    const PORT = await getFreePort();
    const dbPath = resolve(__dirname, '../data/test-gate1.db');
    mkdirSync(dirname(dbPath), { recursive: true });
    await copyFixtureDb(dbPath);
    isolatedServer = startTestServer(PORT, dbPath, {
      LEADJIN_TRUSTED_PROXIES: process.env.LEADJIN_TRUSTED_PROXIES || '127.0.0.2',
    });
    isolatedPort = PORT;
    isolatedDbPath = dbPath;
    await waitForHealth(PORT);
    process.env.API_URL = `http://localhost:${PORT}`;
  }
  const email = `test_${Date.now()}_${Math.random().toString(36).slice(2)}@leadjin-test.com`;
  const password = 'TestPassword123!';

  // Bootstrap a shared test user for the suite. Both sides agree on the goal:
  // a shared token when the API is reachable (register, falling back to login).
  // L1.5 adds that an unreachable API must skip the bootstrap instead of
  // failing the run, so per-file tests that start their own server still run.
  let token = '';
  try {
    const target = process.env.API_URL || API_URL;
    const reg = await request(target).post('/api/auth/register').send({ email, password });
    token = reg.body?.token ?? '';
    if (!token) {
      const loginRes = await request(target).post('/api/auth/login').send({ email, password });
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

// Export teardown function for vitest to call
export async function teardown() {
  if (isolatedServer) {
    killChildProcess(isolatedServer);
    isolatedServer = null;
  }
}
