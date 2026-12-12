/**
 * webhookDedupe.ts — L2.10 replay protection for the bounce/complaint webhook.
 *
 * Mail providers retry a webhook when the first delivery is slow or failed, so
 * the same event can arrive many times; a caller holding the shared secret can
 * also replay it deliberately. Every provider event carries an identity — the
 * provider's own event id, or a message id plus an event type plus a timestamp.
 * This module turns that identity into a dedupe key and records it in the
 * `webhook_events` table before the event is processed, so a repeat is answered
 * with 200 "already processed" and performs no second suppression, no second
 * counter increment and no second queue cancellation.
 *
 * Key construction (first match wins):
 *   1. provider event id        -> `evt:<provider_event_id>`
 *   2. message id + type + ts   -> `evt:<message_id>|<type>|<timestamp>`
 *   3. message id + type        -> `evt:<message_id>|<type>`  (no timestamp)
 *   4. email + type + ts        -> `evt:<email>|<type>|<timestamp>` (no message id)
 *
 * The type is the normalized type (`hard_bounce` | `soft_bounce` | `complaint`),
 * not the raw payload string, so `bounce` + `bounceType: soft` and
 * `soft_bounce` share one key. A payload with none of these identifiers has no
 * key that can prove duplication; it is processed and logged as
 * `webhook_event_without_identity` instead of being silently deduplicated or
 * silently counted twice. Providers must send an identity.
 *
 * Claim order: the dedupe row is inserted (status 'processing') before any
 * suppression/counter work, and the outcome is written after. Because the
 * handler is synchronous end to end, a live claim can never be observed as a
 * duplicate; a claim older than the in-flight grace is reclaimed rather than
 * treated as already processed, so a crash never swallows an event. A duplicate
 * arriving while the first delivery is still running is answered 200 with
 * `in_flight: true` and no result, and performs no work.
 *
 * @module webhookDedupe
 */

import type Database from 'better-sqlite3';
import type { BounceEventType } from './bounceHandling.js';

export type WebhookIdentitySource =
  | 'provider_event_id'
  | 'message_id+type+timestamp'
  | 'message_id+type'
  | 'email+type+timestamp';

export interface WebhookEventIdentity {
  /** Stable key for this provider event; unique per event, not per delivery. */
  key: string;
  source: WebhookIdentitySource;
  /** The provider's own event id when one was supplied, else null. */
  providerEventId: string | null;
}

export interface WebhookEventRecord {
  dedupe_key: string;
  event_id: string | null;
  event_type: string;
  email: string;
  status: string;
  outcome: string | null;
  received_at: string;
  processed_at: string | null;
}

export interface WebhookClaim {
  duplicate: boolean;
  record: WebhookEventRecord;
  /** True when the key is held by a live claim, not by a finished event. */
  inFlight?: boolean;
}

/** Retention for dedupe rows, in days; longer than any provider retry window. */
export const WEBHOOK_DEDUPE_RETENTION_DAYS = 30;

/** How long a live claim stays un-reclaimable; longer than any handler run. */
const CLAIM_IN_FLIGHT_MS = 2 * 60 * 1000;

/** A stored value that already carries a zone designator (Z or ±HH:MM). */
const HAS_ZONE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Parse a timestamp from this database. SQLite's datetime('now') is UTC and is
 * stored as 'YYYY-MM-DD HH:MM:SS', which Date.parse would read as local time —
 * a timezone mistake there ages a live claim into an abandoned one and lets a
 * duplicate through. ISO strings are parsed as given; bare values are UTC; a
 * value that already carries an offset is left alone.
 */
export function parseStoredTime(value: string | null | undefined): number {
  if (!value) return Number.POSITIVE_INFINITY;
  const withZone = HAS_ZONE.test(value) ? value : `${value.replace(' ', 'T')}Z`;
  return Date.parse(withZone);
}

export function ensureWebhookDedupeSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_events (
      dedupe_key TEXT PRIMARY KEY,
      event_id TEXT,
      event_type TEXT NOT NULL,
      email TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'processing',
      outcome TEXT,
      received_at TEXT NOT NULL DEFAULT (datetime('now')),
      processed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_webhook_events_received_at ON webhook_events(received_at);
    CREATE INDEX IF NOT EXISTS idx_webhook_events_email ON webhook_events(email);
  `);
}

function pickString(body: Record<string, unknown>, names: string[]): string | null {
  const direct = (key: string): unknown => body[key];
  const lower = new Map<string, unknown>();
  for (const [key, value] of Object.entries(body)) lower.set(key.toLowerCase(), value);
  const lookup = (name: string): unknown => {
    const exact = direct(name);
    if (exact !== undefined) return exact;
    return lower.get(name.toLowerCase());
  };
  for (const name of names) {
    const value = lookup(name);
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
}

const PROVIDER_EVENT_ID_FIELDS = [
  'event_id',
  'eventId',
  'provider_event_id',
  'providerEventId',
  'webhook_event_id',
  'webhookEventId',
  'delivery_id',
  'deliveryId',
];

const MESSAGE_ID_FIELDS = [
  'message_id',
  'messageId',
  'sg_message_id',
  'mailgun_message_id',
  'resend_message_id',
  'provider_message_id',
  'providerMessageId',
  'email_id',
  'emailId',
];

const TIMESTAMP_FIELDS = [
  'timestamp',
  'timeStamp',
  'occurred_at',
  'occurredAt',
  'event_time',
  'eventTime',
  'created_at',
  'createdAt',
  'sent_at',
  'sentAt',
  'date',
  'time',
];

/**
 * Derive the dedupe key and its source from a normalized payload, or return
 * null when the payload carries no usable identity.
 */
export function extractWebhookIdentity(
  body: Record<string, unknown>,
  type: BounceEventType,
): WebhookEventIdentity | null {
  const providerEventId = pickString(body, PROVIDER_EVENT_ID_FIELDS);
  if (providerEventId) {
    return { key: `evt:${providerEventId}`, source: 'provider_event_id', providerEventId };
  }

  const messageId = pickString(body, MESSAGE_ID_FIELDS);
  const timestamp = pickString(body, TIMESTAMP_FIELDS);
  const email = pickString(body, ['email', 'recipient', 'to']) ?? '';

  if (messageId && timestamp) {
    return {
      key: `evt:${messageId}|${type}|${timestamp}`,
      source: 'message_id+type+timestamp',
      providerEventId: null,
    };
  }
  if (messageId) {
    return { key: `evt:${messageId}|${type}`, source: 'message_id+type', providerEventId: null };
  }
  if (timestamp) {
    return {
      key: `evt:${email}|${type}|${timestamp}`,
      source: 'email+type+timestamp',
      providerEventId: null,
    };
  }
  return null;
}

/**
 * Claim the event's dedupe key. Returns the stored record when the key is
 * already present and processed (a duplicate), or when a previous attempt left
 * a non-processed row that is safe to reclaim. The insert is the atomic
 * claim: exactly one caller can win a new key.
 */
export function claimWebhookEvent(
  db: Database.Database,
  identity: WebhookEventIdentity,
  meta: { email: string; type: BounceEventType },
): WebhookClaim {
  ensureWebhookDedupeSchema(db);
  const existing = db
    .prepare('SELECT * FROM webhook_events WHERE dedupe_key = ? LIMIT 1')
    .get(identity.key) as WebhookEventRecord | undefined;

  if (existing) {
    // A live claim belongs to a delivery that owns the effect right now. It is
    // never reclaimed, or the duplicate would apply the event a second time.
    // Only a claim older than the grace window is treated as abandoned.
    const received = parseStoredTime(existing.received_at);
    const ageMs = Number.isFinite(received) ? Date.now() - received : Number.POSITIVE_INFINITY;
    if (existing.status === 'processing' && ageMs < CLAIM_IN_FLIGHT_MS) {
      return { duplicate: true, record: existing, inFlight: true };
    }
    if (existing.status === 'processed') {
      return { duplicate: true, record: existing };
    }
    // Abandoned claim (crash or interrupted attempt): the key is free again.
    db.prepare('DELETE FROM webhook_events WHERE dedupe_key = ?').run(identity.key);
  }

  const info = db
    .prepare(
      `INSERT INTO webhook_events (dedupe_key, event_id, event_type, email, status)
       VALUES (?, ?, ?, ?, 'processing')
       ON CONFLICT(dedupe_key) DO NOTHING`,
    )
    .run(identity.key, identity.providerEventId, meta.type, meta.email) as { changes: number };

  if (info.changes === 0) {
    // Lost a race with a concurrent claim; that row is the duplicate's record.
    const row = db
      .prepare('SELECT * FROM webhook_events WHERE dedupe_key = ? LIMIT 1')
      .get(identity.key) as WebhookEventRecord;
    return { duplicate: true, record: row };
  }
  return {
    duplicate: false,
    record: {
      dedupe_key: identity.key,
      event_id: identity.providerEventId,
      event_type: meta.type,
      email: meta.email,
      status: 'processing',
      outcome: null,
      received_at: '',
      processed_at: null,
    },
  };
}

/** Store the outcome of a processed event so a repeat can answer with it. */
export function finishWebhookEvent(
  db: Database.Database,
  dedupeKey: string,
  outcome: unknown,
): void {
  db.prepare(
    `UPDATE webhook_events
        SET status = 'processed', outcome = ?, processed_at = datetime('now')
      WHERE dedupe_key = ?`,
  ).run(JSON.stringify(outcome), dedupeKey);
}

/** Give up a claim so a failed event can be retried instead of being swallowed. */
export function releaseWebhookClaim(db: Database.Database, dedupeKey: string): void {
  db.prepare("DELETE FROM webhook_events WHERE dedupe_key = ? AND status = 'processing'").run(dedupeKey);
}

/** Parse a stored outcome, tolerating a row written by an older build. */
export function parseStoredOutcome(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Delete dedupe rows past the retention window; returns the number removed. */
export function pruneWebhookEvents(
  db: Database.Database,
  retentionDays: number = WEBHOOK_DEDUPE_RETENTION_DAYS,
): number {
  ensureWebhookDedupeSchema(db);
  const days = Number.isFinite(retentionDays) && retentionDays > 0 ? Math.floor(retentionDays) : 30;
  const info = db
    .prepare("DELETE FROM webhook_events WHERE received_at < datetime('now', ?)")
    .run(`-${days} days`) as { changes: number };
  return info.changes;
}