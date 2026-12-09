import request from 'supertest';
import { mkdirSync, writeFileSync } from 'fs';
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
    // Start the throwaway LeadJin service with its own database (test-gate1.db)
    // on its own ephemeral port so the acceptance tests never touch the live runtime DB.
    const PORT = await getFreePort();
    const dbPath = process.env.TEST_DB_PATH
      ? resolve(process.env.TEST_DB_PATH)
      : resolve(__dirname, '../data/test-gate1.db');
    // The fixture directory may be absent on a fresh checkout; the server exits
    // fatally when its DATABASE_PATH directory does not exist.
    mkdirSync(dirname(dbPath), { recursive: true });
    await copyFixtureDb(dbPath);
    isolatedServer = startTestServer(PORT, dbPath, {
      LEADJIN_TRUSTED_PROXIES: process.env.LEADJIN_TRUSTED_PROXIES || '127.0.0.2',
    });
    isolatedPort = PORT;
    isolatedDbPath = dbPath;
    // Wait for the throwaway service to accept connections.
    await waitForHealth(PORT);
    // Update API_URL for the rest of the setup
    process.env.API_URL = `http://localhost:${PORT}`;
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

  const res = await request(process.env.API_URL || API_URL)
    .post('/api/auth/register')
    .send({ email, password });

  let token = res.body.token;
  if (!token) {
    const loginRes = await request(process.env.API_URL || API_URL)
      .post('/api/auth/login')
      .send({ email, password });
    token = loginRes.body.token;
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
