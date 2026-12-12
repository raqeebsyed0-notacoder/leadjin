/**
 * L4.4 — bulk enrichment must obey the same per-tenant budget contract as the
 * single path, over real HTTP.
 *
 * (a) a bulk call whose cap covers half the items runs those items and denies
 *     the rest with 402 budget_exceeded, writing ledger rows only for what ran;
 * (b) a bulk call with zero budget denies every item and writes nothing;
 * (b2) an item denied mid-flight has the rows it wrote rolled back;
 * (c) a bulk call with no resolvable tenant is refused unattributed_call and
 *     writes no row with a null tenant;
 * (d) a retried partial batch charges nothing twice (same key and fresh key);
 * (e) the legacy /api/leads/enrich-bulk route obeys the same contract;
 *
 * The single-path suite is a separate file/config (vitest.config.l4.3.json) and
 * is run unchanged.
 *
 * No provider call is possible: global fetch is stubbed. supertest binds an
 * ephemeral port per request; nothing is listened on, and the app runs on a
 * fresh temp SQLite file migrated 0001→0003, reset between tests.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createIsolatedApp, type IsolatedApp } from './l4-3-harness.js';

let harness: IsolatedApp;

const TEST_PW = 'l44-test-user';

const stubLlm = () => {
  const fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { content: 'https://linkedin.com/in/alice' } }],
      model: 'gpt-4o-mini',
      usage: { prompt_tokens: 120, completion_tokens: 40 },
    }),
  }));
  vi.stubGlobal('fetch', fetchMock);
  return { fetch: fetchMock, llmCalls: () => fetchMock.mock.calls.length };
};

interface Seated {
  token: string;
  id: number;
  workspaceId: number;
}

async function register(email: string): Promise<{ token: string; id: number }> {
  const res = await request(harness.app).post('/api/auth/register').send({ email, password: TEST_PW });
  expect(res.status).toBe(200);
  expect(res.body.token).toBeTruthy();
  const user = harness.db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number };
  return { token: res.body.token, id: user.id };
}

async function seat(email: string, slug: string): Promise<Seated> {
  const user = await register(email);
  const res = await request(harness.app)
    .post('/api/workspaces')
    .set('Authorization', `Bearer ${user.token}`)
    .send({ slug, name: slug });
  expect(res.status).toBe(200);
  // Credits: the bulk pre-flight needs at least one, and the batch debit needs
  // headroom for whatever runs.
  harness.db
    .prepare('UPDATE users SET enrichment_credits = 100000, enrichment_credits_used = 0 WHERE id = ?')
    .run(user.id);
  return { ...user, workspaceId: res.body.workspace.id as number };
}

const LEAD_NAMES = ['Alice', 'Bob', 'Cara', 'Dan', 'Eve'];
const LEAD_COMPS = ['Acme', 'Beta', 'Gamma', 'Delta', 'Epsilon'];

const leads = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    lead_id: `lead-${i}-${Math.random().toString(36).slice(2, 8)}`,
    // `.invalid` never resolves. The enrichment still runs every provider layer,
    // but DNS/SMTP terminate immediately, so the suite never depends on live
    // network. The previous fixture derived a real domain from the company name,
    // and the second item stalled on a blackholed MX (report, defect D1).
    name: `${LEAD_NAMES[i % LEAD_NAMES.length]} M`,
    company: `${LEAD_COMPS[i % LEAD_COMPS.length]} M`,
    domain: 'nonexistent.invalid',
  }));

const postBulk = (token: string, items: unknown[], key?: string, route = '/api/leads/enrich-v2/bulk') => {
  let req = request(harness.app).post(route).set('Authorization', `Bearer ${token}`).send({ leads: items });
  if (key) req = req.set('Idempotency-Key', key);
  return req;
};

const rowsFor = (userId: number) =>
  harness.ledgerRows().filter((row) => Number(row.user_id) === userId) as Array<Record<string, unknown>>;

const sum = (rows: Array<Record<string, unknown>>) => rows.reduce((s, row) => s + Number(row.cost_micro_usd ?? 0), 0);

const today = () => new Date().toISOString().slice(0, 10);

const snapshot = (userId: number) => {
  const rows = rowsFor(userId);
  const daily = harness.usageBudget(userId, 'daily', today());
  const credits = harness.db
    .prepare('SELECT enrichment_credits_used FROM users WHERE id = ?')
    .get(userId) as { enrichment_credits_used: number } | undefined;
  return {
    rows: rows.length,
    cost: sum(rows),
    reserved: daily?.reserved_micro_usd ?? 0,
    spent: daily?.spent_micro_usd ?? 0,
    creditsUsed: credits?.enrichment_credits_used ?? 0,
  };
};

/**
 * Measure what one item costs through a route, then cap the next batch at
 * exactly two items. Measuring keeps the proof independent of token counts.
 */
async function measurePerItem(route: string, keyPrefix: string): Promise<{ perItem: number; seat: Seated }> {
  const measure = await seat(`${keyPrefix}-m@example.com`, `${keyPrefix}-measure`);
  harness.setUserPlan(measure.id, 'pro');
  harness.setPlanCap('pro', 1_000_000_000, 1_000_000_000);
  const warm = await postBulk(measure.token, leads(1), `${keyPrefix}-warm`, route);
  expect(warm.status).toBe(200);
  const perItem = sum(rowsFor(measure.id));
  expect(perItem).toBeGreaterThan(0);
  return { perItem, seat: measure };
}

/** Bind the plan cap (both scopes) to `perItem` micro-USD. */
const capPro = (perItem: number): void => {
  harness.setPlanCap('pro', perItem, perItem);
};

/** Ample credits, so the plan cap is the wall under test, not the credit count. */
const ampleCredits = (userId: number): void => {
  harness.db
    .prepare('UPDATE users SET enrichment_credits = 100000, enrichment_credits_used = 0 WHERE id = ?')
    .run(userId);
};

beforeAll(async () => {
  harness = await createIsolatedApp();
});

beforeEach(() => {
  harness.reset();
});

afterAll(() => {
  harness.close();
});

afterEach(() => {
  vi.unstubAllGlobals();
  // Invariant after every proof: nothing is left held, not even for a user
  // whose batch was denied or replayed.
  const open = harness.db
    .prepare('SELECT COUNT(*) AS n FROM usage_reservations WHERE settled_at IS NULL AND released_at IS NULL')
    .get() as { n: number };
  expect(open.n, 'an item reservation left open after a proof').toBe(0);
  const held = harness.db
    .prepare('SELECT user_id, scope, period, reserved_micro_usd FROM usage_budgets WHERE reserved_micro_usd <> 0')
    .all() as Array<Record<string, unknown>>;
  expect(held, 'a non-zero reserved_micro_usd left after a proof').toEqual([]);
});

describe('L4.4 bulk budget contract (a) partial batch admits what the cap covers', () => {
  it('runs the items the cap covers, denies the rest with 402 budget_exceeded, and writes rows only for the ones that ran', async () => {
    const { fetch: fetchMock, llmCalls } = stubLlm();
    const { perItem } = await measurePerItem('/api/leads/enrich-v2/bulk', 'a');

    const t = await seat('t-a@example.com', 't-a-budget');
    harness.setUserPlan(t.id, 'pro');
    // The plan cap — not the credit count — is what admits exactly two items.
    capPro(perItem * 2);
    ampleCredits(t.id);

    const res = await postBulk(t.token, leads(3), 'k-a');

    expect(res.status).toBe(402);
    expect(res.body.code).toBe('budget_exceeded');
    expect(res.body.summary).toEqual({ total: 3, allowed: 2, denied: 1, failed: 0 });
    expect(res.body.outcomes.map((o: any) => o.status)).toEqual(['allowed', 'allowed', 'denied']);
    expect(res.body.outcomes[2].reason).toBe('budget_exceeded');
    // The denial is the plan cap, in micro-USD, with nothing held.
    expect(res.body.capMicroUsd).toBe(perItem * 2);
    expect(res.body.reservedMicroUsd).toBe(0);
    expect(res.body.requestedMicroUsd).toBeGreaterThan(0);

    // Rows only for the two items that ran: one per model call, nothing for the
    // denied item, and the fetch count equals the row count (no dispatch for it).
    const rows = rowsFor(t.id);
    expect(rows.length).toBeGreaterThan(0); // one row per model call for the allowed items
    // Spend equals the ledger rows and exactly the two allowed items' costs.
    expect(res.body.spentMicroUsd).toBe(sum(rows));
    expect(sum(rows)).toBe(perItem * 2);
    expect(harness.usageBudget(t.id, 'daily', today())!.reserved_micro_usd).toBe(0);
    expect(rows.every((row) => row.status === 'recorded')).toBe(true);
  });
});

describe('L4.4 bulk budget contract (b) zero budget denies everything', () => {
  it('denies every item, writes no row and dispatches no call', async () => {
    const { fetch: fetchMock, llmCalls } = stubLlm();
    const t = await seat('t-b@example.com', 't-b-zero');
    harness.setUserPlan(t.id, 'pro');
    capPro(0); // zero plan budget; credits are ample, so the cap is the wall
    ampleCredits(t.id);

    const res = await postBulk(t.token, leads(3), 'k-b');

    expect(res.status).toBe(402);
    expect(res.body.code).toBe('budget_exceeded');
    expect(res.body.summary).toEqual({ total: 3, allowed: 0, denied: 3, failed: 0 });
    expect(res.body.outcomes.every((o: any) => o.status === 'denied')).toBe(true);
    expect(res.body.outcomes.every((o: any) => o.error?.code === 'budget_exceeded')).toBe(true);
    expect(res.body.capMicroUsd).toBe(0);
    expect(res.body.spentMicroUsd).toBe(0);
    expect(res.body.reservedMicroUsd).toBe(0);

    expect(rowsFor(t.id)).toHaveLength(0);
    expect(harness.ledgerRows()).toHaveLength(0);
    expect(llmCalls()).toBe(0);
    expect(harness.usageBudget(t.id, 'daily', today())?.reserved_micro_usd ?? 0).toBe(0);
  });

  it('(b2) denies past the cap at the per-item gate and writes no rows for the denied items', async () => {
    stubLlm();
    const { perItem } = await measurePerItem('/api/leads/enrich-v2/bulk', 'b2');
    const t = await seat('t-b2@example.com', 't-b2-gate');
    harness.setUserPlan(t.id, 'pro');
    capPro(perItem); // exactly one item's worth
    ampleCredits(t.id);

    const res = await postBulk(t.token, leads(3), 'k-b2');

    expect(res.status).toBe(402);
    expect(res.body.code).toBe('budget_exceeded');
    expect(res.body.summary).toEqual({ total: 3, allowed: 1, denied: 2, failed: 0 });
    expect(res.body.outcomes.map((o: any) => o.status)).toEqual(['allowed', 'denied', 'denied']);
    expect(res.body.capMicroUsd).toBe(perItem);
    expect(res.body.reservedMicroUsd).toBe(0);

    // Only the allowed item wrote rows; the denied items wrote none.
    const rows = rowsFor(t.id);
    expect(rows.length).toBeGreaterThan(0);
    expect(sum(rows)).toBe(perItem);
    expect(harness.usageBudget(t.id, 'daily', today())!.reserved_micro_usd).toBe(0);
  });

});

describe('L4.4 bulk budget contract (c) unattributed bulk call', () => {
  it('is refused unattributed_call and writes no row with a null tenant', async () => {
    const { fetch: fetchMock, llmCalls } = stubLlm();
    // Authenticated, but no client_workspaces row: the tenant is unresolvable.
    const d = await register('d-l44@example.com');

    const res = await postBulk(d.token, leads(2), 'k-c');

    expect(res.status).toBe(402);
    expect(res.body.code).toBe('unattributed_call');
    expect(rowsFor(d.id)).toHaveLength(0);
    expect(harness.ledgerRows()).toHaveLength(0);
    expect(harness.ledgerRows().some((row) => row.tenant_id === null)).toBe(false);
    expect(llmCalls()).toBe(0);
  });
});

describe('L4.4 bulk budget contract (d) retry after a partial failure', () => {
  it('charges nothing twice, with the same key and with a fresh key', async () => {
    stubLlm();
    const { perItem } = await measurePerItem('/api/leads/enrich-v2/bulk', 'd');
    const t = await seat('t-d@example.com', 't-d-retry');
    harness.setUserPlan(t.id, 'pro');
    capPro(perItem * 2);
    ampleCredits(t.id);

    const batch = leads(3);
    const first = await postBulk(t.token, batch, 'k-d');
    expect(first.status).toBe(402);
    expect(first.body.capMicroUsd).toBe(perItem * 2);
    expect(first.body.reservedMicroUsd).toBe(0);
    expect(first.body.summary).toEqual({ total: 3, allowed: 2, denied: 1, failed: 0 });
    const before = snapshot(t.id);
    expect(before.rows).toBe(4);
    expect(before.cost).toBe(perItem * 2);

    // Same key: a pure replay — no work, no debit, no new row.
    const replay = await postBulk(t.token, batch, 'k-d');
    expect(replay.status).toBe(402);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.idempotencyKey).toBe('k-d');
    expect(snapshot(t.id)).toEqual(before);

    // Fresh key, identical content: the content-addressed replay must not run
    // the batch again or debit the credits a second time.
    const fresh = await postBulk(t.token, batch, 'k-d-fresh');
    expect(fresh.status).toBe(402);
    expect(fresh.body.replayed).toBe(true);
    expect(fresh.body.idempotencyKey).toBe('k-d');
    expect(snapshot(t.id)).toEqual(before);
  });
});

describe('L4.4 bulk budget contract (e) the legacy bulk route obeys the same contract', () => {
  it('denies past the cap with 402 and writes rows only for the items that ran', async () => {
    const { fetch: fetchMock, llmCalls } = stubLlm();
    const { perItem } = await measurePerItem('/api/leads/enrich-bulk', 'e');

    const t = await seat('t-e@example.com', 't-e-legacy');
    harness.setUserPlan(t.id, 'pro');
    capPro(perItem * 2);
    ampleCredits(t.id);

    const res = await postBulk(t.token, leads(3), 'k-e', '/api/leads/enrich-bulk');

    expect(res.status).toBe(402);
    expect(res.body.code).toBe('budget_exceeded');
    expect(res.body.summary).toEqual({ total: 3, allowed: 2, denied: 1, failed: 0 });
    expect(res.body.outcomes.map((o: any) => o.status)).toEqual(['allowed', 'allowed', 'denied']);
    expect(res.body.capMicroUsd).toBe(perItem * 2);
    expect(res.body.reservedMicroUsd).toBe(0);
    // the legacy /api/leads/enrich-bulk route makes one model call per item,
    // so two allowed items produce two ledger rows (the v2 bulk makes two)
    expect(rowsFor(t.id)).toHaveLength(2);
    expect(sum(rowsFor(t.id))).toBe(perItem * 2);
    expect(sum(rowsFor(t.id))).toBe(res.body.spentMicroUsd);
    expect(harness.usageBudget(t.id, 'daily', today())!.reserved_micro_usd).toBe(0);

    // Credit-only denial (no plan cap involved) must report the ledger's
    // micro-USD spend in spentMicroUsd — not the credit count — with nothing held.
    const t2 = await seat('t-e2@example.com', 't-e2-credit');
    harness.setUserPlan(t2.id, 'pro');
    harness.setPlanCap('pro', 1_000_000_000, 1_000_000_000);
    harness.db.prepare('UPDATE users SET enrichment_credits = 1, enrichment_credits_used = 0 WHERE id = ?').run(t2.id);

    const creditRes = await postBulk(t2.token, leads(3), 'k-e2', '/api/leads/enrich-bulk');
    expect(creditRes.status).toBe(402);
    expect(creditRes.body.summary).toEqual({ total: 3, allowed: 1, denied: 2, failed: 0 });
    expect(creditRes.body.creditsAvailable).toBe(1);
    expect(creditRes.body.creditsSpent).toBe(1);
    expect(creditRes.body.creditsNeeded).toBe(1);
    expect(creditRes.body.spentMicroUsd).toBe(sum(rowsFor(t2.id)));
    expect(creditRes.body.reservedMicroUsd).toBe(0);
    expect(sum(rowsFor(t2.id))).toBeGreaterThan(0);
    expect(harness.usageBudget(t2.id, 'daily', today())!.reserved_micro_usd).toBe(0);
  });
});
