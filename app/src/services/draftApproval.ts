/**
 * draftApproval.ts — the LeadJin draft approval ladder (F4).
 *
 * Nothing leaves on a sequence enrolment alone: a draft is written first, a
 * person approves it, and only an APPROVED draft may be sent. Every failure
 * mode (no row, PENDING, REJECTED) fails closed.
 *
 * Synchronous better-sqlite3 helpers over an existing Database handle. Note:
 * `db.exec` here is SQLite DDL execution, not child_process.
 */

import type Database from 'better-sqlite3';

export type DraftStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface CreateDraftInput {
  emailQueueId: number;
  leadId?: string | null;
  userId?: number | null;
  subject?: string | null;
  body?: string | null;
}

export interface DraftApprovalRow {
  id: number;
  email_queue_id: number;
  lead_id: string | null;
  user_id: number | null;
  subject: string | null;
  body: string | null;
  status: DraftStatus;
  reason: string | null;
  approver: string | null;
  created_at: string;
  updated_at: string;
}

export interface ApprovalGate {
  allowed: boolean;
  reason: string;
  status?: DraftStatus;
}

type Db = Database.Database;

export function ensureApprovalTable(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS draft_approvals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email_queue_id INTEGER NOT NULL UNIQUE,
      lead_id TEXT,
      user_id INTEGER,
      subject TEXT,
      body TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
      reason TEXT,
      approver TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_draft_approvals_queue ON draft_approvals (email_queue_id);
    CREATE INDEX IF NOT EXISTS idx_draft_approvals_status ON draft_approvals (status);
  `);
}

function rowById(db: Db, id: number): DraftApprovalRow | null {
  const row = db.prepare('SELECT * FROM draft_approvals WHERE id = ?').get(id) as
    | DraftApprovalRow
    | undefined;
  return row ?? null;
}

/** Write a PENDING draft for a queue row. A second call keeps the first row. */
export function createDraft(db: Db, input: CreateDraftInput): DraftApprovalRow {
  ensureApprovalTable(db);
  const existing = db
    .prepare('SELECT id FROM draft_approvals WHERE email_queue_id = ?')
    .get(input.emailQueueId) as { id: number } | undefined;
  if (existing) {
    const row = rowById(db, existing.id);
    if (row) return row;
  }
  const info = db
    .prepare(
      `INSERT INTO draft_approvals (email_queue_id, lead_id, user_id, subject, body, status)
       VALUES (?, ?, ?, ?, ?, 'PENDING')`,
    )
    .run(
      input.emailQueueId,
      input.leadId ?? null,
      input.userId ?? null,
      input.subject ?? null,
      input.body ?? null,
    );
  const created = rowById(db, Number(info.lastInsertRowid));
  if (!created) throw new Error('draft_approvals insert did not return a row');
  return created;
}

export function listPendingApprovals(db: Db, userId?: number | null): DraftApprovalRow[] {
  ensureApprovalTable(db);
  const sql =
    typeof userId === 'number'
      ? "SELECT * FROM draft_approvals WHERE status = 'PENDING' AND user_id = ? ORDER BY id"
      : "SELECT * FROM draft_approvals WHERE status = 'PENDING' ORDER BY id";
  return (typeof userId === 'number'
    ? db.prepare(sql).all(userId)
    : db.prepare(sql).all()) as DraftApprovalRow[];
}

export function approveDraft(db: Db, id: number, userId: number, approver: string): DraftApprovalRow {
  ensureApprovalTable(db);
  const owner = db.prepare('SELECT user_id FROM draft_approvals WHERE id = ?').get(id) as
    | { user_id: number | null }
    | undefined;
  if (!owner || owner.user_id !== userId) throw new Error(`Draft ${id} not found`);
  const info = db
    .prepare(
      `UPDATE draft_approvals
          SET status = 'APPROVED', approver = ?, reason = NULL, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND user_id = ? AND status = 'PENDING'`,
    )
    .run(approver, id, userId);
  if (info.changes !== 1) throw new Error(`Draft ${id} is not pending`);
  const row = rowById(db, id);
  if (!row) throw new Error(`Draft ${id} not found`);
  return row;
}

export function rejectDraft(db: Db, id: number, userId: number, reason: string): DraftApprovalRow {
  ensureApprovalTable(db);
  const owner = db.prepare('SELECT user_id FROM draft_approvals WHERE id = ?').get(id) as
    | { user_id: number | null }
    | undefined;
  if (!owner || owner.user_id !== userId) throw new Error(`Draft ${id} not found`);
  const info = db
    .prepare(
      `UPDATE draft_approvals
          SET status = 'REJECTED', reason = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND user_id = ? AND status = 'PENDING'`,
    )
    .run(reason, id, userId);
  if (info.changes !== 1) throw new Error(`Draft ${id} is not pending`);
  const row = rowById(db, id);
  if (!row) throw new Error(`Draft ${id} not found`);
  return row;
}

/** True only for an APPROVED draft. No row, PENDING or REJECTED all read false. */
export function isApproved(db: Db, emailQueueId: number): boolean {
  return approvalGate(db, emailQueueId).allowed;
}

/** The predicate the send path calls. Fails closed on every state but APPROVED. */
export function approvalGate(db: Db, emailQueueId: number): ApprovalGate {
  ensureApprovalTable(db);
  const row = db
    .prepare('SELECT status FROM draft_approvals WHERE email_queue_id = ?')
    .get(emailQueueId) as { status: DraftStatus } | undefined;
  if (!row) return { allowed: false, reason: 'no_draft_recorded' };
  if (row.status === 'APPROVED') return { allowed: true, reason: 'approved', status: row.status };
  if (row.status === 'REJECTED') return { allowed: false, reason: 'rejected', status: row.status };
  return { allowed: false, reason: 'awaiting_person', status: row.status };
}
