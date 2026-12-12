/**
 * emailWebhook.ts — L2.7 provider bounce/complaint webhook payload contract,
 * extended in L2.10 with replay protection.
 *
 * The route (app/server.ts) authenticates with a shared secret and hands the
 * parsed body here. This module normalizes the event, derives its dedupe key
 * (see webhookDedupe.ts) and delegates to bounceHandling.recordBounce, which
 * writes the existing suppression_list. Nothing in this file sends mail and
 * nothing opens a database connection.
 *
 * Accepted payloads:
 *   { type: "hard_bounce"|"soft_bounce"|"complaint", email }
 *   { type: "bounce", bounceType: "hard"|"soft", email }
 *
 * Identity for dedupe (webhookDedupe.extractWebhookIdentity): a provider event
 * id; or a message id plus a timestamp; or a message id alone; or an email plus
 * a timestamp when there is no message id. A payload with none of these is out
 * of the provider contract: it is processed and logged as
 * `webhook_event_without_identity`, because no key can prove it is a repeat.
 * Providers must send an identity.
 *
 * @module emailWebhook
 */

import type Database from 'better-sqlite3';
import { timingSafeEqual } from 'node:crypto';
import { recordBounce, type BounceEventType, type BounceRecordResult } from './bounceHandling.js';
import {
  claimWebhookEvent,
  extractWebhookIdentity,
  finishWebhookEvent,
  parseStoredOutcome,
  releaseWebhookClaim,
  type WebhookEventIdentity,
} from './webhookDedupe.js';
import { logEvent } from './structuredLog.js';

export class EmailWebhookError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'EmailWebhookError';
    this.status = status;
    this.code = code;
  }
}

/** Constant-time shared-secret check; a missing expected secret never authorizes. */
export function verifyWebhookSecret(provided: unknown, expected: string | undefined): boolean {
  if (!expected || typeof provided !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function normalizeType(payload: Record<string, unknown>): BounceEventType {
  const raw = String(payload.type ?? '').trim().toLowerCase();
  const bounceType = String(payload.bounceType ?? '').trim().toLowerCase();

  if (raw === 'complaint') return 'complaint';
  if (raw === 'hard_bounce') return 'hard_bounce';
  if (raw === 'soft_bounce') return 'soft_bounce';
  if (raw === 'bounce') {
    if (bounceType === 'hard') return 'hard_bounce';
    if (bounceType === 'soft') return 'soft_bounce';
  }
  throw new EmailWebhookError(
    400,
    'unknown_event_type',
    `type must be hard_bounce, soft_bounce, complaint, or bounce with bounceType hard|soft (got "${payload.type ?? ''}")`,
  );
}

/** Validate a payload and return the normalized address and event type. */
export function parseEmailEvent(payload: unknown): { email: string; type: BounceEventType } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new EmailWebhookError(400, 'invalid_payload', 'JSON body object required');
  }
  const body = payload as Record<string, unknown>;
  const email = String(body.email ?? '').trim();
  if (!email) throw new EmailWebhookError(400, 'missing_email', 'email is required');
  return { email, type: normalizeType(body) };
}

export interface EmailEventOutcome {
  /** False for a newly processed event, true when the key was already processed. */
  deduplicated: boolean;
  /** The dedupe key, or null when the payload carried no identity. */
  dedupe_key: string | null;
  dedupe_source: string | null;
  /** The recorded outcome; null when the event is still in flight or has no identity. */
  result: BounceRecordResult | null;
  /** True when the key is held by a live claim: no work was done, retry later. */
  in_flight?: boolean;
}

/**
 * Handle one provider event exactly once. Validates, claims the dedupe key,
 * processes, and stores the outcome; a repeat returns the stored outcome with
 * `deduplicated: true` and performs no second suppression, counter increment or
 * cancellation. Throws EmailWebhookError (400) for a malformed/unknown event
 * before anything is written.
 */
export function handleEmailEventIdempotent(
  db: Database.Database,
  payload: unknown,
): EmailEventOutcome {
  const { email, type } = parseEmailEvent(payload);
  const body = payload as Record<string, unknown>;
  const identity: WebhookEventIdentity | null = extractWebhookIdentity(body, type);

  if (!identity) {
    // No identity: a repeat cannot be distinguished from a new event, so the
    // event is processed and the missing dedupe key is visible in the log.
    logEvent({
      level: 'warn',
      event: 'webhook_event_without_identity',
      route: '/api/webhooks/email-events',
      code: 'webhook_event_without_identity',
    });
    const result = recordBounce(db, email, type);
    return { deduplicated: false, dedupe_key: null, dedupe_source: null, result };
  }

  const claim = claimWebhookEvent(db, identity, { email, type });
  if (claim.duplicate) {
    if (claim.inFlight) {
      // A live claim: the first delivery owns the effect. Answer 200 without
      // applying the event a second time and without inventing an outcome.
      return {
        deduplicated: true,
        dedupe_key: claim.record.dedupe_key,
        dedupe_source: identity.source,
        result: null,
        in_flight: true,
      };
    }
    const stored = parseStoredOutcome(claim.record.outcome);
    return {
      deduplicated: true,
      dedupe_key: claim.record.dedupe_key,
      dedupe_source: identity.source,
      result: (stored ?? null) as unknown as BounceRecordResult | null,
    };
  }

  try {
    const result = recordBounce(db, email, type);
    finishWebhookEvent(db, identity.key, result);
    return {
      deduplicated: false,
      dedupe_key: identity.key,
      dedupe_source: identity.source,
      result,
    };
  } catch (error) {
    // Never leave a claim that would swallow the event on retry.
    releaseWebhookClaim(db, identity.key);
    throw error;
  }
}

