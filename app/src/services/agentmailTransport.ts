/**
 * AgentMail transport for LeadJin system mail.
 *
 * Used when no SMTP transporter is configured. The key is read from the
 * environment at every call, never cached, and is never logged or included in
 * error messages. The API key is the identity: it authenticates as whichever
 * inbox it is scoped to, so AGENTMAIL_INBOX_ID must be the box that key owns.
 *
 * AGENTMAIL_BASE_URL defaults to the verified public base
 * https://api.agentmail.to. The override exists so tests can point the real
 * worker at a local stub; production never sets it.
 */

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

export function agentMailConfigured(): boolean {
  return !!(process.env.AGENTMAIL_API_KEY?.trim() && process.env.AGENTMAIL_INBOX_ID?.trim());
}

function config(): { apiKey: string; inboxId: string; baseUrl: string } | null {
  const apiKey = process.env.AGENTMAIL_API_KEY?.trim();
  const inboxId = process.env.AGENTMAIL_INBOX_ID?.trim();
  if (!apiKey || !inboxId) return null;
  const baseUrl = (process.env.AGENTMAIL_BASE_URL || 'https://api.agentmail.to').replace(/\/+$/, '');
  return { apiKey, inboxId, baseUrl };
}

export async function sendViaAgentMail(input: AgentMailSendInput): Promise<AgentMailSendResult> {
  const cfg = config();
  if (!cfg) {
    throw new AgentMailError(
      0,
      'AgentMail transport is not configured: AGENTMAIL_API_KEY and AGENTMAIL_INBOX_ID must both be set.',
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
      code,
    );
  }

  const data = (await res.json()) as Partial<AgentMailSendResult>;
  if (!data?.message_id) {
    throw new AgentMailError(res.status, 'AgentMail send returned no message_id', 'invalid_response');
  }
  return { message_id: data.message_id, thread_id: data.thread_id ?? '' };
}