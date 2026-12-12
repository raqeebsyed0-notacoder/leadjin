/**
 * billing-invariants.test.ts — standing guard for money and credit accounting
 * (L9.11). Three defects this month live in this class: a cap denial swallowed
 * into a 200, a ledger row written with a null tenant, and bulk endpoints
 * bypassing the single-endpoint budget. This suite asks the code (static
 * reflection with the TypeScript compiler API, see billing-invariants.helper.ts)
 * and, where a property is behavioural, drives the REAL service against a temp
 * SQLite file with a stubbed provider (tests/billing-runtime-harness.ts; every
 * outbound fetch is stubbed, no provider is contacted, no live DB, no port
 * 3001).
 *
 *   (1) every route that can spend or reserve credits writes its ledger row
 *       with a non-null tenant/user id — and no code path calls the ledger
 *       with an undefined tenant;
 *   (2) every spend site settles on throw: a thrown provider error must not
 *       leave a debit/reservation posted — any site where a throw would leak
 *       is reported as file:line;
 *   (3) a denial (cap exhausted) is never converted into a success response —
 *       catch blocks that wrap a budget call and answer 200 fail naming
 *       file:line, and a zero-credit request must be 402, not 200;
 *   (4) every enrich-capable route family is covered by the same budget entry
 *       point (checkEnrichmentCredits + debitEnrichmentCredits) — a family
 *       with none fails, and the family→guard map is printed.
 *
 * Known violations are in billing-invariants.ratchet.json with stable ids; the
 * ratchet test fails if the list grows or if an entry goes stale. Fixing a
 * violation means fixing the code and deleting its entry.
 *
 * Run with:
 *   npx vitest run --config vitest.billing-invariants.config.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import {
  FAMILIES,
  familyCoverage,
  ledgerSqlSites,
  ledgerWriteSites,
  leakSites,
  notProvable,
  scanRoutes,
  swallowSitesList,
} from './billing-invariants.helper.js';

type FamilyCoverage = ReturnType<typeof familyCoverage>;

interface RatchetEntry {
  id: string;
  check: string;
  where: string;
  note: string;
}

interface Finding {
  id: string;
  check: string;
  where: string;
  detail: string;
}

interface Rt {
  status: number;
  body: any;
  ms?: number;
}

// Port is allocated per run (ephemeral, then closed and handed to the child)
// so this suite never collides with another lane's server and never uses 3001.
let PORT = 0;
let BASE = '';
const APP_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DB_FILE = path.join(os.tmpdir(), `leadjin-l911-${process.pid}.db`);
const MODE_FILE = path.join(os.tmpdir(), `leadjin-l911-${process.pid}.mode`);
const LOG_FILE = path.join(os.tmpdir(), `leadjin-l911-${process.pid}.jsonl`);
const HARNESS = path.join(APP_ROOT, 'tests/billing-runtime-harness.ts');

const ratchet: { entries: RatchetEntry[] } = JSON.parse(
  fs.readFileSync(new URL('./billing-invariants.ratchet.json', import.meta.url), 'utf8'),
);
const ratchetIds = new Set(ratchet.entries.map((e) => e.id));

let child: ChildProcess | null = null;
let childErr = '';
let db: Database.Database | null = null;
const runtimeFindings: Finding[] = [];
interface Observations {
  drained?: { balance: number; ledger: unknown };
  throwUser?: { balance: number; ledger: unknown };
  overUser?: { balance: number; ledger: unknown };
  refundUser?: { balance: number; ledger: unknown };
  thrown?: any;
  success?: any;
  concurrent?: any;
  overdraft?: any;
  refund?: any;
  ledgerInvariants?: { tenantless: number; orphan: number; unbalanced: Array<{ userId: number; label: string }> };
  deniedSingle?: Rt;
  deniedBulk?: Rt;
  engineBulk?: Rt & { ledgerAfter?: unknown };
  childExit?: number;
}
const observations: Observations = {};

// ---------------------------------------------------------------------------
// Runtime fixture: real server, temp DB, stubbed provider
// ---------------------------------------------------------------------------

function stubMode(mode: string): void {
  fs.writeFileSync(MODE_FILE, mode);
}

async function api(method: string, p: string, token?: string, body?: unknown): Promise<Rt> {
  const t0 = Date.now();
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, body: json, ms: Date.now() - t0 };
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(): Promise<void> {
  const deadline = Date.now() + 60_000;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
      last = await res.text();
    } catch (e: any) {
      last = String(e?.message ?? e);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(
    `throwaway server did not become healthy on ${BASE} (exit=${observations.childExit ?? 'running'})\n--- child stderr (tail) ---\n${childErr.slice(-4000)}`,
  );
}

async function registerUser(tag: string): Promise<{ token: string; userId: number; email: string }> {
  const email = `l911_${tag}_${Date.now()}_${Math.random().toString(36).slice(2)}@leadjin-test.com`;
  // Per-run fixture password: generated, never a literal credential, never logged.
  const password = `Fixt${randomBytes(12).toString('hex')}!`;
  const r = await api('POST', '/api/auth/register', undefined, { email, password });
  if (r.status !== 200 || !r.body?.token) throw new Error(`register failed: ${r.status} ${JSON.stringify(r.body)}`);
  // L4.3/L4.4 (merged into this lane for gate (g)): model calls must carry an
  // authenticated caller context with a resolvable tenant, so fixture users
  // seat a workspace exactly like the L4.3/L4.4 suites do. Without one the
  // caller context is anonymous and enrich-bulk refuses as unattributed_call.
  const ws = await api('POST', '/api/workspaces', r.body.token, {
    slug: `l911-${tag}-${randomBytes(4).toString('hex')}`,
    name: `l911-${tag}`,
  });
  if (ws.status !== 200) throw new Error(`workspace seat failed: ${ws.status} ${JSON.stringify(ws.body)}`);
  const row = db!.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number };
  return { token: r.body.token, userId: row.id, email };
}

function leads(n: number, tag: string): Array<Record<string, string>> {
  // Per-user uniqueness: the bulk endpoint dedupes on lead identity, and shared
  // names/companies across users would let one user's rows answer another's.
  return Array.from({ length: n }, (_, i) => ({
    name: `${tag} Person ${i}`,
    company: `${tag} Company ${i}`,
    domain: `${tag}-company${i}.example.com`,
    lead_id: `l911_${tag}_${Date.now()}_${i}`,
  }));
}

function ledgerFor(userId: number): { credits: number; used: number; sum: number; rows: number; balanced: boolean } {
  const u = db!.prepare('SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?').get(userId) as {
    enrichment_credits: number;
    enrichment_credits_used: number;
  };
  const s = db!
    .prepare('SELECT COALESCE(SUM(amount),0) AS sum, COUNT(*) AS n FROM credit_transactions WHERE user_id = ?')
    .get(userId) as { sum: number; n: number };
  return {
    credits: u.enrichment_credits,
    used: u.enrichment_credits_used,
    sum: s.sum,
    rows: s.n,
    // A correct ledger always satisfies: balance == sum(ledger amounts)
    // (grants are positive, debits/refunds negative).
    balanced: u.enrichment_credits - u.enrichment_credits_used === s.sum,
  };
}

function balanceOf(userId: number): number {
  const u = db!.prepare('SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?').get(userId) as {
    enrichment_credits: number;
    enrichment_credits_used: number;
  };
  return u.enrichment_credits - u.enrichment_credits_used;
}

function rowsFor(userId: number): Array<{ id: number; amount: number; type: string; balance_after: number }> {
  return db!
    .prepare('SELECT id, amount, type, balance_after FROM credit_transactions WHERE user_id = ? ORDER BY id')
    .all(userId) as Array<{ id: number; amount: number; type: string; balance_after: number }>;
}

/** Drain n credits through the real bulk endpoint (1 credit per email found). */
async function drain(token: string, userId: number, n: number, tag: string): Promise<number> {
  let sent = 0;
  while (sent < n) {
    const chunk = Math.min(10, n - sent);
    const r = await api('POST', '/api/leads/enrich-bulk', token, { leads: leads(chunk, tag), concurrency: 3 });
    if (r.status !== 200) throw new Error(`drain failed: ${r.status} ${JSON.stringify(r.body)}`);
    sent += chunk;
  }
  void userId;
  return sent;
}

function scanLedgerInvariants(): { tenantless: number; orphan: number; unbalanced: Array<{ userId: number; label: string }> } {
  const tenantless = (db!.prepare('SELECT COUNT(*) AS n FROM credit_transactions WHERE user_id IS NULL').get() as { n: number }).n;
  const orphan = (
    db!.prepare('SELECT COUNT(*) AS n FROM credit_transactions t LEFT JOIN users u ON u.id = t.user_id WHERE u.id IS NULL').get() as { n: number }
  ).n;
  const users = db!.prepare('SELECT id, email FROM users ORDER BY id').all() as Array<{ id: number; email: string }>;
  const unbalanced = users
    .map((u) => ({ userId: u.id, label: u.email, state: ledgerFor(u.id) }))
    .filter((x) => !x.state.balanced)
    .map((x) => ({ userId: x.userId, label: x.label }));
  return { tenantless, orphan, unbalanced };
}

// ---------------------------------------------------------------------------
// Static findings
// ---------------------------------------------------------------------------

function staticFindings(): Finding[] {
  const out: Finding[] = [];
  for (const s of ledgerWriteSites()) {
    if (s.tenantUnsafe) {
      out.push({ id: `tenant:${s.file}:${s.line}`, check: 'tenant', where: `${s.file}:${s.line}`, detail: `ledger write with unsafe tenant argument: ${s.tenantArg}` });
    }
  }
  for (const s of ledgerSqlSites()) {
    if (!s.bindsUser) {
      out.push({ id: `tenant-sql:${s.file}:${s.line}`, check: 'tenant', where: `${s.file}:${s.line}`, detail: `credit_transactions write without a bound user_id: ${s.sql}` });
    }
  }
  for (const s of leakSites()) {
    out.push({ id: `leak:${s.file}:${s.line}`, check: 'settlement', where: `${s.file}:${s.line}`, detail: s.why });
  }
  for (const s of swallowSitesList()) {
    out.push({ id: `swallow:${s.file}:${s.line}`, check: 'denial', where: `${s.file}:${s.line}`, detail: s.reason });
  }
  for (const f of familyCoverage()) {
    for (const m of f.missing) {
      out.push({ id: `family:${f.family}:${m}`, check: 'coverage', where: m, detail: m });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

beforeAll(async () => {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.unlinkSync(DB_FILE + suffix);
    } catch {
      /* not there yet */
    }
  }
  PORT = await getFreePort();
  BASE = `http://127.0.0.1:${PORT}`;

  stubMode('ok');
  fs.writeFileSync(LOG_FILE, '');

  child = spawn('npx', ['tsx', HARNESS], {
    cwd: APP_ROOT,
    env: {
      ...process.env,
      DATABASE_PATH: DB_FILE,
      PORT: String(PORT),
      NODE_ENV: 'production',
      // Fixture-only throwaway value, generated per run; never printed and not
      // a real secret. The production server refuses to boot without one.
      LEADJIN_ADMIN_SECRET: randomBytes(32).toString('hex'),
      // The local model is opt-in in production; the stub stands in for it.
      LEADJIN_LOCAL_MODEL: 'on',
      BILLING_STUB_MODE: MODE_FILE,
      BILLING_STUB_LOG: LOG_FILE,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (d) => {
    childErr += d.toString();
  });
  child.on('exit', (code) => {
    if (code !== 0) observations.childExit = code;
  });

  // The server creates the temp DB and its schema before it listens; opening
  // the handle earlier would cache an empty schema. Health = schema ready.
  // Read-write handle: the server uses WAL, and a read-only connection cannot
  // see the writer's WAL frames. The test only issues SELECTs.
  await waitForHealth();
  db = new Database(DB_FILE);

  // --- users: one drained to zero, three at exactly one credit ---------------
  const drained = await registerUser('drained');
  await drain(drained.token, drained.userId, 50, 'drained');
  observations.drained = { balance: balanceOf(drained.userId), ledger: ledgerFor(drained.userId) };

  const throwUser = await registerUser('throw');
  await drain(throwUser.token, throwUser.userId, 49, 'throw');
  observations.throwUser = { balance: balanceOf(throwUser.userId), ledger: ledgerFor(throwUser.userId) };

  const overUser = await registerUser('over');
  await drain(overUser.token, overUser.userId, 49, 'over');
  observations.overUser = { balance: balanceOf(overUser.userId), ledger: ledgerFor(overUser.userId) };

  const refundUser = await registerUser('refund');
  await drain(refundUser.token, refundUser.userId, 49, 'refund');
  observations.refundUser = { balance: balanceOf(refundUser.userId), ledger: ledgerFor(refundUser.userId) };

  // (3) denial on the gated single endpoint must be 402, not 200
  const deniedSingle = await api('POST', '/api/leads/enrich', drained.token, {
    lead: { name: 'Denied Person', company: 'Denied Co', domain: 'denied.example.com', lead_id: 'l911_denied' },
  });
  observations.deniedSingle = { status: deniedSingle.status, body: deniedSingle.body };

  // (3) denial on the gated bulk endpoint must be 402, not 200
  const deniedBulk = await api('POST', '/api/leads/enrich-bulk', drained.token, { leads: leads(2, 'deniedbulk'), concurrency: 2 });
  observations.deniedBulk = { status: deniedBulk.status, body: deniedBulk.body };

  // (3)/(4) the engine bulk endpoint: no budget entry point at all
  const engineBulk = await api('POST', '/api/leads/enrich-v2/bulk', drained.token, { leads: leads(2, 'enginebulk') });
  observations.engineBulk = { status: engineBulk.status, body: engineBulk.body, ledgerAfter: ledgerFor(drained.userId) };
  if (engineBulk.status === 200) {
    runtimeFindings.push({
      id: 'runtime:denial-bypass:POST /api/leads/enrich-v2/bulk',
      check: 'denial',
      where: 'server.ts:2950',
      detail: `zero-credit user received HTTP ${engineBulk.status} and the engine bulk endpoint spent provider quota with no checkEnrichmentCredits/debitEnrichmentCredits in its expanded body (response: ${JSON.stringify(engineBulk.body).slice(0, 200)})`,
    });
  } else if (engineBulk.status !== 402) {
    runtimeFindings.push({
      id: 'runtime:denial-swallowed:POST /api/leads/enrich-v2/bulk',
      check: 'denial',
      where: 'server.ts:2950',
      detail: `zero-credit user received HTTP ${engineBulk.status} instead of 402`,
    });
  }

  // (2) a thrown provider error must leave no debit behind (single endpoint)
  const throwRowsBefore = rowsFor(throwUser.userId).length;
  stubMode('throw');
  const thrown = await api('POST', '/api/leads/enrich', throwUser.token, {
    lead: { name: 'Throw Person', company: 'Throw Co', domain: 'throw.example.com', lead_id: 'l911_throw' },
  });
  stubMode('ok');
  const throwRowsAfter = rowsFor(throwUser.userId).length;
  observations.thrown = {
    status: thrown.status,
    body: thrown.body,
    ledgerRowsBefore: throwRowsBefore,
    ledgerRowsAfter: throwRowsAfter,
    balanceBefore: observations.throwUser.balance,
    balanceAfter: balanceOf(throwUser.userId),
  };
  if (throwRowsAfter !== throwRowsBefore || balanceOf(throwUser.userId) !== observations.throwUser.balance) {
    runtimeFindings.push({
      id: 'runtime:error-as-guess-debit:POST /api/leads/enrich',
      check: 'settlement',
      where: 'server.ts:2764',
      detail: `a thrown provider error was answered HTTP ${thrown.status} with a pattern-guessed email (source=${thrown.body?.email_source}) and a debit posted: ledger ${throwRowsBefore}→${throwRowsAfter} rows, balance ${observations.throwUser.balance}→${balanceOf(throwUser.userId)}. The fallback guesses an address and bills for it — a failed spend reported as success.`,
    });
  } else if (thrown.body?.email) {
    runtimeFindings.push({
      id: 'runtime:error-as-success:POST /api/leads/enrich',
      check: 'denial',
      where: 'server.ts:2770',
      detail: `a provider error was answered with a non-empty email (HTTP ${thrown.status}) and no debit`,
    });
  }

  // (3) bulk must not overdraw: 1 credit, 3 leads, all three succeed
  stubMode('ok');
  const overBefore = balanceOf(overUser.userId);
  const over = await api('POST', '/api/leads/enrich-bulk', overUser.token, { leads: leads(3, 'over'), concurrency: 3 });
  const overAfter = balanceOf(overUser.userId);
  observations.overdraft = { status: over.status, body: over.body, balanceBefore: overBefore, balanceAfter: overAfter };
  if (overAfter < 0) {
    runtimeFindings.push({
      id: 'runtime:overdraft:POST /api/leads/enrich-bulk',
      check: 'denial',
      where: 'server.ts:2833',
      detail: `1 credit was debited 3 times (balance ${overBefore}→${overAfter}); debitEnrichmentCredits enforces no balance floor and the bulk pre-flight checks only 1 credit, so the batch overdraws instead of being denied`,
    });
  }

  // (1) refund rows must carry the opposite sign to the counter they reverse
  stubMode('ok-phone');
  const refundBefore = ledgerFor(refundUser.userId);
  const waterfall = await api('POST', '/api/leads/enrich-waterfall', refundUser.token, {
    lead_id: 'l911_refund',
    name: 'Refund Person',
    company: 'Refund Co',
    domain: 'refund.example.com',
  });
  stubMode('ok');
  const refundAfter = ledgerFor(refundUser.userId);
  observations.refund = {
    status: waterfall.status,
    body: waterfall.body,
    before: refundBefore,
    after: refundAfter,
    rows: rowsFor(refundUser.userId),
  };
  if (!refundAfter.balanced) {
    runtimeFindings.push({
      id: 'runtime:refund-sign:POST /api/leads/enrich-waterfall',
      check: 'tenant',
      where: 'server.ts:1304',
      detail: `a refund row carries the same sign as the debit it reverses (before: balance ${refundBefore.credits - refundBefore.used}, ledger sum ${refundBefore.sum}; after: balance ${refundAfter.credits - refundAfter.used}, ledger sum ${refundAfter.sum}) so the ledger no longer reconciles with the credit counter`,
    });
  }

  // (L9.13 positive control) a successful enrichment debits exactly once
  const successUser = await registerUser('success');
  await drain(successUser.token, successUser.userId, 49, 'success');
  stubMode('ok');
  const successRowsBefore = rowsFor(successUser.userId).length;
  const successBalanceBefore = balanceOf(successUser.userId);
  const succeeded = await api('POST', '/api/leads/enrich', successUser.token, {
    lead: { name: 'Success Person', company: 'Success Co', domain: 'success.example.com', lead_id: 'l911_success' },
  });
  stubMode('ok');
  observations.success = {
    status: succeeded.status,
    body: succeeded.body,
    ledgerRowsBefore: successRowsBefore,
    ledgerRowsAfter: rowsFor(successUser.userId).length,
    balanceBefore: successBalanceBefore,
    balanceAfter: balanceOf(successUser.userId),
  };

  // (L9.13 idempotency) a concurrent duplicate for the same lead_id must not
  // debit twice: two in-flight requests, one ledger reference.
  const concUser = await registerUser('conc');
  await drain(concUser.token, concUser.userId, 49, 'conc');
  stubMode('ok');
  const concRowsBefore = rowsFor(concUser.userId).length;
  const concBalanceBefore = balanceOf(concUser.userId);
  const concLead = { name: 'Conc Person', company: 'Conc Co', domain: 'conc.example.com', lead_id: 'l911_conc' };
  const [conc1, conc2] = await Promise.all([
    api('POST', '/api/leads/enrich', concUser.token, { lead: concLead }),
    api('POST', '/api/leads/enrich', concUser.token, { lead: concLead }),
  ]);
  stubMode('ok');
  observations.concurrent = {
    statuses: [conc1.status, conc2.status],
    billed: [conc1.body?.billed ?? null, conc2.body?.billed ?? null],
    ledgerRowsBefore: concRowsBefore,
    ledgerRowsAfter: rowsFor(concUser.userId).length,
    balanceBefore: concBalanceBefore,
    balanceAfter: balanceOf(concUser.userId),
  };

  // (1) runtime tenant invariant: no null or orphan tenant ids anywhere in the ledger
  const invariants = scanLedgerInvariants();
  observations.ledgerInvariants = invariants;
  if (invariants.tenantless > 0 || invariants.orphan > 0) {
    runtimeFindings.push({
      id: 'runtime:tenantless:credit_transactions',
      check: 'tenant',
      where: 'server.ts:1283',
      detail: `credit_transactions contains ${invariants.tenantless} null-tenant and ${invariants.orphan} orphan-tenant row(s)`,
    });
  }
}, 120_000);

afterAll(() => {
  try {
    db?.close();
  } catch {
    /* ignore */
  }
  if (child && !child.killed) child.kill('SIGKILL');
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.unlinkSync(DB_FILE + suffix);
    } catch {
      /* ignore */
    }
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function unknown(findings: Finding[]): Finding[] {
  return findings.filter((f) => !ratchetIds.has(f.id));
}

function stale(): string[] {
  const current = new Set([...staticFindings(), ...runtimeFindings].map((f) => f.id));
  return ratchet.entries.filter((e) => !current.has(e.id)).map((e) => `${e.id} (${e.where}) — recorded as "${e.note}" is no longer present; fix landed? delete the entry`);
}

function pinnedOrFail(f: Finding): void {
  if (!ratchetIds.has(f.id)) {
    throw new Error(`UNRATCHETED finding — new violation, fix it or record it deliberately:\n  ${f.id} at ${f.where}\n  ${f.detail}`);
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('L9.11 billing / credit invariants', () => {
  it('inventory is provable: the money files parse and routes are found', () => {
    const gaps = notProvable();
    expect(gaps).toEqual([]);
    expect(scanRoutes().length).toBeGreaterThan(0);
    expect(ledgerWriteSites().length).toBeGreaterThan(0);
  });

  it('(1) every ledger write carries a non-null tenant, statically', () => {
    const unsafe = ledgerWriteSites().filter((s) => s.tenantUnsafe);
    const unbound = ledgerSqlSites().filter((s) => !s.bindsUser);
    const findings: Finding[] = [
      ...unsafe.map((s) => ({ id: `tenant:${s.file}:${s.line}`, check: 'tenant', where: `${s.file}:${s.line}`, detail: `unsafe tenant argument: ${s.tenantArg}` })),
      ...unbound.map((s) => ({ id: `tenant-sql:${s.file}:${s.line}`, check: 'tenant', where: `${s.file}:${s.line}`, detail: `credit_transactions write without a bound user_id: ${s.sql}` })),
    ];
    const unknownFindings = unknown(findings);
    expect(unknownFindings, 'ledger write with an undefined/null tenant').toEqual([]);
  });

  it('(1) runtime: every driven request leaves a non-null tenant and a reconciling ledger', () => {
    const inv = observations.ledgerInvariants as { tenantless: number; orphan: number; unbalanced: Array<{ userId: number; label: string }> };
    expect(inv.tenantless, 'credit_transactions rows with NULL user_id').toBe(0);
    expect(inv.orphan, 'credit_transactions rows pointing at no user').toBe(0);
    // Unbalanced users must be pinned findings (the refund sign bug), never silent.
    for (const u of inv.unbalanced) {
      const f = runtimeFindings.find((x) => x.id.startsWith('runtime:refund-sign'));
      expect(f, `user ${u.label} does not reconcile but no finding records it`).toBeDefined();
    }
    // eslint-disable-next-line no-console
    console.log(
      `[billing-invariants] ledger rows=${observations.ledgerInvariants ? 'see report' : 'n/a'} unbalancedUsers=${inv.unbalanced.length} ` +
        `tenantless=${inv.tenantless} orphan=${inv.orphan}`,
    );
  });

  it('(2) every debit settles or releases on throw, statically (file:line named)', () => {
    const findings = staticFindings().filter((f) => f.check === 'settlement');
    const unknownFindings = unknown(findings);
    expect(
      unknownFindings,
      'debits that would leave a reservation posted on throw — fix the site or record it',
    ).toEqual([]);
    // eslint-disable-next-line no-console
    console.log(`[billing-invariants] debit sites checked=${ledgerWriteSites().filter((s) => s.callee === 'debitEnrichmentCredits').length} leaky=${findings.length}`);
  });

  it('(2) runtime: a thrown provider error settles — any debit is pinned, not silent', () => {
    const t = observations.thrown as {
      status?: number;
      ledgerRowsBefore: number;
      ledgerRowsAfter: number;
      balanceBefore: number;
      balanceAfter: number;
      body: any;
    };
    const debitPosted = t.ledgerRowsAfter !== t.ledgerRowsBefore;
    if (debitPosted) {
      // The known violation: the fallback guesses an address and bills for it.
      // It must be recorded in the ratchet and must be exactly one debit, and
      // the response must not claim the address was verified.
      const pinned = runtimeFindings.find((f) => f.id === 'runtime:error-as-guess-debit:POST /api/leads/enrich');
      expect(pinned, 'the guess-and-debit after a provider error must be recorded in the ratchet').toBeDefined();
      expect(t.ledgerRowsAfter - t.ledgerRowsBefore, 'exactly one debit for the guess').toBe(1);
      expect(t.body?.email_verified, 'a guessed address must not be reported as verified').toBeFalsy();
      expect(t.body?.email_source, 'the guess must be labelled as a guess').toBe('pattern_guess');
    } else {
      expect(t.body?.email ?? null, 'a provider error must not return an email').toBeFalsy();
      expect(t.balanceAfter, 'balance after a thrown provider error').toBe(t.balanceBefore);
      // L9.13: zero net debit AND zero open reservations — no ledger row at all
      // may be posted by the failed run (a second debit path would add one).
      expect(t.ledgerRowsAfter, 'ledger rows after a thrown provider error (zero open reservations)').toBe(t.ledgerRowsBefore);
      // L9.13 honest contract: provider failure answers non-2xx naming the
      // failure and that nothing was billed (never 200-with-a-charge).
      expect(t.status, 'provider failure must answer 502, not 200').toBe(502);
      expect(t.body?.billed, 'provider failure must say billed:false').toBe(false);
      expect(t.body?.charged, 'provider failure must say charged:false').toBe(false);
      expect(String(t.body?.error ?? ''), 'provider failure must name the failure').toMatch(/provider failed/i);
      expect(String(t.body?.error ?? ''), 'provider failure must say nothing was billed').toMatch(/nothing was billed/i);
    }

    // L9.13 positive control: a successful enrichment still debits exactly once.
    const s = observations.success as any;
    expect(s, 'positive-control observation recorded').toBeDefined();
    expect(s.status, 'successful enrichment status').toBe(200);
    expect(s.body?.email, 'successful enrichment returns an email').toBeTruthy();
    expect(s.body?.billed, 'successful enrichment is billed').toBe(true);
    expect(s.ledgerRowsAfter - s.ledgerRowsBefore, 'successful enrichment posts exactly one debit row').toBe(1);
    expect(s.balanceAfter, 'successful enrichment debits exactly one credit').toBe(s.balanceBefore - 1);

    // L9.13 idempotency (single-settle invariant): two concurrent requests for
    // the same lead_id post exactly one debit between them.
    const c = observations.concurrent as any;
    expect(c, 'concurrent-duplicate observation recorded').toBeDefined();
    expect(c.ledgerRowsAfter - c.ledgerRowsBefore, 'concurrent duplicate posts exactly one debit row total').toBe(1);
    expect(c.balanceAfter, 'concurrent duplicate debits exactly one credit total').toBe(c.balanceBefore - 1);
    expect(c.billed.filter(Boolean).length, 'exactly one of the concurrent responses reports billed:true').toBe(1);
  });

  it('(3) a denial is never converted into a success response (static catches + runtime 402)', () => {
    const findings = staticFindings().filter((f) => f.check === 'denial');
    expect(unknown(findings), 'catch blocks that wrap a budget write and answer 200').toEqual([]);

    const single = observations.deniedSingle as Rt;
    const bulk = observations.deniedBulk as Rt;
    expect(single.status, 'zero-credit /api/leads/enrich must be denied (402), not 200').toBe(402);
    expect(bulk.status, 'zero-credit /api/leads/enrich-bulk must be denied (402), not 200').toBe(402);
    expect(single.body?.email ?? null, 'a denial must not return an email').toBeFalsy();

    // The engine bulk endpoint has no budget entry point: if it answers 200 on a
    // zero-credit user, that is a pinned known violation, not a silent pass.
    const engine = observations.engineBulk as Rt;
    if (engine.status === 200) {
      const pinned = runtimeFindings.find((f) => f.id === 'runtime:denial-bypass:POST /api/leads/enrich-v2/bulk');
      expect(pinned, 'the engine bulk denial bypass must be recorded in the ratchet').toBeDefined();
    } else {
      expect(engine.status, 'zero-credit /api/leads/enrich-v2/bulk').toBe(402);
    }
  });

  it('(3) runtime: bulk must not overdraw the credit balance', () => {
    const o = observations.overdraft as { balanceAfter: number; status: number };
    expect(o.balanceAfter, 'balance after a 3-lead bulk with 1 credit').toBeGreaterThanOrEqual(0);
  });

  it('(4) every enrich-capable route family is covered by the same budget entry point', () => {
    const coverage: FamilyCoverage = familyCoverage();
    const missing = staticFindings().filter((f) => f.check === 'coverage');
    expect(unknown(missing), 'enrich-capable route families with no budget entry point').toEqual([]);
    // eslint-disable-next-line no-console
    console.log(
      `[billing-invariants] families=${coverage.map((c) => `${c.spends ? 'spends' : 'free'}: ${c.family} [${c.guard.join(' | ') || 'no guard'}]`).join(' ; ')}`,
    );
  });

  it('ratchet: no new findings and no stale entries', () => {
    const findings = [...staticFindings(), ...runtimeFindings];
    const grew = unknown(findings);
    expect(
      grew,
      `KNOWN_VIOLATIONS grew — fix the new violation or record it deliberately:\n${grew
        .map((f) => `  ${f.id} at ${f.where}: ${f.detail}`)
        .join('\n')}\n--- observations ---\n${JSON.stringify(observations, null, 1)}`,
    ).toEqual([]);
    expect(stale(), 'ratchet entries that no longer match a finding').toEqual([]);
  });

  it('summary counts (printed for the report)', () => {
    const debitSites = ledgerWriteSites().filter((s) => s.callee === 'debitEnrichmentCredits');
    const grants = ledgerWriteSites().filter((s) => s.callee === 'grantEnrichmentCredits');
    const refunds = ledgerWriteSites().filter((s) => s.callee === 'refundEnrichmentCredits');
    const coverage = familyCoverage();
    const spendingFamilies = coverage.filter((c) => c.spends).length;
    // eslint-disable-next-line no-console
    console.log(
      `[billing-invariants] spendSites=${debitSites.length + grants.length + refunds.length} ` +
        `debits=${debitSites.length} grants=${grants.length} refunds=${refunds.length} ` +
        `ledgerSqlWrites=${ledgerSqlSites().length} routes=${scanRoutes().length} ` +
        `families=${coverage.length} spendingFamilies=${spendingFamilies} ` +
        `knownViolations=${ratchet.entries.length} currentFindings=${staticFindings().length + runtimeFindings.length} ` +
        `runtimeFindings=${runtimeFindings.length}`,
    );
    expect(scanRoutes().length).toBeGreaterThan(0);
    expect(debitSites.length).toBeGreaterThan(0);
    if (process.env.BILLING_DEBUG) console.log('[billing-invariants] observations=' + JSON.stringify(observations, null, 1));
    expect(FAMILIES.length).toBe(coverage.length);
  });
});