/**
 * emailSend.ts — the one choke point every queued outbound send passes through.
 *
 * sendQueueRow is the only production path to a transport:
 *   1. resolve the tenant and run the full gate (opt-out -> suppression -> PDPL)
 *   2. on refusal: persist a BLOCKED_* status + audit event, return a typed
 *      denial, and never call a transport
 *   3. on allow: dispatch exactly one transport, mark SENT, log EMAIL_SENT
 *
 * A transport failure is returned as {status:'failed'} and leaves the row
 * PENDING so the existing attempt counter / FAILED rule still applies; it is
 * not a refusal and must not be blocked.
 */

import type Database from 'better-sqlite3';

import {
  assertEmailSendable,
  blockQueueRow,
  isEmailSendDenial,
  resolveTenantId,
  type EmailSendDenial,
} from './emailSendGate.js';

export interface QueueRow {
  id: number;
  lead_id: string | null;
  user_id: number | null;
  to_email: string;
  subject: string;
  body: string;
  access_token?: string | null;
  refresh_token?: string | null;
  user_email?: string | null;
}

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Pre-encoded RFC 822 for the Gmail API; when present, gmail uses it. */
  raw?: string;
}

export interface EmailTransports {
  sendSmtp: (message: MailMessage) => Promise<void>;
  sendAgentMail: (
    db: Database.Database,
    tenantId: number | undefined,
    message: MailMessage,
  ) => Promise<{ message_id: string; thread_id: string }>;
  sendGmail: (message: MailMessage) => Promise<void>;
}

export type SendMode = 'smtp' | 'agentmail' | 'gmail';

export interface SendQueueRowOptions {
  transports: EmailTransports;
  mode: SendMode;
  optOutKey?: string;
  pdpl?: 'apply' | 'skip';
  resolveTenant?: (userId: number | null) => number | undefined;
  /** Build the final text/html (or raw MIME) from the queue row. */
  render?: (row: QueueRow) => { text: string; html?: string; raw?: string };
  logActivity?: (
    leadId: string | null,
    userId: number | null,
    type: string,
    description: string,
  ) => void;
}

export type SendQueueRowOutcome =
  | { status: 'sent'; transport: SendMode; messageId?: string }
  | { status: 'blocked'; denial: EmailSendDenial }
  | {
      status: 'failed';
      error: string;
      /** HTTP status of a typed transport error (e.g. AgentMailError), when present. */
      transportStatus?: number;
      /** Machine code of a typed transport error (e.g. 'validation_error'), when present. */
      transportCode?: string;
    };

const stripTags = (html: string): string =>
  html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

const defaultRender = (row: QueueRow) => ({
  text: stripTags(row.body),
  html: row.body,
});

export async function sendQueueRow(
  db: Database.Database,
  row: QueueRow,
  options: SendQueueRowOptions,
): Promise<SendQueueRowOutcome> {
  const tenantId = options.resolveTenant
    ? options.resolveTenant(row.user_id)
    : resolveTenantId(db, row.user_id);

  const check = assertEmailSendable(db, {
    db,
    email: row.to_email,
    tenantId,
    leadId: row.lead_id ?? undefined,
    optOutKey: options.optOutKey,
    pdpl: options.pdpl ?? 'apply',
  });

  if (isEmailSendDenial(check)) {
    blockQueueRow(db, row.id, check, `queue:${options.mode}`);
    return { status: 'blocked', denial: check };
  }

  const rendered = (options.render ? options.render(row) : defaultRender(row)) as {
    text: string;
    html?: string;
    raw?: string;
  };
  const message: MailMessage = {
    to: row.to_email,
    subject: row.subject,
    text: rendered.text,
    html: rendered.html,
    raw: rendered.raw,
  };

  try {
    if (options.mode === 'gmail') {
      if (!message.raw) throw new Error('gmail transport requires a raw MIME message');
      await options.transports.sendGmail(message);
    } else if (options.mode === 'agentmail') {
      const sent = await options.transports.sendAgentMail(db, tenantId, message);
      db.prepare(
        "UPDATE email_queue SET status = 'SENT', sent_at = CURRENT_TIMESTAMP, agentmail_message_id = ? WHERE id = ?",
      ).run(sent.message_id, row.id);
      options.logActivity?.(row.lead_id, row.user_id, 'EMAIL_SENT', `Email sent: ${row.subject}`);
      return { status: 'sent', transport: 'agentmail', messageId: sent.message_id };
    } else {
      await options.transports.sendSmtp(message);
    }

    db.prepare("UPDATE email_queue SET status = 'SENT', sent_at = CURRENT_TIMESTAMP WHERE id = ?").run(row.id);
    options.logActivity?.(row.lead_id, row.user_id, 'EMAIL_SENT', `Email sent: ${row.subject}`);
    return { status: 'sent', transport: options.mode };
  } catch (error: unknown) {
    // Transport failure: leave PENDING for the existing retry/FAILED logic.
    // Preserve a typed transport error's status/code so the caller can still
    // classify a permanent 4xx (recordSendFailure checks instanceof
    // AgentMailError); stringifying alone drops that classification.
    const typed = error as Error & { status?: unknown; code?: unknown };
    return {
      status: 'failed',
      error: String(typed?.message ?? error),
      ...(typeof typed?.status === 'number' ? { transportStatus: typed.status } : {}),
      ...(typeof typed?.code === 'string' ? { transportCode: typed.code } : {}),
    };
  }
}