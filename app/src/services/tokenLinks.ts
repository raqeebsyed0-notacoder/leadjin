/**
 * tokenLinks.ts — single-purpose, user-bound HMAC links (L1.4b / D1-D4).
 *
 * Both links in this app used to be built from a bare key:
 *
 *   unsubscribe:  HMAC key truncated to 16 hex chars, identical for every
 *                 recipient, verified against a MAC over the address -> no
 *                 link could ever validate, and a truncated key is brute-forceable.
 *   calendar:     the same bare key for every user, while the feed URL carries
 *                 user_id in the clear -> any user could read any calendar.
 *
 * Here the MAC covers the identity it is issued for, under a per-purpose key:
 *
 *   token = sign(purpose, 1, identity)
 *
 *   unsubscribe identity = the normalized recipient address
 *   calendar identity    = String(userId)
 *
 * The token is the full 64-char hex MAC (never truncated), so it is not a
 * secret that can be guessed from a short key, and it is bound to the address
 * or user it was minted for. Verification is the same helper on both sides, so
 * the mint path and the verify path cannot drift again (that drift is what made
 * the old links unverifiable).
 *
 * Lifetime: a link is stable for a given identity until LEADJIN_ADMIN_SECRET is
 * rotated, which re-derives every per-purpose key. Rotating the secret is the
 * revocation mechanism; there is no separate token table to clean up.
 *
 * @module tokenLinks
 */

import { sign, verify } from './keyDerivation.js';

export const UNSUBSCRIBE_PURPOSE = 'unsubscribe';
export const CALENDAR_FEED_PURPOSE = 'calendar-feed';

/** Key version 1. Bumping this invalidates nothing by itself: old tokens keep
 *  verifying only if the verifier tries the old version too, which it does
 *  not — see the note on rotation in the module header. */
const KEY_VERSION = 1;

/**
 * Normalize an address so the MAC is over one canonical form.
 *
 * Trimming and lowercasing means "Alice@Example.test" and
 * " alice@example.test " are the same recipient, so a link is not invalidated
 * by how the address happened to be typed in the query string, and two
 * differently-cased strings cannot be used as two identities.
 */
export function normalizeAddress(email: string): string {
  return String(email).trim().toLowerCase();
}

/** Mint the unsubscribe link token for a recipient address. */
export function mintUnsubscribeToken(address: string): string {
  return sign(UNSUBSCRIBE_PURPOSE, KEY_VERSION, normalizeAddress(address));
}

/** True iff `token` is the unsubscribe token for `address`. */
export function verifyUnsubscribeToken(address: string, token: unknown): boolean {
  if (typeof token !== 'string' || token.length === 0) return false;
  return verify(UNSUBSCRIBE_PURPOSE, KEY_VERSION, normalizeAddress(address), token);
}

/**
 * Build the unsubscribe link mailed to `address` — the exact URL the email
 * footer carries, so the link and the token cannot drift apart. The address is
 * the one the MAC is bound to, in its canonical form, and both query values are
 * percent-encoded.
 */
export function unsubscribeUrl(appUrl: string, address: string): string {
  const token = mintUnsubscribeToken(address);
  const base = appUrl.replace(/\/+$/, '');
  return `${base}/unsubscribe?email=${encodeURIComponent(address)}&token=${encodeURIComponent(token)}`;
}

/** Mint the calendar feed token for a user id. */
export function calendarFeedToken(userId: number): string {
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new RangeError(`calendarFeedToken: user id must be a positive integer, got ${userId}`);
  }
  return sign(CALENDAR_FEED_PURPOSE, KEY_VERSION, String(userId));
}

/** True iff `token` is the calendar feed token for `userId`. */
export function verifyCalendarFeedToken(userId: number, token: unknown): boolean {
  if (!Number.isInteger(userId) || userId <= 0) return false;
  if (typeof token !== 'string' || token.length === 0) return false;
  return verify(CALENDAR_FEED_PURPOSE, KEY_VERSION, String(userId), token);
}