/**
 * Acceptance check for src/services/draftApproval.ts.
 * Run: cd app && npx tsx tests/manual/draft-approval.check.ts
 * Prints PASS/FAIL lines; exits non-zero when any check fails.
 */
import Database from 'better-sqlite3';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  ensureApprovalTable,
  createDraft,
  listPendingApprovals,
  approveDraft,
  rejectDraft,
  isApproved,
  approvalGate,
} from '../../src/services/draftApproval';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`PASS ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), 'lj-draft-'));
const db = new Database(join(dir, 'check.db'));
try {
  ensureApprovalTable(db);
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='draft_approvals'")
    .all() as { name: string }[];
  check('ensureApprovalTable creates draft_approvals', tables.length === 1);

  const draft = createDraft(db, {
    emailQueueId: 101,
    leadId: 'lead-1',
    userId: 7,
    subject: 'مرحبا',
    body: 'intro',
  });
  check('createDraft writes a PENDING row', draft.status === 'PENDING' && draft.email_queue_id === 101);

  const again = createDraft(db, { emailQueueId: 101, leadId: 'lead-1' });
  check('createDraft is idempotent per queue row', again.id === draft.id);

  const pending = listPendingApprovals(db);
  check('listPendingApprovals returns the pending draft', pending.length === 1);

  const blockedBefore = approvalGate(db, 101);
  check('a pending draft blocks the send', blockedBefore.allowed === false && isApproved(db, 101) === false);

  const approved = approveDraft(db, draft.id, 7, 'founder');
  check('approveDraft releases it', approved.status === 'APPROVED' && isApproved(db, 101) === true);

  let threw = false;
  try {
    approveDraft(db, draft.id, 7, 'founder');
  } catch {
    threw = true;
  }
  check('approving twice is refused', threw);

  const d2 = createDraft(db, { emailQueueId: 102, leadId: 'lead-2', userId: 7 });
  const rejected = rejectDraft(db, d2.id, 7, 'wrong tone');
  check(
    'rejectDraft blocks the send',
    rejected.status === 'REJECTED' && approvalGate(db, 102).allowed === false,
  );

  const missing = approvalGate(db, 999);
  check('a queue row with no draft fails closed', missing.allowed === false && missing.reason === 'no_draft_recorded');
} finally {
  db.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
