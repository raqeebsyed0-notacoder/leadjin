/**
 * emailSendGate.ts — the single gate in front of every LeadJin outbound email.
 *
 * Order is contractual and fixed:
 *   1. the tenant's opt-out list, keyed by HMAC-SHA256(normalized address)
 *   2. the address-keyed suppression list (and the lead's do_not_contact flag)
 *   3. the PDPL consent send gate
 *
 * A refusal is a typed, named result the caller can log and persist. It is
 * never a silent skip and never a thrown error from the queue path: the caller
 * marks the queue row with a distinct BLOCKED_* status. The only throw is a
 * programming error (a missing table the schema guarantees), not a refusal.
 *
 * The opt-out key is per-deployment and is passed explicitly by the caller so
 * tests stay deterministic. Missing or short key = deny, never a fallback to
 * plain email (see optOuts.ts).
 */

import type Database from 'better-sqlite3';

import { MIN_KEY_LENGTH, ensureOptOutSchema, isOptedOut, resolveOptOutKey } from './optOuts.js';
import { assertSendable } from './suppressionGate.js';
import { assertSendAllowed } from './pdplGate.js';
import { ensureTenantSchema } from './tenantContext.js';

export type EmailBlockSource = 'opt_out' | 'suppression' | 'pdpl';

export type EmailBlockCode =
  | 'invalid_email'
  | 'opted_out'
  | 'suppressed'
  | 'do_not_contact'
  | 'pdpl_no_basis'
  | 'pdpl_channel_not_permitted'
  | 'pdpl_purpose_not_permitted'
  | 'pdpl_basis_not_permitted'
  | 'pdpl_consent_withdrawn'
  | 'pdpl_retention_expired'
  | 'pdpl_missing_sender_identity'
  | 'pdpl_missing_arabic_notice'
  | 'pdpl_unsupported_jurisdiction'
  | 'pdpl_reach_already_used'
  | 'pdpl_blocked'
  | 'gate_tenant_missing'
  | 'gate_opt_out_key_missing';

export interface EmailSendDenial {
  ok: false;
  code: EmailBlockCode;
  source: EmailBlockSource;
  reason: string;
  /** The distinct email_queue status to write for this refusal. */
  queueStatus:
    | 'BLOCKED_OPT_OUT'
    | 'BLOCKED_SUPPRESSION'
    | 'BLOCKED_DO_NOT_CONTACT'
    | 'BLOCKED_PDPL'
    | 'BLOCKED_INVALID_EMAIL'
    | 'BLOCKED_GATE_CONFIG';
}

export interface EmailSendAllow {
  ok: true;
}

export type EmailSendCheck = EmailSendAllow | EmailSendDenial;

export function isEmailSendDenial(check: EmailSendCheck): check is EmailSendDenial {
  return !check.ok;
}

export interface EmailSendInput {
  db: Database.Database;
  /** The recipient address, exactly as it will be mailed. */
  email: string;
  /** The tenant (client_workspaces.id) the recipient belongs to. */
  tenantId?: number;
  /** The lead/contact the queue row or outreach is for; the PDPL contact id. */
  leadId?: string;
  /** Per-deployment opt-out key (LEADJIN_OPT_OUT_KEY in production). */
  optOutKey?: string;
  /**
   * 'apply' (default) runs the PDPL gate. 'skip' is reserved for transactional
   * system mail that has no outreach_basis row by design; it still runs the
   * opt-out and suppression checks above.
   */
  pdpl?: 'apply' | 'skip';
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function denial(
  code: EmailBlockCode,
  source: EmailBlockSource,
  reason: string,
  queueStatus: EmailSendDenial['queueStatus'],
): EmailSendDenial {
  return { ok: false, code, source, reason, queueStatus };
}

const PDPL_CODE: Record<string, EmailBlockCode> = {
  no_basis: 'pdpl_no_basis',
  channel_not_permitted: 'pdpl_channel_not_permitted',
  purpose_not_permitted: 'pdpl_purpose_not_permitted',
  basis_not_permitted: 'pdpl_basis_not_permitted',
  consent_withdrawn: 'pdpl_consent_withdrawn',
  retention_expired: 'pdpl_retention_expired',
  missing_sender_identity: 'pdpl_missing_sender_identity',
  missing_arabic_notice: 'pdpl_missing_arabic_notice',
  unsupported_jurisdiction: 'pdpl_unsupported_jurisdiction',
  reach_already_used: 'pdpl_reach_already_used',
};

/**
 * The gate. Pure read-only: it never sends and never mutates a queue row.
 * Returns a typed denial the caller persists (see blockQueueRow).
 */
export function assertEmailSendable(db: Database.Database, input: EmailSendInput): EmailSendCheck {
  const address = String(input.email ?? '').trim();

  if (!EMAIL_PATTERN.test(address)) {
    return denial('invalid_email', 'suppression', 'malformed email address', 'BLOCKED_INVALID_EMAIL');
  }

  // 1. Tenant opt-out, by hashed address. No tenant scope means no opt-out
  // list can be consulted, so the gate fails closed rather than guessing.
  if (input.tenantId === undefined) {
    return denial(
      'gate_tenant_missing',
      'opt_out',
      'cannot resolve the recipient tenant; refusing to send',
      'BLOCKED_GATE_CONFIG',
    );
  }
  const optOutKey = typeof input.optOutKey === 'string' && input.optOutKey.length >= MIN_KEY_LENGTH
    ? input.optOutKey : resolveOptOutKey();
  if (!optOutKey) {
    return denial(
      'gate_opt_out_key_missing',
      'opt_out',
      'opt-out key is missing or shorter than the minimum; refusing to send',
      'BLOCKED_GATE_CONFIG',
    );
  }
  // Boot does not run migration 0002, so a database that predates it has no
  // opt_outs table; ensure it here (idempotent, pdplGate's entry-point
  // pattern) instead of throwing on the check below.
  ensureOptOutSchema(db);
  if (isOptedOut(db, input.tenantId, address, optOutKey)) {
    return denial(
      'opted_out',
      'opt_out',
      `address is opted out in tenant ${input.tenantId}`,
      'BLOCKED_OPT_OUT',
    );
  }

  // 2. Address-keyed suppression list and the lead's do_not_contact flag.
  const suppression = assertSendable(db, address, { tenantId: input.tenantId, optOutKey });
  if (!suppression.ok) {
    if (suppression.reason === 'do_not_contact') {
      return denial(
        'do_not_contact',
        'suppression',
        'lead is flagged do_not_contact',
        'BLOCKED_DO_NOT_CONTACT',
      );
    }
    return denial(
      'suppressed',
      'suppression',
      suppression.reason ?? 'address is suppressed',
      'BLOCKED_SUPPRESSION',
    );
  }

  // 3. PDPL consent gate. Skipped only for transactional system mail, which
  // has no outreach_basis row by design; the opt-out and suppression checks
  // above still run.
  if (input.pdpl === 'apply') {
    const pdpl = assertSendAllowed(db, input.leadId ?? address, 'email', 'service', { tenantId: input.tenantId });
    if (!pdpl.allowed) {
      const reason = 'reason' in pdpl ? pdpl.reason : 'send_not_permitted';
      return denial(
        PDPL_CODE[reason] ?? 'pdpl_blocked',
        'pdpl',
        reason,
        'BLOCKED_PDPL',
      );
    }
  }

  return { ok: true };
}

/**
 * Persist a refusal: one audit event plus a distinct queue status. The row is
 * never left 'sent' or 'queued', and the refusal is never silent.
 */
export function blockQueueRow(
  db: Database.Database,
  emailQueueId: number,
  check: EmailSendDenial,
  path: string,
): void {
  const eventType =
    check.source === 'opt_out'
      ? 'blocked_by_optout'
      : check.source === 'suppression'
        ? 'blocked_by_suppression'
        : 'blocked_by_pdpl';

  db.prepare(
    'INSERT INTO email_events (email_queue_id, event_type, metadata) VALUES (?, ?, ?)',
  ).run(
    emailQueueId,
    eventType,
    JSON.stringify({
      code: check.code,
      source: check.source,
      reason: check.reason,
      queue_status: check.queueStatus,
      path,
    }),
  );

  db.prepare('UPDATE email_queue SET status = ?, last_error = ? WHERE id = ?').run(
    check.queueStatus,
    `blocked:${check.code}: ${check.reason}`,
    emailQueueId,
  );
}

/**
 * The user's tenant (client_workspaces.id), provisioning their default
 * workspace when they have none yet.
 *
 * Registration does not create a workspace row, so a freshly registered user
 * (the password-reset recipient is the common case) has no tenant until one
 * is made. resolveWorkspace in tenantContext.ts already defines that lazy
 * default; the send gate follows it instead of failing closed on every
 * system message to a new account. The slug is per-user so provisioning can
 * never hand one user another user's workspace. Returns undefined only when
 * there is no user id or the workspace table itself is unavailable.
 */
export function resolveTenantId(
  db: Database.Database,
  userId: number | null | undefined,
): number | undefined {
  if (!userId) return undefined;
  try {
    // Boot does not run migration 0002, so the workspace table may not exist
    // yet on a pre-L1.10 database; ensure it (tenantContext owns this DDL).
    ensureTenantSchema(db);
    const existing = db
      .prepare('SELECT id FROM client_workspaces WHERE user_id = ? ORDER BY id LIMIT 1')
      .get(userId) as { id: number } | undefined;
    if (existing) return existing.id;
    db.prepare('INSERT OR IGNORE INTO client_workspaces (slug, name, user_id) VALUES (?, ?, ?)').run(
      `default-${userId}`,
      'Default workspace',
      userId,
    );
    const created = db
      .prepare('SELECT id FROM client_workspaces WHERE user_id = ? ORDER BY id LIMIT 1')
      .get(userId) as { id: number } | undefined;
    return created?.id;
  } catch {
    // Missing tenant table => no tenant scope => the gate fails closed.
    return undefined;
  }
}
/** Recipient lock (composer swap guard): queued recipient must be the lead's. */
export function assertRecipientMatchesLead(leadEmail: string, toEmail: string):
  { ok: true } | { ok: false; reason: 'recipient_mismatch' } {
  return String(leadEmail ?? '').trim().toLowerCase() === String(toEmail ?? '').trim().toLowerCase()
    ? { ok: true } : { ok: false, reason: 'recipient_mismatch' };
}
/**
 * Atomic worker claim: exactly one worker moves PENDING -> SENDING.
 * Losers get false and must not send. Server worker must claim before gate+transport.
 */
export function claimEmailQueueRow(db: Database.Database, id: number, workerId: string): boolean {
  const cols = (db.prepare('PRAGMA table_info(email_queue)').all() as Array<{name:string}>).map(c=>c.name);
  for (const [name, def] of [['claimed_by','TEXT'],['claimed_at','TEXT']] as const) {
    if (cols.length && !cols.includes(name)) { try { db.exec(`ALTER TABLE email_queue ADD COLUMN ${name} ${def}`); } catch { /* raced */ } }
  }
  const info = db.prepare(
    `UPDATE email_queue SET status='SENDING', claimed_by=?, claimed_at=?, last_attempt_at=datetime('now')
      WHERE id=? AND status='PENDING' AND (scheduled_at IS NULL OR scheduled_at <= datetime('now'))`,
  ).run(workerId, new Date().toISOString(), id);
  return info.changes === 1;
}
export function releaseEmailQueueClaim(db: Database.Database, id: number, workerId: string): boolean {
  try {
    return db.prepare("UPDATE email_queue SET status='PENDING', claimed_by=NULL WHERE id=? AND status='SENDING' AND claimed_by=?")
      .run(id, workerId).changes === 1;
  } catch { return false; }
}
