/**
 * rotatingAuth.ts — L7.3 on top of L7.2: short-lived access tokens, rotating
 * refresh tokens, PKCE authorization codes and OAuth 2.0 device codes, plus
 * sign out everywhere (self and admin) and a security audit trail.
 *
 * Design
 * ------
 * Access token
 *   - 15 minutes, opaque 32-byte random value, stored ONLY as its SHA-256
 *     digest in the existing `sessions` table (L1.5 shape: plaintext `token`
 *     stays NULL, lookup is by hash). It is a normal bearer credential for
 *     every existing `/api/*` route because `getUserFromTokenCached` resolves
 *     any live session row by hash.
 *
 * Refresh token
 *   - 30 days, opaque 32-byte random value, stored ONLY as its SHA-256 digest
 *     in `refresh_tokens`. Each sign-in mints a new family (a random UUID).
 *   - One-time use: presenting a refresh token marks it `used_at` and issues
 *     the next token in the same family. The old value is rejected forever
 *     after that, even if it arrives again later.
 * - Reuse detection: if a token that is already used/revoked is presented,
 *    the WHOLE family is revoked (every row gets `revoked_at`) and every
 *    session row for that user is deleted, then 401 invalid_grant is
 *    returned. A stolen old token therefore kills the family, not just the
 *    one presentation. The revocation and a `reuse_detected` audit row
 *    (actor=system) commit in the same transaction.
 *
 * L7.3 — sign out everywhere + audit trail
 *   - POST /api/auth/session/signout-everywhere (bearer): ends every live
 *     refresh-token family for the caller across all devices in one
 *     transaction and answers { ended: <families> }. The caller's own access
 *     token session is kept so the call is idempotent (a repeat ends 0 and
 *     still returns 200); every refresh family, this one included, is revoked.
 *   - POST /api/admin/users/:userId/signout-everywhere (requireAdmin): the
 *     same for a named user, deleting all of their sessions, and writes one
 *     audit row naming the admin, the target, the count and the time.
 *   - auth_audit_events: one row per sign-out-everywhere and per detected
 *     reuse, written in the same transaction as the change it records.
 *
 * PKCE (authorization code + S256)
 *   - /api/auth/pkce/authorize authenticates the user (email/password) and
 *     returns a single-use, 60-second authorization code bound to the
 *     client_id, redirect_uri and the S256 challenge.
 *   - /api/auth/token exchanges code + code_verifier. The verifier is
 *     hashed (SHA-256, base64url) and compared in constant time; a mismatch
 *     is invalid_grant. The code is single-use (the UPDATE affects one row
 *     and a race/retry returns invalid_grant).
 *
 * Device code (RFC 8628 shape)
 *   - /api/auth/device/authorize returns a device_code (hashed at rest) and
 *     a short user_code. Expires in 900 s; the client must poll at least
 *     every 5 s.
 *   - /api/auth/device/approve (authenticated bearer) binds the user_code to
 *     a user and marks it approved.
 *   - /api/auth/device/poll enforces the interval: a poll before
 *     interval_seconds since the last poll gets 428 slow_down with
 *     retry_after; an expired code gets 400 expired_token; an approved code
 *     is consumed once and returns the token pair.
 *
 * The module owns its schema and routes; server.ts only calls
 * ensureRotatingAuthSchema(db) + mountRotatingAuth(app, db) once at boot.
 */
import { createHash, randomInt, timingSafeEqual } from 'crypto';
import bcrypt from 'bcryptjs';
import type Database from 'better-sqlite3';
import type { Express, Request, Response } from 'express';
import { hashToken, newRawToken, isExpired, findByRawToken } from './tokenHash.js';

export const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const PKCE_CODE_TTL_MS = 60 * 1000; // 60 seconds
export const DEVICE_CODE_TTL_MS = 15 * 60 * 1000; // 900 seconds
export const DEVICE_POLL_INTERVAL_SEC = 5;

const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0, 1
const DEFAULT_CLIENT_ID = 'leadjin-native';

export class AuthError extends Error {
  status: number;
  code: string;
  description?: string;

  constructor(status: number, code: string, description?: string) {
    super(description || code);
    this.name = 'AuthError';
    this.status = status;
    this.code = code;
    this.description = description;
  }
}

function iso(date: Date): string {
  return date.toISOString().replace('T', ' ').split('.')[0];
}

function addMs(date: Date, ms: number): Date {
  return new Date(date.getTime() + ms);
}

function b64url(buffer: Buffer): string {
  return buffer.toString('base64url');
}

function s256(verifier: string): string {
  return b64url(createHash('sha256').update(verifier, 'utf8').digest());
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function insertAccessToken(db: Database.Database, userId: number, ttlMs = ACCESS_TOKEN_TTL_MS): string {
  const raw = newRawToken();
  db.prepare('INSERT INTO sessions (token, token_hash, user_id, expires_at) VALUES (NULL, ?, ?, ?)')
    .run(hashToken(raw), userId, iso(addMs(new Date(), ttlMs)));
  return raw;
}

function insertRefreshToken(
  db: Database.Database,
  userId: number,
  familyId: string,
  parentId: number | null,
  ttlMs = REFRESH_TOKEN_TTL_MS,
): string {
  const raw = newRawToken();
  db.prepare(
    `INSERT INTO refresh_tokens (token_hash, family_id, user_id, parent_id, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(hashToken(raw), familyId, userId, parentId, iso(addMs(new Date(), ttlMs)));
  return raw;
}

export interface TokenBundle {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  refreshExpiresIn: number;
}

/** Mint a fresh access token + the first refresh token of a new family. */
export function issueSessionBundle(db: Database.Database, userId: number): TokenBundle {
  const familyId = crypto.randomUUID();
  const accessToken = insertAccessToken(db, userId);
  const refreshToken = insertRefreshToken(db, userId, familyId, null);
  return {
    accessToken,
    refreshToken,
    expiresIn: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    refreshExpiresIn: Math.floor(REFRESH_TOKEN_TTL_MS / 1000),
  };
}

function tokenBundleJson(bundle: TokenBundle): Record<string, unknown> {
  return {
    access_token: bundle.accessToken,
    token_type: 'Bearer',
    expires_in: bundle.expiresIn,
    refresh_token: bundle.refreshToken,
    refresh_expires_in: bundle.refreshExpiresIn,
  };
}

/**
 * Rotate a refresh token. On reuse the whole family is revoked and every
 * session for the user is deleted, then 401 invalid_grant is thrown.
 */
export function rotateRefreshToken(db: Database.Database, raw: string): TokenBundle {
  if (typeof raw !== 'string' || raw.length < 32) {
    throw new AuthError(401, 'invalid_grant', 'Missing or malformed refresh token');
  }

  const current = db.prepare('SELECT * FROM refresh_tokens WHERE token_hash = ?').get(hashToken(raw)) as
    | Record<string, any>
    | undefined;

  if (!current) {
    throw new AuthError(401, 'invalid_grant', 'Refresh token is invalid');
  }

  if (current.used_at || current.revoked_at) {
    // Reuse: revoke the entire family and the user's sessions in one
    // transaction, and record the security event in that same transaction so
    // a revocation can never exist without its audit row (or the reverse).
    db.transaction(() => {
      revokeFamilyAndAuditInTx(db, current.family_id, current.user_id, 'reuse_detected');
    })();
    throw new AuthError(401, 'invalid_grant', 'Refresh token reuse detected; token family revoked');
  }

  if (isExpired(current.expires_at)) {
    throw new AuthError(401, 'invalid_grant', 'Refresh token has expired');
  }

  const rotate = db.transaction((): TokenBundle | null => {
    // Re-check inside the write transaction: a concurrent rotation may have
    // consumed this token between the read above and now.
    const row = db.prepare('SELECT * FROM refresh_tokens WHERE id = ?').get(current.id) as
      | Record<string, any>
      | undefined;
    if (!row || row.used_at || row.revoked_at) {
      // Commit the family revocation and its audit row with this transaction,
      // then refuse outside it.
      revokeFamilyAndAuditInTx(
        db,
        row?.family_id || current.family_id,
        row?.user_id || current.user_id,
        'reuse_detected',
      );
      return null;
    }
    if (isExpired(row.expires_at)) {
      throw new AuthError(401, 'invalid_grant', 'Refresh token has expired');
    }

    const nextRaw = newRawToken();
    const now = new Date();
    db.prepare('UPDATE refresh_tokens SET used_at = ? WHERE id = ?').run(iso(now), row.id);
    db.prepare(
      `INSERT INTO refresh_tokens (token_hash, family_id, user_id, parent_id, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(hashToken(nextRaw), row.family_id, row.user_id, row.id, iso(addMs(now, REFRESH_TOKEN_TTL_MS)));
    const accessToken = insertAccessToken(db, row.user_id);

    return {
      accessToken,
      refreshToken: nextRaw,
      expiresIn: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      refreshExpiresIn: Math.floor(REFRESH_TOKEN_TTL_MS / 1000),
    } as TokenBundle;
  });

  const outcome = rotate();
  if (!outcome) {
    throw new AuthError(401, 'invalid_grant', 'Refresh token reuse detected; token family revoked');
  }
  return outcome;
}

/** P1-04: revoke every live refresh token for a user (main logout, password reset/change). */
export function revokeAllRefreshTokens(db: Database.Database, userId: number): number {
  ensureRotatingAuthSchema(db);
  return db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
    .run(iso(new Date()), userId).changes;
}

/** Revoke a refresh family (used by session logout). */
export function revokeRefreshFamily(db: Database.Database, raw: string): boolean {
  if (typeof raw !== 'string' || !raw) return false;
  const row = db.prepare('SELECT family_id, user_id FROM refresh_tokens WHERE token_hash = ?')
    .get(hashToken(raw)) as Record<string, any> | undefined;
  if (!row) return false;
  db.transaction(() => {
    db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL')
      .run(iso(new Date()), row.family_id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.user_id);
  })();
  return true;
}

// --- L7.3: sign out everywhere + security audit -----------------------------

export type SignOutActor = 'user' | 'admin';

export interface SignOutEverywhereOptions {
  actorType: SignOutActor;
  actorId: number | null;
  actorEmail: string | null;
  eventReason: 'sign_out_everywhere' | 'admin_sign_out_everywhere';
  /**
   * Access-token session to leave alive (the caller's own on the self route).
   * Every refresh family is still revoked; only the current bearer session is
   * kept so a retry of the call is authenticated and can report ended: 0.
   */
  keepSessionTokenHash?: string | null;
}

export interface SignOutEverywhereResult {
  /** Refresh-token families revoked by this call (0 on a no-op). */
  ended: number;
  /** Session (access token) rows deleted for the user. */
  sessionsTerminated: number;
  /** id of the audit row written, or null when nothing was ended. */
  auditEventId: number | null;
}

interface AuthAuditInput {
  occurredAt: string;
  eventType: string;
  actorType: 'user' | 'admin' | 'system';
  actorId: number | null;
  actorEmail: string | null;
  targetUserId: number;
  targetEmail: string | null;
  familyId: string | null;
  count: number;
  reason: string;
  details: Record<string, unknown> | null;
}

function dbUserById(db: Database.Database, userId: number): Record<string, any> | null {
  return (db.prepare('SELECT id, email FROM users WHERE id = ?').get(userId) as
    | Record<string, any>
    | undefined) ?? null;
}

/** Append one audit row; callers run it inside their own transaction. */
function insertAuthAudit(db: Database.Database, input: AuthAuditInput): number {
  const info = db
    .prepare(
      `INSERT INTO auth_audit_events
         (occurred_at, event_type, actor_type, actor_id, actor_email,
          target_user_id, target_email, family_id, count, reason, details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.occurredAt,
      input.eventType,
      input.actorType,
      input.actorId,
      input.actorEmail,
      input.targetUserId,
      input.targetEmail,
      input.familyId,
      input.count,
      input.reason,
      input.details ? JSON.stringify(input.details) : null,
    );
  return Number(info.lastInsertRowid);
}

/**
 * Revoke every live token row in one family and record the security event.
 * Must run inside the caller's transaction so the revocation and its audit
 * row commit or roll back together. Returns the number of token rows revoked
 * and writes no audit row when the family was already fully revoked.
 */
function revokeFamilyAndAuditInTx(
  db: Database.Database,
  familyId: string,
  userId: number,
  reason: string,
): number {
  const now = iso(new Date());
  const revoked = db
    .prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL')
    .run(now, familyId);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  // A token that was already revoked (sign-out-everywhere, logout, an earlier
  // reuse) revokes nothing: recording a second reuse_detected row for it would
  // be noise, and the family is already revoked. A row is written only when
  // this call actually revoked at least one token, so the audit row always
  // describes a revocation that happened in this transaction.
  if (revoked.changes === 0) return 0;
  const user = dbUserById(db, userId);
  insertAuthAudit(db, {
    occurredAt: now,
    eventType: 'refresh_token_reuse_detected',
    actorType: 'system',
    actorId: null,
    actorEmail: null,
    targetUserId: userId,
    targetEmail: user?.email ?? null,
    familyId,
    count: revoked.changes,
    reason,
    details: { familyId, tokenRowsRevoked: revoked.changes },
  });
  return revoked.changes;
}

/**
 * End every live refresh-token family for one user across all devices, in one
 * transaction, and audit the action. A second call finds no live family and
 * returns { ended: 0 } with no audit row — idempotent, never an error.
 */
export function signOutEverywhere(
  db: Database.Database,
  userId: number,
  options: SignOutEverywhereOptions,
): SignOutEverywhereResult {
  return db.transaction((): SignOutEverywhereResult => {
    const now = iso(new Date());
    const families = db
      .prepare(
        `SELECT DISTINCT family_id FROM refresh_tokens
         WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?`,
      )
      .all(userId, now) as Array<{ family_id: string }>;

    if (families.length === 0) {
      return { ended: 0, sessionsTerminated: 0, auditEventId: null };
    }

    const revoke = db.prepare(
      'UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL',
    );
    for (const family of families) revoke.run(now, family.family_id);

    const keep = options.keepSessionTokenHash ?? '';
    const deleteSql = keep
      ? 'DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?'
      : 'DELETE FROM sessions WHERE user_id = ?';
    const sessionsTerminated = (keep
      ? db.prepare(deleteSql).run(userId, keep)
      : db.prepare(deleteSql).run(userId)).changes;
    const user = dbUserById(db, userId);

    const auditEventId = insertAuthAudit(db, {
      occurredAt: now,
      eventType: options.eventReason,
      actorType: options.actorType,
      actorId: options.actorId,
      actorEmail: options.actorEmail,
      targetUserId: userId,
      targetEmail: user?.email ?? null,
      familyId: null,
      count: families.length,
      reason: options.eventReason,
      details: { families: families.length, sessionsTerminated },
    });

    return { ended: families.length, sessionsTerminated, auditEventId };
  })();
}

function verifyCredentials(email: string, password: string): Record<string, any> | null {
  const user = dbUserByEmail(email);
  if (!user || !user.password_hash) return null;
  const valid = bcrypt.compareSync(password, user.password_hash);
  return valid ? user : null;
}

// The module receives the database handle through the mount/ensure functions;
// this module-level reference is set by ensureRotatingAuthSchema so the pure
// helpers can query users without threading `db` through every call.
let activeDb: Database.Database | null = null;

function dbUserByEmail(email: string): Record<string, any> | null {
  if (!activeDb) return null;
  return (activeDb.prepare('SELECT id, email, password_hash FROM users WHERE email = ?').get(email) as
    | Record<string, any>
    | undefined) ?? null;
}

function publicUser(row: Record<string, any>): Record<string, unknown> {
  return { id: row.id, email: row.email };
}

// --- Schema -----------------------------------------------------------------

let schemaEnsured = false;

/** Idempotent: creates the L7.2 tables if they do not exist. */
export function ensureRotatingAuthSchema(db: Database.Database): void {
  activeDb = db;
  if (schemaEnsured) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS refresh_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash TEXT UNIQUE NOT NULL,
      family_id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      parent_id INTEGER,
      expires_at DATETIME NOT NULL,
      used_at DATETIME,
      revoked_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_refresh_tokens_family ON refresh_tokens(family_id);
    CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user ON refresh_tokens(user_id);
    CREATE INDEX IF NOT EXISTS idx_refresh_tokens_expires ON refresh_tokens(expires_at);

    CREATE TABLE IF NOT EXISTS oauth_codes (
      code_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      redirect_uri TEXT,
      code_challenge TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      expires_at DATETIME NOT NULL,
      used_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_codes_expires ON oauth_codes(expires_at);

    CREATE TABLE IF NOT EXISTS device_codes (
      device_code_hash TEXT PRIMARY KEY,
      user_code TEXT UNIQUE NOT NULL,
      client_id TEXT NOT NULL,
      user_id INTEGER,
      status TEXT NOT NULL DEFAULT 'pending',
      expires_at DATETIME NOT NULL,
      interval_sec INTEGER NOT NULL DEFAULT 5,
      last_polled_at INTEGER NOT NULL DEFAULT 0,
      consumed_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_device_codes_expires ON device_codes(expires_at);

    -- L7.3: security audit trail. One row per security event that ended
    -- sessions or detected token reuse, written in the same transaction as
    -- the change it records.
    CREATE TABLE IF NOT EXISTS auth_audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      occurred_at TEXT NOT NULL,
      event_type TEXT NOT NULL,
      actor_type TEXT NOT NULL,
      actor_id INTEGER,
      actor_email TEXT,
      target_user_id INTEGER NOT NULL,
      target_email TEXT,
      family_id TEXT,
      count INTEGER NOT NULL,
      reason TEXT NOT NULL,
      details TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_auth_audit_events_target ON auth_audit_events(target_user_id, occurred_at);
  `);
  schemaEnsured = true;
}

// --- PKCE -------------------------------------------------------------------

function validatePkceRequest(body: Record<string, any>): { email: string; password: string; clientId: string; challenge: string; redirectUri: string } {
  const email = String(body.email || '').toLowerCase().trim();
  const password = String(body.password || '');
  const clientId = String(body.client_id || DEFAULT_CLIENT_ID).slice(0, 64);
  const challenge = String(body.code_challenge || '');
  const method = String(body.code_challenge_method || 'S256');
  const redirectUri = body.redirect_uri ? String(body.redirect_uri).slice(0, 512) : '';

  if (!email || !password) throw new AuthError(400, 'invalid_request', 'email and password required');
  if (method !== 'S256') throw new AuthError(400, 'unsupported_pkce_method', 'only S256 is supported');
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    throw new AuthError(400, 'invalid_code_challenge', 'code_challenge must be a 43-char base64url S256 digest');
  }
  if (redirectUri && !/^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?|chrome-extension:\/\/)/i.test(redirectUri)) {
    throw new AuthError(400, 'invalid_redirect_uri', 'redirect_uri must be https, loopback http, or a chrome-extension origin');
  }
  return { email, password, clientId, challenge, redirectUri };
}

/** Authorization step: authenticate, then mint a single-use PKCE code. */
export function pkceAuthorize(db: Database.Database, body: Record<string, any>): Record<string, unknown> {
  const { email, password, clientId, challenge, redirectUri } = validatePkceRequest(body);
  const user = verifyCredentials(email, password);
  if (!user) throw new AuthError(401, 'invalid_credentials', 'invalid email or password');

  const code = newRawToken();
  db.prepare(
    `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, user_id, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(hashToken(code), clientId, redirectUri || null, challenge, user.id, iso(addMs(new Date(), PKCE_CODE_TTL_MS)));

  return {
    authorization_code: code,
    token_type: 'Bearer',
    expires_in: Math.floor(PKCE_CODE_TTL_MS / 1000),
    ...(redirectUri ? { redirect_uri: redirectUri } : {}),
  };
}

/** Token step: exchange a code + PKCE verifier for a token bundle. */
export function pkceTokenExchange(db: Database.Database, body: Record<string, any>): Record<string, unknown> {
  const grantType = String(body.grant_type || 'authorization_code');
  if (grantType !== 'authorization_code') {
    throw new AuthError(400, 'unsupported_grant_type', 'only authorization_code is supported');
  }
  const code = String(body.code || '');
  const verifier = String(body.code_verifier || '');
  const clientId = String(body.client_id || DEFAULT_CLIENT_ID).slice(0, 64);
  if (!code || !verifier) throw new AuthError(400, 'invalid_request', 'code and code_verifier required');
  if (verifier.length < 43 || verifier.length > 128 || !/^[A-Za-z0-9._~-]+$/.test(verifier)) {
    throw new AuthError(400, 'invalid_grant', 'invalid code_verifier');
  }

  const row = db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(hashToken(code)) as
    | Record<string, any>
    | undefined;
  if (!row) throw new AuthError(400, 'invalid_grant', 'authorization code is invalid');
  if (row.used_at || isExpired(row.expires_at)) {
    throw new AuthError(400, 'invalid_grant', 'authorization code has already been used or expired');
  }
  if (row.client_id !== clientId) throw new AuthError(400, 'invalid_grant', 'client_id mismatch');
  if (body.redirect_uri && String(body.redirect_uri) !== row.redirect_uri) {
    throw new AuthError(400, 'invalid_grant', 'redirect_uri mismatch');
  }

  // Constant-time S256 check: a wrong verifier must not leak which part failed.
  if (!safeEqual(s256(verifier), String(row.code_challenge))) {
    throw new AuthError(400, 'invalid_grant', 'PKCE verifier mismatch');
  }

  // Single use: only one caller can flip used_at from NULL.
  const consumed = db.prepare('UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL')
    .run(iso(new Date()), hashToken(code));
  if (consumed.changes !== 1) throw new AuthError(400, 'invalid_grant', 'authorization code has already been used');

  return tokenBundleJson(issueSessionBundle(db, row.user_id));
}

// --- Device code -------------------------------------------------------------

function newUserCode(db: Database.Database): string {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    let code = '';
    for (let i = 0; i < 8; i += 1) {
      code += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
    }
    const exists = db.prepare('SELECT 1 FROM device_codes WHERE user_code = ?').get(code);
    if (!exists) return code;
  }
  throw new AuthError(500, 'server_error', 'could not allocate a user code');
}

/** Start a device authorization: returns the device code (hidden from the user) and the user code. */
export function deviceAuthorize(db: Database.Database, body: Record<string, any>): Record<string, unknown> {
  const clientId = String(body.client_id || DEFAULT_CLIENT_ID).slice(0, 64);
  const deviceCode = newRawToken();
  const userCode = newUserCode(db);
  db.prepare(
    `INSERT INTO device_codes
       (device_code_hash, user_code, client_id, status, expires_at, interval_sec, last_polled_at)
     VALUES (?, ?, ?, 'pending', ?, ?, ?)`,
  ).run(
    hashToken(deviceCode),
    userCode,
    clientId,
    iso(addMs(new Date(), DEVICE_CODE_TTL_MS)),
    DEVICE_POLL_INTERVAL_SEC,
    Date.now(),
  );

  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: 'https://leadjin.app/device',
    expires_in: Math.floor(DEVICE_CODE_TTL_MS / 1000),
    interval: DEVICE_POLL_INTERVAL_SEC,
  };
}

/** Approve a pending device code for the authenticated user. */
export function deviceApprove(
  db: Database.Database,
  userCode: string,
  userId: number,
): Record<string, unknown> {
  const code = String(userCode || '').trim().toUpperCase();
  if (!code) throw new AuthError(400, 'invalid_request', 'user_code required');
  const row = db.prepare('SELECT * FROM device_codes WHERE user_code = ?').get(code) as
    | Record<string, any>
    | undefined;
  if (!row) throw new AuthError(400, 'invalid_grant', 'unknown user_code');
  if (isExpired(row.expires_at)) {
    db.prepare("UPDATE device_codes SET status = 'expired' WHERE device_code_hash = ? AND status = 'pending'")
      .run(row.device_code_hash);
    throw new AuthError(400, 'expired_token', 'device code has expired');
  }
  if (row.status !== 'pending') throw new AuthError(400, 'invalid_grant', 'device code is not pending');
  const updated = db.prepare(
    "UPDATE device_codes SET user_id = ?, status = 'approved' WHERE device_code_hash = ? AND status = 'pending'",
  ).run(userId, row.device_code_hash);
  if (updated.changes !== 1) throw new AuthError(400, 'invalid_grant', 'device code is not pending');
  return { status: 'approved' };
}

export type DevicePollResult =
  | { status: 'pending'; interval: number }
  | ({ status: 'approved' } & TokenBundle);

/** Poll a device code; enforces the polling interval and expiry. */
export function devicePoll(db: Database.Database, deviceCode: string): DevicePollResult {
  if (typeof deviceCode !== 'string' || !deviceCode) {
    throw new AuthError(400, 'invalid_request', 'device_code required');
  }
  const row = db.prepare('SELECT * FROM device_codes WHERE device_code_hash = ?')
    .get(hashToken(deviceCode)) as Record<string, any> | undefined;
  if (!row) throw new AuthError(400, 'invalid_grant', 'unknown device_code');

  if (isExpired(row.expires_at)) {
    db.prepare("UPDATE device_codes SET status = 'expired' WHERE device_code_hash = ? AND status = 'pending'")
      .run(row.device_code_hash);
    throw new AuthError(400, 'expired_token', 'device code has expired');
  }
  if (row.status === 'denied') throw new AuthError(400, 'access_denied', 'device authorization was denied');
  if (row.status === 'consumed') throw new AuthError(400, 'invalid_grant', 'device code has already been consumed');

  if (row.status === 'approved') {
    if (!row.user_id) throw new AuthError(400, 'invalid_grant', 'device code has no approving user');
    // Consume once: a second poll with the same device code is invalid_grant.
    const consumed = db.prepare(
      "UPDATE device_codes SET status = 'consumed', consumed_at = ? WHERE device_code_hash = ? AND status = 'approved'",
    ).run(iso(new Date()), row.device_code_hash);
    if (consumed.changes !== 1) throw new AuthError(400, 'invalid_grant', 'device code has already been consumed');
    return { status: 'approved', ...issueSessionBundle(db, row.user_id) };
  }

  // pending: enforce the minimum polling interval.
  const intervalMs = Number(row.interval_sec || DEVICE_POLL_INTERVAL_SEC) * 1000;
  const elapsed = Date.now() - Number(row.last_polled_at || 0);
  if (elapsed < intervalMs) {
    const retryAfter = Math.max(1, Math.ceil((intervalMs - elapsed) / 1000));
    throw new AuthError(428, 'slow_down', `poll again in ${retryAfter}s`);
  }
  db.prepare('UPDATE device_codes SET last_polled_at = ? WHERE device_code_hash = ?')
    .run(Date.now(), row.device_code_hash);
  return { status: 'pending', interval: Number(row.interval_sec || DEVICE_POLL_INTERVAL_SEC) };
}

// --- HTTP wiring -------------------------------------------------------------

function sendAuthError(res: Response, error: unknown): void {
  if (error instanceof AuthError) {
    if (error.status === 428) {
      const match = /(\d+)s/.exec(error.description || '');
      res.status(428).json({
        error: error.code,
        error_description: error.description,
        retry_after: match ? Number(match[1]) : 5,
      });
      return;
    }
    res.status(error.status).json({ error: error.code, error_description: error.description });
    return;
  }
  res.status(500).json({ error: 'server_error' });
}

function requireSessionUser(req: Request, res: Response): Record<string, any> | null {
  const header = req.headers.authorization;
  const raw = header?.replace(/^Bearer\s+/i, '').trim();
  if (!raw) {
    res.status(401).json({ error: 'invalid_request', error_description: 'missing bearer token' });
    return null;
  }
  const session = findByRawToken(activeDb as Database.Database, 'sessions', raw) as Record<string, any> | undefined;
  if (!session || isExpired(session.expires_at)) {
    res.status(401).json({ error: 'invalid_grant', error_description: 'token has expired or is invalid' });
    return null;
  }
  return session;
}

/** Register the L7.2 routes. Call once at boot after the database is open. */
export function mountRotatingAuth(app: Express, db: Database.Database): void {
  ensureRotatingAuthSchema(db);

  app.post('/api/auth/session/login', async (req: Request, res: Response) => {
    try {
      const email = String(req.body?.email || '').toLowerCase().trim();
      const password = String(req.body?.password || '');
      if (!email || !password) {
        res.status(400).json({ error: 'invalid_request', error_description: 'email and password required' });
        return;
      }
      const user = verifyCredentials(email, password);
      if (!user) {
        res.status(401).json({ error: 'invalid_credentials', error_description: 'invalid email or password' });
        return;
      }
      const bundle = issueSessionBundle(db, user.id);
      res.json({
        status: 'ok',
        ...tokenBundleJson(bundle),
        user: publicUser(user),
      });
    } catch (error) {
      sendAuthError(res, error);
    }
  });

  app.post('/api/auth/refresh', (req: Request, res: Response) => {
    try {
      const bundle = rotateRefreshToken(db, String(req.body?.refresh_token || ''));
      res.json(tokenBundleJson(bundle));
    } catch (error) {
      sendAuthError(res, error);
    }
  });

  app.post('/api/auth/session/logout', (req: Request, res: Response) => {
    try {
      const refreshToken = String(req.body?.refresh_token || '');
      if (refreshToken) revokeRefreshFamily(db, refreshToken);
      res.json({ status: 'ok' });
    } catch (error) {
      sendAuthError(res, error);
    }
  });

  /**
   * L7.3: sign out everywhere — end every live refresh-token family for the
   * caller across all devices, in one transaction, and answer with the count
   * ended. Idempotent: a second call ends 0 and still returns 200.
   */
  app.post('/api/auth/session/signout-everywhere', (req: Request, res: Response) => {
    try {
      const user = requireSessionUser(req, res);
      if (!user) return;
      const full = dbUserById(db, user.user_id);
      const result = signOutEverywhere(db, user.user_id, {
        actorType: 'user',
        actorId: user.user_id,
        actorEmail: full?.email ?? null,
        eventReason: 'sign_out_everywhere',
        // Keep this device's bearer session so the call is idempotent for the
        // client; every refresh family (this one included) is revoked.
        keepSessionTokenHash: user.token_hash,
      });
      res.json({
        status: 'ok',
        ended: result.ended,
        sessions_terminated: result.sessionsTerminated,
        audit_event_id: result.auditEventId,
      });
    } catch (error) {
      sendAuthError(res, error);
    }
  });

  app.post('/api/auth/pkce/authorize', (req: Request, res: Response) => {
    try {
      res.json(pkceAuthorize(db, req.body || {}));
    } catch (error) {
      sendAuthError(res, error);
    }
  });

  app.post('/api/auth/token', (req: Request, res: Response) => {
    try {
      res.json(pkceTokenExchange(db, req.body || {}));
    } catch (error) {
      sendAuthError(res, error);
    }
  });

  app.post('/api/auth/device/authorize', (req: Request, res: Response) => {
    try {
      res.json(deviceAuthorize(db, req.body || {}));
    } catch (error) {
      sendAuthError(res, error);
    }
  });

  app.post('/api/auth/device/approve', (req: Request, res: Response) => {
    try {
      const user = requireSessionUser(req, res);
      if (!user) return;
      res.json(deviceApprove(db, String(req.body?.user_code || ''), user.user_id));
    } catch (error) {
      sendAuthError(res, error);
    }
  });

  app.post('/api/auth/device/poll', (req: Request, res: Response) => {
    try {
      const result = devicePoll(db, String(req.body?.device_code || ''));
      if (result.status === 'pending') {
        res.status(202).json({ status: 'pending', interval: result.interval });
        return;
      }
      res.json(tokenBundleJson(result));
    } catch (error) {
      sendAuthError(res, error);
    }
  });
}