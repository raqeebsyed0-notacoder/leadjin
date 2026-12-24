import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { createServer as createNetServer, type Server } from 'net';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import Database from 'better-sqlite3';
import { waitForHealth } from './harness-health';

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

const APP = resolve(__dirname, '..');
const FIXTURE_DB = resolve(APP, 'data/test-gate1.db');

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

/**
 * A minimal SMTP sink: enough of the protocol for nodemailer's connection
 * with AUTH, and it records the DATA payload verbatim. No TLS, no relay.
 */
function createSmtpSink(): Promise<{ server: Server; port: number; messages: Captured[]; connections: number }> {
  const messages: Captured[] = [];
  let connections = 0;
  const server = createNetServer((socket) => {
    connections += 1;
    socket.write('220 sink ESMTP ready\r\n');
    let buffer = '';
    let inData = false;
    let authStep: 'none' | 'user' | 'pass' = 'none';
    const send = (line: string) => socket.write(`${line}\r\n`);

    const acceptCredentials = (): void => send('235 2.7.0 Authentication successful');

    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      // eslint-disable-next-line no-constant-condition
      while (true) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end === -1) return;
          messages.push({ raw: buffer.slice(0, end), headers: parseHeaders(buffer.slice(0, end)) });
          buffer = buffer.slice(end + 5);
          inData = false;
          send('250 2.0.0 Ok: queued as sink');
          continue;
        }
        const end = buffer.indexOf('\r\n');
        if (end === -1) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const [verb, ...rest] = line.split(' ');
        const command = (verb || '').toUpperCase();

        if (authStep === 'user') {
          authStep = 'pass';
          send('334 ');
          continue;
        }
        if (authStep === 'pass') {
          authStep = 'none';
          acceptCredentials();
          continue;
        }

        switch (command) {
          case 'EHLO':
            send('250-sink\r\n250 AUTH PLAIN LOGIN');
            break;
          case 'HELO':
            send('250 sink');
            break;
          case 'AUTH': {
            const scheme = (rest[0] || '').toUpperCase();
            const initial = rest[1];
            if (scheme === 'PLAIN' && initial) {
              // Initial-response form: AUTH PLAIN <base64>.
              void Buffer.from(initial, 'base64').toString('utf8');
              acceptCredentials();
            } else if (scheme === 'PLAIN' || scheme === 'LOGIN') {
              authStep = 'user';
              send('334 ');
            } else {
              send('504 unsupported auth');
            }
            break;
          }
          case 'MAIL':
          case 'RCPT':
            send('250 2.1.0 Ok');
            break;
          case 'DATA':
            inData = true;
            send('354 End data with <CR><LF>.<CR><LF>');
            break;
          case 'RSET':
          case 'NOOP':
            send('250 2.0.0 Ok');
            break;
          case 'QUIT':
            send('221 2.0.0 Bye');
            socket.end();
            break;
          default:
            send('250 2.0.0 Ok');
        }
      }
    });
    socket.on('error', () => undefined);
  });

  return new Promise((resolveServer, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('could not read the SMTP sink port'));
        return;
      }
      resolveServer({ server, port: address.port, messages, connections });
    });
  });
}

async function freePort(): Promise<number> {
  const { createServer } = await import('net');
  return new Promise((resolvePort) => {
    const probe = createServer();
    probe.once('listening', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolvePort(port));
    });
    probe.listen(0, '127.0.0.1');
  });
}

async function copyFixtureDb(dest: string): Promise<void> {
  if (!existsSync(FIXTURE_DB)) {
    throw new Error(`fixture database ${FIXTURE_DB} is missing; run the suite once through global-setup first`);
  }
  const src = new Database(FIXTURE_DB, { readonly: true });
  const dst = new Database(dest);
  try {
    await src.backup(dest);
  } finally {
    dst.close();
    src.close();
  }
}

function startServer(
  port: number,
  dbPath: string,
  env: Record<string, string>,
): ChildProcess {
  // Pre-listen instrumentation: print the resolved boot environment before the
  // throwaway server is started, so a child that never listens is blamed with
  // its resolved NODE_ENV, DB path and port visible in the CI log.
  console.error(`NODE_ENV=production`);
  console.error(`DATABASE_PATH=${dbPath}`);
  console.error(`PORT=${port}`);
  console.error(`PRE-LISTEN ${port}`);
  // The throwaway server must boot for real. `VITEST` is set by the runner and
  // inherited by every child it spawns, so it is stripped here: a guard keyed on
  // the runner's own env would otherwise suppress the child's listen.
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    PORT: String(port),
    DATABASE_PATH: dbPath,
    NODE_ENV: 'production',
    DOTENV_CONFIG_PATH: '/nonexistent/leadjin-replyto-test-no-dotenv.env',
    LEADJIN_ADMIN_SECRET: 'leadjin-replyto-test-admin-secret',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(env.sinkPort),
    SMTP_USER: 'leadjin-sink-user',
    SMTP_PASS: 'leadjin-sink-pass',
    EMAIL_WORKER_INTERVAL_MS: '200',
    // Same test-only key tests/test-utils.ts supplies: the send gate refuses
    // to send without it, and this test spawns its own server env.
    LEADJIN_OPT_OUT_KEY: 'ci-test-opt-out-key-not-real-0123456789',
    // P1-06: production boot refuses without it; test-only mock value.
    MAIL_CRED_KEY: 'ci-test-mail-cred-key-not-real',
    LEADJIN_ALLOW_TENANT_BACKFILL: '1', // scratch copy only (migration 0007)
    ...env,
  };
  // Scrub inherited mail selection the test does not own: a developer shell
  // (or CI secret) exporting AGENTMAIL_*/MAIL_REPLY_TO/SMTP_FROM must not
  // leak into the child, or the "absent" cases below silently inherit the
  // parent's reply-to / transport. The test's own env is applied after.
  for (const key of [
    'AGENTMAIL_API_KEY',
    'AGENTMAIL_INBOX_ID',
    'AGENTMAIL_BASE_URL',
    'MAIL_REPLY_TO',
    'SMTP_FROM',
    'SMTP_SECURE',
  ]) {
    delete childEnv[key];
  }
  Object.assign(childEnv, env);
  delete childEnv.VITEST;
  const child = spawn('npx', ['tsx', join(APP, 'server.ts')], {
    cwd: APP,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const log: string[] = [];
  child.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
  (child as unknown as { __log?: string[] }).__log = log;
  child.on('exit', (code, signal) => {
    if ((child as unknown as { __stopping?: boolean }).__stopping) return;
    console.error(`[replyto-server:${port}] exited early code=${code} signal=${signal}`);
  });
  return child;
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
  sink: { messages: Captured[]; connections: number },
  child: ChildProcess,
  timeoutMs = 20_000,
): Promise<QueueRow> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, unknown> | undefined;
  while (Date.now() < deadline) {
    const db = new Database(dbPath, { readonly: true });
    try {
      const row = db
        .prepare('SELECT * FROM email_queue WHERE to_email = ? ORDER BY id DESC LIMIT 1')
        .get(email) as Record<string, unknown> | undefined;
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

const sinks: Array<{ server: Server; port: number; messages: Captured[] }> = [];
function markStopping(child: ChildProcess | null): void {
  if (child) (child as unknown as { __stopping?: boolean }).__stopping = true;
}

const children: ChildProcess[] = [];
const dirs: string[] = [];

afterAll(async () => {
  for (const child of children) {
    if (child.exitCode === null) {
      markStopping(child);
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  }
  await new Promise((r) => setTimeout(r, 300));
  for (const sink of sinks) {
    await new Promise<void>((resolveSink) => sink.server.close(() => resolveSink()));
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function runWithTransport(
  env: { MAIL_REPLY_TO?: string; SMTP_FROM?: string },
): Promise<{ replyTo: string | undefined; headers: Record<string, string>; queue: QueueRow }> {
  const sink = await createSmtpSink();
  sinks.push(sink);
  const dir = mkdtempSync(join(tmpdir(), 'leadjin-replyto-'));
  dirs.push(dir);
  const dbPath = join(dir, 'test.db');
  await copyFixtureDb(dbPath);

  const port = await freePort();
  const child = startServer(port, dbPath, { ...env, sinkPort: String(sink.port) });
  children.push(child);
  await waitForHealth(port, child, {
      timeoutMs: 60_000,
      label: 'server',
      log: (child as unknown as { __log?: string[] }).__log ?? [],
    });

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
}, 150_000);