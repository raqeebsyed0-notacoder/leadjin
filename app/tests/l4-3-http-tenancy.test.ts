/**
 * L4.3 — HTTP proofs for the L4.2 ledger over real requests.
 *
 * supertest binds an ephemeral port for the duration of each request; no
 * server is listened on, no provider is called (global fetch is stubbed), and
 * the app runs on a fresh temp SQLite file migrated 0001→0003, reset between
 * tests. One app per file (re-importing server.ts re-applies an Express
 * layer patch and crashes), with full table resets between tests.
 *
 * (a) A request from tenant A writes a ledger row tagged A and a request from
 *     tenant B writes one tagged B — no bleed, including under a parallel
 *     burst.
 * (b) When tenant A's daily cap is exhausted, the next enrichment call is
 *     refused with the product's budget-denial response and writes no row.
 * (c) A request with no resolvable tenant is refused with the service layer's
 *     typed unattributed_call error, never defaulted to a plan.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createIsolatedApp, type IsolatedApp } from './l4-3-harness.js';

let harness: IsolatedApp;

const TEST_PW = 'l43-test-user';

const stubLlm = (content = 'https://linkedin.com/in/alice') => {
  const fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { content } }],
      model: 'gpt-4o-mini',
      usage: { prompt_tokens: 120, completion_tokens: 40 },
    }),
  }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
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
  return { ...user, workspaceId: res.body.workspace.id as number };
}

const enrich = (token: string, leadId: string, name: string, company: string) =>
  request(harness.app)
    .post('/api/leads/enrich-linkedin')
    .set('Authorization', `Bearer ${token}`)
    .send({ lead_id: leadId, name, company });

const rowsFor = (userId: number) =>
  harness.ledgerRows().filter((row) => Number(row.user_id) === userId) as Array<Record<string, unknown>>;

const today = () => new Date().toISOString().slice(0, 10);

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
});

describe('L4.3 (a) tenant attribution over real HTTP', () => {
  it('writes one row tagged A and one tagged B, with no bleed under a parallel burst', async () => {
    stubLlm();
    const a = await seat('a@example.com', 'a-acme');
    const b = await seat('b@example.com', 'b-delta');

    // One request each, before the burst: the baseline no-bleed claim.
    expect((await enrich(a.token, 'lead-a1', 'Alice A', 'Acme')).status).toBe(200);
    expect((await enrich(b.token, 'lead-b1', 'Bob B', 'Delta')).status).toBe(200);

    // Parallel burst: 5 A + 5 B at the same time. ALS must keep each request
    // on its own tenant; a module-level variable would bleed here.
    const burst = await Promise.all(
      Array.from({ length: 5 }, (_, i) => enrich(a.token, `lead-a-burst-${i}`, `Alice A ${i}`, `Acme ${i}`)),
    );
    const burstB = await Promise.all(
      Array.from({ length: 5 }, (_, i) => enrich(b.token, `lead-b-burst-${i}`, `Bob B ${i}`, `Delta ${i}`)),
    );
    for (const res of [...burst, ...burstB]) expect(res.status).toBe(200);

    const rows = harness.ledgerRows();
    expect(rows).toHaveLength(12);

    const aRows = rows.filter((row) => Number(row.user_id) === a.id);
    const bRows = rows.filter((row) => Number(row.user_id) === b.id);
    expect(aRows).toHaveLength(6);
    expect(bRows).toHaveLength(6);

    // Every row is tagged with its own caller's tenant, and no row carries the
    // other tenant or a null tenant.
    for (const row of aRows) expect(String(row.tenant_id)).toBe(String(a.workspaceId));
    for (const row of bRows) expect(String(row.tenant_id)).toBe(String(b.workspaceId));
    expect(rows.some((row) => row.tenant_id === null)).toBe(false);
    expect(rows.some((row) => Number(row.user_id) === a.id && String(row.tenant_id) === String(b.workspaceId))).toBe(false);
    expect(rows.some((row) => Number(row.user_id) === b.id && String(row.tenant_id) === String(a.workspaceId))).toBe(false);

    // All rows are recorded, not failed/reserved.
    expect(rows.every((row) => row.status === 'recorded')).toBe(true);
  });
});

describe('L4.3 (b) budget exhaustion over real HTTP', () => {
  it('refuses the next enrichment call with the budget-denial response and writes no row', async () => {
    stubLlm();
    const a = await seat('a@example.com', 'a-acme');
    harness.setUserPlan(a.id, 'pro');
    harness.setPlanCap('pro', 100_000_000, 250_000_000);

    // First call: admitted, settles exactly one row.
    const first = await enrich(a.token, 'lead-a1', 'Alice A', 'Acme');
    expect(first.status).toBe(200);
    expect(first.body.linkedin).toBe('https://linkedin.com/in/alice');
    expect(rowsFor(a.id)).toHaveLength(1);

    // Read the reservation the first call made: that is the estimate the next
    // call will reserve. Set the daily cap to exactly that estimate so the
    // second call must be refused while the first stays admitted.
    const reservation = harness.db
      .prepare('SELECT estimate_micro_usd FROM usage_reservations WHERE user_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(a.id) as { estimate_micro_usd: number };
    expect(reservation.estimate_micro_usd).toBeGreaterThan(0);
    harness.setPlanCap('pro', reservation.estimate_micro_usd, 250_000_000);

    const daily = harness.usageBudget(a.id, 'daily', today());
    expect(daily).toBeDefined();
    const spentBefore = daily!.spent_micro_usd;
    expect(spentBefore).toBeGreaterThan(0);

    // Second call: same tenant, same shape, cap exhausted.
    const second = await enrich(a.token, 'lead-a2', 'Alice A2', 'Acme2');
    expect(second.status).toBe(402);
    expect(second.body.code).toBe('budget_exceeded');
    expect(second.body.error).toContain('budget_exceeded');

    // No row for the denied call, and the budget was not partially charged.
    expect(rowsFor(a.id)).toHaveLength(1);
    const after = harness.usageBudget(a.id, 'daily', today());
    expect(after!.spent_micro_usd).toBe(spentBefore);
    expect(after!.reserved_micro_usd).toBe(0);
  });
});

describe('L4.3 (c) no resolvable tenant over real HTTP', () => {
  it('refuses with the typed unattributed_call error and never defaults to a plan', async () => {
    stubLlm();
    // Authenticated, but no client_workspaces row: the tenant is unresolvable.
    const d = await register('d@example.com');

    const res = await enrich(d.token, 'lead-d1', 'Dana D', 'Delta');

    expect(res.status).toBe(402);
    expect(res.body.code).toBe('unattributed_call');
    expect(res.body.error).toContain('unattributed_call');

    // No row was written, and no row was attributed to a default plan/user.
    expect(rowsFor(d.id)).toHaveLength(0);
    expect(harness.ledgerRows()).toHaveLength(0);
  });
});