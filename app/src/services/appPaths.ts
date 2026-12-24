/**
 * appPaths.ts — the single source of runtime paths for LeadJin.
 *
 * Rule: no module outside this file may hard-code an absolute path for a
 * runtime file (a database, a CLI binary, an output directory). Every path is
 * either an explicit override from the environment or a value derived from
 * this module's own location, so a clean checkout boots on any host.
 *
 * Resolution order for every value: first non-empty env var wins, otherwise the
 * layout-derived default below. An empty or whitespace-only env value is
 * treated as unset.
 *
 * Overrides
 *   LEADJIN_DATA_DIR        directory holding data/leadjin.db (default <app>/data)
 *   LEADJIN_PROD_DB_PATH    explicit path to the production/original DB
 *                          (default: <data>/leadjin.db, resolved through the
 *                          repaired symlink when that link exists)
 *   DATABASE_PATH           runtime DB (default ./leadjin.db, cwd-relative —
 *                          the same default server.ts already uses)
 *   DB_PATH                 alternate name for DATABASE_PATH, lower precedence
 *   TINYFISH_BIN            path to the tinyfish CLI (default: "tinyfish",
 *                          resolved from PATH at exec time)
 *   LEADJIN_PROPOSAL_DIR    output directory for app/scripts/proposal_test.ts
 *                          (default: <repo>/proposals, i.e. a sibling of app/)
 *   LEADJIN_HARNESS_CONFIG  explicit path to the harness config.yaml holding
 *                          the laya_decision block (default: nearest
 *                          .hermes/config.yaml walking up from this module)
 *
 * The defaults contain no developer-machine path: they are derived from
 * import.meta.url, so the same checkout works from any working directory and
 * any host. See docs/transformation/evidence/L0.4/change.md.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVICE_DIR = path.dirname(fileURLToPath(import.meta.url));

/** <app>/ — the directory that contains server.ts and data/. */
export const APP_ROOT = path.resolve(SERVICE_DIR, '..', '..');

const DATA_DIR_DEFAULT = path.join(APP_ROOT, 'data');
const PROPOSAL_DIR_DEFAULT = path.resolve(APP_ROOT, '..', 'proposals');

/** First non-empty env value among `names`, else undefined. */
function firstEnv(...names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

/** Directory that holds the data files (default <app>/data). */
export function resolveDataDir(): string {
  return path.resolve(firstEnv('LEADJIN_DATA_DIR') ?? DATA_DIR_DEFAULT);
}

/**
 * Production / ORIG database. Explicit LEADJIN_PROD_DB_PATH wins; otherwise the
 * repaired symlink <data>/leadjin.db is resolved with realpath when it exists.
 * When it does not exist (clean checkout, no production history) the link path
 * itself is returned and callers report it absent — there is deliberately no
 * fallback to a hard-coded host path.
 */
export function resolveProductionDbPath(): string {
  const explicit = firstEnv('LEADJIN_PROD_DB_PATH');
  if (explicit) return path.resolve(explicit);
  const link = path.join(resolveDataDir(), 'leadjin.db');
  try {
    return fs.realpathSync(link);
  } catch {
    return link;
  }
}

/**
 * Runtime / MIG database. DATABASE_PATH beats DB_PATH; both default to
 * ./leadjin.db, resolved against the working directory exactly as server.ts
 * does, so the default is unchanged for the current launch (cwd = app/).
 */
export function resolveRuntimeDbPath(): string {
  return path.resolve(firstEnv('DATABASE_PATH', 'DB_PATH') ?? './leadjin.db');
}

/** tinyfish CLI: explicit TINYFISH_BIN, else "tinyfish" on PATH. */
export function resolveTinyfishBin(): string {
  return firstEnv('TINYFISH_BIN') ?? 'tinyfish';
}

/** Proposal output directory (default: a sibling of app/, i.e. <repo>/proposals). */
export function resolveProposalDir(): string {
  return path.resolve(firstEnv('LEADJIN_PROPOSAL_DIR') ?? PROPOSAL_DIR_DEFAULT);
}

/**
 * Harness config holding the `laya_decision` block. Explicit LEADJIN_HARNESS_CONFIG
 * wins when it exists; otherwise the nearest .hermes/config.yaml walking up from
 * this module, in this order: <app>/.hermes, <repo>/.hermes, <repo parent>/.hermes.
 * Falls back to the first candidate (which the reader reports as missing) so the
 * error names the place it looked.
 */
export function resolveHarnessConfigPath(): string {
  const explicit = process.env.LEADJIN_HARNESS_CONFIG;
  if (explicit && fs.existsSync(explicit)) return explicit;
  const candidates = [
    path.resolve(SERVICE_DIR, '..', '..', '.hermes', 'config.yaml'),
    path.resolve(SERVICE_DIR, '..', '..', '..', '.hermes', 'config.yaml'),
    path.resolve(SERVICE_DIR, '..', '..', '..', '..', '.hermes', 'config.yaml'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}

/** Values captured at import time, for callers that want a stable snapshot. */
export const PRODUCTION_DB_PATH = resolveProductionDbPath();
export const RUNTIME_DB_PATH = resolveRuntimeDbPath();
/**
 * P6-03: the ONE runtime DB path every caller (server, hunt, workers) must
 * resolve through. Pure in `env` so tests can prove precedence without
 * mutating process.env. DATABASE_PATH beats DB_PATH; default ./leadjin.db.
 * Callers must not invent their own dbPath default beside this.
 */
export function resolveSingleDbPath(
  env: Record<string, string | undefined> = process.env,
): string {
  const pick = (name: string) => {
    const v = env[name]?.trim();
    return v ? v : undefined;
  };
  return path.resolve(pick('DATABASE_PATH') ?? pick('DB_PATH') ?? './leadjin.db');
}
