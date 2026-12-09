/**
 * Global setup for the Jin grounding harness.
 *
 * Starts a throwaway copy of the service on an ephemeral port with its own database
 * (a copy of data/test-gate1.db), points its Ollama calls at the test stub,
 * and registers a user the test can authenticate as. The test file stops the
 * service in afterAll, so the run exits cleanly.
 */
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { ADMIN_SECRET } from './admin-secret';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  getFreePort,
  createTempDir,
  copyFixtureDb,
  startTestServer,
  waitForHealth,
  killChildProcess,
} from './test-utils.js';

let port: number;
let baseUrl: string;
const HERE = dirname(fileURLToPath(import.meta.url));
const APP = resolve(HERE, '..');
const FIXTURE = resolve(APP, 'data/test-gate1.db');
const STUB = resolve(HERE, 'jin-grounding.stub.cjs');

let tmpDir: string;
let dbPath: string;
let cachePath: string;
let capturePath: string;
let modePath: string;
let configPath: string;

let server: ChildProcess | null = null;

async function waitUntilReady(port: number): Promise<void> {
  const url = `http://127.0.0.1:${port}/api/health`;
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await sleep(250);
  }
  throw new Error(`throwaway Jin service did not become ready on port ${port}`);
}

export default async function setup() {
  port = await getFreePort();
  baseUrl = `http://127.0.0.1:${port}`;

  tmpDir = createTempDir('jin-gd-');
  dbPath = join(tmpDir, 'test.db');
  cachePath = join(tmpDir, '.auth-cache-jin.json');
  capturePath = join(tmpDir, 'capture.ndjson');
  modePath = join(tmpDir, 'mode.json');
  configPath = join(tmpDir, 'test-config.json');

  // Fresh schema per run; the fixture already carries the full schema.
  // Drop the WAL/SHM too: a stale one would be applied to the fresh copy.
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
  await copyFixtureDb(dbPath);

  // Write a mode.json for the stub
  writeFileSync(modePath, JSON.stringify({ status: 200, content: '{}' }));

  server = startTestServer(port, dbPath, {
    NODE_OPTIONS: `--require ${STUB}`,
  });

  await waitForHealth(port);

  const email = `jin_grounding_${Date.now()}_${Math.random().toString(36).slice(2)}@leadjin-test.com`;
  // Per-run throwaway credential; never reused and never a literal in the tree.
  const password = randomBytes(24).toString('hex');
  let token = '';
  for (let i = 0; i < 20 && !token; i += 1) {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const body = await res.json();
    token = body.token ?? '';
    if (!token) await sleep(250);
  }
  if (!token) throw new Error('could not register the grounding test user');

  writeFileSync(cachePath, JSON.stringify({ email, password, token }));
  writeFileSync(configPath, JSON.stringify({
    apiUrl: baseUrl,
    dbPath,
    capturePath,
    modePath,
  }));
}

export async function teardown() {
  killChildProcess(server);
  server = null;
}