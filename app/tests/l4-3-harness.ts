/**
 * L4.3 harness — an isolated, in-process app.
 *
 * A fresh temp SQLite file is migrated 0001→0003 before the real server module
 * is imported, so the app boots against the same schema production has
 * (client_workspaces from 0002, model_usage/plan_budgets from 0003) without
 * touching the repo database or binding a port. The app is imported once per
 * file; before each test every ledger, budget, user, session, workspace and
 * lead table is truncated and the plan caps are restored to their seeded
 * defaults, so no test can see another test's rows.
 *
 * No provider call is possible: the tests replace global fetch. supertest binds
 * an ephemeral port per request; nothing is listened on.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { vi } from 'vitest';
import { runMigrations } from '../src/db/migrate.js';
import { MIGRATIONS } from '../src/db/migrations/index.js';
import { DEFAULT_PLAN_BUDGETS } from '../src/services/modelUsage.js';

export interface IsolatedApp {
  app: import('express').Express;
  dbPath: string;
  /** Second connection to the same temp file, for seeding and assertions. */
  db: Database.Database;
  ledgerRows: () => Array<Record<string, unknown>>;
  usageBudget: (userId: number, scope: 'daily' | 'monthly', period: string) =>
    | { cap_micro_usd: number; spent_micro_usd: number; reserved_micro_usd: number }
    | undefined;
  setPlanCap: (plan: string, dailyCapMicroUsd: number, monthlyCapMicroUsd: number) => void;
  setUserPlan: (userId: number, plan: string) => void;
  /** Full per-test reset: no row from a previous test survives. */
  reset: () => void;
  close: () => void;
}

export async function createIsolatedApp(): Promise<IsolatedApp> {
  const dir = mkdtempSync(join(tmpdir(), 'leadjin-l43-'));
  const dbPath = join(dir, 'test.db');

  // Migrate the empty file first: the app's boot must find the migrated schema
  // (dbGuard refuses a large file missing core tables, and the tenant
  // middleware needs client_workspaces to exist).
  const setup = new Database(dbPath);
  runMigrations(setup, MIGRATIONS);
  setup.close();

  process.env.DATABASE_PATH = dbPath;
  process.env.LEADJIN_LOG_FILE = join(dir, 'server.jsonl');
  process.env.LEADJIN_PROVIDER = 'openrouter';
  process.env.OPENROUTER_API_KEY = 'openrouter-dummy-key';

  const server = await import('../server.js');

  const db = new Database(dbPath);
  const ledgerRows = () =>
    db.prepare('SELECT * FROM model_usage ORDER BY id').all() as Array<Record<string, unknown>>;
  const usageBudget = (userId: number, scope: 'daily' | 'monthly', period: string) =>
    db
      .prepare(
        'SELECT cap_micro_usd, spent_micro_usd, reserved_micro_usd FROM usage_budgets WHERE user_id = ? AND scope = ? AND period = ?',
      )
      .get(userId, scope, period) as
      | { cap_micro_usd: number; spent_micro_usd: number; reserved_micro_usd: number }
      | undefined;
  const setPlanCap = (plan: string, dailyCapMicroUsd: number, monthlyCapMicroUsd: number) => {
    db.prepare(
      'UPDATE plan_budgets SET daily_cap_micro_usd = ?, monthly_cap_micro_usd = ? WHERE plan = ?',
    ).run(dailyCapMicroUsd, monthlyCapMicroUsd, plan);
  };
  const setUserPlan = (userId: number, plan: string) => {
    db.prepare('UPDATE users SET subscription_plan = ?, plan = ? WHERE id = ?').run(plan, plan, userId);
  };
  const reset = () => {
    const tx = db.transaction(() => {
      db.exec('DELETE FROM model_usage');
      db.exec('DELETE FROM usage_reservations');
      db.exec('DELETE FROM usage_budgets');
      db.exec('DELETE FROM leads');
      db.exec('DELETE FROM client_workspaces');
      db.exec('DELETE FROM sessions');
      db.exec('DELETE FROM users');
      // Restore the seeded caps so a cap mutated by one test cannot leak.
      const upsert = db.prepare(
        'INSERT INTO plan_budgets (plan, daily_cap_micro_usd, monthly_cap_micro_usd, enabled) VALUES (@plan, @daily, @monthly, 1) ON CONFLICT(plan) DO UPDATE SET daily_cap_micro_usd = excluded.daily_cap_micro_usd, monthly_cap_micro_usd = excluded.monthly_cap_micro_usd, enabled = 1',
      );
      for (const plan of DEFAULT_PLAN_BUDGETS) {
        upsert.run({ plan: plan.plan, daily: plan.dailyCapMicroUsd, monthly: plan.monthlyCapMicroUsd });
      }
    });
    tx();
  };

  reset();

  return {
    app: server.app,
    dbPath,
    db,
    ledgerRows,
    usageBudget,
    setPlanCap,
    setUserPlan,
    reset,
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}