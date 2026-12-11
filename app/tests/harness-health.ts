/// <reference types="node" />
import { readFileSync } from 'fs';
import type { ChildProcess } from 'child_process';

/**
 * Per-server health-wait bound. A throwaway server that has not listened
 * within this budget is blamed by name (port, exit code/signal, captured
 * output tail) instead of consuming the workflow's suite-level guard.
 */
const HEALTH_WAIT_TIMEOUT_MS = 60_000;

export interface HealthWaitOptions {
  /**
   * Total budget in milliseconds. Optional: defaults to (and is capped at)
   * the shared per-server bound, so no single server can consume the
   * workflow's suite-level timeout.
   */
  timeoutMs?: number;
  /** Label used in the error message, e.g. 'server' or 'rate-limit server'. */
  label: string;
  /** Poll interval in milliseconds; default 100. */
  intervalMs?: number;
  /** Captured child output, memory buffer. */
  log?: string[];
  /** Path to a child log file, when stdout/stderr were redirected to one. */
  logFile?: string;
}

/** Last `lines` lines of captured child output (chunks are joined first). */
function lastLines(chunks: string[], lines = 60): string {
  return chunks.join('').split('\n').slice(-lines).join('\n');
}

/**
 * Wait for /api/health on `port`.
 *
 * If the child dies first, stop polling and report its exit status plus its own
 * output. Without that, a killed server and a slow boot both read as a bare
 * "did not become healthy" and the reason is thrown away.
 */
export async function waitForHealth(
  port: number,
  child: ChildProcess,
  options: HealthWaitOptions,
): Promise<void> {
  const url = `http://127.0.0.1:${port}/api/health`;
  const interval = options.intervalMs ?? 100;
  const budgetMs = Math.min(
    options.timeoutMs ?? HEALTH_WAIT_TIMEOUT_MS,
    HEALTH_WAIT_TIMEOUT_MS,
  );
  const deadline = Date.now() + budgetMs;
  let lastStatus = 'no response';

  while (Date.now() < deadline) {
    // A child that died must not be polled for the rest of the budget. Use
    // exitCode/signalCode, not `killed`: `killed` is set the moment kill() is
    // called, before the process has actually exited, and would report a death
    // that has not happened yet with null exit and signal.
    if (child.exitCode !== null || child.signalCode !== null) break;
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastStatus = `HTTP ${res.status}`;
    } catch (e) {
      lastStatus = `fetch failed: ${(e as Error).message}`;
    }
    await new Promise((r) => setTimeout(r, interval));
  }

  // Prefer the buffer the caller handed us; fall back to the captured stream
  // hung on the child itself (child.__log), so the helper still reports the
  // child's own output when the caller did not pass one.
  const log =
    options.log ?? (child as unknown as { __log?: string[] }).__log ?? [];
  const fileLog = options.logFile ? readFileSync(options.logFile, 'utf8') : '';
  const tail = [lastLines(log), fileLog ? lastLines([fileLog]) : '']
    .filter(Boolean)
    .join('\n');
  throw new Error(
    `${options.label} on ${port} did not become healthy (url: ${url}, ` +
      `last: ${lastStatus}, exitCode=${child.exitCode}, ` +
      `signal=${child.signalCode})\n` +
      `--- server log (last 60 lines) ---\n${tail}`,
  );
}
