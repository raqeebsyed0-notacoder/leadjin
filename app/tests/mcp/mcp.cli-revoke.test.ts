/**
 * L3.3.1 — the CLI revoke path requires an explicit operator identity and
 * writes the same audit row shape the L3.3 HTTP admin route writes.
 *
 * (a) without an operator (flag or MCP_OPERATOR_ID) the CLI refuses, writes
 *     no audit row and does not revoke;
 * (b) with an operator it revokes and writes exactly one row with
 *     actor_type='operator' and the operator's id, plus the revocation
 *     reason;
 * (c) the env fallback is deliberate and is recorded as such;
 * (d) no credential token or token hash appears in any audit row.
 *
 * Hermetic: the CLI runs against a temp SQLite copy of the repo fixture, with
 * DATABASE_PATH pointed at it. No server, no live database, no real secret.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureMcpSchema, hashToken, issueCredential } from '../../src/mcp/credentials.js';
import { createWorkspace, ensureTenantSchema } from '../../src/services/tenantContext.js';

const FIXTURE = path.resolve(__dirname, '../../data/test-gate1.db');
const SCRIPT = path.resolve(__dirname, '../../scripts/mcp-credential.ts');

interface CliDb {
  db: Database.Database;
  dbPath: string;
  userId: number;
  workspaceId: number;
  credentialId: number;
  token: string;
  close: () => void;
}

function makeDb(): CliDb {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leadjin-cli-'));
  const dbPath = path.join(dir, 'test.db');
  fs.copyFileSync(FIXTURE, dbPath);

  const db = new Database(dbPath);
  ensureTenantSchema(db);
  ensureMcpSchema(db);
  db.exec('DELETE FROM leads');
  // The copied fixture is a shared seed, not a blank slate: historical audit
  // rows in it are not this test's writes. Clear them (as leads above) so
  // the absolute counts below measure only the CLI invocation under test.
  db.exec('DELETE FROM mcp_admin_audit');

  const user = db.prepare('SELECT id FROM users ORDER BY id LIMIT 1 OFFSET 3').get() as { id: number };
  const workspace = createWorkspace(db, { slug: 'cli-a1', name: 'CLI workspace', userId: user.id });
  const { credential, token } = issueCredential(db, {
    userId: user.id,
    workspaceId: workspace.id,
    label: 'cli proof',
  });

  return {
    db,
    dbPath,
    userId: user.id,
    workspaceId: workspace.id,
    credentialId: credential.id,
    token,
    close: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Run the real CLI script. MCP_OPERATOR_ID is stripped from the inherited
 * environment so a host variable cannot satisfy the no-operator case by
 * accident; the test passes the identity deliberately when it wants it.
 */
function runCli(dbPath: string, args: string[], operatorEnv?: string): RunResult {
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_PATH: dbPath };
  delete env.MCP_OPERATOR_ID;
  if (operatorEnv !== undefined) env.MCP_OPERATOR_ID = operatorEnv;

  const res = spawnSync(process.execPath, ['--import', 'tsx', SCRIPT, ...args], {
    encoding: 'utf8',
    env,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

interface AuditRow {
  id: number;
  actor_type: string;
  actor_id: string;
  action: string;
  target_type: string;
  target_id: string;
  outcome: string;
  refusal_reason: string | null;
  details: string | null;
}

function auditRows(db: Database.Database): AuditRow[] {
  return db
    .prepare(
      'SELECT id, actor_type, actor_id, action, target_type, target_id, outcome, refusal_reason, details FROM mcp_admin_audit ORDER BY id',
    )
    .all() as AuditRow[];
}

function credentialRow(db: Database.Database, id: number) {
  return db
    .prepare('SELECT id, revoked_at, revoked_reason, revoked_by FROM mcp_credentials WHERE id = ?')
    .get(id) as { id: number; revoked_at: string | null; revoked_reason: string | null; revoked_by: string | null };
}

function expectNoSecretMaterial(rows: AuditRow[], secrets: string[]): void {
  const serialized = JSON.stringify(rows);
  for (const secret of secrets) expect(serialized).not.toContain(secret);
}

describe('L3.3.1 CLI revoke operator identity and audit', () => {
  let ctx: CliDb;

  beforeEach(() => {
    ctx = makeDb();
  });

  afterEach(() => ctx.close());

  it('(a) refuses a revoke without an operator and writes nothing', () => {
    const res = runCli(ctx.dbPath, ['revoke', String(ctx.credentialId)]);

    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/refus/);
    expect(res.stderr).toMatch(/--operator|MCP_OPERATOR_ID/);
    expect(res.stdout).not.toMatch(/revoked credential/);

    // Nothing was revoked and nothing was recorded: no unattributed row.
    expect(credentialRow(ctx.db, ctx.credentialId).revoked_at).toBeNull();
    expect(auditRows(ctx.db)).toHaveLength(0);
  });

  it('(a) refuses when --operator is present but empty', () => {
    const res = runCli(ctx.dbPath, ['revoke', String(ctx.credentialId), '--operator', '']);

    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/refus/);
    expect(credentialRow(ctx.db, ctx.credentialId).revoked_at).toBeNull();
    expect(auditRows(ctx.db)).toHaveLength(0);
  });

  it('(a) refuses before touching the database when the target does not exist', () => {
    const res = runCli(ctx.dbPath, ['revoke', '999999']);

    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/refus/);
    // The refusal is about the missing identity, not the missing credential:
    // no lookup and no row happened.
    expect(auditRows(ctx.db)).toHaveLength(0);
  });

  it('(b) revokes with an operator and writes exactly one audit row naming it', () => {
    const reason = 'vendor compromise';
    const res = runCli(ctx.dbPath, [
      'revoke',
      String(ctx.credentialId),
      '--operator',
      'op-42',
      '--reason',
      reason,
    ]);

    expect(res.status).toBe(0);
    expect(res.stdout).toContain(`revoked credential ${ctx.credentialId}`);

    const rows = auditRows(ctx.db);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.actor_type).toBe('operator');
    expect(row.actor_id).toBe('op-42');
    expect(row.action).toBe('mcp.cli.credential.revoke');
    expect(row.target_type).toBe('credential');
    expect(row.target_id).toBe(String(ctx.credentialId));
    expect(row.outcome).toBe('success');
    expect(row.refusal_reason).toBeNull();

    const details = JSON.parse(row.details ?? '{}') as Record<string, unknown>;
    expect(details.reason).toBe(reason);
    expect(details.via).toBe('id'); // target looked up by credential id
    expect(details.operator_source).toBe('flag');

    // The credential row carries the same identity and reason.
    const cred = credentialRow(ctx.db, ctx.credentialId);
    expect(cred.revoked_at).not.toBeNull();
    expect(cred.revoked_by).toBe('operator:op-42');
    expect(cred.revoked_reason).toBe(reason);

    // (d) no token or token hash in any audit row.
    expectNoSecretMaterial(rows, [ctx.token, hashToken(ctx.token)]);
  });

  it('(b) accepts the deliberate MCP_OPERATOR_ID fallback and records its source', () => {
    const res = runCli(ctx.dbPath, ['revoke', String(ctx.credentialId)], 'env-op-7');

    expect(res.status).toBe(0);
    const rows = auditRows(ctx.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_type).toBe('operator');
    expect(rows[0]!.actor_id).toBe('env-op-7');

    const details = JSON.parse(rows[0]!.details ?? '{}') as Record<string, unknown>;
    expect(details.operator_source).toBe('env');

    expectNoSecretMaterial(rows, [ctx.token, hashToken(ctx.token)]);
  });

  it('(b) revokes by prefix and audits the resolved credential id', () => {
    const second = issueCredential(ctx.db, {
      userId: ctx.userId,
      workspaceId: ctx.workspaceId,
      label: 'cli prefix proof',
    });

    const res = runCli(ctx.dbPath, [
      'revoke',
      second.credential.token_prefix,
      '--operator',
      'op-99',
      '--reason',
      'rotated',
    ]);

    expect(res.status).toBe(0);
    const rows = auditRows(ctx.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_type).toBe('operator');
    expect(rows[0]!.actor_id).toBe('op-99');
    expect(rows[0]!.target_id).toBe(String(second.credential.id));
    expect(rows[0]!.outcome).toBe('success');

    // The first credential is untouched by a prefix revoke of a different one.
    expect(credentialRow(ctx.db, ctx.credentialId).revoked_at).toBeNull();
  });

  it('(d) redacts a credential token pasted into the reason', () => {
    const res = runCli(ctx.dbPath, [
      'revoke',
      String(ctx.credentialId),
      '--operator',
      'op-leak',
      '--reason',
      `leaked ${ctx.token}`,
    ]);

    expect(res.status).toBe(0);
    const rows = auditRows(ctx.db);
    expect(rows).toHaveLength(1);
    expectNoSecretMaterial(rows, [ctx.token, hashToken(ctx.token)]);
    expect(JSON.stringify(rows)).not.toContain(ctx.token.slice(0, 12));

    // The credential row is redacted too, so the token is not in either place.
    expect(credentialRow(ctx.db, ctx.credentialId).revoked_reason).toBe('[redacted]');
  });

  it('list does not require an operator (only revoke is operator-scoped)', () => {
    const res = runCli(ctx.dbPath, ['list']);

    expect(res.status).toBe(0);
    expect(res.stdout).toContain(String(ctx.credentialId));
    expect(auditRows(ctx.db)).toHaveLength(0);
  });

  it('(b) refuses an ambiguous prefix instead of revoking a batch unattributed', () => {
    const second = issueCredential(ctx.db, {
      userId: ctx.userId,
      workspaceId: ctx.workspaceId,
      label: 'cli ambiguous proof',
    });
    const shared = ctx.db
      .prepare('SELECT token_prefix FROM mcp_credentials WHERE id = ?')
      .get(ctx.credentialId) as { token_prefix: string };
    ctx.db.prepare('UPDATE mcp_credentials SET token_prefix = ? WHERE id = ?').run(shared.token_prefix, second.credential.id);

    const res = runCli(ctx.dbPath, [
      'revoke',
      shared.token_prefix,
      '--operator',
      'op-amb',
      '--reason',
      'ambiguous',
    ]);

    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/ambiguous prefix/);

    const rows = auditRows(ctx.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe('refused');
    expect(rows[0]!.refusal_reason).toBe('ambiguous_prefix');
    expect(rows[0]!.actor_id).toBe('op-amb');

    // Nothing was revoked in the batch.
    expect(credentialRow(ctx.db, ctx.credentialId).revoked_at).toBeNull();
    expect(credentialRow(ctx.db, second.credential.id).revoked_at).toBeNull();
  });

  it('(d) writes no token material when the operator is recorded', () => {
    const res = runCli(ctx.dbPath, ['revoke', String(ctx.credentialId), '--operator', 'op-secret-scan']);
    expect(res.status).toBe(0);

    const rows = auditRows(ctx.db);
    expect(rows).toHaveLength(1);
    expectNoSecretMaterial(rows, [ctx.token, hashToken(ctx.token)]);
  });
});