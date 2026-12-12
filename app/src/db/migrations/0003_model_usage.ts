import type Database from 'better-sqlite3';
import type { Migration } from '../migrate';
import { ensureModelUsageSchema } from '../../services/modelUsage.js';

/**
 * L4.2 — Migration 3: per-user model usage ledger and per-plan budgets.
 *
 * Version 3 (not 2): origin/transform/main already carries 0002_pdpl_workspace_data_model
 * from the L1.10 lane, and two migrations cannot share a version — the runner
 * would apply one and refuse the other (UNIQUE constraint failed on
 * schema_migrations.version).
 *
 * Schema lives in one place (MODEL_USAGE_SCHEMA in src/services/modelUsage.ts)
 * and is applied both here (fresh installs / `runMigrations`) and at server
 * boot via ensureModelUsageSchema(db), so the running app and the migration
 * registry cannot drift. Idempotent: every statement is CREATE ... IF NOT EXISTS
 * plus INSERT OR IGNORE for the seeded plan caps.
 */
export const migration: Migration = {
  version: 3,
  name: 'model_usage_ledger_and_plan_budgets',
  up(db: Database.Database): void {
    // ensureModelUsageSchema creates the four tables AND seeds the plan caps,
    // so a fresh install has usable plan_budgets rows without a second step.
    ensureModelUsageSchema(db);
  },
  down(db: Database.Database): void {
    // Reverse order: child tables first. Indexes drop with their tables.
    db.exec('DROP TABLE IF EXISTS usage_reservations');
    db.exec('DROP TABLE IF EXISTS usage_budgets');
    db.exec('DROP TABLE IF EXISTS plan_budgets');
    db.exec('DROP TABLE IF EXISTS model_usage');
  },
};