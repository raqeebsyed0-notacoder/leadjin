#!/usr/bin/env tsx
/**
 * mcp-credential.ts — operator CLI for MCP credentials (L3.2, audited in L3.3.1).
 *
 *   issue  --user-id <n> --workspace <slug|id> --label "<text>"
 *   list   [--user-id <n>]
 *   revoke <id|prefix> --operator <id> [--reason "<text>"]
 *
 * The plaintext token is printed exactly once, on issue. It is not stored and
 * not recoverable. Run against the runtime DATABASE_PATH (default leadjin.db)
 * from the app directory; this is an operator action, not a self-service one.
 *
 * revoke requires an explicit operator identity: --operator <id>, or the
 * MCP_OPERATOR_ID environment variable when the operator sets it deliberately.
 * Without one the CLI refuses before it opens the database, writes no audit
 * row and does not revoke — an unattributed revocation must not be recorded.
 * A successful revocation writes exactly one mcp_admin_audit row with
 * actor_type='operator', the operator id as actor_id, the resolved credential
 * id as the target, the outcome and the reason (see audit.ts). The reason is
 * operator free text, so if it contains the credential's public token prefix
 * it is replaced by [redacted] before it is stored or written to the
 * credential row: every token starts with that prefix.
 *
 * Never prints token hashes or any secret.
 */

import Database from 'better-sqlite3';
import { resolveWorkspace } from '../src/services/tenantContext.js';
import { writeAdminAudit } from '../src/mcp/audit.js';
import {
  ensureMcpSchema,
  issueCredential,
  listCredentials,
  revokeCredential,
} from '../src/mcp/credentials.js';

const MCP_OPERATOR_ENV = 'MCP_OPERATOR_ID';
const MAX_REASON_LENGTH = 200;

function arg(flag: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index === -1) return fallback;
  return process.argv[index + 1];
}

function flagPresent(flag: string): boolean {
  return process.argv.includes(flag);
}

function openDb(): Database.Database {
  const path = process.env.DATABASE_PATH ?? process.env.DB_PATH ?? 'leadjin.db';
  const db = new Database(path);
  ensureMcpSchema(db);
  return db;
}

function usage(): never {
  console.error('usage:');
  console.error('  mcp-credential.ts issue  --user-id <n> --workspace <slug|id> --label "<text>"');
  console.error('  mcp-credential.ts list   [--user-id <n>]');
  console.error('  mcp-credential.ts revoke <id|prefix> --operator <id> [--reason "<text>"]');
  console.error('');
  console.error(`revoke requires an operator identity: --operator <id>, or ${MCP_OPERATOR_ENV} when set deliberately.`);
  console.error('Without one it refuses, writes no audit row and does not revoke.');
  process.exit(64);
}

interface OperatorIdentity {
  id: string;
  source: 'flag' | 'env';
}

/** Resolve the operator from the flag or the deliberate env fallback. */
function resolveOperator(): OperatorIdentity | null {
  const flag = arg('--operator')?.trim();
  if (flag) return { id: flag, source: 'flag' };
  const fromEnv = process.env[MCP_OPERATOR_ENV]?.trim();
  if (fromEnv) return { id: fromEnv, source: 'env' };
  return null;
}

/**
 * Require an operator before any database work. Exits 64 when absent so the
 * refusal cannot be mistaken for a revocation result.
 */
function requireOperator(): OperatorIdentity {
  const operator = resolveOperator();
  if (!operator) {
    console.error(`refusing to revoke: no operator identity (pass --operator <id> or set ${MCP_OPERATOR_ENV})`);
    console.error('refusing to revoke: an unattributed revocation must not be written');
    process.exit(64);
  }
  return operator;
}

/** Bound the reason and strip control characters so free text cannot shape a log line. */
function normalizeReason(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_REASON_LENGTH) || 'cli_revoke';
}

/**
 * The reason is operator free text. If it contains the credential's public
 * token prefix it is replaced wholesale: the prefix is not secret, but every
 * token starts with it, so a pasted token cannot survive partial redaction.
 */
function sanitizeReason(reason: string, tokenPrefix: string): string {
  if (!tokenPrefix) return reason;
  return reason.includes(tokenPrefix) ? '[redacted]' : reason;
}

type TargetResolution =
  | { kind: 'resolved'; id: number; tokenPrefix: string }
  | { kind: 'missing' }
  | { kind: 'ambiguous' };

/**
 * Resolve a CLI target to exactly one credential id. A prefix that matches
 * more than one credential is refused rather than revoked in bulk: one
 * revocation must produce one attributable audit row, never an unattributed
 * batch.
 */
function resolveCredentialTarget(db: Database.Database, target: string): TargetResolution {
  if (/^\d+$/.test(target)) {
    const row = db
      .prepare('SELECT id, token_prefix FROM mcp_credentials WHERE id = ?')
      .get(Number(target)) as { id: number; token_prefix: string } | undefined;
    return row ? { kind: 'resolved', id: row.id, tokenPrefix: row.token_prefix } : { kind: 'missing' };
  }

  const rows = db
    .prepare('SELECT id FROM mcp_credentials WHERE token_prefix = ? ORDER BY id')
    .all(target.trim()) as Array<{ id: number }>;
  if (rows.length === 0) return { kind: 'missing' };
  if (rows.length > 1) return { kind: 'ambiguous' };
  const row = rows[0]!;
  return { kind: 'resolved', id: row.id, tokenPrefix: target };
}

function revokeWithOperator(db: Database.Database, target: string, operator: OperatorIdentity): void {
  const looksLikeId = /^\d+$/.test(target);
  const via = looksLikeId ? 'id' : 'prefix';

  const resolved = resolveCredentialTarget(db, target);
  if (resolved.kind !== 'resolved') {
    // Refused lookup: still attributable, still exactly one row, no reason
    // (nothing was revoked to give a reason for).
    writeAdminAudit(db, {
      actorType: 'operator',
      actorId: operator.id,
      action: 'mcp.cli.credential.revoke',
      targetType: 'credential',
      targetId: target,
      outcome: 'refused',
      refusalReason: resolved.kind === 'ambiguous' ? 'ambiguous_prefix' : 'credential_not_found',
      details: { via, operator_source: operator.source },
    });
    console.error(
      resolved.kind === 'ambiguous'
        ? `ambiguous prefix ${target}: refusing to revoke multiple credentials`
        : `no credential matching ${target}`,
    );
    process.exit(1);
  }

  const result = revokeCredential(db, resolved.id, {
      reason: sanitizeReason(normalizeReason(arg('--reason', 'cli_revoke') as string), resolved.tokenPrefix),
      revokedBy: `operator:${operator.id}`,
    });
  if (!result) {
    // The credential disappeared between resolution and the revoke: one
    // attributable refusal, and no revocation to report as done.
    writeAdminAudit(db, {
      actorType: 'operator',
      actorId: operator.id,
      action: 'mcp.cli.credential.revoke',
      targetType: 'credential',
      targetId: target,
      outcome: 'refused',
      refusalReason: 'credential_not_found',
      details: { via, operator_source: operator.source },
    });
    console.error(`no credential matching ${target}`);
    process.exit(1);
  }

  writeAdminAudit(db, {
    actorType: 'operator',
    actorId: operator.id,
    action: 'mcp.cli.credential.revoke',
    targetType: 'credential',
    targetId: String(result.id),
    outcome: 'success',
    details: {
      already_revoked: result.already_revoked,
      reason: sanitizeReason(normalizeReason(arg('--reason', 'cli_revoke') as string), resolved.tokenPrefix),
      via,
      operator_source: operator.source,
    },
  });

  console.log(
    `revoked credential ${result.id} at ${result.revoked_at}${result.already_revoked ? ' (already revoked)' : ''}`,
  );
}

function main(): void {
  const command = process.argv[2];

  if (command === 'revoke') {
    const target = process.argv[3];
    if (!target) usage();
    // Refuse before openDb: with no operator identity there is no actor to
    // attribute a row to, so the database is not even opened.
    const operator = requireOperator();
    const db = openDb();
    try {
      revokeWithOperator(db, target, operator);
    } finally {
      db.close();
    }
    return;
  }

  const db = openDb();

  try {
    if (command === 'issue') {
      const userId = Number(arg('--user-id'));
      const workspace = arg('--workspace');
      const label = arg('--label', 'MCP credential');
      if (!Number.isInteger(userId) || userId <= 0 || !workspace) usage();

      const resolved = resolveWorkspace(db, userId, workspace);
      const { credential, token } = issueCredential(db, {
        userId,
        workspaceId: resolved.id,
        label: label as string,
      });

      console.log('credential issued');
      console.log(`  id:          ${credential.id}`);
      console.log(`  label:       ${credential.label}`);
      console.log(`  workspace:   ${resolved.slug} (${resolved.id})`);
      console.log(`  prefix:      ${credential.token_prefix}`);
      console.log('');
      console.log('token (shown once, store it in the MCP client secret store):');
      console.log(token);
      return;
    }

    if (command === 'list') {
      const userId = arg('--user-id');
      const rows = listCredentials(db, userId ? Number(userId) : undefined);
      if (rows.length === 0) {
        console.log('no credentials');
        return;
      }
      console.log('id  prefix         state     workspace  user  created_at            last_used_at');
      for (const row of rows) {
        const state = row.revoked_at ? `revoked ${row.revoked_at}` : 'active';
        console.log(
          `${row.id}  ${row.token_prefix}  ${state.padEnd(20)} ${row.workspace_id}         ${row.user_id}  ${row.created_at}  ${row.last_used_at ?? '-'}`,
        );
      }
      return;
    }

    usage();
  } finally {
    db.close();
  }
}

if (flagPresent('--help') || process.argv.includes('-h')) usage();
main();