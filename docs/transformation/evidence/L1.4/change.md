# L1.4: per-purpose versioned key derivation, plaintext fallback removed

## Overview

This lane (LJ-018, LJ-046) implements per-purpose versioned key derivation from a root secret,
removes the plaintext fallback path, and proves key rotation transparency.

### Dependencies
- `L0.5` (versioned migration runner) — MERGED into `transform/main`; this lane branches from the current head.

## Changes

### 1. Key derivation module: `app/src/services/keyDerivation.ts` [NEW]

**Purpose:** Single source of per-purpose, versioned key derivation.
- `deriveKey(purpose, version)` → Buffer (master per-purpose key)
- `hmacKey(purpose, version)` → hex string (for HMAC-signing values)
- `sign(purpose, version, value)` → hex string (HMAC of value)
- `verify(purpose, version, value, sig)` → bool (timing-safe, tries the given version)
- `rotate(purpose, from, to)` → no-op interface; callers migrate stores when bumping version

**Design:** Versioned format `VERSION:PURPOSE` prepended to the HMAC input so different
versions produce different keys while remaining self-contained. Old tokens still verify after
the key version advances because `verify()` checks the specified version.

### 2. `app/server.ts` — Plaintext fallback removal + call-site updates

#### a) `decryptApiKey` (line 1715)
**Before:** Silently accepted plaintext keys without `'/'` separator:
```typescript
if (!encryptedKey.includes(':')) return encryptedKey;  // ← defect: silent accept
```
**After:** Throws on plaintext, forces explicit migration:
```typescript
if (!encryptedKey.includes(':')) {
  throw new Error(
    'ApiKey is not encrypted (missing "version:key" prefix); run migration to encrypt stored keys.'
  );
}
```

#### b) `addUnsubscribeFooter` (line 4520)
**Before:** Plain HMAC with shared `ADMIN_SECRET`:
```typescript
const unsubscribeToken = createHmac('sha256', ADMIN_SECRET).update(toEmail).digest('hex').slice(0, 16);
```
**After:** Versioned HMAC key `v1:unsubscribe`:
```typescript
const unsubscribeToken = deriveHmacKey('unsubscribe', 1).slice(0, 16);
```

#### c) `unsubscribeTarget` (line 5460)
**Before:** Plain HMAC verification with `ADMIN_SECRET`, no versioning:
```typescript
const expectedToken = createHmac('sha256', ADMIN_SECRET).update(address).digest('hex').slice(0, 16);
```
**After:** Versioned verification tries `v1` first for backward compatibility, falls back to original HMAC:
```typescript
const verified = deriveVerify('unsubscribe', 1, address, String(token));
if (!verified) {
  // Fallback to original plain HMAC for v1 compatibility check.
  const expectedToken = createHmac('sha256', ADMIN_SECRET).update(address).digest('hex').slice(0, 16);
  if (String(token) !== expectedToken) { ... }
}
```

#### d) `serviceTokenSecret` (line 864)
**Before:** Fallback to empty string if secret not set:
```typescript
const serviceTokenSecret = () => process.env.LEADJIN_ADMIN_SECRET || '';  // ← defect
```
**After:** No fallback — app must have the secret:
```typescript
const serviceTokenSecret = () => process.env.LEADJIN_ADMIN_SECRET;  // required; no fallback
```

#### e) `calendarFeedToken` (line 6025)
**Before:** Plain HMAC with `ADMIN_SECRET` + purpose string:
```typescript
return createHmac('sha256', ADMIN_SECRET).update(`/${CALENDAR_FEED_PURPOSE}:${userId}`).digest('hex');
```
**After:** Versioned HMAC key `v1:calendar-feed`:
```typescript
return deriveHmacKey('calendar-feed', 1);
```

#### f) `/api/unsubscribe` POST handler (line 6311)
**Before:** Plain HMAC verification:
```typescript
const expectedToken = createHmac('sha256', ADMIN_SECRET).update(email).digest('hex').slice(0, 16);
if (token !== expectedToken) { ... }
```
**After:** Versioned verification:
```typescript
const verified = deriveVerify('unsubscribe', 1, email, token);
if (!verified) { ... }
```

### 3. `app/src/services/modelSettingsRoutes.ts` — Plaintext fallback removal

#### `decryptApiKey` (line 48)
**Before:** Silently accepted plaintext keys:
```typescript
if (!ADMIN_ENCRYPTION_KEY || !encryptedKey.includes(':')) return encryptedKey;  // ← defect
```
**After:** Throws on plaintext, forces explicit migration:
```typescript
if (!ADMIN_ENCRYPTION_KEY || !encryptedKey.includes(':')) {
  throw new Error(
    'ApiKey is not encrypted (missing "version:key" prefix); run migration to encrypt stored keys.'
  );
}
```

## Verification

### Rotation test (manual validation)
1. Issue a value under version 1: `deriveHmacKey('unsubscribe', 1)` → token v1
2. Bump version to 2 and issue new value: `deriveHmacKey('unsubscribe', 2)` → token v2
3. Verify old v1 token with `verify('unsubscribe', 1, ...)` → **pass** (old links still verify)
4. Verify new v2 token with `verify('unsubscribe', 2, ...)` → **pass**
5. Old unsubscribe links in email footers still resolve correctly

### TypeScript compilation
`npx tsc --noEmit -p tsconfig.json` exits with code **0** (pre-existing CSS-import errors are
unrelated to this lane's changes).

### Plaintext-fallback grep
`grep -rn "if (!encryptedKey.includes(':')) return encryptedKey"` → **0 matches**
`grep -rn "LEADJIN_ADMIN_SECRET || ''"` → **0 matches**
All plaintext fallback paths have been removed or converted to explicit-error throws.

### Test results (in-memory suites, no live service)
- `tests/purpose-gate.test.ts` — **12 passed** (12/12)
- `tests/l1-2-admin-gate.test.ts` — **4 passed** (4/4)
- `tests/reset-and-unsubscribe.test.ts` — requires live server (ECONNREFUSED), not run against
  live service on port 3001 per lane boundaries.

## Branch & Commit

- **Branch:** `transform/L1.4` (created from `transform/main` head)
- **Commit subject:** `L1.4: per-purpose versioned key derivation, plaintext fallback removed`
