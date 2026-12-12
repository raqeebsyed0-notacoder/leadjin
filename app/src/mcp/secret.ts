/**
 * secret.ts — constant-time comparison for the MCP admin surface (L3.3).
 *
 * The admin secret is compared by hashing both sides with SHA-256 and then
 * running timingSafeEqual over two fixed 32-byte buffers. Consequences:
 *
 *  - the buffers handed to timingSafeEqual are always the same length, so the
 *    "buffers must be equal length" precondition can never throw and no
 *    length check can short-circuit the comparison;
 *  - a wrong-length secret costs the same work as a wrong-value secret
 *    (both are hashed in full), so the response time does not encode the
 *    supplied length;
 *  - no string equality (=== / ==) is used anywhere on this path, and the
 *    supplied value is never logged.
 *
 * Hashing rather than raw buffering also keeps the comparison independent of
 * the caller's string length while remaining a single, obvious call site.
 */

import { createHash, timingSafeEqual } from 'crypto';

/**
 * Return true iff `provided` equals `expected` in constant time.
 *
 * `provided` may be anything the transport produced (a header value is a
 * string or an array/string[] in Express); a non-string is refused without
 * touching the expected value. `expected` must be a non-empty secret: an
 * empty expected secret means "not configured" and is refused by the caller
 * before this function is reached.
 */
export function constantTimeEqual(provided: unknown, expected: string): boolean {
  if (typeof expected !== 'string' || expected.length === 0) return false;
  if (typeof provided !== 'string') return false;

  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}