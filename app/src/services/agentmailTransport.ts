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
 * Step 2 is the contract the transport and worker tests encode, and it is
 * what system mail (password reset) runs on: that mail belongs to the
 * system inbox the env key authenticates as, not to an outreach tenant.
 * L7.5 dropped it, so a configured env transport read as "no mail
 * credential for this tenant" and every configured send failed closed.
 * Per-tenant rows still win when present, so L7.5 tenant mail is unchanged
 * for tenants that have a credential row.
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

/** Whether the env system-mail transport is configured (readiness / routing). */
export function agentMailConfigured(): boolean {
  return envConfig() !== null;
}

/** Check whether the tenant has an active mail credential. */
export function agentMailHasCredential(db: Database.Database, tenantId: number): boolean {
  for (const provider of ['agentmail', 'default'] as const) {
    try {
      resolveCredential(db, tenantId, 'mail', { provider });
      return true;
    } catch (error) {
      if (!(error instanceof MissingIntegrationCredentialError)) return false;
    }
  }
  return false;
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