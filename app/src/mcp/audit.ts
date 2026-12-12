/**
 * audit.ts — append-only audit rows for MCP admin actions (L3.3).
 *
 * Every admin action on the MCP surface writes exactly one row, including
 * refused ones, with the refusal reason. Rows never contain the admin secret
 * or an MCP token: the actor is recorded as 'admin' (HTTP operator), as
 * 'operator' with an explicit id (the CLI revoke, L3.3.1), or as
 * `credential:<id>` (the credential id, not its token), the target is a
 * credential id or tenant id, and details only ever carry booleans derived
 * from the outcome.
 *
 * The table is intentionally not updated or deleted by any code path: a
 * revocation audit is evidence, so tampering would defeat it.
 */

import type Database from 'better-sqlite3';

export type AuditActorType = 'admin' | 'credential' | 'operator';
export type AuditTargetType = 'credential' | 'tenant';
export type AuditOutcome = 'success' | 'refused';

export interface AdminAuditEntry {
  /** 'admin' for HTTP operator actions, 'operator' for the CLI revoke with an
   * explicit operator id, 'credential' when the acting principal is the
   * credential itself. */
  actorType: AuditActorType;
  /** 'admin', or `credential:<id>`. Never a token or a secret. */
  actorId: string;
  /** Stable action name, e.g. 'mcp.admin.credential.revoke'. */
  action: string;
  targetType: AuditTargetType;
  /** Credential id or workspace id, as text. Never a token or a secret. */
  targetId: string;
  outcome: AuditOutcome;
  /** Required when outcome is 'refused'; why the action did not happen. */
  refusalReason?: string;
  /** JSON-serialisable, secret-free context (e.g. `{ already_revoked: false }`). */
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
 * an admin action as done without its audit record (fail closed).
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