/// <reference types="node" />
import { readFileSync } from 'fs';
import type { ChildProcess } from 'child_process';

export interface HealthWaitOptions {
  /** Total budget in milliseconds. */
  timeoutMs: number;
  /** Label used in the error message, e.g. 'server' or 'rate-limit server'. */
  label: string;
  /** Poll interval in milliseconds; default 100. */
  intervalMs?: number;
  /** Captured child output, memory buffer. */
  log?: string[];
  /** Path to a child log file, when stdout/stderr were redirected to one. */
  logFile?: string;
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
  const deadline = Date.now() + options.timeoutMs;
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

  const log = options.log ?? [];
  const fileLog = options.logFile ? readFileSync(options.logFile, 'utf8') : '';
  throw new Error(
    `${options.label} on ${port} did not become healthy (last: ${lastStatus}, ` +
      `exitCode=${child.exitCode}, signal=${child.signalCode})\n` +
      `--- server log (tail) ---\n${log.slice(-60).join('')}${fileLog.slice(-2000)}`,
  );
}