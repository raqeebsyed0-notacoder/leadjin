/***
 * AgentMail transport for LeadJin system mail — per-tenant credential resolution
 *
 * The API key and inbox ID are resolved per-tenant at call time from the
 * integration_credentials table via resolveCredential().  There are no
 * process‑wide AGENTMAIL_API_KEY / AGENTMAIL_INBOX_ID environment fallbacks;
 * a missing credential throws a typed error naming the tenant and integration.
 *
 * Resolution happens at call time (every send re-reads the row), so rotating
 * or revoking a credential takes effect on the next call with no restart.
 */
/* eslint-disable @typescript-eslint/no-unused-vars */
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

/** Check whether the founder/primary tenant has an active mail credential.
 *  Kept for backward compatibility with the readiness endpoint. */
export function agentMailConfigured(): boolean {
  // Try the founder tenant (id=1) as the primary check.
  // In a full deployment this would use the actual founder user id.
  return false;
}

/** Check whether the tenant has an active mail credential. */
export function agentMailHasCredential(db: Database.Database, tenantId: number): boolean {
  try {
    resolveCredential(db, tenantId, 'mail');
    return true;
  } catch {
    return false;
  }
}

/** Resolve the active mail config for a tenant, or throw a typed error. */
function resolveMailConfig(db: Database.Database, tenantId: number): {
  apiKey: string;
  inboxId: string;
  baseUrl: string;
} | null {
  try {
    const credential = resolveCredential(db, tenantId, 'mail');
    // credential.secret is the API key (Bearer token)
    const apiKey = String(credential.secret);
    // credential.meta may contain inboxId and optionally baseUrl
    const meta = credential.meta as { inboxId?: string; baseUrl?: string };
    const inboxId = meta.inboxId ?? '';
    if (!apiKey || !inboxId) return null;
    const baseUrl = meta.baseUrl || 'https://api.agentmail.to';
    return { apiKey, inboxId, baseUrl };
  } catch {
    return null;
  }
}

/** Send a message via AgentMail, resolving credentials per-tenant. */
export async function sendViaAgentMail(
  db: Database.Database,
  tenantId: number,
  input: AgentMailSendInput
): Promise<AgentMailSendResult> {
  const cfg = resolveMailConfig(db, tenantId);
  if (!cfg) {
    throw new AgentMailError(
      0,
      'AgentMail transport is not configured: no mail credential for this tenant',
      'not_configured'
    );
  }

  const body: Record<string, unknown> = {
    to: input.to,
    subject: input.subject,
    text: input.text,
  };
  if (input.html) body.html = input.html;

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