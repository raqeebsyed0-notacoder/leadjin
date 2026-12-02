/**
 * imapReplySource.ts — the real mailbox reader behind inboxPoller's injected
 * interface (F5). Kept separate so the poller stays fixture-testable.
 *
 * Reads unseen messages only, newest first, capped so one poll can never walk a
 * whole mailbox. Credentials come from the environment; a missing one returns
 * null and the poller reports `imap_unconfigured` rather than failing silently.
 */

import { ImapFlow } from 'imapflow';
import type { ParsedReply, ReplySource, ReplySourceFactory } from './inboxPoller';

export interface ImapConfig {
  host: string;
  port?: number;
  user: string;
  pass: string;
  secure?: boolean;
}

export const MAX_REPLIES_PER_POLL = 25;

export function imapConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ImapConfig | null {
  const host = env.IMAP_HOST || env.SMTP_HOST;
  const user = env.IMAP_USER || env.SMTP_USER;
  const pass = env.IMAP_PASS || env.SMTP_PASS;
  if (!host || !user || !pass) return null;
  return {
    host,
    port: Number(env.IMAP_PORT || 993),
    user,
    pass,
    secure: (env.IMAP_SECURE ?? 'true') !== 'false',
  };
}

function headerValue(headers: Buffer | string | undefined, name: string): string | null {
  if (!headers) return null;
  const text = Buffer.isBuffer(headers) ? headers.toString('utf8') : String(headers);
  const match = new RegExp(`^${name}:\\s*(.+)$`, 'im').exec(text);
  return match ? match[1].trim() : null;
}

/** Plain-text body of a raw MIME message: text/plain first, HTML stripped as fallback. */
export function extractBody(raw: string): string {
  const split = raw.split(/\r?\n\r?\n/);
  const body = split.length > 1 ? split.slice(1).join('\n\n') : raw;
  if (/<html|<body|<div|<p[\s>]/i.test(body)) {
    return body
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 8000);
  }
  const quoted = body.split(/^On .+wrote:$/m)[0] ?? body;
  return quoted.replace(/\s+/g, ' ').trim().slice(0, 8000);
}

export function createImapReplySource(config: ImapConfig): ReplySource {
  return {
    async listReplies(since?: string): Promise<ParsedReply[]> {
      const client = new ImapFlow({
        host: config.host,
        port: config.port ?? 993,
        secure: config.secure !== false,
        auth: { user: config.user, pass: config.pass },
        logger: false,
      });
      const replies: ParsedReply[] = [];
      try {
        await client.connect();
        const lock = await client.getMailboxLock('INBOX');
        try {
          const query: Record<string, unknown> = { seen: false };
          if (since) {
            const parsed = new Date(since);
            if (!Number.isNaN(parsed.getTime())) query.since = parsed;
          }
          const uids = ((await client.search(query, { uid: true })) as number[]) || [];
          const wanted = uids.slice(-MAX_REPLIES_PER_POLL);
          if (!wanted.length) return [];
          for await (const message of client.fetch(wanted, { envelope: true, source: true }, { uid: true })) {
            const envelope = message.envelope;
            const from = envelope?.from?.[0];
            const address = from ? `${from.name ? from.name + ' ' : ''}<${from.address ?? ''}>` : '';
            if (!address || address === '<>') continue;
            const raw = message.source ? message.source.toString('utf8') : '';
            const date = envelope?.date ? new Date(envelope.date as unknown as string | number | Date) : null;
            replies.push({
              messageId: envelope?.messageId || `${date ? date.toISOString() : ''}|${address}`,
              from: address,
              subject: envelope?.subject ?? null,
              body: raw ? extractBody(raw) : String(envelope?.subject ?? ''),
              inReplyTo: headerValue(message.headers, 'in-reply-to'),
              receivedAt: date && !Number.isNaN(date.getTime()) ? date.toISOString() : null,
            });
          }
        } finally {
          lock.release();
        }
      } finally {
        await client.logout().catch(() => undefined);
      }
      return replies;
    },
  };
}

/** The factory the server hands to the poller. Null means "not configured". */
export const imapReplySourceFactory: ReplySourceFactory = () => {
  const config = imapConfigFromEnv();
  if (!config) return null;
  return createImapReplySource(config);
};
