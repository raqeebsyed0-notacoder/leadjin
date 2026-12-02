/**
 * Acceptance check for src/services/inboxPoller.ts (F5, F6).
 * Run: cd app && npx tsx tests/manual/inbox-poller.check.ts
 * The IMAP client is a fixture: this check never opens a socket.
 */
import Database from 'better-sqlite3';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  createInboxPoller,
  recordReply,
  classifyReply,
  matchReplyToLead,
  stopSequenceForCompany,
  ensurePollerTables,
  normaliseAddress,
  type ParsedReply,
  type ReplySource,
} from '../../src/services/inboxPoller';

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

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'lj-inbox-'));
  const db = new Database(join(dir, 'check.db'));
  db.exec(`
    CREATE TABLE leads (lead_id TEXT PRIMARY KEY, user_id INTEGER, company TEXT, email TEXT);
    CREATE TABLE lead_replies (
      id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id TEXT NOT NULL, user_id INTEGER NOT NULL,
      original_outreach_id INTEGER, reply_body TEXT NOT NULL, category TEXT NOT NULL,
      confidence REAL DEFAULT 0, suggested_response TEXT, status TEXT DEFAULT 'pending',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE sequence_enrollments (
      id INTEGER PRIMARY KEY AUTOINCREMENT, sequence_id INTEGER NOT NULL, lead_id TEXT NOT NULL,
      user_id INTEGER NOT NULL, current_step INTEGER DEFAULT 0, status TEXT DEFAULT 'active',
      enrolled_at DATETIME DEFAULT CURRENT_TIMESTAMP, next_send_at DATETIME, completed_at DATETIME
    );
  `);
  ensurePollerTables(db);
  db.prepare('INSERT INTO leads (lead_id, user_id, company, email) VALUES (?, ?, ?, ?)').run('lead-a', 1, 'Acme Trading', 'buyer@acme.sa');
  db.prepare('INSERT INTO leads (lead_id, user_id, company, email) VALUES (?, ?, ?, ?)').run('lead-b', 1, 'Acme Trading', 'cfo@acme.sa');
  db.prepare('INSERT INTO leads (lead_id, user_id, company, email) VALUES (?, ?, ?, ?)').run('lead-c', 1, 'Other Co', 'x@other.sa');
  db.prepare('INSERT INTO sequence_enrollments (sequence_id, lead_id, user_id) VALUES (1, ?, 1)').run('lead-a');
  db.prepare('INSERT INTO sequence_enrollments (sequence_id, lead_id, user_id) VALUES (1, ?, 1)').run('lead-b');
  db.prepare('INSERT INTO sequence_enrollments (sequence_id, lead_id, user_id) VALUES (2, ?, 1)').run('lead-c');

  // address matching
  check('an address matches its lead', matchReplyToLead(db, 'Buyer <Buyer@Acme.SA>')?.leadId === 'lead-a');
  check('an unknown address matches nothing', matchReplyToLead(db, 'stranger@nowhere.sa') === null);
  check('normaliseAddress strips the display name', normaliseAddress('Buyer <Buyer@Acme.SA>') === 'buyer@acme.sa');

  // classification
  check('an interested reply classifies as interested', classifyReply('نعم، مهتم، لنتحدث').category === 'interested');
  check('an unsubscribe reply classifies as unsubscribe', classifyReply('please unsubscribe me').category === 'unsubscribe');
  check('an auto-reply classifies as out_of_office', classifyReply('Out of office until Sunday').category === 'out_of_office');

  // one reply stops the whole company, not just the person
  const stopped = stopSequenceForCompany(db, 'lead-a');
  const rows = db.prepare('SELECT lead_id, status FROM sequence_enrollments ORDER BY lead_id').all() as Array<{
    lead_id: string;
    status: string;
  }>;
  check(
    'one reply stops the sequence for the whole company',
    stopped === 2 && rows.find((r) => r.lead_id === 'lead-a')?.status === 'stopped' && rows.find((r) => r.lead_id === 'lead-b')?.status === 'stopped' && rows.find((r) => r.lead_id === 'lead-c')?.status === 'active',
  );

  // dedupe
  const reply: ParsedReply = { messageId: 'm-1', from: 'x@other.sa', subject: 're', body: 'interested, tell me more', receivedAt: '2026-12-03T08:00:00Z' };
  const first = recordReply(db, reply);
  const second = recordReply(db, reply);
  check('a reply is recorded once', first?.duplicate === false && second?.duplicate === true);
  const stored = db.prepare('SELECT category FROM lead_replies WHERE lead_id = ?').all('lead-c') as Array<{ category: string }>;
  check('the recorded reply carries its category', stored.length === 1 && stored[0].category === 'interested');

  // the poller itself, on a fixture source
  const fixtureSource: ReplySource = {
    async listReplies() {
      return [
        { messageId: 'm-2', from: 'cfo@acme.sa', subject: 're', body: 'Not interested, thanks', receivedAt: '2026-12-03T09:00:00Z' },
        { messageId: 'm-3', from: 'ghost@nowhere.sa', subject: 'hi', body: 'hello', receivedAt: '2026-12-03T09:05:00Z' },
      ];
    },
  };
  const poller = createInboxPoller({ db, account: { address: 'outreach@leadjin.ai' }, imapFactory: () => fixtureSource });
  const run = await poller.pollOnce();
  check(
    'the poller records matched replies and parks unmatched ones',
    run.fetched === 2 && run.recorded === 1 && run.unmatched === 1,
  );
  const cursor = db.prepare("SELECT cursor FROM inbox_poll_state WHERE account_address = 'outreach@leadjin.ai'").get() as
    | { cursor: string }
    | undefined;
  check('the poller advances its cursor', cursor?.cursor === '2026-12-03T09:05:00Z');

  const unconfigured = createInboxPoller({ db, account: { address: 'none@leadjin.ai' }, imapFactory: () => null });
  const none = await unconfigured.pollOnce();
  check('a mailbox with no client is a named reason, not a silent zero', none.reason === 'imap_unconfigured');

  db.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.log(`FAIL unexpected error — ${(error as Error).message}`);
  process.exit(1);
});
