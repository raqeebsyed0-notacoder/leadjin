/// <reference types="node" />
import { spawn } from 'child_process';
import { createServer } from 'net';
import { describe, expect, it } from 'vitest';
import { waitForHealth } from './harness-health';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.once('listening', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
    probe.listen(0, '127.0.0.1');
  });
}

// Opt-in only: the normal suite starts its real servers. This test needs no
// server at all, so it can prove the reporting path with a deterministic kill.
const selftest = process.env.HARNESS_SIGNAL_SELFTEST === '1' ? it : it.skip;

describe('harness signal reporting', () => {
  selftest(
    'reports the signal and the child log when the server dies before healthy',
    async () => {
      const port = await freePort();
      const child = spawn(process.execPath, [
        '-e',
        'console.log("boot line for the signal report"); setInterval(() => {}, 1000);',
      ]);
      const log: string[] = [];
      child.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
      child.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
      (child as unknown as { __log?: string[] }).__log = log;

      await new Promise((r) => setTimeout(r, 300));
      child.kill('SIGTERM');

      await expect(
        waitForHealth(port, child, { timeoutMs: 5_000, label: 'throwaway server', log }),
      ).rejects.toThrow(/signal=SIGTERM[\s\S]*boot line for the signal report/);
    },
    30_000,
  );
});