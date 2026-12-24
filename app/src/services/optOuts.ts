/**
 * L1.10 — minimal hashed opt-out list (D7).
 *
 * Stores only a keyed hash of the normalized address, per tenant. No address,
 * no name, no reason, no free text: the list is minimal by construction, and
 * a database leak cannot be turned back into a mailing list without the key.
 *
 * The key is per-deployment (LEADJIN_OPT_OUT_KEY in production) and is passed
 * explicitly by callers so tests stay deterministic. Missing or short key =
 * throw (fail closed), never a fallback to plain email.
 */

import { createHmac } from 'node:crypto';
import type Database from 'better-sqlite3';

export const MIN_KEY_LENGTH = 16;

/** Idempotent schema ensure, mirroring migration 0002's opt_outs DDL. */
export function ensureOptOutSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS opt_outs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      email_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (tenant_id, email_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_opt_outs_tenant ON opt_outs (tenant_id);
  `);
}

export function normalizeEmail(email: string): string {
  return String(email ?? '').trim().toLowerCase();
}

export function hashEmail(email: string, key: string): string {
  if (typeof key !== 'string' || key.length < MIN_KEY_LENGTH) {
    throw new Error(`opt-out key must be at least ${MIN_KEY_LENGTH} characters`);
  }
  return createHmac('sha256', key).update(normalizeEmail(email)).digest('hex');
}

export interface OptOutResult {
  inserted: boolean;
  emailHash: string;
}

/** Add an address to the tenant's opt-out list. Idempotent. */
export function optOut(
  db: Database.Database,
  tenantId: number,
  email: string,
  key: string,
): OptOutResult {
  const emailHash = hashEmail(email, key);
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO opt_outs (tenant_id, email_hash) VALUES (?, ?)`,
    )
    .run(tenantId, emailHash);
  return { inserted: info.changes > 0, emailHash };
}

export function isOptedOut(
  db: Database.Database,
  tenantId: number,
  email: string,
  key: string,
): boolean {
  const row = db
    .prepare('SELECT 1 AS hit FROM opt_outs WHERE tenant_id = ? AND email_hash = ? LIMIT 1')
    .get(tenantId, hashEmail(email, key)) as { hit: number } | undefined;
  return Boolean(row);
}

export function removeOptOut(
  db: Database.Database,
  tenantId: number,
  email: string,
  key: string,
): boolean {
  const info = db
    .prepare('DELETE FROM opt_outs WHERE tenant_id = ? AND email_hash = ?')
    .run(tenantId, hashEmail(email, key));
  return info.changes > 0;
}

export interface Contactability {
  ok: boolean;
  reason?: 'opted_out';
}

/**
 * The opt-out half of the send gate. Fails closed: an unknown key or an
 * unhashable address throws rather than allowing the send.
 */
export function assertContactable(
  db: Database.Database,
  tenantId: number,
  email: string,
  key: string,
): Contactability {
  if (isOptedOut(db, tenantId, email, key)) return { ok: false, reason: 'opted_out' };
  return { ok: true };
}
/** Env contract (P4-01): the one documented name, presence-only boot report. */
export const OPT_OUT_ENV_KEY = 'LEADJIN_OPT_OUT_KEY';
export function resolveOptOutKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env[OPT_OUT_ENV_KEY];
  return typeof v === 'string' && v.length >= MIN_KEY_LENGTH ? v : undefined;
}
export function optOutBootReport(env: NodeJS.ProcessEnv = process.env): { ok: boolean; key: string; present: boolean; valid: boolean; missing: string[] } {
  const present = typeof env[OPT_OUT_ENV_KEY] === 'string' && env[OPT_OUT_ENV_KEY]!.length > 0;
  const valid = Boolean(resolveOptOutKey(env));
  return { ok: valid, key: OPT_OUT_ENV_KEY, present, valid, missing: valid ? [] : [OPT_OUT_ENV_KEY] };
}
