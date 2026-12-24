/**
 * L4.2 — usage ledger proofs.
 *
 * Offline by construction: no server is started and no provider is called.
 * The model client is stubbed at the HTTP boundary (global fetch) so a
 * mis-ordered test that did dispatch would still never reach a provider.
 *
 * (a)  50 parallel usage records → token sum exactly equal to the sum of the
 *      per-call values, no lost updates (rows, budget counters, reservations).
 * (a2) 50 concurrent reservations against a cap that admits 10 admit exactly
 *      10 and never overspend (the conditional UPDATE is race-safe).
 * (b)  Over-budget call → BudgetExceededError (typed), nothing dispatched, no
 *      usage row written (tracker level and userBrainClient level).
 * (c)  Call with no caller context → UnattributedCallError, never attributed to
 *      a default user (outside a request context and in the anonymous context
 *      server.ts publishes); a real call is attributed to the calling user.
 * (d)  Migration up/down/up → clean, zero pending on re-run (in
 *      src/db/migrations.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  installModelUsage,
  configureModelUsage,
  costMicroUsd,
  BudgetExceededError,
  UnattributedCallError,
  dayKey,
  monthKey,
} from '../src/services/modelUsage.js';
import { getJinModel, runWithCallerContext, requireCallerIdentity } from '../src/services/userBrainClient.js';

const TRACKER_DB = join(__dirname, '..', '.leadjin');

type Tracker = ReturnType<typeof installModelUsage>;

type Harness = {
  db: Database.Database;
  tracker: Tracker;
};

function makeHarness(opts: { dailyCapMicroUsd?: number } = {}): Harness {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, plan TEXT)');
  db.prepare('INSERT INTO users (id, plan) VALUES (1, ?)').run('pro');
  db.prepare('INSERT INTO users (id, plan) VALUES (7, ?)').run('pro');
  const tracker = installModelUsage(db, {
    resolvePlan: (userId) => {
      const row = db.prepare('SELECT plan FROM users WHERE id = ?').get(userId) as { plan?: string } | undefined;
      return row?.plan;
    },
  });
  if (opts.dailyCapMicroUsd !== undefined) {
    db.prepare("UPDATE plan_budgets SET daily_cap_micro_usd = ? WHERE plan = 'pro'").run(opts.dailyCapMicroUsd);
  }
  return { db, tracker };
}

function usageRows(db: Database.Database): Array<{
  id: number;
  user_id: number;
  tenant_id: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost_micro_usd: number;
  status: string;
  provider: string;
  plan: string;
  reservation_id: string | null;
}> {
  return db.prepare('SELECT * FROM model_usage ORDER BY id').all() as any;
}

function budgetRow(db: Database.Database, scope: 'daily' | 'monthly', period: string) {
  return db
    .prepare('SELECT cap_micro_usd, spent_micro_usd, reserved_micro_usd FROM usage_budgets WHERE user_id = 1 AND scope = ? AND period = ?')
    .get(scope, period) as { cap_micro_usd: number; spent_micro_usd: number; reserved_micro_usd: number };
}

const IDENTITY = { userId: 1, tenantId: 'ws-1' };

const stubProviderResponse = (promptTokens: number, completionTokens: number) =>
  new Response(
    JSON.stringify({
      id: 'chatcmpl-lane-l42',
      object: 'chat.completion',
      created: 0,
      model: 'stub:free',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );

describe('L4.2 usage ledger — offline proofs', () => {
  let harness: Harness | null = null;
  let fetchSpy: ReturnType<typeof vi.spyOn> | null = null;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchSpy?.mockReset();
    fetchSpy = null;
    configureModelUsage(undefined);
    harness?.db.close();
    harness = null;
    // The client's provider ledger is gitignored; keep the tree clean.
    rmSync(join(TRACKER_DB, 'provider-ledger.json'), { force: true });
  });

  it('(a) 50 parallel usage records produce a token sum exactly equal to the sum of the per-call values, no lost updates', async () => {
    harness = makeHarness();
    const { db } = harness;

    const perCall = Array.from({ length: 50 }, (_, i) => ({ prompt: 1000 + i, completion: 50 }));
    const reservations = perCall.map((tokens) => harness!.tracker.reserve(IDENTITY, costMicroUsd(tokens.prompt, tokens.completion)));

    // Every reservation is live before any settlement runs (interleaved), which
    // is the shape the conditional UPDATE has to survive: no lost increments.
    await Promise.all(reservations.map(() => new Promise((resolve) => setTimeout(resolve, 0))));

    await Promise.all(
      perCall.map((tokens, index) =>
        harness!.tracker.settle(reservations[index], {
          provider: 'openrouter',
          model: 'stub:free',
          promptTokens: tokens.prompt,
          completionTokens: tokens.completion,
          latencyMs: 1,
          status: 'recorded',
        }),
      ),
    );

    const rows = usageRows(db);
    expect(rows).toHaveLength(50);
    expect(rows.every((row) => row.status === 'recorded')).toBe(true);
    expect(rows.every((row) => row.reservation_id !== null)).toBe(true);

    const summed = rows.reduce(
      (acc, row) => ({
        prompt: acc.prompt + row.prompt_tokens,
        completion: acc.completion + row.completion_tokens,
        total: acc.total + row.total_tokens,
        cost: acc.cost + row.cost_micro_usd,
      }),
      { prompt: 0, completion: 0, total: 0, cost: 0 },
    );
    expect(summed.prompt).toBe(perCall.reduce((sum, t) => sum + t.prompt, 0));
    expect(summed.completion).toBe(perCall.reduce((sum, t) => sum + t.completion, 0));
    expect(summed.total).toBe(summed.prompt + summed.completion);
    expect(summed.total).toBe(perCall.reduce((sum, t) => sum + t.prompt + t.completion, 0));
    expect(summed.cost).toBe(perCall.reduce((sum, t) => sum + costMicroUsd(t.prompt, t.completion), 0));

    // The budget counters must show the same total, with every reservation
    // converted to spend (reserved back to 0) — the proof that nothing was lost.
    const now = new Date();
    const daily = budgetRow(db, 'daily', dayKey(now));
    const monthly = budgetRow(db, 'monthly', monthKey(now));
    expect(daily.reserved_micro_usd).toBe(0);
    expect(daily.spent_micro_usd).toBe(summed.cost);
    expect(monthly.reserved_micro_usd).toBe(0);
    expect(monthly.spent_micro_usd).toBe(summed.cost);
  });

  it('(a2) 50 concurrent reservations against a cap that admits 10 admit exactly 10 and never overspend', async () => {
    harness = makeHarness({ dailyCapMicroUsd: 100_000 });
    const { db } = harness;

    // Each call reserves 10_000 µUSD; the cap allows exactly 10.
    const estimate = 10_000;
    const results = await Promise.allSettled(
      Array.from({ length: 50 }, async () => {
        const reservation = harness!.tracker.reserve(IDENTITY, estimate);
        await new Promise((resolve) => setTimeout(resolve, 0));
        harness!.tracker.settle(reservation, {
          provider: 'openrouter',
          model: 'stub:free',
          promptTokens: 1000,
          completionTokens: 100,
          latencyMs: 1,
          status: 'recorded',
        });
        return reservation.id;
      }),
    );

    const admitted = results.filter((result) => result.status === 'fulfilled');
    const denied = results.filter((result) => result.status === 'rejected');
    expect(admitted).toHaveLength(10);
    expect(denied).toHaveLength(40);
    for (const result of denied) {
      expect(result.status === 'rejected' && (result as PromiseRejectedResult).reason).toBeInstanceOf(BudgetExceededError);
    }

    const daily = budgetRow(db, 'daily', dayKey(new Date()));
    expect(daily.spent_micro_usd).toBe(10 * costMicroUsd(1000, 100));
    expect(daily.spent_micro_usd + daily.reserved_micro_usd).toBeLessThanOrEqual(daily.cap_micro_usd);
  });

  it('(b) an over-budget call is denied with a typed error and writes no usage row (tracker level)', () => {
    harness = makeHarness({ dailyCapMicroUsd: 1000 });
    const { db } = harness;

    const before = usageRows(db).length;
    let thrown: unknown;
    try {
      harness!.tracker.reserve(IDENTITY, 5000);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(BudgetExceededError);
    expect((thrown as BudgetExceededError).code).toBe('budget_exceeded');
    expect((thrown as BudgetExceededError).scope).toBe('daily');
    expect(usageRows(db).length).toBe(before);
    expect(usageRows(db).filter((row) => row.status === 'failed')).toHaveLength(0);
    // The reservation transaction rolls back entirely: no budget row exists
    // (so nothing was reserved or spent) and no usage row was written.
    expect(budgetRow(db, 'daily', dayKey(new Date()))).toBeUndefined();
  });

  it('(b2) an over-budget model call is denied before dispatch and writes no usage row (userBrainClient level)', async () => {
    harness = makeHarness({ dailyCapMicroUsd: 1000 });
    const { db } = harness;

    // If the client dispatched before the budget check, fetch would be called.
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('fetch must not be called when the plan cap is exceeded');
    });

    const client = getJinModel();
    await expect(
      runWithCallerContext(IDENTITY, () =>
        client.models.generateContent({ model: 'stub:free', contents: 'hello', config: { maxTokens: 9000 } }),
      ),
    ).rejects.toMatchObject({ code: 'budget_exceeded' });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(usageRows(db)).toHaveLength(0);
    // No budget row was left behind: the denied reservation rolled back.
    expect(budgetRow(db, 'daily', dayKey(new Date()))).toBeUndefined();
  });

  it('(c) a call with no caller context is rejected explicitly, never attributed to a default user', async () => {
    harness = makeHarness();
    const { db } = harness;

    // Outside any request context.
    const anonymousClient = getJinModel();
    await expect(
      anonymousClient.models.generateContent({ model: 'stub:free', contents: 'x', config: { maxTokens: 100 } }),
    ).rejects.toMatchObject({ code: 'unattributed_call' });
    expect(usageRows(db)).toHaveLength(0);

    // The anonymous context server.ts publishes for unauthenticated requests.
    await expect(
      runWithCallerContext({ userId: null, tenantId: null }, () =>
        anonymousClient.models.generateContent({ model: 'stub:free', contents: 'x', config: { maxTokens: 100 } }),
      ),
    ).rejects.toBeInstanceOf(UnattributedCallError);
    expect(usageRows(db)).toHaveLength(0);
  });

  it('(e) the default plan resolver reads the real users columns (subscription_plan/tier, no plan column) and budgets a call', async () => {
    // Mirrors the real schema: users has subscription_plan + tier, no `plan`.
    const db = new Database(':memory:');
    db.exec(
      `CREATE TABLE users (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         email TEXT UNIQUE NOT NULL,
         subscription_plan TEXT DEFAULT 'free',
         tier TEXT DEFAULT 'basic'
       )`,
    );
    db.prepare("INSERT INTO users (id, email, subscription_plan, tier) VALUES (1, 'a@x', 'pro', 'basic')").run();

    const tracker = installModelUsage(db);
    harness = { db, tracker };
    const before = db.prepare('SELECT daily_cap_micro_usd FROM plan_budgets WHERE plan = ?').get('pro') as { daily_cap_micro_usd: number };
    expect(before.daily_cap_micro_usd).toBeGreaterThan(0);

    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => stubProviderResponse(20, 5));

    const client = getJinModel();
    await runWithCallerContext({ userId: 1, tenantId: 'ws-1' }, () =>
      client.models.generateContent({ model: 'stub:free', contents: 'hello', config: { maxTokens: 100 } }),
    );

    const rows = usageRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].plan).toBe('pro');
    const budget = db
      .prepare('SELECT cap_micro_usd, spent_micro_usd FROM usage_budgets WHERE user_id = 1 AND scope = ? AND period = ?')
      .get('daily', dayKey(new Date())) as { cap_micro_usd: number; spent_micro_usd: number };
    expect(budget.cap_micro_usd).toBe(before.daily_cap_micro_usd);
    expect(budget.spent_micro_usd).toBe(rows[0].cost_micro_usd);
  });

  it('(f) unlimited plans (cap -1: trial/founder) admit reservations and record spend, capped plans still deny at the cap', () => {
    const unlimitedDb = new Database(':memory:');
    unlimitedDb.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, plan TEXT)');
    unlimitedDb.prepare("INSERT INTO users (id, plan) VALUES (1, 'trial')").run();
    const unlimited = installModelUsage(unlimitedDb, {
      resolvePlan: (id) => (unlimitedDb.prepare('SELECT plan FROM users WHERE id = ?').get(id) as { plan: string }).plan,
    });

    // trial/founder are seeded with UNLIMITED_CAP_MICRO_USD (-1) for both periods.
    const reservation = unlimited.reserve(IDENTITY, 1_000_000);
    unlimited.settle(reservation, {
      provider: 'openrouter',
      model: 'stub:free',
      promptTokens: 1000,
      completionTokens: 100,
      latencyMs: 1,
      status: 'recorded',
    });

    const rows = usageRows(unlimitedDb);
    expect(rows).toHaveLength(1);
    expect(rows[0].cost_micro_usd).toBe(costMicroUsd(1000, 100));
    const daily = budgetRow(unlimitedDb, 'daily', dayKey(new Date()));
    expect(daily.cap_micro_usd).toBe(-1);
    expect(daily.spent_micro_usd).toBe(rows[0].cost_micro_usd);

    // Capped plan: exactly at the cap is allowed, one micro-USD over is denied.
    const cappedDb = new Database(':memory:');
    cappedDb.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, plan TEXT)');
    cappedDb.prepare("INSERT INTO users (id, plan) VALUES (1, 'pro')").run();
    const capped = installModelUsage(cappedDb, {
      resolvePlan: (id) => (cappedDb.prepare('SELECT plan FROM users WHERE id = ?').get(id) as { plan: string }).plan,
    });
    cappedDb
      .prepare("UPDATE plan_budgets SET daily_cap_micro_usd = 1000, monthly_cap_micro_usd = 1000000 WHERE plan = 'pro'")
      .run();

    const atCap = capped.reserve(IDENTITY, 1000);
    expect(() => capped.reserve(IDENTITY, 1)).toThrow(BudgetExceededError);
    capped.release(atCap, 'test teardown');

    unlimitedDb.close();
    cappedDb.close();
  });

  it('(c2) a successful call is attributed to the calling user and their tenant — not a default user', async () => {
    harness = makeHarness();
    const { db } = harness;

    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => stubProviderResponse(11, 7));

    const client = getJinModel();
    const result = await runWithCallerContext({ userId: 7, tenantId: 'ws-7' }, () => {
      // The ALS the client reads must expose this request's identity.
      expect(requireCallerIdentity()).toEqual({ userId: 7, tenantId: 'ws-7' });
      return client.models.generateContent({ model: 'stub:free', contents: 'hello', config: { maxTokens: 100 } });
    });
    expect(result.text).toBe('ok');

    const rows = usageRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].user_id).toBe(7);
    expect(rows[0].tenant_id).toBe('ws-7');
    expect(rows[0].provider).toBe('openrouter');
    expect(rows[0].prompt_tokens).toBe(11);
    expect(rows[0].completion_tokens).toBe(7);
    expect(rows[0].total_tokens).toBe(18);
    expect(rows[0].status).toBe('recorded');
  });
});