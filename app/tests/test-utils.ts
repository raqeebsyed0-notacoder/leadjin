/**
 * Test utilities for LeadJin integration tests.
 *
 * Provides common helpers for:
 * - Ephemeral port allocation
 * - Throwaway server lifecycle with testing mode enabled
 * - Health checks that work in testing mode
 * - Cleanup of child processes and temp directories
 */

import { createServer as createNetServer, type Server as NetServer } from 'net';
import { mkdtempSync, rmSync, copyFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve, dirname } from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { fileURLToPath } from 'url';
import { setTimeout as sleep } from 'timers/promises';
import { ADMIN_SECRET } from './admin-secret';
import Database from 'better-sqlite3';
import {
  assertIsolatedTestTarget,
  assertTestUserDatabaseIsNotLive,
  type HarnessTarget,
} from './harness-target';

const __filename = fileURLToPath(import.meta.url);
const HERE = dirname(__filename);
const APP = resolve(HERE, '..');
const FIXTURE_DB = resolve(APP, 'data/test-gate1.db');

/** Allocates a free ephemeral port on 127.0.0.1. */
export async function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createNetServer();
    probe.once('listening', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolvePort(port));
    });
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1');
  });
}

/** Creates a temp directory and returns its path. */
export function createTempDir(prefix = 'leadjin-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return dir;
}

/** Copies the fixture database to a destination path. */
export async function copyFixtureDb(dest: string): Promise<void> {
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(FIXTURE_DB, dest);
}

/** Environment variables for a test server in testing mode. */
export interface TestServerEnv {
  PORT: string;
  DATABASE_PATH: string;
  NODE_ENV: 'test' | 'production';
  LEADJIN_ADMIN_SECRET: string;
  LEADJIN_TESTING_MODE: '1';
  LEADJIN_TRUSTED_PROXIES?: string;
  DOTENV_CONFIG_PATH: string;
  [key: string]: string | undefined;
}

/** Builds the standard test server environment. */
export function buildTestServerEnv(
  port: number,
  dbPath: string,
  extra: Record<string, string> = {}
): TestServerEnv {
  return {
    PORT: String(port),
    DATABASE_PATH: dbPath,
    NODE_ENV: 'test',
    LEADJIN_ADMIN_SECRET: ADMIN_SECRET,
    LEADJIN_TESTING_MODE: '1',
    LEADJIN_TRUSTED_PROXIES: '127.0.0.2',
    // Deterministic test-only opt-out key so the send gate's hashed opt-out
    // check can run in throwaway servers (the production gate still fails
    // closed when LEADJIN_OPT_OUT_KEY is unset). Callers may override.
    LEADJIN_OPT_OUT_KEY: 'ci-test-opt-out-key-not-real-0123456789',
    DOTENV_CONFIG_PATH: '/nonexistent/leadjin-test-no-dotenv.env',
    ...extra,
  };
}

/** Starts a throwaway test server as a child process. */
const serverOutputTail = new Map<number, string>();

/** Last output captured from a startTestServer child on this port (for loud boot failures). */
export function testServerLogTail(port: number): string {
  return (serverOutputTail.get(port) ?? '').slice(-2000);
}

export function startTestServer(
  port: number,
  dbPath: string,
  extraEnv: Record<string, string> = {}
): ChildProcess {
  // Guard before the child boots: never the live port, never the live database.
  assertIsolatedTestTarget({
    apiUrl: `http://127.0.0.1:${port}`,
    apiPort: port,
    databasePath: dbPath,
    generated: false,
    source: 'explicit',
  });
  assertTestUserDatabaseIsNotLive(dbPath);
  const env = buildTestServerEnv(port, dbPath, extraEnv);
  const child = spawn(process.execPath, ['--import', 'tsx', join(APP, 'server.ts')], {
    cwd: APP,
    env,
    // Pipe (not ignore) so a child that fails to boot (e.g. database init)
    // can name its own reason via testServerLogTail instead of vanishing.
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const push = (chunk: Buffer): void => {
    serverOutputTail.set(port, ((serverOutputTail.get(port) ?? '') + chunk.toString()).slice(-8192));
  };
  child.stdout?.on('data', push);
  child.stderr?.on('data', push);
  child.on('exit', (code) => {
    if (code !== null && code !== 0) {
      console.error(`[test-server:${port}] exited early code=${code}`);
    }
  });
  return child;
}

/** Starts a throwaway test server in-process (for tests that import server.ts directly). */
export async function startInProcessServer(
  port: number,
  dbPath: string,
  extraEnv: Record<string, string> = {}
): Promise<{ app: any; stopServer: () => void }> {
  // Guard before the server module is imported or the env is published: never
  // the live port, never the live database.
  assertIsolatedTestTarget({
    apiUrl: `http://127.0.0.1:${port}`,
    apiPort: port,
    databasePath: dbPath,
    generated: false,
    source: 'explicit',
  });
  assertTestUserDatabaseIsNotLive(dbPath);
  // Set env before importing server module
  Object.assign(process.env, buildTestServerEnv(port, dbPath, extraEnv));
  const mod = await import('../server.js');
  await mod.startServer();
  return { app: mod.app, stopServer: mod.stopServer };
}

/** Waits for the test server's /api/health endpoint to return ok. */
export async function waitForHealth(port: number, timeoutMs = 30000): Promise<void> {
  const url = `http://127.0.0.1:${port}/api/health`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) {
      throw new Error(
        `server on ${port} did not become healthy within ${timeoutMs}ms\nserver output tail:\n${testServerLogTail(port)}`,
      );
    }
    await sleep(100);
  }
}

/** Kills a child process and its process group. */
export function killChildProcess(child: ChildProcess | null | undefined): void {
  if (!child || child.exitCode !== null) return;
  try {
    process.kill(-child.pid!, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/** Closes a net server. */
export async function closeNetServer(server: NetServer | undefined): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

/** Cleans up temp directories. */
export function cleanupTempDirs(dirs: string[]): void {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Registers a test user on the given throwaway port and database.
 *
 * Refuses when the port is 3001 or the database resolves to the live one, so
 * this helper cannot be pointed at the live runtime by a stray argument.
 */
export async function registerTestUser(
  port: number,
  databasePath?: string,
): Promise<{ email: string; token: string }> {
  const resolvedDb = resolve(
    databasePath ?? process.env.LEADJIN_TEST_DB_PATH ?? process.env.TEST_DB_PATH ?? '',
  );
  if (!resolvedDb) {
    throw new Error(
      'registerTestUser needs a throwaway database: pass TEST_DB_PATH/DATABASE_PATH or a databasePath argument',
    );
  }
  const target: HarnessTarget = {
    apiUrl: `http://127.0.0.1:${port}`,
    apiPort: port,
    databasePath: resolvedDb,
    generated: false,
    source: 'explicit',
  };
  assertIsolatedTestTarget(target);
  assertTestUserDatabaseIsNotLive(resolvedDb);

  const email = `test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.test`;
  const password = `Test-${Date.now()}-Ab9!`;
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (res.status !== 200) {
    throw new Error(`register failed: ${res.status} ${await res.text()}`);
  }
  const body = await res.json();
  return { email, token: body.token };
}

/** A minimal SMTP sink for testing email sending. */
export interface SmtpSink {
  server: NetServer;
  port: number;
  messages: Array<{ raw: string; headers: Record<string, string> }>;
  connections: number;
}

function parseHeaders(raw: string): Record<string, string> {
  const head = raw.split(/\r?\n\r\n/)[0] ?? '';
  const out: Record<string, string> = {};
  for (const line of head.split(/\r?\n/)) {
    const match = /^([^:]+):\s*(.*)$/.exec(line);
    if (match) out[match[1].toLowerCase()] = match[2].trim();
  }
  return out;
}

/** Creates a minimal SMTP sink for testing. */
export function createSmtpSink(): Promise<SmtpSink> {
  const messages: SmtpSink['messages'] = [];
  let connections = 0;
  const server = createNetServer((socket) => {
    connections += 1;
    socket.write('220 sink ESMTP ready\r\n');
    let buffer = '';
    let inData = false;
    let authStep: 'none' | 'user' | 'pass' = 'none';
    const send = (line: string) => socket.write(`${line}\r\n`);

    const acceptCredentials = (): void => { send('235 2.7.0 Authentication successful'); };

    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      while (true) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end === -1) return;
          messages.push({ raw: buffer.slice(0, end), headers: parseHeaders(buffer.slice(0, end)) });
          buffer = buffer.slice(end + 5);
          inData = false;
          send('250 2.0.0 Ok: queued as sink');
          continue;
        }
        const end = buffer.indexOf('\r\n');
        if (end === -1) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const [verb, ...rest] = line.split(' ');
        const command = (verb || '').toUpperCase();

        if (authStep === 'user') {
          authStep = 'pass';
          send('334 ');
          continue;
        }
        if (authStep === 'pass') {
          authStep = 'none';
          acceptCredentials();
          continue;
        }

        switch (command) {
          case 'EHLO':
            send('250-sink\r\n250 AUTH PLAIN LOGIN');
            break;
          case 'HELO':
            send('250 sink');
            break;
          case 'AUTH': {
            const scheme = (rest[0] || '').toUpperCase();
            const initial = rest[1];
            if (scheme === 'PLAIN' && initial) {
              void Buffer.from(initial, 'base64').toString('utf8');
              acceptCredentials();
            } else if (scheme === 'PLAIN' || scheme === 'LOGIN') {
              authStep = 'user';
              send('334 ');
            } else {
              send('504 unsupported auth');
            }
            break;
          }
          case 'MAIL':
          case 'RCPT':
            send('250 2.1.0 Ok');
            break;
          case 'DATA':
            inData = true;
            send('354 End data with <CR><LF>.<CR><LF>');
            break;
          case 'RSET':
          case 'NOOP':
            send('250 2.0.0 Ok');
            break;
          case 'QUIT':
            send('221 2.0.0 Bye');
            socket.end();
            break;
          default:
            send('250 2.0.0 Ok');
        }
      }
    });
    socket.on('error', () => undefined);
  });

  return new Promise<SmtpSink>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('could not read the SMTP sink port'));
        return;
      }
      resolve({ server, port: address.port, messages, connections });
    });
  });
}
