/** Acceptance check for src/services/tenantContext.ts (F20). */
import Database from 'better-sqlite3';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  ensureTenantSchema,
  createWorkspace,
  resolveWorkspace,
  scopedWhere,
  assertSameWorkspace,
  assignLeadToWorkspace,
  listWorkspaceLeads,
  workspaceSummary,
  CrossWorkspaceError,
} from '../../src/services/tenantContext';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) { passed += 1; console.log(`PASS ${name}`); }
  else { failed += 1; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

const dir = mkdtempSync(join(tmpdir(), 'lj-tenant-'));
const db = new Database(join(dir, 'check.db'));
try {
  db.exec(`
    CREATE TABLE leads (lead_id TEXT PRIMARY KEY, company TEXT, user_id INTEGER);
    CREATE TABLE email_queue (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, to_email TEXT);
    CREATE TABLE email_sequences (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, name TEXT);
  `);
  const schema = ensureTenantSchema(db);
  check('the workspace table is created and the tenant column is added', schema.added.length === 3);
  const again = ensureTenantSchema(db);
  check('running the migration twice adds nothing the second time', again.added.length === 0);

  const ws = createWorkspace(db, { slug: 'acme', name: 'Acme KSA', userId: 7 });
  check('a workspace is created with its slug', ws.slug === 'acme' && ws.user_id === 7);
  const resolved = resolveWorkspace(db, 7, 'acme');
  check('a workspace resolves by slug for its owner', resolved.id === ws.id);
  let threw = false;
  try {
    resolveWorkspace(db, 999, 'acme');
  } catch {
    threw = true;
  }
  check('another user cannot resolve that workspace', threw === true);
  const fresh = resolveWorkspace(db, 42);
  check('a user with no workspace gets a default one', fresh.slug === 'default' && fresh.user_id === 42);

  db.prepare('INSERT INTO leads (lead_id, company, user_id) VALUES (?, ?, ?)').run('l-1', 'Acme', 7);
  db.prepare('INSERT INTO leads (lead_id, company, user_id) VALUES (?, ?, ?)').run('l-2', 'Other', 7);
  assignLeadToWorkspace(db, 'l-1', ws.id);
  assignLeadToWorkspace(db, 'l-2', fresh.id);

  const where = scopedWhere(ws.id);
  check('the scope clause is a bound parameter, never string-built', where.clause === 'tenant_id = ?' && where.params[0] === ws.id);
  const scoped = listWorkspaceLeads(db, ws.id);
  check('a scoped read returns only that workspace', scoped.length === 1 && scoped[0].lead_id === 'l-1');

  let refused = false;
  try {
    assertSameWorkspace(ws.id, { tenant_id: fresh.id });
  } catch (error) {
    refused = error instanceof CrossWorkspaceError && (error as CrossWorkspaceError).code === 'cross_workspace_refused';
  }
  check('a cross workspace row is refused', refused === true);
  let unassigned = false;
  try {
    assertSameWorkspace(ws.id, { tenant_id: null });
  } catch {
    unassigned = true;
  }
  check('an unassigned row is refused too', unassigned === true);

  const summary = workspaceSummary(db, 7);
  check('the summary counts leads per workspace', summary.find((s) => s.slug === 'acme')?.leads === 1);
} finally {
  db.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
