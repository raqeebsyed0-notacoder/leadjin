/**
 * harness-target.ts — the single place a test run resolves its target, and the
 * guard that refuses a live one.
 *
 * Two independent refusals, both before any server boots and before any user is
 * created:
 *
 *   1. run level (assertIsolatedTestTarget) — the resolved API URL must not be
 *      on port 3001, the resolved DATABASE_PATH must not be the live database
 *      (compared by realpath, so a symlink or relative path cannot slip
 *      through), and an explicit target needs NODE_ENV set.
 *   2. user creation (assertTestUserDatabaseIsNotLive) — a separate, one-line
 *      refusal inside the helper that actually creates the user, so even a
 *      caller that skips the run-level guard cannot write a test user into the
 *      live database.
 *
 * Safe default: with no API_URL and no DATABASE_PATH the harness picks an
 * ephemeral loopback port and a throwaway database in the OS temp directory.
 * It never picks 3001 and never a repository or live database file.
 */
import { createServer as createNetServer } from 'node:net';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LIVE_API_PORT,
  isLiveApiUrl,
  isLiveDatabase,
  liveDbPath,
} from './live-target';

const HERE = resolve(decodeURIComponent(fileURLToPath(import.meta.url)), '..');
/** <app>/data/test-gate1.db — the isolated fixture, never the live database. */
const FIXTURE_DB = resolve(HERE, '..', 'data', 'test-gate1.db');

/** Ports a test run must never bind or target: the live runtime port. */
const RESERVED_PORTS = new Set<number>([LIVE_API_PORT]);

export interface HarnessTarget {
  apiUrl: string;
  apiPort: number;
  databasePath: string;
  /** true when the harness itself chose the target (ephemeral port + temp DB). */
  generated: boolean;
  source: 'default' | 'explicit';
}

export class TestTargetIsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TestTargetIsolationError';
  }
}

function firstEnv(...names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

function portOf(raw: string): number {
  const port = new URL(raw).port;
  return port ? Number(port) : new URL(raw).protocol === 'https:' ? 443 : 80;
}

function targetFromEnv(apiUrl: string, databasePath: string, generated: boolean): HarnessTarget {
  return { apiUrl, apiPort: portOf(apiUrl), databasePath: resolve(databasePath), generated, source: 'explicit' };
}

/**
 * Allocates a free ephemeral port on 127.0.0.1, never the live port. The probe
 * is closed before returning; the caller binds the same port and a race there
 * would surface as EADDRINUSE, not as a silent live target.
 */
export async function getFreePort(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = await new Promise<number>((resolvePort, reject) => {
      const probe = createNetServer();
      probe.once('error', reject);
      probe.once('listening', () => {
        const address = probe.address();
        const chosen = typeof address === 'object' && address ? address.port : 0;
        probe.close(() => resolvePort(chosen));
      });
      probe.listen(0, '127.0.0.1');
    });
    if (!RESERVED_PORTS.has(port)) return port;
  }
  throw new TestTargetIsolationError(
    'could not allocate an ephemeral test port after 20 attempts; refusing to guess a port.',
  );
}

function throwawayDatabasePath(): string {
  // A fresh temp directory per run: no repository file, no live file, and the
  // server's directory exists (it exits fatally when DATABASE_PATH's dir is
  // absent). The schema/seed fixture is copied in when present so the throwaway
  // service boots on the same shape as the suite expects; otherwise the server
  // creates its own schema on boot.
  const dir = mkdtempSync(join(tmpdir(), 'leadjin-test-'));
  const dest = join(dir, 'leadjin.db');
  try {
    copyFileSync(FIXTURE_DB, dest);
  } catch {
    // Fixture absent on a fresh checkout: leave an empty file; the server runs
    // its idempotent schema boot.
  }
  return dest;
}

/** Resolves the target, choosing the safe default when nothing is explicit. */
export async function resolveHarnessTarget(): Promise<HarnessTarget> {
  const inheritedUrl = firstEnv('LEADJIN_TEST_API_URL');
  if (inheritedUrl) {
    return targetFromEnv(
      inheritedUrl,
      firstEnv('LEADJIN_TEST_DB_PATH', 'TEST_DB_PATH', 'DATABASE_PATH') ?? FIXTURE_DB,
      process.env.LEADJIN_TEST_TARGET_GENERATED === '1',
    );
  }

  const explicitUrl = firstEnv('API_URL');
  const explicitDb = firstEnv('TEST_DB_PATH', 'DATABASE_PATH');
  if (explicitUrl) {
    return targetFromEnv(explicitUrl, explicitDb ?? FIXTURE_DB, false);
  }

  // DATABASE_PATH/TEST_DB_PATH without API_URL: honour the database on an
  // ephemeral loopback port rather than silently ignoring it. If that file is
  // the live one, assertIsolatedTestTarget refuses before anything boots.
  if (explicitDb) {
    const port = await getFreePort();
    return {
      apiUrl: `http://127.0.0.1:${port}`,
      apiPort: port,
      databasePath: resolve(explicitDb),
      generated: false,
      source: 'explicit',
    };
  }

  // Safe default: ephemeral loopback port + temp database. Never 3001, never
  // the live file, never a repository database.
  const port = await getFreePort();
  return {
    apiUrl: `http://127.0.0.1:${port}`,
    apiPort: port,
    databasePath: throwawayDatabasePath(),
    generated: true,
    source: 'default',
  };
}

/**
 * Synchronous resolution for test modules, which must not await at import time.
 * Requires the harness to have published the target (globalSetup does) or an
 * explicit API_URL; otherwise it throws rather than falling back to 3001.
 */
export function harnessTargetSync(): HarnessTarget {
  const inheritedUrl = firstEnv('LEADJIN_TEST_API_URL');
  if (inheritedUrl) {
    const target = targetFromEnv(
      inheritedUrl,
      firstEnv('LEADJIN_TEST_DB_PATH', 'TEST_DB_PATH', 'DATABASE_PATH') ?? FIXTURE_DB,
      process.env.LEADJIN_TEST_TARGET_GENERATED === '1',
    );
    assertIsolatedTestTarget(target);
    return target;
  }
  const explicitUrl = firstEnv('API_URL');
  if (explicitUrl) {
    const target = targetFromEnv(
      explicitUrl,
      firstEnv('TEST_DB_PATH', 'DATABASE_PATH') ?? FIXTURE_DB,
      false,
    );
    assertIsolatedTestTarget(target);
    return target;
  }
  throw new TestTargetIsolationError(
    'no test target is available: run the suite through the vitest global setup ' +
      '(it chooses an ephemeral port and a throwaway database), or set API_URL to a ' +
      'throwaway loopback port and TEST_DB_PATH/DATABASE_PATH to a throwaway file. ' +
      'The fallback used to be http://localhost:3001, the live runtime.',
  );
}

/** The API URL a test module should call. */
export function harnessApiUrl(): string {
  return harnessTargetSync().apiUrl;
}

/**
 * GUARD 1 (run level). Refuses to start a run against a live target. Throws
 * before any server boots and before any user is created; the error names the
 * offending value and the flag to set.
 */
export function assertIsolatedTestTarget(target: HarnessTarget): void {
  const problems: string[] = [];

  if (target.apiPort === LIVE_API_PORT || isLiveApiUrl(target.apiUrl)) {
    problems.push(
      `API_URL=${target.apiUrl} uses port ${LIVE_API_PORT}, the live runtime port ` +
        `(set API_URL to a throwaway loopback port, or unset it for the ephemeral default)`,
    );
  }

  if (isLiveDatabase(target.databasePath)) {
    problems.push(
      `DATABASE_PATH=${target.databasePath} resolves to the live database ` +
        `(${liveDbPath()}) (set TEST_DB_PATH or DATABASE_PATH to a throwaway file, or unset it)`,
    );
  }

  const host = (() => {
    try {
      return new URL(target.apiUrl).hostname;
    } catch {
      return '';
    }
  })();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (!process.env.NODE_ENV && !isLoopback) {
    problems.push(
      `NODE_ENV is unset while API_URL=${target.apiUrl} is a real host (${host}); set NODE_ENV=test`,
    );
  }

  if (problems.length > 0) {
    throw new TestTargetIsolationError(
      'TEST TARGET GUARD: refusing to start a test run against a live target.\n' +
        problems.map((problem) => `  - ${problem}`).join('\n') +
        '\n  No server was booted and no user was created. Fix: point API_URL at a ' +
        'throwaway loopback port (or unset it for the ephemeral default) and point ' +
        'TEST_DB_PATH/DATABASE_PATH at a throwaway file (or unset it); set NODE_ENV=test.',
    );
  }
}

/**
 * GUARD 2 (user creation, independent). One line, stated as such: refuses to
 * create a user whose email would land in a database that resolves to the live
 * one. Called by the test-user helper immediately before the register request.
 */
export function assertTestUserDatabaseIsNotLive(databasePath: string): void {
  if (isLiveDatabase(databasePath)) {
    throw new Error(
      `refusing to create a test user: DATABASE_PATH=${databasePath} resolves to the live database (${liveDbPath()}); set TEST_DB_PATH to a throwaway file`,
    );
  }
}