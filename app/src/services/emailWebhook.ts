/**
 * emailWebhook.ts — L2.7 provider bounce/complaint webhook payload contract.
 *
 * The route (app/server.ts) authenticates with a shared secret and hands the
 * parsed body here. This module normalizes the event and delegates to
 * bounceHandling.recordBounce, which writes the existing suppression_list.
 * Nothing in this file sends mail and nothing opens a database connection.
 *
 * Accepted payloads:
 *   { type: "hard_bounce"|"soft_bounce"|"complaint", email }
 *   { type: "bounce", bounceType: "hard"|"soft", email }
 *
 * @module emailWebhook
 */

import type Database from 'better-sqlite3';
import { timingSafeEqual } from 'node:crypto';
import { recordBounce, type BounceEventType, type BounceRecordResult } from './bounceHandling.js';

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

/**
 * Handle one provider event against the app's database. Throws
 * EmailWebhookError (400) for a malformed/unknown event; otherwise returns
 * the bounce record, including whether the address is now suppressed.
 */
export function handleEmailEvent(
  db: Database.Database,
  payload: unknown,
): BounceRecordResult {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new EmailWebhookError(400, 'invalid_payload', 'JSON body object required');
  }
  const body = payload as Record<string, unknown>;
  const email = String(body.email ?? '').trim();
  if (!email) throw new EmailWebhookError(400, 'missing_email', 'email is required');
  const type = normalizeType(body);
  return recordBounce(db, email, type);
}