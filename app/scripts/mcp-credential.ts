#!/usr/bin/env tsx
/**
 * mcp-credential.ts — operator CLI for MCP credentials (L3.2).
 *
 *   issue  --user-id <n> --workspace <slug|id> --label "<text>"
 *   list   [--user-id <n>]
 *   revoke <id|prefix> [--reason "<text>"]
 *
 * The plaintext token is printed exactly once, on issue. It is not stored and
 * not recoverable. Run against the runtime DATABASE_PATH (default leadjin.db)
 * from the app directory; this is an operator action, not a self-service one.
 *
 * Never prints token hashes or any secret.
 */

import Database from 'better-sqlite3';
import { resolveWorkspace } from '../src/services/tenantContext.js';
import {
  ensureMcpSchema,
  issueCredential,
  listCredentials,
  revokeCredential,
  revokeCredentialByPrefix,
} from '../src/mcp/credentials.js';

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
  console.error('  mcp-credential.ts revoke <id|prefix> [--reason "<text>"]');
  process.exit(64);
}

function main(): void {
  const command = process.argv[2];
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

    if (command === 'revoke') {
      const target = process.argv[3];
      if (!target) usage();
      const reason = arg('--reason', 'cli_revoke') as string;
      const looksLikeId = /^\d+$/.test(target);
      const result = looksLikeId
        ? revokeCredential(db, Number(target), { reason, revokedBy: 'cli' })
        : revokeCredentialByPrefix(db, target, { reason, revokedBy: 'cli' });

      if (!result) {
        console.error(`no credential matching ${target}`);
        process.exit(1);
      }
      console.log(
        `revoked credential ${result.id} at ${result.revoked_at}${result.already_revoked ? ' (already revoked)' : ''}`,
      );
      return;
    }

    usage();
  } finally {
    db.close();
  }
}

if (flagPresent('--help') || process.argv.includes('-h')) usage();
main();