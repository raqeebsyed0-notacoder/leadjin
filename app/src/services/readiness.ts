/**
 * readiness.ts — liveness and readiness for the LeadJin HTTP API.
 *
 * Liveness answers one question: is the process up? It never reads a
 * dependency, so it answers 200 as soon as the socket accepts a connection.
 * A process that is alive but cannot reach its database is still alive.
 *
 * Readiness answers a different question: can this process serve real work
 * right now? It checks that the database is reachable and that the schema is
 * the version this build expects, and answers 503 with a named reason until
 * both hold. The 503 body names what is not ready (`missing`) instead of
 * returning a bare failure, so an operator or orchestrator can act on it.
 *
 * Why the split matters: a liveness probe that depends on the database will
 * restart a healthy process every time the database blips, and a readiness
 * probe that returns 200 while the schema is stale will route traffic to a
 * process that cannot serve it.
 */
import type { RequestHandler } from 'express';

/**
 * The schema version this build expects. server.ts stamps this into
 * PRAGMA user_version after all tables and migrations have run, and the
 * readiness probe refuses to report ready for any other value.
 */
export const EXPECTED_SCHEMA_VERSION = 1;

export interface ReadinessCheck {
  /** Stable name used in the response body, e.g. "database" or "schema". */
  name: string;
  /**
   * Returns null when the dependency is usable, or a reason string when it is
   * not. Throwing counts as a failure and uses the error message as the reason.
   */
  check: () => string | null;
}

export interface ReadinessCheckResult {
  name: string;
  status: 'ok' | 'failed';
  reason?: string;
}

export interface ReadinessReport {
  ready: boolean;
  /** First failing reason, or null when everything is usable. */
  reason: string | null;
  /** Names of the checks that failed, in check order. */
  missing: string[];
  checks: ReadinessCheckResult[];
}

/**
 * The slice of a better-sqlite3 handle the probe needs. Structural, so the
 * real database handle satisfies it without an adapter.
 */
export interface DbLike {
  prepare(sql: string): { get(...args: any[]): unknown };
  pragma(value: string, options?: { simple?: boolean }): unknown;
}

/**
 * Tables/columns this build cannot serve without. Deliberately the small core
 * every boot creates synchronously (server.ts CREATE TABLE blocks): if one of
 * these is missing the database is the wrong file or a half-applied schema,
 * and user_version alone would still claim ready. Each entry lists the PK /
 * credential / ownership columns the hot paths filter on.
 */
export const REQUIRED_SCHEMA: ReadonlyArray<{ table: string; columns: readonly string[] }> = [
  { table: 'users', columns: ['id', 'email', 'password_hash', 'created_at'] },
  { table: 'leads', columns: ['lead_id', 'user_id', 'email', 'status', 'created_at'] },
  { table: 'sessions', columns: ['id', 'token_hash', 'user_id', 'expires_at'] },
  { table: 'email_queue', columns: ['id', 'lead_id', 'status', 'created_at'] },
];

/**
 * Readiness checks backed by a real database handle (or a getter for one, so
 * a handle assigned after this module wires its routes is still seen).
 * `database`: SELECT 1 answers. `schema`: user_version matches AND every
 * required table/column is present. All queries are trivial local reads —
 * no network, no locks held — so the probe stays cheap.
 */
export function createDbReadinessChecks(
  dbOrGetter: DbLike | null | undefined | (() => DbLike | null | undefined),
): ReadinessCheck[] {
  const resolve = () => (typeof dbOrGetter === 'function' ? dbOrGetter() : dbOrGetter);
  return [
    {
      name: 'database',
      check: () => {
        const db = resolve();
        if (!db) return 'database_not_initialized';
        try {
          db.prepare('SELECT 1').get();
          return null;
        } catch (error) {
          return `database_unreachable: ${(error as Error).message}`;
        }
      },
    },
    {
      name: 'schema',
      check: () => {
        const db = resolve();
        if (!db) return 'database_not_initialized';
        let version: number;
        try {
          version = db.pragma('user_version', { simple: true }) as number;
        } catch (error) {
          return `schema_unreadable: ${(error as Error).message}`;
        }
        if (version !== EXPECTED_SCHEMA_VERSION) {
          return `schema_version_mismatch: expected ${EXPECTED_SCHEMA_VERSION}, found ${version}`;
        }
        const missing: string[] = [];
        for (const { table, columns } of REQUIRED_SCHEMA) {
          let rows: Array<{ name: string }>;
          try {
            rows = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
          } catch (error) {
            return `schema_unreadable: ${(error as Error).message}`;
          }
          if (!rows || rows.length === 0) {
            missing.push(`${table} (table)`);
            continue;
          }
          const present = new Set(rows.map((r) => r.name));
          for (const col of columns) {
            if (!present.has(col)) missing.push(`${table}.${col}`);
          }
        }
        return missing.length ? `schema_incomplete: missing ${missing.join(', ')}` : null;
      },
    },
  ];
}

export function evaluateReadiness(checks: ReadinessCheck[]): ReadinessReport {
  const results: ReadinessCheckResult[] = checks.map((entry) => {
    try {
      const reason = entry.check();
      return reason ? { name: entry.name, status: 'failed' as const, reason } : { name: entry.name, status: 'ok' as const };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { name: entry.name, status: 'failed' as const, reason };
    }
  });

  const failed = results.filter((entry) => entry.status === 'failed');
  return {
    ready: failed.length === 0,
    reason: failed[0]?.reason ?? null,
    missing: failed.map((entry) => entry.name),
    checks: results,
  };
}

/**
 * Builds the readiness handler. Returns 200 only when every check passes;
 * otherwise 503 with a JSON body naming the reason and the failed checks.
 */
export function createReadinessHandler(checks: ReadinessCheck[]): RequestHandler {
  return (_req, res) => {
    const report = evaluateReadiness(checks);
    if (report.ready) {
      res.status(200).json({ status: 'ok', ready: true, checks: report.checks });
      return;
    }
    res.status(503).json({
      status: 'not_ready',
      ready: false,
      reason: report.reason,
      missing: report.missing,
      checks: report.checks,
    });
  };
}

export interface LivenessInfo {
  /** Reported in the body when known (the build version). */
  version?: string;
  /** Override the process uptime, for tests or wrappers. */
  uptimeSeconds?: number;
}

/**
 * Builds the liveness handler. It never reads a dependency: the process
 * answered the request, so it is alive. Deliberately free of database and
 * schema reads so a dependency outage cannot turn a 200 into a 503 here.
 */
export function createLivenessHandler(info: LivenessInfo = {}): RequestHandler {
  return (_req, res) => {
    res.status(200).json({
      status: 'ok',
      liveness: 'ok',
      timestamp: new Date().toISOString(),
      uptime: info.uptimeSeconds ?? Math.round(process.uptime()),
      ...(info.version ? { version: info.version } : {}),
    });
  };
}
/** P6-04: graceful shutdown. Structural deps so server.ts wires its real
 * http server, job drain and DB close without this module importing them. */
export interface GracefulShutdownDeps {
  closeServer?: () => Promise<void> | void;
  /** Drain/checkpoint in-flight jobs. Must resolve when safe to close DB. */
  drain?: () => Promise<void> | void;
  closeDb?: () => Promise<void> | void;
  timeoutMs?: number;
  log?: (line: string) => void;
}
export interface GracefulShutdownResult {
  signal: string;
  drained: boolean;
  timedOut: boolean;
  errors: string[];
}

/**
 * Returns an idempotent signal handler: stop accepting (closeServer),
 * drain jobs with a hard timeout, then close DB even on timeout/error.
 * Second signal returns the first result, never double-closes.
 * Wiring (server.ts, other team): process.on('SIGTERM', handler) etc.,
 * and process.exit(result.timedOut ? 1 : 0) after it resolves.
 */
export function createGracefulShutdown(deps: GracefulShutdownDeps) {
  let pending: Promise<GracefulShutdownResult> | null = null;
  let settled: GracefulShutdownResult | null = null;
  return (signal: string): Promise<GracefulShutdownResult> => {
    if (settled) return Promise.resolve(settled);
    if (pending) return pending;
    pending = (async () => {
      const errors: string[] = [];
      let drained = false;
      let timedOut = false;
      const step = async (name: string, fn?: () => Promise<void> | void) => {
        if (!fn) return;
        try { await fn(); } catch (e) { errors.push(`${name}: ${(e as Error).message}`); }
      };
      deps.log?.(`shutdown started signal=${signal}`);
      await step('closeServer', deps.closeServer);
      if (deps.drain) {
        const timeoutMs = deps.timeoutMs ?? 10_000;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), timeoutMs);
        });
        const outcome = await Promise.race([
          Promise.resolve().then(deps.drain).then(() => 'drained' as const)
            .catch((e) => { errors.push(`drain: ${(e as Error).message}`); return 'error' as const; }),
          timeout,
        ]);
        if (timer) clearTimeout(timer);
        timedOut = outcome === 'timeout';
        drained = outcome === 'drained';
      } else {
        drained = true;
      }
      await step('closeDb', deps.closeDb);
      settled = { signal, drained, timedOut, errors };
      deps.log?.(`shutdown complete drained=${drained} timedOut=${timedOut} errors=${errors.length}`);
      return settled;
    })();
    return pending;
  };
}
