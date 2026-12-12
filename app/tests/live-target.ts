/**
 * live-target.ts — the one definition of "the live runtime and the live database".
 *
 * A test run must never resolve to these. Every harness guard compares its
 * resolved target against the values here, and resolves both sides with
 * realpath, so a symlink, a relative path or a differently-spelled path cannot
 * slip past the check.
 *
 * The live database path is the one the running service was started with (read
 * from the live process environment: DATABASE_PATH=/home/euphoria/euphoria-v2/work/leadjin/app/leadjin.db).
 * Override with LEADJIN_LIVE_DB_PATH if the live database ever moves; the guard
 * then refuses that path instead.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** The live runtime port (server.ts default and the deployed service). */
export const LIVE_API_PORT = 3001;

/** The live runtime URL, for messages and for the default-port refusal. */
export const LIVE_API_URL = `http://localhost:${LIVE_API_PORT}`;

/** The live database file for this checkout, as the running service has it. */
export const DEFAULT_LIVE_DB_PATH =
  '/home/euphoria/euphoria-v2/work/leadjin/app/leadjin.db';

/**
 * Absolute path with symlinks resolved when the path exists, else the absolute
 * path. Comparing realpaths is what stops `../app/leadjin.db`, a symlink to
 * the live file, or a relative path from masquerading as a throwaway.
 */
export function resolveKnown(raw: string): string {
  const absolute = path.resolve(raw);
  try {
    return fs.realpathSync(absolute);
  } catch {
    return absolute;
  }
}

/** The live database path, resolved (realpath when it exists). */
export function liveDbPath(): string {
  const explicit = process.env.LEADJIN_LIVE_DB_PATH?.trim();
  return resolveKnown(explicit || DEFAULT_LIVE_DB_PATH);
}

/** True when the given database path resolves to the live database file. */
export function isLiveDatabase(raw: string): boolean {
  if (!raw) return false;
  return resolveKnown(raw) === liveDbPath();
}

/** True when the given URL's port is the live runtime port. */
export function isLiveApiUrl(raw: string): boolean {
  try {
    const port = new URL(raw).port || (new URL(raw).protocol === 'https:' ? '443' : '80');
    return port === String(LIVE_API_PORT);
  } catch {
    return false;
  }
}