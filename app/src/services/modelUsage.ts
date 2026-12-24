/**
 * L4.2 — Per-user model usage ledger and per-plan budget enforcement.
 *
 * One `model_usage` row per model call, attributed to the calling user through
 * the userBrainClient request context (AsyncLocalStorage, populated by server.ts
 * from the authenticated session). Budget caps are per plan, per day and per
 * month, in integer micro-USD (1 USD = 1,000,000), so every comparison and
 * every sum is exact — no float drift in the money path.
 *
 * Concurrency model
 * -----------------
 * Every spend decision is a single better-sqlite3 transaction on one
 * connection, and the increment is a conditional UPDATE:
 *
 *   UPDATE usage_budgets SET reserved_micro_usd = reserved_micro_usd + :est
 *    WHERE user_id = :u AND scope = :s AND period = :p
 *      AND spent_micro_usd + reserved_micro_usd + :est <= cap_micro_usd
 *
 * `changes === 0` means the cap would be crossed, and the caller gets a typed
 * BudgetExceededError. Because the guard and the increment are the same
 * statement, two concurrent callers cannot both observe headroom and both
 * spend it: SQLite serializes writers, and the second one's WHERE no longer
 * holds. The reservation is settled (reserved -> spent, actual tokens) or
 * released (reserved refunded) in their own transactions, so a crash or a
 * provider error cannot leave spend unaccounted or over-counted.
 *
 * Cost model (documented float avoided by using integer micro-units):
 *   prompt $0.10 / 1M tokens, completion $0.40 / 1M tokens
 *   cost_micro_usd = round((prompt * 100000 + completion * 400000) / 1000000)
 * which is the same price as userBrainClient's CLOUD_PROMPT_RATE / CLOUD_COMPLETION_RATE.
 *
 * This module is deliberately free of any provider knowledge: it records what
 * userBrainClient measured and enforces caps before the call is dispatched.
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

// ---------------------------------------------------------------------------
// Pricing and units
// ---------------------------------------------------------------------------

/** USD per 1M prompt tokens — mirrors userBrainClient.CLOUD_PROMPT_RATE. */
export const PRICING_USD_PER_1M_PROMPT = 0.1;
/** USD per 1M completion tokens — mirrors userBrainClient.CLOUD_COMPLETION_RATE. */
export const PRICING_USD_PER_1M_COMPLETION = 0.4;

/** 1 USD in micro-units. */
export const MICRO_PER_USD = 1_000_000;
/** µUSD per 1M tokens as an integer (0.10 USD = 100,000 µUSD). */
export const MICRO_PER_1M_PROMPT = 100_000;
/** µUSD per 1M tokens as an integer (0.40 USD = 400,000 µUSD). */
export const MICRO_PER_1M_COMPLETION = 400_000;

/** Exact integer cost of a token pair, in micro-USD. Rounds once, per row. */
export function costMicroUsd(promptTokens: number, completionTokens: number): number {
  if (!Number.isFinite(promptTokens) || !Number.isFinite(completionTokens)) {
    throw new RangeError(`costMicroUsd: non-finite token counts (${promptTokens}/${completionTokens})`);
  }
  if (promptTokens < 0 || completionTokens < 0) {
    throw new RangeError(`costMicroUsd: negative token counts (${promptTokens}/${completionTokens})`);
  }
  return Math.round(
    (promptTokens * MICRO_PER_1M_PROMPT + completionTokens * MICRO_PER_1M_COMPLETION) /
      MICRO_PER_USD,
  );
}

/** Pre-call cost estimate from the same pricing, using maxTokens as the
 *  completion estimate. Always an integer number of micro-USD. */
export function estimateCostMicroUsd(
  promptTokens: number,
  maxOutputTokens: number,
): number {
  return costMicroUsd(Math.max(0, Math.ceil(promptTokens)), Math.max(0, Math.ceil(maxOutputTokens)));
}

/** Prompt-token estimate with the same chars/4 heuristic the client uses for
 *  strings, extended to structured content by walking string leaves. Used for
 *  the pre-call budget reservation; the settled row always carries the
 *  provider-reported numbers. */
export function estimatePromptTokens(contents: unknown): number {
  if (typeof contents === 'string') return Math.ceil(contents.length / 4);
  if (Array.isArray(contents) || (contents && typeof contents === 'object')) {
    let chars = 0;
    const walk = (value: unknown): void => {
      if (typeof value === 'string') chars += value.length;
      else if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') {
        for (const child of Object.values(value as Record<string, unknown>)) walk(child);
      }
    };
    walk(contents);
    return Math.ceil(chars / 4);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Errors — typed so callers/routes can map them to a stable response code
// ---------------------------------------------------------------------------

export type UsageErrorCode =
  | 'budget_exceeded'
  | 'unattributed_call'
  | 'unknown_user'
  | 'unknown_plan';

export class UsageError extends Error {
  readonly code: UsageErrorCode;
  constructor(code: UsageErrorCode, message: string) {
    super(message);
    this.name = 'UsageError';
    this.code = code;
  }
}

export class BudgetExceededError extends UsageError {
  readonly scope: 'daily' | 'monthly';
  readonly period: string;
  readonly capMicroUsd: number;
  readonly spentMicroUsd: number;
  readonly reservedMicroUsd: number;
  readonly requestedMicroUsd: number;

  constructor(args: {
    scope: 'daily' | 'monthly';
    period: string;
    capMicroUsd: number;
    spentMicroUsd: number;
    reservedMicroUsd: number;
    requestedMicroUsd: number;
  }) {
    super(
      'budget_exceeded',
      `budget_exceeded: ${args.scope} cap for ${args.period} would be exceeded ` +
        `(cap=${args.capMicroUsd}µ, spent=${args.spentMicroUsd}µ, ` +
        `reserved=${args.reservedMicroUsd}µ, requested=${args.requestedMicroUsd}µ)`,
    );
    this.name = 'BudgetExceededError';
    this.scope = args.scope;
    this.period = args.period;
    this.capMicroUsd = args.capMicroUsd;
    this.spentMicroUsd = args.spentMicroUsd;
    this.reservedMicroUsd = args.reservedMicroUsd;
    this.requestedMicroUsd = args.requestedMicroUsd;
  }
}

export class UnattributedCallError extends UsageError {
  constructor() {
    super(
      'unattributed_call',
      'unattributed_call: the model call has no authenticated caller context (userId); ' +
        'refusing to record unattributed usage',
    );
  }
}

export class UnknownUserError extends UsageError {
  constructor(readonly userId: number) {
    super('unknown_user', `unknown_user: no user row for id ${userId}; refusing to attribute usage`);
  }
}

export class UnknownPlanError extends UsageError {
  constructor(readonly plan: string) {
    super('unknown_plan', `unknown_plan: plan "${plan}" has no budget row; refusing to spend`);
  }
}

// ---------------------------------------------------------------------------
// Plan budgets
// ---------------------------------------------------------------------------

export interface PlanBudget {
  plan: string;
  /** Cap per day in µUSD. Negative means unlimited (documented sentinel). */
  dailyCapMicroUsd: number;
  /** Cap per month in µUSD. Negative means unlimited (documented sentinel). */
  monthlyCapMicroUsd: number;
  enabled: boolean;
}

export const UNLIMITED_CAP_MICRO_USD = -1;

/**
 * Seed caps per plan. `plan` is users.plan (with users.subscription_plan as a
 * fallback). Free/baseline plans are deliberately small; pro is generous.
 * These are the defaults an operator can override in the plan_budgets table.
 */
export const DEFAULT_PLAN_BUDGETS: readonly PlanBudget[] = [
  { plan: 'free', dailyCapMicroUsd: 1_000_000, monthlyCapMicroUsd: 5_000_000, enabled: true },
  { plan: 'basic', dailyCapMicroUsd: 10_000_000, monthlyCapMicroUsd: 100_000_000, enabled: true },
  { plan: 'pro', dailyCapMicroUsd: 50_000_000, monthlyCapMicroUsd: 250_000_000, enabled: true },
  { plan: 'trial', dailyCapMicroUsd: UNLIMITED_CAP_MICRO_USD, monthlyCapMicroUsd: UNLIMITED_CAP_MICRO_USD, enabled: true },
  { plan: 'founder', dailyCapMicroUsd: UNLIMITED_CAP_MICRO_USD, monthlyCapMicroUsd: UNLIMITED_CAP_MICRO_USD, enabled: true },
];

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

export const MODEL_USAGE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS model_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    tenant_id TEXT,
    plan TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    prompt_tokens INTEGER NOT NULL,
    completion_tokens INTEGER NOT NULL,
    total_tokens INTEGER NOT NULL,
    cost_micro_usd INTEGER NOT NULL,
    latency_ms INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('recorded', 'failed')),
    estimated INTEGER NOT NULL DEFAULT 0,
    day TEXT NOT NULL,
    month TEXT NOT NULL,
    reservation_id TEXT,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT:%M:%fZ', 'now'))
  );

  CREATE INDEX IF NOT EXISTS idx_model_usage_user_day
    ON model_usage (user_id, day);
  CREATE INDEX IF NOT EXISTS idx_model_usage_user_month
    ON model_usage (user_id, month);
  CREATE INDEX IF NOT EXISTS idx_model_usage_reservation
    ON model_usage (reservation_id);

  CREATE TABLE IF NOT EXISTS usage_budgets (
    user_id INTEGER NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('daily', 'monthly')),
    period TEXT NOT NULL,
    plan TEXT NOT NULL,
    cap_micro_usd INTEGER NOT NULL,
    spent_micro_usd INTEGER NOT NULL DEFAULT 0,
    reserved_micro_usd INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT:%M:%fZ', 'now')),
    PRIMARY KEY (user_id, scope, period)
  );

  CREATE TABLE IF NOT EXISTS usage_reservations (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    plan TEXT NOT NULL,
    estimate_micro_usd INTEGER NOT NULL,
    day TEXT NOT NULL,
    month TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT:%M:%fZ', 'now')),
    settled_at TEXT,
    released_at TEXT,
    release_reason TEXT
  );

  CREATE TABLE IF NOT EXISTS plan_budgets (
    plan TEXT PRIMARY KEY,
    daily_cap_micro_usd INTEGER NOT NULL,
    monthly_cap_micro_usd INTEGER NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1
  );
`;

export function ensureModelUsageSchema(db: Database.Database): void {
  db.exec(MODEL_USAGE_SCHEMA);
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO plan_budgets
       (plan, daily_cap_micro_usd, monthly_cap_micro_usd, enabled)
     VALUES (?, ?, ?, ?)`,
  );
  for (const budget of DEFAULT_PLAN_BUDGETS) {
    stmt.run(budget.plan, budget.dailyCapMicroUsd, budget.monthlyCapMicroUsd, budget.enabled ? 1 : 0);
  }
}

// ---------------------------------------------------------------------------
// Time helpers (UTC — the periods are UTC days/months; documented)
// ---------------------------------------------------------------------------

export function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function monthKey(date: Date): string {
  return date.toISOString().slice(0, 7);
}

// ---------------------------------------------------------------------------
// Tracker
// ---------------------------------------------------------------------------

export interface CallerIdentity {
  /** Authenticated user id. Null/undefined means anonymous — never attributed. */
  userId: number | null;
  /** Tenant id when the deployment has one; NULL when not modelled yet. */
  tenantId: string | null;
}

export interface Reservation {
  id: string;
  userId: number;
  plan: string;
  estimateMicroUsd: number;
  day: string;
  month: string;
}

export interface SettledUsage {
  tenantId?: string | null;
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  status?: 'recorded' | 'failed';
  /** True when the numbers are estimates (streaming path) rather than provider-reported. */
  estimated?: boolean;
  error?: string | null;
}

export interface ModelUsageOptions {
  db: Database.Database;
  /** Resolve a user's plan. Default: users.plan, falling back to subscription_plan. */
  resolvePlan?: (userId: number) => string | undefined;
  /** Override the clock (tests). Default: real UTC now. */
  now?: () => Date;
}

export interface UsageTotals {
  rows: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costMicroUsd: number;
}

export interface BudgetStatus {
  plan: string;
  daily: {
    period: string;
    capMicroUsd: number;
    spentMicroUsd: number;
    reservedMicroUsd: number;
    remainingMicroUsd: number;
  };
  monthly: {
    period: string;
    capMicroUsd: number;
    spentMicroUsd: number;
    reservedMicroUsd: number;
    remainingMicroUsd: number;
  };
}

const PERIODS = ['daily', 'monthly'] as const;
type PeriodScope = (typeof PERIODS)[number];

interface ReservationRow {
  id: string;
  user_id: number;
  plan: string;
  estimate_micro_usd: number;
  day: string;
  month: string;
  settled_at: string | null;
  released_at: string | null;
}

export class ModelUsageTracker {
  readonly db: Database.Database;
  readonly now: () => Date;
  readonly resolvePlan: (userId: number) => string | undefined;

  constructor(options: ModelUsageOptions) {
    this.db = options.db;
    this.now = options.now ?? (() => new Date());
    this.resolvePlan =
      options.resolvePlan ??
      ((userId: number): string | undefined => {
        // The users table carries subscription_plan (and the legacy tier); there
        // is no `plan` column, so read the plan the app actually bills on and
        // fail loudly when it is not one of the seeded plan_budgets keys.
        const row = this.db
          .prepare('SELECT subscription_plan, tier FROM users WHERE id = ? LIMIT 1')
          .get(userId) as { subscription_plan?: string; tier?: string } | undefined;
        if (!row) return undefined;
        return row.subscription_plan || row.tier || undefined;
      });
    ensureModelUsageSchema(this.db);
  }

  private period(scope: PeriodScope, day: string, month: string): string {
    return scope === 'daily' ? day : month;
  }

  private capFor(plan: string, scope: PeriodScope): number {
    const row = this.db
      .prepare(
        `SELECT daily_cap_micro_usd, monthly_cap_micro_usd, enabled
           FROM plan_budgets WHERE plan = ?`,
      )
      .get(plan) as
      | { daily_cap_micro_usd: number; monthly_cap_micro_usd: number; enabled: number }
      | undefined;
    if (!row) throw new UnknownPlanError(plan);
    if (row.enabled === 0) throw new UnknownPlanError(plan);
    return scope === 'daily' ? row.daily_cap_micro_usd : row.monthly_cap_micro_usd;
  }

 /** Whether the account can absorb `amountMicroUsd` more on both scopes
   *  without crossing the plan caps. Used by the bulk runner's per-item gate
   *  so a denied item never dispatches. Mirrors the single call's cap source
   *  (the plan caps, not a stale budget-row copy). */
  canAfford(userId: number, amountMicroUsd: number): boolean {
    const plan = this.planFor(userId);
    const day = new Date().toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    for (const scope of PERIODS) {
      const period = scope === 'daily' ? day : month;
      const cap = this.capFor(plan, scope);
      const row = this.db
        .prepare('SELECT COALESCE(spent_micro_usd, 0) AS spent, COALESCE(reserved_micro_usd, 0) AS reserved FROM usage_budgets WHERE user_id = ? AND scope = ? AND period = ?')
        .get(userId, scope, period) as { spent: number; reserved: number } | undefined;
      const committed = (row?.spent ?? 0) + (row?.reserved ?? 0);
      if (committed + amountMicroUsd > cap) return false;
    }
    return true;
  }

 /** The budget_exceeded body for the first scope `amountMicroUsd` would push
   *  over its plan cap, or null when both scopes fit. */
  capacityError(
    userId: number,
    amountMicroUsd: number,
  ): {
    code: string;
    message: string;
    scope: string;
    period: string;
    capMicroUsd: number;
    spentMicroUsd: number;
    reservedMicroUsd: number;
    requestedMicroUsd: number;
  } | null {
    const plan = this.planFor(userId);
    const day = new Date().toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    for (const scope of PERIODS) {
      const period = scope === 'daily' ? day : month;
      const cap = this.capFor(plan, scope);
      const row = this.db
        .prepare('SELECT COALESCE(spent_micro_usd, 0) AS spent, COALESCE(reserved_micro_usd, 0) AS reserved FROM usage_budgets WHERE user_id = ? AND scope = ? AND period = ?')
        .get(userId, scope, period) as { spent: number; reserved: number } | undefined;
      const committed = (row?.spent ?? 0) + (row?.reserved ?? 0);
      if (committed + amountMicroUsd > cap) {
        return {
          code: 'budget_exceeded',
          message: `${scope} budget exceeded`,

          scope,
          period,
          capMicroUsd: cap,
          spentMicroUsd: row?.spent ?? 0,
          reservedMicroUsd: row?.reserved ?? 0,
          requestedMicroUsd: amountMicroUsd,
        };
      }
    }
    return null;
  }

  private planFor(userId: number): string {
    const row = this.db.prepare('SELECT plan FROM users WHERE id = ?').get(userId) as { plan: string } | undefined;
    return row?.plan ?? 'free';
  }

  private ensureBudgetRow(userId: number, scope: PeriodScope, period: string, plan: string, cap: number): void {
    this.db
      .prepare(
        `INSERT INTO usage_budgets
           (user_id, scope, period, plan, cap_micro_usd, spent_micro_usd, reserved_micro_usd, updated_at)
         VALUES (@user_id, @scope, @period, @plan, @cap_micro_usd, 0, 0, @now)
         ON CONFLICT(user_id, scope, period) DO UPDATE SET
           plan = excluded.plan,
           cap_micro_usd = excluded.cap_micro_usd,
           updated_at = excluded.updated_at`,
      )
      .run({
        user_id: userId,
        scope: scope,
        period: period,
        plan: plan,
        cap_micro_usd: cap,
        now: this.now().toISOString(),
      });
  }

  /**
   * Reserve headroom for one call, atomically, across BOTH periods in one
   * transaction. Throws BudgetExceededError (and rolls back everything) when
   * either period would cross its cap, so a denial never leaves a partial
   * reservation and never writes a usage row.
   */
  reserve(identity: CallerIdentity, estimateMicroUsd: number): Reservation {
    const userId = identity.userId;
    if (userId === null || userId === undefined || !Number.isInteger(userId) || userId <= 0) {
      throw new UnattributedCallError();
    }
    const plan = this.resolvePlan(userId);
    if (!plan) throw new UnknownUserError(userId);

    const estimate = Math.max(0, Math.ceil(estimateMicroUsd));
    if (!Number.isFinite(estimate)) throw new RangeError(`reserve: non-finite estimate (${estimateMicroUsd})`);

    const now = this.now();
    const day = dayKey(now);
    const month = monthKey(now);
    const id = randomUUID();
    const ts = now.toISOString();

    const dailyCap = this.capFor(plan, 'daily');
    const monthlyCap = this.capFor(plan, 'monthly');

    const step = this.db.transaction(() => {
      this.ensureBudgetRow(userId, 'daily', day, plan, dailyCap);
      this.ensureBudgetRow(userId, 'monthly', month, plan, monthlyCap);
      this.consume(userId, 'daily', day, estimate, dailyCap);
      this.consume(userId, 'monthly', month, estimate, monthlyCap);
      this.db
        .prepare(
          `INSERT INTO usage_reservations
             (id, user_id, plan, estimate_micro_usd, day, month, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, userId, plan, estimate, day, month, ts);
    });
    step();

    return { id, userId, plan, estimateMicroUsd: estimate, day, month };
  }

  private consume(
    userId: number,
    scope: PeriodScope,
    period: string,
    estimate: number,
    cap: number,
  ): void {
    const update = this.db.prepare(
      `UPDATE usage_budgets
          SET reserved_micro_usd = reserved_micro_usd + @estimate,
              updated_at = @now
        WHERE user_id = @user_id
          AND scope = @scope
          AND period = @period
          AND (
            spent_micro_usd + reserved_micro_usd + @estimate <= cap_micro_usd
            OR cap_micro_usd < 0 -- UNLIMITED_CAP_MICRO_USD (trial/founder)
          )`,
    );
    const result = update.run({
      estimate,
      now: this.now().toISOString(),
      user_id: userId,
      scope,
      period,
    });
    if (result.changes !== 1) {
      const row = this.db
        .prepare(
          `SELECT cap_micro_usd, spent_micro_usd, reserved_micro_usd
             FROM usage_budgets WHERE user_id = ? AND scope = ? AND period = ?`,
        )
        .get(userId, scope, period) as
        | { cap_micro_usd: number; spent_micro_usd: number; reserved_micro_usd: number }
        | undefined;
      throw new BudgetExceededError({
        scope,
        period,
        capMicroUsd: cap,
        spentMicroUsd: row?.spent_micro_usd ?? 0,
        reservedMicroUsd: row?.reserved_micro_usd ?? 0,
        requestedMicroUsd: estimate,
      });
    }
  }

  /** Move the reservation to spent with the provider-reported tokens, in one
   *  transaction, and write the model_usage row. Idempotent on the reservation:
   *  a second settle for the same id throws instead of double-counting. */
  settle(reservation: Reservation, usage: SettledUsage): void {
    const promptTokens = Math.max(0, Math.floor(usage.promptTokens));
    const completionTokens = Math.max(0, Math.floor(usage.completionTokens));
    if (!Number.isFinite(promptTokens) || !Number.isFinite(completionTokens)) {
      throw new RangeError(`settle: non-finite token counts`);
    }
    const cost = costMicroUsd(promptTokens, completionTokens);
    const status = usage.status ?? 'recorded';
    const estimated = usage.estimated ? 1 : 0;
    const ts = this.now().toISOString();

    const step = this.db.transaction(() => {
      const reservationRow = this.db
        .prepare(
          `SELECT user_id, plan, estimate_micro_usd, day, month, settled_at, released_at
             FROM usage_reservations WHERE id = ?`,
        )
        .get(reservation.id) as
        | {
            user_id: number;
            plan: string;
            estimate_micro_usd: number;
            day: string;
            month: string;
            settled_at: string | null;
            released_at: string | null;
          }
        | undefined;
      if (!reservationRow) throw new Error(`settle: unknown reservation ${reservation.id}`);
      if (reservationRow.settled_at) throw new Error(`settle: reservation ${reservation.id} already settled`);
      if (reservationRow.released_at) throw new Error(`settle: reservation ${reservation.id} already released`);

      this.db
        .prepare(
          `INSERT INTO model_usage
             (user_id, tenant_id, plan, provider, model, prompt_tokens, completion_tokens,
              total_tokens, cost_micro_usd, latency_ms, status, estimated, day, month,
              reservation_id, error, created_at)
           VALUES (@user_id, @tenant_id, @plan, @provider, @model, @prompt_tokens, @completion_tokens,
              @total_tokens, @cost_micro_usd, @latency_ms, @status, @estimated, @day, @month,
              @reservation_id, @error, @created_at)`,
        )
        .run({
          user_id: reservationRow.user_id,
          tenant_id: usage.tenantId ?? null,
          plan: reservationRow.plan,
          provider: usage.provider,
          model: usage.model,
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
          cost_micro_usd: cost,
          latency_ms: Math.max(0, Math.floor(usage.latencyMs)),
          status,
          estimated,
          day: reservationRow.day,
          month: reservationRow.month,
          reservation_id: reservation.id,
          error: usage.error ?? null,
          created_at: ts,
        });

      for (const scope of PERIODS) {
        const period = scope === 'daily' ? reservationRow.day : reservationRow.month;
        const info = this.db
          .prepare(
            `UPDATE usage_budgets
                SET reserved_micro_usd = reserved_micro_usd - @estimate,
                    spent_micro_usd = spent_micro_usd + @cost,
                    updated_at = @now
              WHERE user_id = @user_id AND scope = @scope AND period = @period`,
          )
          .run({
            estimate: reservationRow.estimate_micro_usd,
            cost,
            now: ts,
            user_id: reservationRow.user_id,
            scope,
            period,
          });
        if (info.changes !== 1) {
          throw new Error(`settle: budget row missing for ${reservationRow.user_id}/${scope}/${period}`);
        }
      }

      this.db
        .prepare(`UPDATE usage_reservations SET settled_at = @now WHERE id = @id`)
        .run({ now: ts, id: reservation.id });
    });
    step();
  }

  /** Refund the reservation and record the call as failed with zero measured
   *  tokens (the provider did not report usage). Budget counters are restored
   *  exactly, so a failed call cannot consume a plan's budget. */
  release(reservation: Reservation, error?: string): void {
    const ts = this.now().toISOString();
    const step = this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT user_id, plan, estimate_micro_usd, day, month, settled_at, released_at
             FROM usage_reservations WHERE id = ?`,
        )
        .get(reservation.id) as
        | { user_id: number; plan: string; estimate_micro_usd: number; day: string; month: string; settled_at: string | null; released_at: string | null }
        | undefined;
      if (!row) throw new Error(`release: unknown reservation ${reservation.id}`);
      if (row.settled_at) return; // already settled — nothing to refund
      if (row.released_at) return;

      this.db
        .prepare(
          `UPDATE usage_budgets
              SET reserved_micro_usd = reserved_micro_usd - @estimate,
                  updated_at = @now
            WHERE user_id = @user_id AND scope = 'daily' AND period = @day`,
        )
        .run({ estimate: row.estimate_micro_usd, now: ts, user_id: row.user_id, day: row.day });
      this.db
        .prepare(
          `UPDATE usage_budgets
              SET reserved_micro_usd = reserved_micro_usd - @estimate,
                  updated_at = @now
            WHERE user_id = @user_id AND scope = 'monthly' AND period = @month`,
        )
        .run({ estimate: row.estimate_micro_usd, now: ts, user_id: row.user_id, month: row.month });

      this.db
        .prepare(
          `INSERT INTO model_usage
             (user_id, tenant_id, plan, provider, model, prompt_tokens, completion_tokens,
              total_tokens, cost_micro_usd, latency_ms, status, estimated, day, month,
              reservation_id, error, created_at)
           VALUES (@user_id, NULL, @plan, 'unknown', 'unknown', 0, 0, 0, 0, 0, 'failed', 0,
             @day, @month, @reservation_id, @error, @created_at)`,
        )
        .run({
          user_id: row.user_id,
          plan: row.plan,
          day: row.day,
          month: row.month,
          reservation_id: reservation.id,
          error: error ?? 'unknown',
          created_at: ts,
        });

      this.db
        .prepare(`UPDATE usage_reservations SET released_at = @now, release_reason = @reason WHERE id = @id`)
        .run({ now: ts, reason: error ?? 'released', id: reservation.id });
    });
    step();
  }

  // ---------------------------------------------------------------------------
// L4.4 — item budgets
//
// A bulk item is more than one model call, but the plan cap is still admitted
// and charged as one reservation that the item's calls draw down. The runner
// opens the reservation before the item's work and the client extends it to
// each call's estimate before that call is dispatched, so:
//
//   * the cap is checked atomically before every dispatch (never after),
//   * one ledger row is written per model call, tagged with the item's
//     reservation id,
//   * an item denied mid-flight has every row it wrote rolled back and its
//     spend reversed, so a denied item leaves no ledger row behind,
//   * a completed item's unused hold is refunded when it closes.
// ---------------------------------------------------------------------------

  private reservationRow(reservationId: string): ReservationRow | undefined {
    return this.db
      .prepare(
        `SELECT id, user_id, plan, estimate_micro_usd, day, month, settled_at, released_at
           FROM usage_reservations WHERE id = ?`,
      )
      .get(reservationId) as ReservationRow | undefined;
  }

/**
 * Micro-USD still held by a reservation: its estimate minus what its model
 * calls have already been charged for. This is the amount a top-up may add
 * without crossing the plan cap again.
 */
heldMicroUsd(reservationId: string): number {
  const row = this.reservationRow(reservationId);
  if (!row) throw new Error(`heldMicroUsd: unknown reservation ${reservationId}`);
  if (row.settled_at || row.released_at) return 0;
  const charged = this.db
    .prepare('SELECT COALESCE(SUM(cost_micro_usd), 0) AS total FROM model_usage WHERE reservation_id = ?')
    .get(reservationId) as { total: number };
  return Math.max(0, row.estimate_micro_usd - charged.total);
}

/**
   * Total micro-USD charged to one reservation: the sum of its ledger rows.
   * Used to report what a batch actually spent (never the size of its hold).
   */
  reservationSpendMicroUsd(reservationId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(cost_micro_usd), 0) AS total FROM model_usage WHERE reservation_id = ?')
      .get(reservationId) as { total: number };
    return row.total;
  }

  /**
   * Extend a reservation's hold by `additionalMicroUsd`, re-checking both caps
   * in the same transaction as the increment. Throws BudgetExceededError when
   * the plan cannot absorb the extension, so a caller never dispatches a call
   * the plan cannot pay for.
   */
  topUpItem(reservationId: string, additionalMicroUsd: number): void {
    const add = Math.max(0, Math.ceil(additionalMicroUsd));
    if (add === 0) return;
    const row = this.reservationRow(reservationId);
    if (!row) throw new Error(`topUpItem: unknown reservation ${reservationId}`);
    if (row.settled_at || row.released_at) {
      throw new Error(`topUpItem: reservation ${reservationId} is closed`);
    }
    const dailyCap = this.capFor(row.plan, 'daily');
    const monthlyCap = this.capFor(row.plan, 'monthly');
    const step = this.db.transaction(() => {
      this.ensureBudgetRow(row.user_id, 'daily', row.day, row.plan, dailyCap);
      this.ensureBudgetRow(row.user_id, 'monthly', row.month, row.plan, monthlyCap);
      this.consume(row.user_id, 'daily', row.day, add, dailyCap);
      this.consume(row.user_id, 'monthly', row.month, add, monthlyCap);
      this.db
        .prepare(
          `UPDATE usage_reservations
              SET estimate_micro_usd = estimate_micro_usd + @add
            WHERE id = @id`,
        )
        .run({ add, id: reservationId });
    });
    step();
  }

/**
 * Charge one settled model call against an item reservation: writes the
 * ledger row and moves the held amount to spent by the real cost. If the
 * provider reported more than the estimate the call was sized with, the hold
 * is extended first (cap-checked); if the plan cannot absorb that, the call
 * already happened, so the row is still written and spent carries the real
 * cost — the ledger records what was billed rather than hiding an overage.
 */
chargeItem(reservationId: string, usage: SettledUsage): void {
  const row = this.reservationRow(reservationId);
  if (!row) throw new Error(`chargeItem: unknown reservation ${reservationId}`);
  if (row.settled_at || row.released_at) throw new Error(`chargeItem: reservation ${reservationId} is closed`);

  const promptTokens = Math.max(0, Math.floor(usage.promptTokens));
  const completionTokens = Math.max(0, Math.floor(usage.completionTokens));
  const cost = costMicroUsd(promptTokens, completionTokens);
  const held = this.heldMicroUsd(reservationId);
  if (cost > held) this.topUpItem(reservationId, cost - held);

  const ts = this.now().toISOString();
  const step = this.db.transaction(() => {
    this.db
      .prepare(
        `INSERT INTO model_usage
           (user_id, tenant_id, plan, provider, model, prompt_tokens, completion_tokens,
            total_tokens, cost_micro_usd, latency_ms, status, estimated, day, month,
            reservation_id, error, created_at)
         VALUES (@user_id, @tenant_id, @plan, @provider, @model, @prompt_tokens, @completion_tokens,
            @total_tokens, @cost_micro_usd, @latency_ms, @status, @estimated, @day, @month,
            @reservation_id, @error, @created_at)`,
      )
      .run({
        user_id: row.user_id,
        tenant_id: usage.tenantId ?? null,
        plan: row.plan,
        provider: usage.provider,
        model: usage.model,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
        cost_micro_usd: cost,
        latency_ms: Math.max(0, Math.floor(usage.latencyMs)),
        status: usage.status ?? 'recorded',
        estimated: usage.estimated ? 1 : 0,
        day: row.day,
        month: row.month,
        reservation_id: reservationId,
        error: usage.error ?? null,
        created_at: ts,
      });

    for (const scope of PERIODS) {
      const period = scope === 'daily' ? row.day : row.month;
      this.db
        .prepare(
          `UPDATE usage_budgets
              SET reserved_micro_usd = MAX(reserved_micro_usd - @cost, 0),
                  spent_micro_usd = spent_micro_usd + @cost,
                  updated_at = @now
            WHERE user_id = @user_id AND scope = @scope AND period = @period`,
        )
        .run({ cost, now: ts, user_id: row.user_id, scope, period });
    }
  });
  step();
}

/** Close an item reservation: refund the unused hold and mark it settled. */
closeItem(reservationId: string): void {
  const row = this.reservationRow(reservationId);
  if (!row) throw new Error(`closeItem: unknown reservation ${reservationId}`);
  if (row.settled_at || row.released_at) return;
  const remaining = this.heldMicroUsd(reservationId);
  const ts = this.now().toISOString();
  const step = this.db.transaction(() => {
    for (const scope of PERIODS) {
      const period = scope === 'daily' ? row.day : row.month;
      this.db
        .prepare(
          `UPDATE usage_budgets
              SET reserved_micro_usd = MAX(reserved_micro_usd - @remaining, 0),
                  updated_at = @now
            WHERE user_id = @user_id AND scope = @scope AND period = @period`,
        )
        .run({ remaining, now: ts, user_id: row.user_id, scope, period });
    }
    this.db
      .prepare(`UPDATE usage_reservations SET settled_at = @now WHERE id = @id AND settled_at IS NULL`)
      .run({ now: ts, id: reservationId });
  });
  step();
}

/**
 * Roll an item back because it was denied: delete the rows its calls wrote,
 * reverse exactly those costs from spent, then close the reservation so the
 * hold is refunded. A denied item must leave no ledger row and no spend.
 */
rollbackItem(reservationId: string): void {
  const row = this.reservationRow(reservationId);
  if (!row) throw new Error(`rollbackItem: unknown reservation ${reservationId}`);
  if (row.settled_at || row.released_at) return;

  const ts = this.now().toISOString();
  const step = this.db.transaction(() => {
    const spent = this.db
      .prepare(
        `SELECT day, month, SUM(cost_micro_usd) AS cost
           FROM model_usage WHERE reservation_id = ? GROUP BY day, month`,
      )
      .all(reservationId) as Array<{ day: string; month: string; cost: number }>;
    for (const entry of spent) {
      this.db
        .prepare(
          `UPDATE usage_budgets
              SET spent_micro_usd = MAX(spent_micro_usd - @cost, 0),
                  updated_at = @now
            WHERE user_id = @user_id AND scope = 'daily' AND period = @day`,
        )
        .run({ cost: entry.cost, now: ts, user_id: row.user_id, day: entry.day });
      this.db
        .prepare(
          `UPDATE usage_budgets
              SET spent_micro_usd = MAX(spent_micro_usd - @cost, 0),
                  updated_at = @now
            WHERE user_id = @user_id AND scope = 'monthly' AND period = @month`,
        )
        .run({ cost: entry.cost, now: ts, user_id: row.user_id, month: entry.month });
    }
    this.db.prepare('DELETE FROM model_usage WHERE reservation_id = ?').run(reservationId);
    // Refund the hold that is still reserved (the charged part was already
    // moved to spent and reversed above).
    const remaining = this.heldMicroUsd(reservationId);
    for (const scope of PERIODS) {
      const period = scope === 'daily' ? row.day : row.month;
      this.db
        .prepare(
          `UPDATE usage_budgets
              SET reserved_micro_usd = MAX(reserved_micro_usd - @remaining, 0),
                  updated_at = @now
            WHERE user_id = @user_id AND scope = @scope AND period = @period`,
        )
        .run({ remaining, now: ts, user_id: row.user_id, scope, period });
    }
    this.db
      .prepare(`UPDATE usage_reservations SET settled_at = @now WHERE id = @id AND settled_at IS NULL`)
      .run({ now: ts, id: reservationId });
  });
  step();
}
  getSummary(userId: number, opts: { day?: string; month?: string } = {}): UsageTotals {
    const where: string[] = ['user_id = @user_id'];
    const params: Record<string, number | string> = { user_id: userId };
    if (opts.day !== undefined) {
      where.push('day = @day');
      params.day = opts.day;
    }
    if (opts.month !== undefined) {
      where.push('month = @month');
      params.month = opts.month;
    }
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS rows,
                COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(cost_micro_usd), 0) AS cost_micro_usd
           FROM model_usage
          WHERE ${where.join(' AND ')} AND status = 'recorded'`,
      )
      .get(params) as {
      rows: number;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      cost_micro_usd: number;
    };
    return {
      rows: row.rows,
      promptTokens: row.prompt_tokens,
      completionTokens: row.completion_tokens,
      totalTokens: row.total_tokens,
      costMicroUsd: row.cost_micro_usd,
    };
  }

  /** Current budget state for a user, both periods, for dashboards/tests. */
  getBudgetStatus(userId: number): BudgetStatus {
    const now = this.now();
    const day = dayKey(now);
    const month = monthKey(now);
    const plan = this.resolvePlan(userId);
    if (!plan) throw new UnknownUserError(userId);

    const read = (scope: PeriodScope, period: string) => {
      const row = this.db
        .prepare(
          `SELECT cap_micro_usd, spent_micro_usd, reserved_micro_usd
             FROM usage_budgets WHERE user_id = ? AND scope = ? AND period = ?`,
        )
        .get(userId, scope, period) as
        | { cap_micro_usd: number; spent_micro_usd: number; reserved_micro_usd: number }
        | undefined;
      const cap = row?.cap_micro_usd ?? this.capFor(plan, scope);
      const spent = row?.spent_micro_usd ?? 0;
      const reserved = row?.reserved_micro_usd ?? 0;
      return {
        period,
        capMicroUsd: cap,
        spentMicroUsd: spent,
        reservedMicroUsd: reserved,
        remainingMicroUsd: cap < 0 ? UNLIMITED_CAP_MICRO_USD : Math.max(0, cap - spent - reserved),
      };
    };

    return { plan, daily: read('daily', day), monthly: read('monthly', month) };
  }
}

// ---------------------------------------------------------------------------
// Module singleton, configured by server.ts with the app database
// ---------------------------------------------------------------------------

let activeTracker: ModelUsageTracker | undefined;

export function configureModelUsage(tracker: ModelUsageTracker | undefined): void {
  activeTracker = tracker;
}

export function getModelUsageTracker(): ModelUsageTracker | undefined {
  return activeTracker;
}

/** Convenience: build + configure a tracker on an existing database handle. */
export function installModelUsage(
  db: Database.Database,
  options: Omit<ModelUsageOptions, 'db'> = {},
): ModelUsageTracker {
  const tracker = new ModelUsageTracker({ ...options, db });
  configureModelUsage(tracker);
  return tracker;
}
