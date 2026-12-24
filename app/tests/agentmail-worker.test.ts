import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { createServer as createHttpServer, type Server } from 'http';
import { createServer as createNetServer } from 'net';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import Database from 'better-sqlite3';
import { waitForHealth } from './harness-health';
import { saveCredential } from '../src/services/integrationCredentials.js';
import { ADMIN_SECRET } from './admin-secret';

/**
 * R-03b — the mail worker's transport wiring, offline.
 *
 * Both servers are throwaway: their own temp database, their own port, and
 * DOTENV_CONFIG_PATH pointed at nothing so no real .env (and therefore no real
 * key) is read. The only outbound call is a local stub that answers 400
 * {code:'validation_error'}, so no test ever reaches api.agentmail.to and no
 * real email is sent.
 */

const APP = resolve(__dirname, '..');
const NO_TRANSPORT_PORT = 3242;
const AGENTMAIL_PORT = 3243;
const TENANT_AGENTMAIL_PORT = 3244;
const STUB_PORT = 3999;
const INBOX = 'inbox-under-test';
const DUMMY_KEY = 'dummy-test-key-never-real';
const FIXTURE_DB = resolve(APP, 'data/test-gate1.db');

let stub: Server;
const stubRequests: Array<{ method?: string; url?: string; headers: Record<string, any>; body: any }> = [];
let noTransport: ChildProcess | null = null;
let agentmail: ChildProcess | null = null;
let tenantAgentmail: ChildProcess | null = null;
const dirs: string[] = [];

async function freePort(port: number): Promise<void> {
  // A previous run can leave a listener in TIME_WAIT or an orphan that is
  // still releasing the port; wait briefly before failing.
  const deadline = Date.now() + 3_000;
  for (;;) {
    try {
      await new Promise<void>((resolvePort, reject) => {
        const probe = createNetServer();
        probe.once('error', (err: any) =>
          reject(new Error(`port ${port} is already in use (${err.code}); kill the stale test server first`)),
        );
        probe.once('listening', () => probe.close(() => resolvePort()));
        probe.listen(port, '127.0.0.1');
      });
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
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

function markStopping(child: ChildProcess | null): void {
  if (child) (child as unknown as { __stopping?: boolean }).__stopping = true;
}

function killServer(child: ChildProcess | null): void {
  markStopping(child);
  if (!child || child.exitCode !== null) return;
  try {
    process.kill(-child.pid!, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

function startServer(port: number, dbPath: string, extra: Record<string, string>): ChildProcess {
  const env: Record<string, string | undefined> = { ...process.env };
  // `VITEST` is set by the runner and would be inherited by the child. It is
  // stripped so no runner-scoped flag can suppress the throwaway server's own
  // listen; `NODE_ENV` stays as the tested mode.
  for (const key of [
    'VITEST',
    'AGENTMAIL_API_KEY',
    'AGENTMAIL_INBOX_ID',
    'AGENTMAIL_BASE_URL',
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_USER',
    'SMTP_PASS',
    'SMTP_FROM',
    'SMTP_SECURE',
    'MAIL_REPLY_TO',
  ]) {
    delete env[key];
  }
  Object.assign(env, {
    PORT: String(port),
    DATABASE_PATH: dbPath,
    NODE_ENV: 'production',
    MAIL_CRED_KEY: 'ci-test-mail-cred-key-not-real',
    LEADJIN_ALLOW_TENANT_BACKFILL: '1', // scratch copy only (migration 0007)
    LEADJIN_OPT_OUT_KEY: 'ci-test-opt-out-key-not-real-0123456789',
    DOTENV_CONFIG_PATH: '/nonexistent/leadjin-test-no-dotenv.env',
    // Test fixture only: the server refuses to start without an admin secret.
    // It is not a production credential and is never printed. This must be the
    // same secret this test process encrypts tenant credentials with
    // (saveCredential below, via keyDerivation): ADMIN_SECRET is the runner
    // env value or the shared test default, so the child decrypts what the
    // test wrote instead of throwing CredentialDecryptionError at forgot.
    LEADJIN_ADMIN_SECRET: ADMIN_SECRET,
    ...extra,
  });
  // Pre-listen instrumentation: print the resolved boot environment before the
  // throwaway server is started, so a child that never listens is blamed with
  // its resolved NODE_ENV, DB path and port visible in the CI log.
  console.error(`NODE_ENV=${env.NODE_ENV ?? 'development'}`);
  console.error(`DATABASE_PATH=${dbPath}`);
  console.error(`PORT=${port}`);
  console.error(`PRE-LISTEN ${port}`);
  const child = spawn('npx', ['tsx', join(APP, 'server.ts')], {
    cwd: APP,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Detached so the process group can be killed as a unit: npx is a shim and
    // killing it alone would orphan the node server holding the test port.
    detached: true,
  });
  const log: string[] = [];
  child.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
  (child as unknown as { __log?: string[] }).__log = log;
  child.on('exit', (code, signal) => {
    if ((child as unknown as { __stopping?: boolean }).__stopping) return;
    console.error(`[test-server:${port}] exited early code=${code} signal=${signal}`);
  });
  return child;
}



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
    const failed = rows.find((r) => r.status === 'FAILED' && /Reset your LEADJIN password/.test(String(r.subject || '')));
    if (failed) return failed;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`queue row for ${email} never reached FAILED; saw ${JSON.stringify(queueRows(dbPath, email))}`);
}

beforeAll(
  async () => {
    await freePort(NO_TRANSPORT_PORT);
    await freePort(AGENTMAIL_PORT);
    await freePort(TENANT_AGENTMAIL_PORT);
    await freePort(STUB_PORT);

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
    await new Promise<void>((r) => stub.listen(STUB_PORT, '127.0.0.1', r));

    try {
      const noTransportDir = mkdtempSync(join(tmpdir(), 'leadjin-notransport-'));
      dirs.push(noTransportDir);
      const noTransportDb = join(noTransportDir, 'test.db');
      await copyFixtureDb(noTransportDb);
      noTransport = startServer(NO_TRANSPORT_PORT, noTransportDb, {});
      await waitForHealth(NO_TRANSPORT_PORT, noTransport, { timeoutMs: 180_000, label: 'server', log: (noTransport as unknown as { __log?: string[] }).__log ?? [] });

      const agentmailDir = mkdtempSync(join(tmpdir(), 'leadjin-agentmail-'));
      dirs.push(agentmailDir);
      const agentmailDb = join(agentmailDir, 'test.db');
      await copyFixtureDb(agentmailDb);
      agentmail = startServer(AGENTMAIL_PORT, agentmailDb, {
        AGENTMAIL_API_KEY: DUMMY_KEY,
        AGENTMAIL_INBOX_ID: INBOX,
        AGENTMAIL_BASE_URL: `http://127.0.0.1:${STUB_PORT}`,
        EMAIL_WORKER_INTERVAL_MS: '200',
        // Test-only key: the send gate refuses without it (same value as
        // tests/test-utils.ts supplies); never a real credential.
        LEADJIN_OPT_OUT_KEY: 'ci-test-opt-out-key-not-real-0123456789',
      });

      // No AGENTMAIL_* and no SMTP_* for this server: the only way system
      // mail can go out is the tenant's own credential.
      const tenantAgentmailDir = mkdtempSync(join(tmpdir(), 'leadjin-tenant-agentmail-'));
      dirs.push(tenantAgentmailDir);
      const tenantAgentmailDb = join(tenantAgentmailDir, 'test.db');
      await copyFixtureDb(tenantAgentmailDb);
      tenantAgentmail = startServer(TENANT_AGENTMAIL_PORT, tenantAgentmailDb, {
        EMAIL_WORKER_INTERVAL_MS: '200',
        // Test-only key: the send gate refuses without it (same value as
        // tests/test-utils.ts supplies); never a real credential.
        LEADJIN_OPT_OUT_KEY: 'ci-test-opt-out-key-not-real-0123456789',
      });

      await waitForHealth(NO_TRANSPORT_PORT, noTransport, {
        timeoutMs: 180_000,
        label: 'server',
        log: (noTransport as unknown as { __log?: string[] }).__log ?? [],
      });
      await waitForHealth(AGENTMAIL_PORT, agentmail, {
        timeoutMs: 180_000,
        label: 'server',
        log: (agentmail as unknown as { __log?: string[] }).__log ?? [],
      });
      await waitForHealth(TENANT_AGENTMAIL_PORT, tenantAgentmail, {
        timeoutMs: 180_000,
        label: 'server',
        log: (tenantAgentmail as unknown as { __log?: string[] }).__log ?? [],
      });
    } catch (error) {
      killServer(noTransport);
      killServer(agentmail);
      killServer(tenantAgentmail);
      throw error;
    }
  },
  600_000,
);

afterAll(async () => {
  // SIGKILL: these are throwaway servers, and SIGTERM can leave the listener
  // held long enough for the next run to hit EADDRINUSE.
  killServer(noTransport);
  killServer(agentmail);
  killServer(tenantAgentmail);
  await new Promise((r) => setTimeout(r, 300));
  if (stub) await new Promise<void>((r) => stub.close(() => r()));
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('R-03b worker transport', () => {
  it('fails explicitly on the queue row when neither SMTP nor AgentMail is configured', async () => {
    const email = await register(NO_TRANSPORT_PORT);
    const res = await forgot(NO_TRANSPORT_PORT, email);

    // Anti-enumeration: forgot answers generic 200; the failure is explicit
    // on the queue row, never silent and never leaked to the caller.
    expect(res.status).toBe(200);
    const failed = await waitForFailure(join(dirs[0], 'test.db'), email);
    const rows = [failed];
    expect(String(rows[0].last_error)).toMatch(/SMTP/);
    expect(String(rows[0].last_error)).toMatch(/AgentMail/);
  }, 150_000);

  it('turns a 400 validation_error from AgentMail into a FAILED queue row after the real send attempt', async () => {
    const email = await register(AGENTMAIL_PORT);
    const res = await forgot(AGENTMAIL_PORT, email);

    // A transport exists, so the reset is queued rather than refused.
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.status).toBe('ok');

    const failed = await waitForFailure(join(dirs[1], 'test.db'), email);

    expect(String(failed.last_error)).toMatch(/validation_error/);
    expect(Number(failed.attempt_count)).toBeGreaterThan(0);

    // The worker really called the AgentMail endpoint through the transport.
    const sent = stubRequests.find((r) => r.url === `/v0/inboxes/${INBOX}/messages/send` && r.body?.subject === 'Reset your LEADJIN password' && r.body?.to === email);
    expect(sent, 'the transport was never called').toBeTruthy();
    expect(sent?.method).toBe('POST');
    expect(String(sent?.headers.authorization ?? '')).toMatch(/^Bearer /);
    expect(sent?.body).toMatchObject({ to: email, subject: 'Reset your LEADJIN password' });
  }, 150_000);

  it('uses the tenant AgentMail credential when the process has no AgentMail key', async () => {
    const email = await register(TENANT_AGENTMAIL_PORT);

    // The queue row carries the account user id, which is the tenant the
    // worker resolves the mail credential for. Point that tenant at the stub
    // with its own inbox; AGENTMAIL_* and SMTP_* are unset for this server,
    // so this credential is the only possible transport.
    const owner = new Database(join(dirs[2], 'test.db'));
    try {
      const user = owner.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number } | undefined;
      expect(user, 'registered user must exist in the test database').toBeDefined();
      saveCredential(owner, {
        tenantId: user!.id,
        integration: 'mail',
        provider: 'agentmail',
        secret: 'tenant-agentmail-key',
        meta: { inboxId: 'tenant-inbox', baseUrl: `http://127.0.0.1:${STUB_PORT}` },
      });
    } finally {
      owner.close();
    }

    const res = await forgot(TENANT_AGENTMAIL_PORT, email);

    // A transport exists, so the reset is queued rather than refused.
    expect(res.status).toBe(200);

    const failed = await waitForFailure(join(dirs[2], 'test.db'), email);
    expect(String(failed.last_error)).toMatch(/validation_error/);

    // The worker called the tenant's inbox, not the process default (there
    // is none) and not SMTP (not configured).
    const sent = stubRequests.find((r) => r.url === '/v0/inboxes/tenant-inbox/messages/send' && r.body?.subject === 'Reset your LEADJIN password' && r.body?.to === email);
    expect(sent, 'the tenant credential transport was never called').toBeTruthy();
    expect(sent?.method).toBe('POST');
    expect(sent?.body).toMatchObject({ to: email, subject: 'Reset your LEADJIN password' });
  }, 150_000);
});