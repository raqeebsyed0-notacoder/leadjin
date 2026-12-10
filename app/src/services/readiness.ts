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