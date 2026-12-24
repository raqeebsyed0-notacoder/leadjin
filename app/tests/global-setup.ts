import { spawn, spawnSync } from 'child_process';
import { connect as netConnect } from 'node:net';
import { mkdirSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { setTimeout as sleep } from 'timers/promises';
import { ADMIN_SECRET } from './admin-secret';
import {
  resolveHarnessTarget,
  assertIsolatedTestTarget,
  assertTestUserDatabaseIsNotLive,
  type HarnessTarget,
} from './harness-target';
import { createTestUser } from './test-user';

const CACHE_PATH = resolve(__dirname, '.auth-cache.json');
const SERVER_PATH = resolve(__dirname, '../server.ts');

function healthy(apiUrl: string): Promise<boolean> {
  // Raw HTTP over net: a global fetch that stalls (proxy/agent/IPv6 quirks in
  // the runner) must not freeze the boot loop, and a refused port fails fast.
  return new Promise((resolve) => {
    let settled = false;
    let socket: ReturnType<typeof netConnect> | undefined;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket?.destroy();
      resolve(ok);
    };
    try {
      const url = new URL(apiUrl);
      socket = netConnect({ host: url.hostname, port: Number(url.port) });
      socket.setTimeout(2000, () => done(false));
      socket.on('connect', () => {
        socket?.write(`GET /api/health HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\n\r\n`);
      });
      socket.on('data', (chunk) => {
        const head = String(chunk).split('\r\n')[0] ?? '';
        if (head.startsWith('HTTP/1.1 200') || head.startsWith('HTTP/1.0 200')) done(true);
        else if (head.startsWith('HTTP/')) done(false);
      });
      socket.on('error', () => done(false));
      socket.on('close', () => done(false));
    } catch {
      resolve(false);
    }
  });
}

async function spawnThrowaway(target: HarnessTarget): Promise<void> {
  const healthUrl = `${target.apiUrl}/api/health`;
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_PATH: target.databasePath,
    PORT: String(target.apiPort),
    NODE_ENV: 'test',
    LEADJIN_ADMIN_SECRET: ADMIN_SECRET,
    LEADJIN_RATE_LIMIT_MAX: process.env.LEADJIN_RATE_LIMIT_MAX || '100000',
    // Test-only trusted proxy hop (see the header comment on the old setup):
    // the hardening lane drives a test-only reverse proxy from 127.0.0.2.
    LEADJIN_TRUSTED_PROXIES: process.env.LEADJIN_TRUSTED_PROXIES || '127.0.0.2',
    // Ensure the founder check can evaluate in test mode so the authLimiter
    // skip predicate does not throttle the suite when FOUNDER_EMAIL is unset.
    FOUNDER_EMAIL: process.env.FOUNDER_EMAIL || 'founder@leadjin.test',
    // Test-only opt-out key: the send gate fails closed without it, and the
    // shared harness server must be able to send (HEAD global-setup, preserved
    // through the L9.16 union; see tests/test-utils.ts).
    LEADJIN_OPT_OUT_KEY: process.env.LEADJIN_OPT_OUT_KEY || 'ci-test-opt-out-key-not-real-0123456789',
    LEADJIN_ALLOW_TENANT_BACKFILL: '1',
  };
  // `VITEST` is set by the runner and would be inherited by this child; it is
  // stripped so no runner-scoped flag can suppress the throwaway service's own
  // listen. `NODE_ENV=test` is the intended mode here and stays.
  // The harness owns the rate-limit ceiling explicitly: it boots a throwaway
  // test server, so it raises the ceiling with LEADJIN_RATE_LIMIT_MAX rather
  // than inferring a test ceiling from NODE_ENV inside server.ts. The flag
  // only ever raises the production default of 100; unset, production keeps
  // its own limit. The flag is read by the server at module load and cannot
  // be set by a request.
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
  for (let i = 0; i < 180 && !up; i += 1) {
    await sleep(500);
    up = await healthy(healthUrl);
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

export default async function setup() {
  // L9.8 pre-flight: a suite run must not proceed with a test file that no
  // config include list covers. The check is a file-list read only (it parses
  // package.json include patterns and walks tests/); it starts no server and
  // opens no database, so it cannot touch the live DB or the fixture. On exit
  // 1 the ORPHAN lines are thrown and the run fails before any worker boots.
  const wiring = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-test-wiring.mjs')], {
    cwd: resolve(__dirname, '..'),
    encoding: 'utf8',
  });
  if (wiring.status !== 0) {
    throw new Error(
      `test-wiring pre-flight failed (exit ${wiring.status ?? 'none'}):\n` +
        `${wiring.stdout ?? ''}${wiring.stderr ?? ''}`,
    );
  }
  process.stdout.write(wiring.stdout);

  // Resolve and guard BEFORE booting anything or creating anyone.
  const target = await resolveHarnessTarget();
  assertIsolatedTestTarget(target);
  assertTestUserDatabaseIsNotLive(target.databasePath);

  // Publish the one target to every worker and to the server child, so no test
  // module can re-derive :3001 or a repository database.
  process.env.LEADJIN_TEST_API_URL = target.apiUrl;
  process.env.LEADJIN_TEST_DB_PATH = target.databasePath;
  process.env.LEADJIN_TEST_TARGET_GENERATED = target.generated ? '1' : '0';
  if (target.generated) process.env.NODE_ENV = 'test';

  console.log(
    `[harness] isolated target: api=${target.apiUrl} db=${target.databasePath}` +
      (target.generated ? ' (ephemeral default)' : ' (explicit)'),
  );

  // CI starts the service in its own step and exports API_URL at it, so this
  // branch attaches to that service. A throwaway service is started only when
  // nothing answers on the target port; starting one anyway would race the
  // running service for the port and die with a swallowed EADDRINUSE.
  if (!(await healthy(target.apiUrl))) {
    // The fixture directory may be absent on a fresh checkout; the server exits
    // fatally when its DATABASE_PATH directory does not exist.
    mkdirSync(dirname(target.databasePath), { recursive: true });
    await spawnThrowaway(target);
  }

  // Creates the shared user through the guarded helper (both guards run again).
  const user = await createTestUser();
  writeFileSync(CACHE_PATH, JSON.stringify(user));
}
