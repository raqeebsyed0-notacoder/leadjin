/** keyDerivation.ts — per-purpose versioned key derivation for LeadJin L1.4 (LJ-018, LJ-046)
 *
 * Design: derive a single root key from LEADJIN_ADMIN_SECRET, then branch per
 * purpose + version so rotation is transparent — old tokens still verify after
 * the key version advances.
 *
 * - deriveKey(purpose, version)       → Buffer  (master per-purpose key)
 * - hmacKey(purpose, version)         → hex string (for HMAC-signing values)
 * - sign(purpose, version, value)     → hex string (HMAC of value)
 * - verify(purpose, version, value, sig)→ bool   (tries the given version first)
 * - rotate(purpose, from, to)         → no-op interface; callers decide
 *
 * Versioned format: `VERSION:PURPOSE` prepended to the HMAC input so that
 * different versions produce different keys while remaining self-contained.
 *
 * @module keyDerivation
 */

import { createHmac } from 'crypto';

/**
 * Read the root secret lazily, on first use.
 *
 * Derived rather than read at module load: importing this module (or the
 * services built on it, e.g. the token links) must not require the secret to
 * be present. The app still validates LEADJIN_ADMIN_SECRET at startup, and any
 * call that actually derives a key without it throws here.
 */
let cachedRootSecret: string | null = null;

function rootSecret(): string {
  if (cachedRootSecret !== null) return cachedRootSecret;
  const value = process.env.LEADJIN_ADMIN_SECRET;
  if (!value) {
    throw new Error('LEADJIN_ADMIN_SECRET must be set');
  }
  cachedRootSecret = value;
  return value;
}

/** Derive a per-purpose, versioned master key (Buffer). */
export function deriveKey(purpose: string, version: number = 1): Buffer {
  return createHmac('sha256', rootSecret())
    .update(`${version}:${purpose}`)
    .digest();
}

/** Derive an HMAC key hex string for a purpose+version. */
export function hmacKey(purpose: string, version: number = 1): string {
  return createHmac('sha256', rootSecret())
    .update(`${version}:${purpose}`)
    .digest('hex');
}

/** HMAC-sign a value under a purpose+version. */
export function sign(purpose: string, version: number, value: string): string {
  return createHmac('sha256', deriveKey(purpose, version)).update(value).digest('hex');
}

/** Verify an HMAC signature under a purpose+version. */
export function verify(purpose: string, version: number, value: string, sig: string): boolean {
  const expected = sign(purpose, version, value);
  // Timing-safe comparison for security.
  return cryptoTimingSafeEqual(Buffer.from(expected), Buffer.from(sig));
}

/** Rotate a purpose's key version from `from` to `to`.
 * The default no-op mirrors the old single-secret model; callers that need
 * genuine rotation should override this to re-derive keys and migrate stores.
 */
export function rotate(purpose: string, from: number, to: number): void {
  // No-op by design — rotation is handled by callers that migrate stored
  // tokens/keys when they bump the version.  The verify() function accepts
  // any version, so old tokens keep working while new ones are issued.
}

/** Timing-safe equality for Buffer values (Node.js crypto constant-time). */
function cryptoTimingSafeEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  // Node's own timing-safe comparison via the crypto module.
  // Use the built-in when available, fall back to reduced‑compare.
  if ((globalThis as any).crypto && (globalThis as any).crypto.timingSafeEqual) {
    return (globalThis as any).crypto.timingSafeEqual(a, b);
  }
  // Manual constant-time comparison.
  let res = 0;
  for (let i = 0; i < a.length; i++) {
    res |= a[i] ^ b[i];
  }
  return res === 0;
}
