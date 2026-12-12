/**
 * audit.ts — the single append-only audit mechanism for LeadJin admin and
 * destructive actions (L3.3.1 `mcp_admin_audit`, extended in L9.15 to cover the
 * product's own admin surface and its destructive data operations).
 *
 * One table, one writer, one row per attempt. Every row carries the acting
 * principal (actor_type/actor_id), a stable action name, the target type and
 * id, the outcome, and a timestamp (occurred_at). Refusals carry only the
 * refusal reason: no request body, no payload, no secret. Success rows carry
 * only booleans/ids derived from the outcome.
 *
 * The table is never updated or deleted by any code path: an audit row is
 * evidence, so tampering would defeat it.
 *
 * Transaction guarantee: `runAudited` performs the mutation and the audit
 * insert in one SQLite transaction. If the audit insert fails, the mutation
 * rolls back with it and the error propagates — a destructive action cannot
 * commit without its audit row. Refusals perform no mutation, so their single
 * row is written after the (empty) transaction; a refusal that cannot be
 * recorded throws and the route answers 500 rather than pretending.
 */

import type Database from 'better-sqlite3';

export type AuditActorType = 'admin' | 'credential' | 'operator' | 'user' | 'anonymous';

export type AuditTargetType =
  | 'credential'
  | 'tenant'
  | 'user'
  | 'lead'
  | 'api_key'
  | 'session'
  | 'privacy_request'
  | 'mail_account'
  | 'template'
  | 'quotation'
  | 'proposal'
  | 'service'
  | 'sequence'
  | 'wa_sequence'
  | 'seed'
  | 'workspace'
  | 'oauth_credential';

export type AuditOutcome = 'success' | 'refused';

export interface AdminAuditEntry {
  /** 'admin' for the HTTP operator, 'credential' for the acting principal, 'user' for a product user, 'anonymous' for a pre-auth refusal. */
  actorType: AuditActorType;
  /** 'admin', `credential:<id>`, a user id as text, or 'anonymous'. Never a token or a secret. */
  actorId: string;
  /** Stable action name, e.g. 'admin.plan.set'. */
  action: string;
  targetType: AuditTargetType;
  /** Target id as text. Never a token or a secret. */
  targetId: string;
  outcome: AuditOutcome;
  /** Required when outcome is 'refused'; why the action did not happen. */
  refusalReason?: string;
  /** JSON-serialisable, secret-free context (e.g. `{ already_revoked: false }`). Omitted by default: the default is no payload at all. */
  details?: Record<string, unknown>;
}

/** Create the audit table and its lookup indexes. Idempotent. */
export function ensureMcpAuditSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_admin_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      occurred_at TEXT NOT NULL,
      actor_type TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      outcome TEXT NOT NULL,
      refusal_reason TEXT,
      details TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_admin_audit_target ON mcp_admin_audit (target_type, target_id);
    CREATE INDEX IF NOT EXISTS idx_mcp_admin_audit_occurred ON mcp_admin_audit (occurred_at);
  `);
}

/**
 * Append one audit row. Throws if the write fails: the caller must not report
 * a destructive action as done without its audit record (fail closed).
 */
export function writeAdminAudit(db: Database.Database, entry: AdminAuditEntry): void {
  db.prepare(
    `INSERT INTO mcp_admin_audit
       (occurred_at, actor_type, actor_id, action, target_type, target_id, outcome, refusal_reason, details)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    new Date().toISOString(),
    entry.actorType,
    entry.actorId,
    entry.action,
    entry.targetType,
    entry.targetId,
    entry.outcome,
    entry.refusalReason ?? null,
    entry.details ? JSON.stringify(entry.details) : null,
  );
}

export type AuditedResult<T> = { ok: true; value: T; details?: Record<string, unknown> } | { ok: false; reason: string };

/**
 * Run a destructive action and its success audit row in one transaction.
 *
 * The action must validate before it mutates and return `{ ok: false, reason }`
 * without writing anything when it refuses; otherwise it mutates and returns
 * `{ ok: true, value }`. The audit insert happens after the mutation inside the
 * same transaction, so an audit failure rolls the mutation back and throws.
 *
 * A refused action writes exactly one refusal row (outcome 'refused' and a
 * reason, no details) and no success row.
 */
export function runAudited<T>(
  db: Database.Database,
  entry: Omit<AdminAuditEntry, 'outcome'>,
  action: () => AuditedResult<T>,
): AuditedResult<T> {
  const commit = db.transaction((): AuditedResult<T> => {
    const outcome = action();
    if (!outcome.ok) return outcome;
    writeAdminAudit(db, { ...entry, outcome: 'success', details: outcome.details ?? entry.details });
    return outcome;
  });

  let result: AuditedResult<T>;
  try {
    result = commit();
  } catch (error) {
    // The audit insert failed: the transaction rolled the mutation back and
    // the error propagates, so the caller cannot report success. No row and
    // no change.
    throw error;
  }

  if (result.ok === false) {
    recordRefusal(db, { ...entry, refusalReason: result.reason });
  }
  return result;
}

/** Write the single refusal row for an action that changed nothing. Throws if it cannot be recorded. */
export function recordRefusal(
  db: Database.Database,
  entry: Omit<AdminAuditEntry, 'outcome' | 'refusalReason'> & { refusalReason: string },
): void {
  writeAdminAudit(db, { ...entry, outcome: 'refused' });
}