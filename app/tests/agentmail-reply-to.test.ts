import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ChildProcess } from 'child_process';
import { type Server } from 'net';
import { join } from 'path';
import Database from 'better-sqlite3';

import {
  getFreePort,
  createTempDir,
  copyFixtureDb,
  startTestServer,
  waitForHealth,
  killChildProcess,
  closeNetServer,
  cleanupTempDirs,
  createSmtpSink,
  type SmtpSink,
} from './test-utils.js';

/**
 * R-03c — reply-to on the nodemailer sendMail sites, offline.
 *
 * processEmailQueue hands two nodemailer messages: system mail (password reset)
 * and the SMTP fallback for user mail. Both must take Reply-To from the
 * environment only — MAIL_REPLY_TO, else SMTP_FROM, else absent.
 *
 * The sendMail calls are not importable in isolation: importing server.ts
 * starts the queue worker and the poller. So these tests drive the real server
 * and a throwaway SMTP sink on 127.0.0.1, trigger a password reset, and assert
 * on the headers of the message the sink actually received — the same object
 * nodemailer would hand the production transport. Nothing leaves the host and
 * no test reaches api.agentmail.to.
 */

const FIXTURE_DB = join(__dirname, '..', 'data', 'test-gate1.db');

type Captured = { raw: string; headers: Record<string, string> };

function parseHeaders(raw: string): Record<string, string> {
  const head = raw.split(/\r?\n\r\n/)[0] ?? '';
  const out: Record<string, string> = {};
  for (const line of head.split(/\r?\n/)) {
    const match = /^([^:]+):\s*(.*)$/.exec(line);
    if (match) out[match[1].toLowerCase()] = match[2].trim();
  }
  return out;
}

async function register(port: number): Promise<string> {
  const email = `replyto_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.test`;
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: `Test-${Date.now()}-Ab9!` }),
  });
  expect(res.status, `register -> ${res.status}`).toBe(200);
  return email;
}

type QueueRow = { status: string; last_error?: string };

async function waitForSent(
  dbPath: string,
  email: string,
  sink: SmtpSink,
  child: ChildProcess,
  timeoutMs = 20_000,
): Promise<QueueRow> {
  const deadline = Date.now() + timeoutMs;
  let last: QueueRow | undefined;
  while (Date.now() < deadline) {
    const db = new Database(dbPath, { readonly: true });
    try {
      const row = db
        .prepare('SELECT * FROM email_queue WHERE to_email = ? ORDER BY id DESC LIMIT 1')
        .get(email) as QueueRow | undefined;
      if (row) {
        last = row;
        if (row.status === 'SENT' || row.status === 'FAILED') return row;
      }
    } finally {
      db.close();
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const log = (child as unknown as { __log?: string[] }).__log ?? [];
  throw new Error(
    `queue row for ${email} never reached a terminal state; last=${JSON.stringify(last)} ` +
      `sinkMessages=${sink.messages.length} sinkConnections=${sink.connections}\n--- server log (tail) ---\n${log.slice(-60).join('')}`,
  );
}

const sinks: SmtpSink[] = [];
const children: ChildProcess[] = [];
const dirs: string[] = [];

afterAll(async () => {
  for (const child of children) {
    if (child.exitCode === null) {
      killChildProcess(child);
    }
  }
  await new Promise((r) => setTimeout(r, 300));
  for (const sink of sinks) {
    await closeNetServer(sink.server);
  }
  cleanupTempDirs(dirs);
});

async function runWithTransport(
  env: { MAIL_REPLY_TO?: string; SMTP_FROM?: string },
): Promise<{ replyTo: string | undefined; headers: Record<string, string>; queue: QueueRow }> {
  const sink = await createSmtpSink();
  sinks.push(sink);
  const dir = createTempDir('leadjin-replyto-');
  dirs.push(dir);
  const dbPath = join(dir, 'test.db');
  await copyFixtureDb(dbPath);

  const port = await getFreePort();
  const child = startTestServer(port, dbPath, {
    ...env,
    sinkPort: String(sink.port),
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(sink.port),
    SMTP_USER: 'leadjin-sink-user',
    SMTP_PASS: 'leadjin-sink-pass',
    EMAIL_WORKER_INTERVAL_MS: '200',
  });
  children.push(child);
  await waitForHealth(port);

  const email = await register(port);
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/forgot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  expect(res.status, `forgot -> ${res.status}`).toBe(200);

  const queue = await waitForSent(dbPath, email, sink, child);
  // Let the worker finish the transaction before the sink is read.
  await new Promise((r) => setTimeout(r, 300));

  const message = sink.messages.find((m) => m.headers.to === email);
  return { replyTo: message?.headers['reply-to'], headers: message?.headers ?? {}, queue };
}

describe('nodemailer reply-to (R-03c)', () => {
  // Each test boots a real server and an SMTP sink and waits for the queue to
  // drain, which needs more than the 5s default under full-suite load.
  // Assertions are unchanged; only the per-test budget is raised.

  it('carries MAIL_REPLY_TO as the reply-to on the system reset message', async () => {
    const { replyTo, headers, queue } = await runWithTransport({ MAIL_REPLY_TO: 'replyto@example.test' });

    expect(queue.status, `queue row: ${JSON.stringify(queue)}`).toBe('SENT');
    expect(Object.keys(headers).length, 'the sink received no message').toBeGreaterThan(0);
    expect(headers['reply-to']).toBe('replyto@example.test');
    expect(replyTo).toBe('replyto@example.test');
  });

  it('falls back to SMTP_FROM when MAIL_REPLY_TO is absent', async () => {
    const { replyTo, headers, queue } = await runWithTransport({ SMTP_FROM: 'smtpfrom@example.test' });

    expect(queue.status, `queue row: ${JSON.stringify(queue)}`).toBe('SENT');
    expect(headers['reply-to']).toBe('smtpfrom@example.test');
    expect(replyTo).toBe('smtpfrom@example.test');
  });

  it('sends no Reply-To at all when neither variable is set', async () => {
    const { replyTo, headers, queue } = await runWithTransport({});

    expect(queue.status, `queue row: ${JSON.stringify(queue)}`).toBe('SENT');
    expect(replyTo).toBeUndefined();
    expect(headers['reply-to']).toBeUndefined();
  });
}, 30_000);