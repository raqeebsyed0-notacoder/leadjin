/**
 * Global setup for the Jin grounding harness.
 *
 * Starts a throwaway copy of the service on port 3722 with its own database
 * (a copy of data/test-gate1.db), points its Ollama calls at the test stub,
 * and registers a user the test can authenticate as. The test file stops the
 * service in afterAll, so the run exits cleanly.
 */
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { ADMIN_SECRET } from './admin-secret';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const PORT = '3722';
const BASE = `http://localhost:${PORT}`;
const HERE = dirname(fileURLToPath(import.meta.url));
const APP = resolve(HERE, '..');
const DB_PATH = '/tmp/jin-gd/test.db';
const FIXTURE = resolve(APP, 'data/test-gate1.db');
const STUB = resolve(HERE, 'jin-grounding.stub.cjs');
const CACHE = resolve(HERE, '.auth-cache-jin.json');

let server: ChildProcess | null = null;

async function waitUntilReady(): Promise<void> {
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await sleep(250);
  }
  throw new Error('throwaway Jin service did not become ready on port 3722');
}

export default async function setup() {
  // Never let a stale throwaway service from an earlier run answer.
  spawnSync('fuser', ['-k', '3722/tcp'], { stdio: 'ignore' });

  mkdirSync('/tmp/jin-gd', { recursive: true });
  writeFileSync('/tmp/jin-gd/mode.json', JSON.stringify({ status: 200, content: '{}' }));

  // Fresh schema per run; the fixture already carries the full schema.
  // Drop the WAL/SHM too: a stale one would be applied to the fresh copy.
  rmSync(`${DB_PATH}-wal`, { force: true });
  rmSync(`${DB_PATH}-shm`, { force: true });
  copyFileSync(FIXTURE, DB_PATH);

  server = spawn('npx', ['tsx', 'server.ts'], {
    cwd: APP,
    env: {
      ...process.env,
      DATABASE_PATH: DB_PATH,
      PORT,
      NODE_ENV: 'test',
      LEADJIN_ADMIN_SECRET: ADMIN_SECRET,
      NODE_OPTIONS: `--require ${STUB}`,
    },
    stdio: 'ignore',
  });

  await waitUntilReady();

  const email = `jin_grounding_${Date.now()}_${Math.random().toString(36).slice(2)}@leadjin-test.com`;
  // Per-run throwaway credential; never reused and never a literal in the tree.
  const password = randomBytes(24).toString('hex');
  let token = '';
  for (let i = 0; i < 20 && !token; i += 1) {
    const res = await fetch(`${BASE}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const body = await res.json();
    token = body.token ?? '';
    if (!token) await sleep(250);
  }
  if (!token) throw new Error('could not register the grounding test user');

  writeFileSync(CACHE, JSON.stringify({ email, password, token }));
}

export async function teardown() {
  try {
    if (server?.pid) process.kill(server.pid, 'SIGTERM');
  } catch { /* already gone */ }
  server = null;
}