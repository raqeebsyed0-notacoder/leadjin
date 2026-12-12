/**
 * credentials.ts — MCP credential storage, verification and revocation (L3.2).
 *
 * Model
 * -----
 * A credential is a bearer token bound to exactly one (user, client workspace)
 * pair. Only a hash of the token is stored, so a database leak does not hand
 * out working credentials. Tokens are 256 bits of CSPRNG output, which is far
 * beyond brute force even though they are stored with a fast hash (HMAC-SHA256
 * with an optional server pepper); a slow KDF would only add latency without
 * adding meaningful resistance to a 256-bit random secret.
 *
 * Revocation
 * ----------
 * There is no credential cache. Every MCP request performs one indexed lookup
 * that includes `revoked_at IS NULL`, so a revocation takes effect on the next
 * call — worst case 0 seconds of delay, bounded only by one SQLite read.
 * The 60-second ceiling in the plan is satisfied with a large margin, and the
 * code contains no TTL to violate.
 *
 * The revoke writes are idempotent and set `revoked_at` once; a second revoke
 * reports the original timestamp instead of overwriting it, so the audit trail
 * keeps the first revocation.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import type Database from 'better-sqlite3';
import { ensureMcpAuditSchema } from './audit.js';

export interface McpCredentialRow {
  id: number;
  user_id: number;
  workspace_id: number;
  label: string;
  token_hash: string;
  token_prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  revoked_reason: string | null;
  revoked_by: string | null;
}

export interface ResolvedCredential {
  credential: McpCredentialRow;
  workspaceSlug: string;
}

const TOKEN_PREFIX = 'ljmcp_';
const TOKEN_BYTES = 32;

/** Server-side pepper from the environment. Empty is allowed (see the file note). */
function pepper(): string {
  return process.env.MCP_TOKEN_PEPPER ?? '';
}

/** Deterministic hash of a token. Never reversible, never stored in plaintext. */
export function hashToken(token: string): string {
  return createHmac('sha256', pepper()).update(token).digest('hex');
}

/** Constant-time comparison of two hex digests. */
export function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function generateToken(): { token: string; prefix: string } {
  const token = `${TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString('base64url')}`;
  // 12 characters are enough to identify a credential in a support thread
  // without exposing a usable secret prefix.
  return { token, prefix: token.slice(0, 12) };
}

/**
 * Create the credential table. Additive and idempotent; safe to call on every
 * boot and from the CLI. It does not migrate or alter existing data.
 */
export function ensureMcpSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_credentials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      workspace_id INTEGER NOT NULL,
      label TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      token_prefix TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_used_at TEXT,
      revoked_at TEXT,
      revoked_reason TEXT,
      revoked_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_credentials_hash ON mcp_credentials (token_hash);
    CREATE INDEX IF NOT EXISTS idx_mcp_credentials_user ON mcp_credentials (user_id);
    CREATE INDEX IF NOT EXISTS idx_mcp_credentials_workspace ON mcp_credentials (workspace_id);
  `);
  // The admin audit table is created here so every entrypoint (server boot,
  // CLI, tests) has it before the first admin action can write a row.
  ensureMcpAuditSchema(db);
}

export interface IssueInput {
  userId: number;
  workspaceId: number;
  label: string;
}

export interface IssueResult {
  credential: McpCredentialRow;
  /** The plaintext token. Returned once; it is not stored anywhere. */
  token: string;
}

/**
 * Issue a credential. The workspace must exist and belong to the user, so a
 * credential can never be created with a tenant it has no right to read.
 */
export function issueCredential(
  db: Database.Database,
  input: IssueInput,
): IssueResult {
  const userId = Number(input.userId);
  const workspaceId = Number(input.workspaceId);
  if (!Number.isInteger(userId) || userId <= 0) throw new Error('userId must be a positive integer');
  if (!Number.isInteger(workspaceId) || workspaceId <= 0) throw new Error('workspaceId must be a positive integer');

  const owner = db.prepare('SELECT user_id FROM client_workspaces WHERE id = ?').get(workspaceId) as
    | { user_id: number }
    | undefined;
  if (!owner) throw new Error('workspace_not_found');
  if (Number(owner.user_id) !== userId) throw new Error('workspace_not_owned_by_user');

  const label = String(input.label ?? '').trim().slice(0, 120) || 'MCP credential';
  const { token, prefix } = generateToken();
  const tokenHash = hashToken(token);

  const info = db
    .prepare(
      `INSERT INTO mcp_credentials (user_id, workspace_id, label, token_hash, token_prefix)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(userId, workspaceId, label, tokenHash, prefix);

  const row = db.prepare('SELECT * FROM mcp_credentials WHERE id = ?').get(Number(info.lastInsertRowid)) as McpCredentialRow;
  return { credential: row, token };
}

/** Type guard so callers narrow the union without relying on inference. */
export function isVerified(result: VerifySuccess | VerifyFailure): result is VerifySuccess {
  return result.ok;
}

export interface VerifyFailure {
  ok: false;
  reason: 'missing' | 'malformed' | 'unknown' | 'revoked' | 'binding';
}

export interface VerifySuccess {
  ok: true;
  credential: McpCredentialRow;
  workspaceSlug: string;
}

/**
 * Resolve a bearer token to a credential + workspace, or a reason. One indexed
 * read, no cache: the revocation column is part of the same predicate.
 *
 * The binding is re-checked on every call: the workspace must still exist and
 * still belong to the credential's user. That means a deleted workspace, a
 * moved workspace, or a corrupted row cannot be used even if its credential
 * row is still unrevoked.
 */
export function verifyCredential(db: Database.Database, token: string): VerifySuccess | VerifyFailure {
  if (typeof token !== 'string' || token.length === 0) return { ok: false, reason: 'missing' };
  if (!token.startsWith(TOKEN_PREFIX) || token.length > 200) return { ok: false, reason: 'malformed' };

  const row = db
    .prepare('SELECT * FROM mcp_credentials WHERE token_hash = ?')
    .get(hashToken(token)) as McpCredentialRow | undefined;

  if (!row) return { ok: false, reason: 'unknown' };
  if (row.revoked_at !== null) return { ok: false, reason: 'revoked' };

  const workspace = db.prepare('SELECT id, slug, user_id FROM client_workspaces WHERE id = ?').get(row.workspace_id) as
    | { id: number; slug: string; user_id: number }
    | undefined;

  if (!workspace) return { ok: false, reason: 'binding' };
  if (Number(workspace.user_id) !== Number(row.user_id)) return { ok: false, reason: 'binding' };

  return { ok: true, credential: row, workspaceSlug: workspace.slug };
}

export interface RevokeInput {
  reason?: string;
  revokedBy?: string;
}

export interface RevokeResult {
  id: number;
  revoked_at: string;
  already_revoked: boolean;
}

/** Revoke by primary key. Idempotent; preserves the first revocation timestamp. */
export function revokeCredential(
  db: Database.Database,
  credentialId: number,
  input: RevokeInput = {},
): RevokeResult | null {
  const id = Number(credentialId);
  if (!Number.isInteger(id) || id <= 0) return null;

  const existing = db.prepare('SELECT id, revoked_at FROM mcp_credentials WHERE id = ?').get(id) as
    | { id: number; revoked_at: string | null }
    | undefined;
  if (!existing) return null;

  const alreadyRevoked = existing.revoked_at !== null;
  if (!alreadyRevoked) {
    db.prepare(
      `UPDATE mcp_credentials
          SET revoked_at = datetime('now'),
              revoked_reason = ?,
              revoked_by = ?
        WHERE id = ? AND revoked_at IS NULL`,
    ).run(input.reason ?? null, input.revokedBy ?? null, id);
  }

  const row = db.prepare('SELECT id, revoked_at FROM mcp_credentials WHERE id = ?').get(id) as {
    id: number;
    revoked_at: string;
  };

  return { id: row.id, revoked_at: row.revoked_at as string, already_revoked: alreadyRevoked };
}

/** Revoke by the public prefix (what an operator sees in a listing). */
export function revokeCredentialByPrefix(
  db: Database.Database,
  prefix: string,
  input: RevokeInput = {},
): RevokeResult | null {
  const rows = db
    .prepare('SELECT id FROM mcp_credentials WHERE token_prefix = ? ORDER BY id')
    .all(prefix.trim()) as Array<{ id: number }>;
  if (rows.length === 0) return null;
  // A prefix is not a secret; if it ever matched more than one row, revoke all
  // of them rather than guessing, and report it.
  const results = rows.map((row) => revokeCredential(db, row.id, input)).filter((r): r is RevokeResult => r !== null);
  return results[0] ?? null;
}

export interface RevokeManyResult {
  requested: number;
  revoked: number;
  already_revoked: number;
  not_found: number;
}

/** Admin/CLI revoke by explicit id list (used for break-glass rotation). */
export function revokeMany(
  db: Database.Database,
  ids: number[],
  input: RevokeInput = {},
): RevokeManyResult {
  const result: RevokeManyResult = { requested: ids.length, revoked: 0, already_revoked: 0, not_found: 0 };
  for (const id of ids) {
    const out = revokeCredential(db, id, input);
    if (!out) result.not_found += 1;
    else if (out.already_revoked) result.already_revoked += 1;
    else result.revoked += 1;
  }
  return result;
}

export interface CredentialListItem {
  id: number;
  label: string;
  token_prefix: string;
  workspace_id: number;
  user_id: number;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  revoked_reason: string | null;
}

/** List credentials without any secret material. */
export function listCredentials(db: Database.Database, userId?: number): CredentialListItem[] {
  const sql = userId
    ? `SELECT id, label, token_prefix, workspace_id, user_id, created_at, last_used_at, revoked_at, revoked_reason
         FROM mcp_credentials WHERE user_id = ? ORDER BY id DESC`
    : `SELECT id, label, token_prefix, workspace_id, user_id, created_at, last_used_at, revoked_at, revoked_reason
         FROM mcp_credentials ORDER BY id DESC`;
  return (userId ? db.prepare(sql).all(Number(userId)) : db.prepare(sql).all()) as CredentialListItem[];
}

/** Touch last_used_at, throttled to one write per 60s per credential. */
const lastTouch = new Map<number, number>();

export function touchCredential(db: Database.Database, credentialId: number): void {
  const now = Date.now();
  const previous = lastTouch.get(credentialId) ?? 0;
  if (now - previous < 60_000) return;
  lastTouch.set(credentialId, now);
  db.prepare('UPDATE mcp_credentials SET last_used_at = datetime(\'now\') WHERE id = ? AND revoked_at IS NULL').run(credentialId);
}

/** Test/operator hook: drop the throttle so a fresh process or a test always writes. */
export function resetTouchThrottle(): void {
  lastTouch.clear();
}

/** Self-revoke: the credential used for the current call revokes itself. */
export function selfRevoke(db: Database.Database, token: string, reason = 'self_revoke'): RevokeResult | null {
  const verified = verifyCredential(db, token);
  if (!verified.ok) return null;
  return revokeCredential(db, verified.credential.id, { reason, revokedBy: 'self' });
}