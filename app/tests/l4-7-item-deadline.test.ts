/**
 * L4.7 — one per-item deadline for the enrichment waterfall.
 *
 * Hermetic: a local server accepts TCP and never answers (the blackhole), and
 * global fetch is stubbed so no external host is ever contacted. Nothing binds
 * port 3001, no real DNS/SMTP/MX lookup happens, and the app runs on a fresh
 * temp SQLite file.
 *
 * (a) red-before is the same file run against base transform/L4.4 (1d9fd31):
 *     the slow item does not return within the test's 30 s budget.
 * (b) green: the slow item returns timed_out inside LEADJIN_ITEM_DEADLINE_MS,
 *     naming the step that stalled.
 * (c) a 3-item batch with one blackholed item completes inside
 *     (per-item budget × items); the two healthy items deliver; reserved === 0.
 * (d) the timed-out item has no email, is never recorded as verified, and is
 *     never charged (no ledger row for its company).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import net, { type AddressInfo } from 'node:net';
import { createIsolatedApp, type IsolatedApp } from './l4-3-harness.js';
import { DeadlineExceeded, runWithItemDeadline, withStep } from '../src/services/itemDeadline.js';
import { smtpSession } from '../src/services/emailVerifier.js';

const TEST_PW = 'l47-test-user';
const ITEM_BUDGET_MS = 1500;
const BOUND_MS = ITEM_BUDGET_MS * 3; // per-item budget × items, the gate's bound

let harness: IsolatedApp;
let slowCompany: string;

const HEALTHY_CONTENT = [
  'SUMMARY',
  'PERSONAL_EMAIL: alice@example.com',
  'BEST_PHONE: +966500000001',
  'LINKEDIN: https://linkedin.com/in/alice',
].join('\n');

/**
 * Stub the only network the enrichment uses. A request whose body names the
 * slow lead never resolves: that is the blackholed upstream call, and the item
 * deadline must abort it. Every other request gets a normal answer with an
 * email and a phone so the healthy items really deliver.
 */
const stubFetch = () => {
  const fetchMock = vi.fn(async (input: any, init?: any) => {
    const body = typeof init?.body === 'string' ? init.body : '';
    if (body.includes('ZZSlow')) {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new Error('aborted by item deadline')),
        );
      });
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: HEALTHY_CONTENT } }],
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 20, completion_tokens: 10 },
      }),
    } as any;
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

async function register(email: string): Promise<{ token: string; id: number }> {
  const res = await request(harness.app).post('/api/auth/register').send({ email, password: TEST_PW });
  expect(res.status).toBe(200);
  expect(res.body.token).toBeTruthy();
  const user = harness.db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number };
  return { token: res.body.token, id: user.id };
}

async function seat(email: string, slug: string): Promise<{ token: string; id: number }> {
  const user = await register(email);
  const res = await request(harness.app)
    .post('/api/workspaces')
    .set('Authorization', `Bearer ${user.token}`)
    .send({ slug, name: slug });
  expect(res.status).toBe(200);
  harness.db
    .prepare('UPDATE users SET enrichment_credits = 100000, enrichment_credits_used = 0 WHERE id = ?')
    .run(user.id);
  return user;
}

const leads = () => [
  { lead_id: 'l47-healthy-1', name: 'Alice Healthy', company: 'Alpha Healthy', domain: 'alpha.invalid' },
  { lead_id: 'l47-slow', name: 'ZZSlow Blackhole', company: slowCompany, domain: 'blackhole.invalid' },
  { lead_id: 'l47-healthy-2', name: 'Cara Healthy', company: 'Gamma Healthy', domain: 'gamma.invalid' },
];

const postBulk = (token: string, items: unknown[], key: string) =>
  request(harness.app)
    .post('/api/leads/enrich-v2/bulk')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', key)
    .send({ leads: items });

beforeAll(async () => {
  // The knob: one shared budget per item, overridable by env.
  process.env.LEADJIN_ITEM_DEADLINE_MS = String(ITEM_BUDGET_MS);
  harness = await createIsolatedApp();
  slowCompany = 'Slow Blackhole Co';
});

afterAll(async () => {
  harness?.close();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  harness.reset();
  stubFetch();
});

describe('L4.7 per-item deadline', () => {
  it('aborts a hanging step inside the budget and names the step', async () => {
    const started = Date.now();
    const err = await runWithItemDeadline(
      'item',
      () => withStep('smtp_connect', () => new Promise<string>(() => {})),
      ITEM_BUDGET_MS,
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(DeadlineExceeded);
    expect((err as DeadlineExceeded).step).toBe('smtp_connect');
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(ITEM_BUDGET_MS - 100);
    expect(elapsed).toBeLessThan(ITEM_BUDGET_MS * 3);
  });

  it('a blackholed SMTP server yields smtp_connect inside the budget (not a 10 s socket timeout)', async () => {
    // Server: accept the TCP connection, never answer — the blackhole fixture.
    const blackhole = net.createServer((socket) => {
      socket.on('error', () => {});
    });
    await new Promise<void>((resolve) => blackhole.listen(0, '127.0.0.1', resolve));
    const port = (blackhole.address() as AddressInfo).port;

    try {
      const started = Date.now();
      const err = await runWithItemDeadline(
        'item',
        () => withStep('smtp_connect', (ctx) => smtpSession('127.0.0.1', 'probe@example.com', ctx, port)),
        ITEM_BUDGET_MS,
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(DeadlineExceeded);
      expect((err as DeadlineExceeded).step).toBe('smtp_connect');
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(ITEM_BUDGET_MS * 2);
      expect(elapsed).toBeGreaterThanOrEqual(ITEM_BUDGET_MS - 200);
    } finally {
      await new Promise<void>((resolve) => blackhole.close(() => resolve()));
    }
  });

  it('a speaking SMTP server still completes through the same step', async () => {
    const lines: string[] = [];
    const speak = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.write('220 blackhole.test ESMTP\r\n');
      socket.on('data', (data) => {
        const line = data.toString();
        lines.push(line);
        if (/^EHLO/i.test(line)) socket.write('250-local\r\n250 OK\r\n');
        else if (/^MAIL FROM/i.test(line)) socket.write('250 OK\r\n');
        else if (/^RCPT TO/i.test(line)) socket.write('250 OK\r\n');
        else if (/^QUIT/i.test(line)) socket.write('221 Bye\r\n');
      });
    });
    await new Promise<void>((resolve) => speak.listen(0, '127.0.0.1', resolve));
    const port = (speak.address() as AddressInfo).port;

    try {
      const response = await runWithItemDeadline(
        'item',
        () => withStep('smtp_connect', (ctx) => smtpSession('127.0.0.1', 'ok@example.com', ctx, port)),
        ITEM_BUDGET_MS,
      );
      expect(response).toContain('250');
      expect(lines.some((l) => l.startsWith('RCPT TO:<ok@example.com>'))).toBe(true);
    } finally {
      await new Promise<void>((resolve) => speak.close(() => resolve()));
    }
  });

  it('bulk: one blackholed item aborts inside budget while the others deliver, and no reservation stays open', async () => {
    const seat0 = await seat('l47-batch@example.com', 'l47-batch');
    const started = Date.now();
    const res = await postBulk(seat0.token, leads(), 'l47-batch-deadline-1');
    const elapsed = Date.now() - started;

    expect(res.status).toBe(200);
    const body = res.body as any;

    // (b) the slow item returned timed_out with its step, inside the knob.
    // Evidence line for the report (also asserts the bound above).
    require('node:fs').writeFileSync(
      '/tmp/l47-green.json',
      JSON.stringify(
        {
          elapsedMs: elapsed,
          boundMs: BOUND_MS,
          itemBudgetMs: ITEM_BUDGET_MS,
          slow: {
            status: body.outcomes[1].status,
            timedOutStep: body.outcomes[1].timedOut?.step,
            resultStatus: body.results[1].status,
            resultEmail: body.results[1].email,
          },
          healthyDelivered: [body.results[0].email, body.results[2].email],
          summary: body.summary,
          openReservations: (
            harness.db
              .prepare(
                'SELECT COUNT(*) AS c FROM usage_reservations WHERE user_id = ? AND settled_at IS NULL AND released_at IS NULL',
              )
              .get(seat0.id) as { c: number }
          ).c,
          chargedSlowCompany: harness.ledgerRows().some((row) =>
            String(row.description ?? '').includes(slowCompany),
          ),
        },
        null,
        2,
      ),
    );
    expect(elapsed).toBeLessThan(BOUND_MS);
    expect(body.outcomes[1].status).toBe('allowed');
    expect(body.outcomes[1].timedOut).toBeDefined();
    expect(body.outcomes[1].timedOut.step).toBe('social_profiles');
    expect(body.results[1].status).toBe('timed_out');
    expect(body.results[1].email).toBeNull();
    expect(body.results[1].phone).toBeNull();

    // (c) the two healthy items delivered, inside the bound.
    expect(body.results[0].email).toBe('alice@example.com');
    expect(body.results[2].email).toBe('alice@example.com');
    expect(body.outcomes.filter((o: any) => o.timedOut).length).toBe(1);
    expect(body.summary.allowed).toBe(3);

    // (c)/(d) nothing is left reserved: the gate closed on every path.
    // settled (not deleted) is fine: what matters is no reservation is open.
    const openReservations = harness.db
      .prepare('SELECT COUNT(*) AS c FROM usage_reservations WHERE user_id = ? AND settled_at IS NULL AND released_at IS NULL')
      .get(seat0.id) as { c: number };
    expect(openReservations.c).toBe(0);
    const daily = harness.usageBudget(seat0.id, 'daily', new Date().toISOString().slice(0, 10));
    expect(daily?.reserved_micro_usd ?? 0).toBe(0);

    // (d) the timed-out item was never charged: no ledger row for its company.
    const chargedSlow = harness.ledgerRows().some((row) =>
      String(row.description ?? '').includes(slowCompany),
    );
    expect(chargedSlow).toBe(false);

    // (d) the slow item is not recorded as verified: it has no email at all.
    expect(body.results[1].emailConfidence).toBe(0);
  });
});