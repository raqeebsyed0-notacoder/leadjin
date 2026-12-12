/**
 * AgentMail transport for LeadJin system mail.
 *
 * Credential resolution, in order, at every call (never cached):
 *   1. When a (db, tenantId) pair is supplied, that tenant's mail credential
 *      from integration_credentials (provider 'agentmail', then 'default').
 *      A tenant row that exists but is incomplete is an error, never a
 *      silent fallthrough to another mailbox. Undecryptable rows propagate
 *      the typed credential error.
 *   2. The system-mail environment configuration main has always used:
 *      AGENTMAIL_API_KEY + AGENTMAIL_INBOX_ID (read at call time), with
 *      AGENTMAIL_BASE_URL defaulting to https://api.agentmail.to.
 *
 * Step 2 is the system-mail environment configuration main has always used:
 * AGENTMAIL_API_KEY + AGENTMAIL_INBOX_ID (read at call time), with
 * AGENTMAIL_BASE_URL defaulting to https://api.agentmail.to.
 *
 * A tenant with no mail row falls through to step 2; a tenant with a row
 * uses it and never the env key. resolveMailTransport() applies the same
 * order to the SMTP default — tenant credential, then SMTP, then step 2 — so
 * a tenant's own mailbox is never replaced by the process SMTP default.
 *
 * The key is never logged or included in error messages.
 */
import type Database from 'better-sqlite3';
import { resolveCredential, MissingIntegrationCredentialError } from './integrationCredentials.js';

export type AgentMailSendResult = { message_id: string; thread_id: string };

export type AgentMailSendInput = {
  to: string | string[];
  subject: string;
  text: string;
  html?: string;
};

export class AgentMailError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly transport = 'agentmail' as const;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'AgentMailError';
    this.status = status;
    this.code = code;
  }
}

type MailConfig = { apiKey: string; inboxId: string; baseUrl: string };

/** Env (system mail) configuration, read at call time. */
function envConfig(): MailConfig | null {
  const apiKey = process.env.AGENTMAIL_API_KEY?.trim();
  const inboxId = process.env.AGENTMAIL_INBOX_ID?.trim();
  if (!apiKey || !inboxId) return null;
  const baseUrl = (process.env.AGENTMAIL_BASE_URL || 'https://api.agentmail.to').replace(/\/+$/, '');
  return { apiKey, inboxId, baseUrl };
}

/**
 * Whether AgentMail will carry a send for this tenant, or for the process
 * when no tenant is given.
 *
 * Resolution mirrors the send path exactly: the tenant's mail credential
 * (provider 'agentmail', then 'default') wins when the tenant has one; a
 * tenant with no mail row falls back to the process env default; nothing
 * configured is false. A tenant row that exists but is incomplete or
 * undecryptable throws rather than answering false — the send path fails
 * closed on that condition, and a "no" here would silently move the send to
 * another mailbox.
 */
export function agentMailConfigured(db?: Database.Database, tenantId?: number): boolean {
  if (db !== undefined && tenantId !== undefined) {
    if (resolveMailConfigForTenant(db, tenantId) !== null) return true;
  }
  return envConfig() !== null;
}

export type MailTransportKind = 'smtp' | 'agentmail';

/**
 * Choose the transport for a system-mail send for one tenant.
 *
 * Order: the tenant's own AgentMail mailbox, then SMTP, then the process
 * env default. A tenant credential beats SMTP because the send path would
 * use that credential anyway and SMTP would silently mail from a different
 * sender. With no tenant (or a tenant with no mail row) the process
 * defaults apply in the same order the send path uses.
 *
 * Throws (rather than returning null) when the tenant has a mail row that
 * is incomplete or undecryptable: that is a configuration error, not a
 * transport choice, and the caller must fail the queue row instead of
 * sending elsewhere.
 */
export function resolveMailTransport(
  db: Database.Database | undefined,
  tenantId: number | undefined,
  smtpConfigured: boolean,
): MailTransportKind | null {
  if (db !== undefined && tenantId !== undefined) {
    if (resolveMailConfigForTenant(db, tenantId) !== null) return 'agentmail';
  }
  if (smtpConfigured) return 'smtp';
  if (agentMailConfigured(db, tenantId)) return 'agentmail';
  return null;
}

/** Check whether the tenant has a mail credential the send path would use. */
export function agentMailHasCredential(db: Database.Database, tenantId: number): boolean {
  return resolveMailConfigForTenant(db, tenantId) !== null;
}

/**
 * Resolve a tenant's mail config. Null means the tenant has no mail row in
 * either provider (caller may use system env mail). An incomplete row
 * throws not_configured; a decryption failure propagates typed.
 */
function resolveMailConfigForTenant(db: Database.Database, tenantId: number): MailConfig | null {
  for (const provider of ['agentmail', 'default'] as const) {
    let credential: ReturnType<typeof resolveCredential>;
    try {
      credential = resolveCredential(db, tenantId, 'mail', { provider });
    } catch (error) {
      if (error instanceof MissingIntegrationCredentialError) continue;
      throw error;
    }
    const apiKey = String(credential.secret ?? '').trim();
    const meta = credential.meta as { inboxId?: string; baseUrl?: string };
    const inboxId = String(meta.inboxId ?? '').trim();
    if (!apiKey || !inboxId) {
      throw new AgentMailError(
        0,
        'AgentMail transport is not configured: no mail credential for this tenant (credential row is incomplete: apiKey/inboxId missing)',
        'not_configured',
      );
    }
    const baseUrl = (meta.baseUrl || 'https://api.agentmail.to').replace(/\/+$/, '');
    return { apiKey, inboxId, baseUrl };
  }
  return null;
}

function resolveConfig(db: Database.Database | undefined, tenantId: number | undefined): MailConfig | null {
  if (db && tenantId !== undefined) {
    const tenantCfg = resolveMailConfigForTenant(db, tenantId);
    if (tenantCfg) return tenantCfg;
  }
  return envConfig();
}

/** Send via AgentMail. Accepts the main-era (input) form and the L7.5 (db, tenantId, input) form. */
export async function sendViaAgentMail(input: AgentMailSendInput): Promise<AgentMailSendResult>;
export async function sendViaAgentMail(
  db: Database.Database,
  tenantId: number,
  input: AgentMailSendInput,
): Promise<AgentMailSendResult>;
export async function sendViaAgentMail(
  dbOrInput: Database.Database | AgentMailSendInput,
  tenantIdOrInput?: number | AgentMailSendInput,
  maybeInput?: AgentMailSendInput,
): Promise<AgentMailSendResult> {
  const hasTenantArgs = maybeInput !== undefined;
  const db = hasTenantArgs ? (dbOrInput as Database.Database) : undefined;
  const tenantId = hasTenantArgs ? (tenantIdOrInput as number) : undefined;
  const input = hasTenantArgs ? maybeInput : (dbOrInput as AgentMailSendInput);

  const cfg = resolveConfig(db, tenantId);
  if (!cfg) {
    throw new AgentMailError(
      0,
      hasTenantArgs
        ? 'AgentMail transport is not configured: no mail credential for this tenant and AGENTMAIL_API_KEY/AGENTMAIL_INBOX_ID are not set'
        : 'AgentMail transport is not configured: AGENTMAIL_API_KEY and AGENTMAIL_INBOX_ID must both be set.',
      'not_configured',
    );
  }

  const replyTo = process.env.MAIL_REPLY_TO?.trim() || process.env.SMTP_FROM?.trim() || undefined;
  const body: Record<string, unknown> = {
    to: input.to,
    subject: input.subject,
    text: input.text,
  };
  if (input.html) body.html = input.html;
  if (replyTo) body.reply_to = replyTo;

  const res = await fetch(`${cfg.baseUrl}/v0/inboxes/${encodeURIComponent(cfg.inboxId)}/messages/send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    let code: string | undefined;
    let detail = '';
    try {
      const payload = (await res.json()) as { code?: string; message?: string; error?: string };
      code = payload?.code;
      detail = payload?.message || payload?.error || '';
    } catch {
      // Non-JSON error body: keep the status, no code to surface.
    }
    throw new AgentMailError(
      res.status,
      `AgentMail send failed with HTTP ${res.status}${code ? ` (${code})` : ''}${detail ? `: ${detail}` : ''}`,
      code
    );
  }

  const data = (await res.json()) as Partial<AgentMailSendResult>;
  if (!data?.message_id) {
    throw new AgentMailError(res.status, 'AgentMail send returned no message_id', 'invalid_response');
  }
  return { message_id: data.message_id, thread_id: data.thread_id ?? '' };
}