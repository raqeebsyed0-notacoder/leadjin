import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ChildProcess } from 'child_process';
import { createServer as createHttpServer, type Server } from 'http';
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
} from './test-utils.js';

/**
 * R-03b — the mail worker's transport wiring, offline.
 *
 * Both servers are throwaway: their own temp database, their own port, and
 * DOTENV_CONFIG_PATH pointed at nothing so no real .env (and therefore no real
 * key) is read. The only outbound call is a local stub that answers 400
 * {code:'validation_error'}, so no test ever reaches api.agentmail.to and no
 * real email is sent.
 */

const INBOX = 'inbox-under-test';
const DUMMY_KEY = 'dummy-test-key-never-real';

let stub: Server;
const stubRequests: Array<{ method?: string; url?: string; headers: Record<string, any>; body: any }> = [];
let noTransport: ChildProcess | null = null;
let agentmail: ChildProcess | null = null;
const dirs: string[] = [];

let noTransportPort: number;
let agentmailPort: number;
let stubPort: number;
let noTransportDb: string;
let agentmailDb: string;

beforeAll(
  async () => {
    [noTransportPort, agentmailPort, stubPort] = await Promise.all([
      getFreePort(),
      getFreePort(),
      getFreePort(),
    ]);

    stub = createHttpServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        stubRequests.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: raw ? JSON.parse(raw) : null,
        });
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'validation_error', message: 'Invalid recipient' }));
      });
    });
    await new Promise<void>((r) => stub.listen(stubPort, '127.0.0.1', r));

    try {
      const noTransportDir = createTempDir('leadjin-notransport-');
      dirs.push(noTransportDir);
      noTransportDb = join(noTransportDir, 'test.db');
      await copyFixtureDb(noTransportDb);
      noTransport = startTestServer(noTransportPort, noTransportDb, {});

      const agentmailDir = createTempDir('leadjin-agentmail-');
      dirs.push(agentmailDir);
      agentmailDb = join(agentmailDir, 'test.db');
      await copyFixtureDb(agentmailDb);
      agentmail = startTestServer(agentmailPort, agentmailDb, {
        AGENTMAIL_API_KEY: DUMMY_KEY,
        AGENTMAIL_INBOX_ID: INBOX,
        AGENTMAIL_BASE_URL: `http://127.0.0.1:${stubPort}`,
        EMAIL_WORKER_INTERVAL_MS: '200',
      });

      await waitForHealth(noTransportPort);
      await waitForHealth(agentmailPort);
    } catch (error) {
      killChildProcess(noTransport);
      killChildProcess(agentmail);
      throw error;
    }
  },
  30_000,
);

afterAll(async () => {
  // SIGKILL: these are throwaway servers, and SIGTERM can leave the listener
  // held long enough for the next run to hit EADDRINUSE.
  killChildProcess(noTransport);
  killChildProcess(agentmail);
  await new Promise((r) => setTimeout(r, 300));
  if (stub) await closeNetServer(stub);
  cleanupTempDirs(dirs);
});

async function register(port: number): Promise<string> {
  const email = `am_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.test`;
  const password = `Test-${Date.now()}-Ab9!`;
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status, `register on ${port} -> ${res.status}`).toBe(200);
  return email;
}

async function forgot(port: number, email: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/api/auth/forgot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
}

function queueRows(dbPath: string, email: string): Array<Record<string, any>> {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare('SELECT * FROM email_queue WHERE to_email = ? ORDER BY id DESC').all(email) as any[];
  } finally {
    db.close();
  }
}

async function waitForFailure(
  dbPath: string,
  email: string,
  timeoutMs = 20_000,
): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = queueRows(dbPath, email);
    const failed = rows.find((r) => r.status === 'FAILED');
    if (failed) return failed;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`queue row for ${email} never reached FAILED; saw ${JSON.stringify(queueRows(dbPath, email))}`);
}

describe('R-03b worker transport', () => {
  it('fails loudly with the 503 path when neither SMTP nor AgentMail is configured', async () => {
    const email = await register(noTransportPort);
    const res = await forgot(noTransportPort, email);

    expect(res.status).toBe(503);
    const body: any = await res.json();
    expect(body.error).toBe('email_transport_unavailable');

    const rows = queueRows(noTransportDb, email);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('FAILED');
    expect(String(rows[0].last_error)).toMatch(/SMTP/);
    expect(String(rows[0].last_error)).toMatch(/AgentMail/);
  });

  it('turns a 400 validation_error from AgentMail into a FAILED queue row after the real send attempt', async () => {
    const email = await register(agentmailPort);
    const res = await forgot(agentmailPort, email);

    // A transport exists, so the reset is queued rather than refused.
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.status).toBe('ok');

    const failed = await waitForFailure(agentmailDb, email);

    expect(String(failed.last_error)).toMatch(/validation_error/);
    expect(Number(failed.attempt_count)).toBeGreaterThan(0);

    // The worker really called the AgentMail endpoint through the transport.
    const sent = stubRequests.find((r) => r.url === `/v0/inboxes/${INBOX}/messages/send`);
    expect(sent, 'the transport was never called').toBeTruthy();
    expect(sent?.method).toBe('POST');
    expect(String(sent?.headers.authorization ?? '')).toMatch(/^Bearer /);
    expect(sent?.body).toMatchObject({ to: email, subject: 'Reset your LEADJIN password' });
    // Boots already happened in beforeAll; register + queue drain needs more
    // than the 5s default under full-suite load. Assertions unchanged.
  }, 30_000);
});