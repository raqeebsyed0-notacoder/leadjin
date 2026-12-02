/**
 * inboxPoller.ts — replies read from the mailbox itself (F5) and the company-wide
 * stop they trigger (F6).
 *
 * Today a reply is a thing a person types in, so a sequence keeps writing to
 * people who already answered. This module reads the mailbox, matches each new
 * message to a lead by address, records it once, and stops the sequence for the
 * whole company the moment one person replies.
 *
 * The IMAP client is injected, so the acceptance check runs on fixtures and
 * never opens a socket.
 *
 * Note: `db.exec` in this project is SQLite DDL execution, not child_process.
 */

import type Database from 'better-sqlite3';
import { createHash } from 'crypto';

type Db = Database.Database;

export interface ParsedReply {
  messageId: string;
  from: string;
  subject: string | null;
  body: string;
  inReplyTo?: string | null;
  receivedAt?: string | null;
}

/** The narrow shape this module needs from an IMAP client, so it can be faked. */
export interface ReplySource {
  listReplies(since?: string): Promise<ParsedReply[]>;
}

export type ReplySourceFactory = (account: { address: string }) => ReplySource | null;

export type ReplyCategory = 'interested' | 'not_interested' | 'question' | 'out_of_office' | 'unsubscribe' | 'other';

export interface RecordedReply {
  id: number;
  lead_id: string;
  category: ReplyCategory;
  duplicate: boolean;
}

export interface PollResult {
  fetched: number;
  recorded: number;
  duplicates: number;
  unmatched: number;
  sequencesStopped: number;
  reason?: string;
}

export function ensurePollerTables(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_poll_state (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_address TEXT NOT NULL UNIQUE,
      cursor TEXT,
      last_poll_at DATETIME,
      replies_seen INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS inbox_seen_messages (
      message_id TEXT PRIMARY KEY,
      lead_id TEXT,
      seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_inbox_seen_lead ON inbox_seen_messages (lead_id);
  `);
}

/** Deterministic id when the mailbox does not supply a Message-ID. */
export function syntheticMessageId(reply: ParsedReply): string {
  return (
    reply.messageId ||
    createHash('sha256')
      .update(`${reply.from}|${reply.subject ?? ''}|${reply.body.slice(0, 500)}`)
      .digest('hex')
      .slice(0, 32)
  );
}

export function normaliseAddress(value: string): string {
  const raw = String(value || '');
  const match = raw.match(/<([^>]+)>/);
  return (match ? match[1] : raw).trim().toLowerCase();
}

/** The lead this address belongs to, or null. Never guesses. */
export function matchReplyToLead(db: Db, from: string, inReplyTo?: string | null): { leadId: string; userId: number } | null {
  const address = normaliseAddress(from);
  if (!address) return null;
  try {
    const byAddress = db
      .prepare('SELECT lead_id, user_id FROM leads WHERE lower(email) = ? LIMIT 1')
      .get(address) as { lead_id: string; user_id: number } | undefined;
    if (byAddress?.lead_id) return { leadId: byAddress.lead_id, userId: Number(byAddress.user_id ?? 0) };
  } catch {
    /* fall through to the header match */
  }
  if (inReplyTo) {
    try {
      const byHeader = db
        .prepare(
          `SELECT lead_id, user_id FROM outreach_messages
            WHERE message_id = ? OR id = ? LIMIT 1`,
        )
        .get(String(inReplyTo), Number(inReplyTo) || -1) as { lead_id: string; user_id: number } | undefined;
      if (byHeader?.lead_id) return { leadId: byHeader.lead_id, userId: Number(byHeader.user_id ?? 0) };
    } catch {
      /* no outreach_messages table in this deployment */
    }
  }
  return null;
}

// NOTE: `\b` is ASCII-only in JS, so it never matches at an Arabic word
// boundary. Each rule uses an explicit left boundary instead (Latin letters
// plus the Arabic block U+0600-U+06FF), so "مهتم" and "interested" both
// classify correctly without needing the /u flag.
const LEFT = '(?:^|[^A-Za-z0-9\\u0600-\\u06FF])';
const CATEGORY_RULES: Array<{ category: ReplyCategory; pattern: RegExp }> = [
  { category: 'unsubscribe', pattern: new RegExp(`${LEFT}(unsubscribe|stop|remove me|إلغاء|أوقف|لا تراسل)`, 'i') },
  { category: 'out_of_office', pattern: new RegExp(`${LEFT}(out of (the )?office|auto[- ]?reply|خارج المكتب|إجازة)`, 'i') },
  { category: 'not_interested', pattern: new RegExp(`${LEFT}(not interested|no thanks|no thank you|غير مهتم|لا شكرا)`, 'i') },
  { category: 'interested', pattern: new RegExp(`${LEFT}(interested|yes please|let'?s talk|نعم|مهتم|أرغب)`, 'i') },
  { category: 'question', pattern: /[?؟]/ },
];

export function classifyReply(body: string): { category: ReplyCategory; confidence: number } {
  const text = String(body || '');
  for (const rule of CATEGORY_RULES) {
    if (rule.pattern.test(text)) {
      return { category: rule.category, confidence: rule.category === 'out_of_office' ? 0.9 : 0.8 };
    }
  }
  return { category: 'other', confidence: 0.5 };
}

function isDuplicate(db: Db, messageId: string): boolean {
  const seen = db.prepare('SELECT message_id FROM inbox_seen_messages WHERE message_id = ?').get(messageId);
  return Boolean(seen);
}

/** Stop every active enrolment for every lead at the same company as `leadId`. */
export function stopSequenceForCompany(db: Db, leadId: string): number {
  const lead = db.prepare('SELECT company FROM leads WHERE lead_id = ?').get(leadId) as
    | { company: string | null }
    | undefined;
  const company = (lead?.company ?? '').trim();
  if (!company) {
    const single = db
      .prepare("UPDATE sequence_enrollments SET status = 'stopped', completed_at = CURRENT_TIMESTAMP WHERE lead_id = ? AND status = 'active'")
      .run(leadId);
    return single.changes;
  }
  const info = db
    .prepare(
      `UPDATE sequence_enrollments
          SET status = 'stopped', completed_at = CURRENT_TIMESTAMP
        WHERE status = 'active'
          AND lead_id IN (SELECT lead_id FROM leads WHERE company = ? COLLATE NOCASE)`,
    )
    .run(company);
  return info.changes;
}

/** Record one reply once. A repeat Message-ID is a duplicate, not a second reply. */
export function recordReply(db: Db, reply: ParsedReply): RecordedReply | null {
  ensurePollerTables(db);
  const messageId = syntheticMessageId(reply);
  if (isDuplicate(db, messageId)) {
    const prior = db.prepare('SELECT lead_id FROM inbox_seen_messages WHERE message_id = ?').get(messageId) as
      | { lead_id: string }
      | undefined;
    return prior?.lead_id ? { id: 0, lead_id: prior.lead_id, category: 'other', duplicate: true } : null;
  }
  const match = matchReplyToLead(db, reply.from, reply.inReplyTo);
  if (!match) return null;

  const { category, confidence } = classifyReply(reply.body);
  const info = db
    .prepare(
      `INSERT INTO lead_replies (lead_id, user_id, reply_body, category, confidence, status)
       VALUES (?, ?, ?, ?, ?, 'pending')`,
    )
    .run(match.leadId, match.userId, reply.body.slice(0, 8000), category, confidence);
  db.prepare('INSERT OR IGNORE INTO inbox_seen_messages (message_id, lead_id) VALUES (?, ?)').run(messageId, match.leadId);
  return { id: Number(info.lastInsertRowid), lead_id: match.leadId, category, duplicate: false };
}

export function pollCursor(db: Db, accountAddress: string): string | null {
  ensurePollerTables(db);
  const row = db
    .prepare('SELECT cursor FROM inbox_poll_state WHERE account_address = ?')
    .get(accountAddress) as { cursor: string | null } | undefined;
  return row?.cursor ?? null;
}

export function setPollCursor(db: Db, accountAddress: string, cursor: string): void {
  ensurePollerTables(db);
  db.prepare(
    `INSERT INTO inbox_poll_state (account_address, cursor, last_poll_at)
     VALUES (?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(account_address) DO UPDATE SET cursor = excluded.cursor, last_poll_at = CURRENT_TIMESTAMP`,
  ).run(accountAddress, cursor);
}

export interface InboxPoller {
  pollOnce(): Promise<PollResult>;
}

/**
 * The poller the server starts. A mailbox with no client is a named reason, not
 * a crash and not a silent zero.
 */
export function createInboxPoller(options: {
  db: Db;
  account: { address: string; userId?: number };
  imapFactory: ReplySourceFactory;
}): InboxPoller {
  const { db, account, imapFactory } = options;
  return {
    async pollOnce(): Promise<PollResult> {
      ensurePollerTables(db);
      const source = imapFactory(account);
      if (!source) {
        return { fetched: 0, recorded: 0, duplicates: 0, unmatched: 0, sequencesStopped: 0, reason: 'imap_unconfigured' };
      }
      const since = pollCursor(db, account.address) ?? undefined;
      let replies: ParsedReply[] = [];
      try {
        replies = await source.listReplies(since);
      } catch (error) {
        return {
          fetched: 0,
          recorded: 0,
          duplicates: 0,
          unmatched: 0,
          sequencesStopped: 0,
          reason: `imap_error:${(error as Error).message.slice(0, 120)}`,
        };
      }

      const result: PollResult = { fetched: replies.length, recorded: 0, duplicates: 0, unmatched: 0, sequencesStopped: 0 };
      for (const reply of replies) {
        const recorded = recordReply(db, reply);
        if (!recorded) {
          result.unmatched += 1;
          continue;
        }
        if (recorded.duplicate) {
          result.duplicates += 1;
          continue;
        }
        result.recorded += 1;
        if (recorded.category !== 'out_of_office') {
          result.sequencesStopped += stopSequenceForCompany(db, recorded.lead_id);
        }
      }
      const newest = replies.map((r) => r.receivedAt).filter(Boolean).sort().pop();
      if (newest) setPollCursor(db, account.address, String(newest));
      return result;
    },
  };
}
