/**
 * Acceptance check for src/services/signalCohorts.ts.
 * Run: cd app && npx tsx tests/manual/signal-cohorts.check.ts
 */
import Database from 'better-sqlite3';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { buildCohort, saveCohort, listCohorts } from '../../src/services/signalCohorts';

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

const dir = mkdtempSync(join(tmpdir(), 'lj-cohort-'));
const db = new Database(join(dir, 'check.db'));
try {
  db.exec(`
    CREATE TABLE leads (lead_id TEXT PRIMARY KEY, company TEXT, user_id INTEGER);
    CREATE TABLE intent_signals (
      id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id TEXT, company TEXT NOT NULL,
      signal_type TEXT NOT NULL, title TEXT NOT NULL, description TEXT, source TEXT, url TEXT,
      confidence INTEGER DEFAULT 50, dismissed INTEGER DEFAULT 0, detected_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      user_id INTEGER
    );
  `);
  db.prepare('INSERT INTO leads (lead_id, company) VALUES (?, ?)').run('lead-a', 'شركة أ');
  db.prepare('INSERT INTO leads (lead_id, company) VALUES (?, ?)').run('lead-b', 'Company B');
  db.prepare(
    `INSERT INTO intent_signals (lead_id, company, signal_type, title, url, confidence, dismissed)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run('lead-a', 'شركة أ', 'funding', 'Series A announced', 'https://example.sa/a', 80, 0);
  db.prepare(
    `INSERT INTO intent_signals (lead_id, company, signal_type, title, url, confidence, dismissed)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run('lead-b', 'Company B', 'hiring', 'Hiring a head of sales', 'https://example.sa/b', 60, 0);
  // dismissed, orphan (no lead row) and confidence-poor rows must never appear
  db.prepare(
    `INSERT INTO intent_signals (lead_id, company, signal_type, title, url, confidence, dismissed)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run('lead-a', 'شركة أ', 'hiring', 'dismissed row', 'https://example.sa/x', 90, 1);
  db.prepare(
    `INSERT INTO intent_signals (lead_id, company, signal_type, title, url, confidence, dismissed)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run('lead-ghost', 'Ghost', 'funding', 'orphan row', 'https://example.sa/g', 90, 0);
  db.prepare(
    `INSERT INTO intent_signals (lead_id, company, signal_type, title, url, confidence, dismissed)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run('lead-b', 'Company B', 'news', 'low confidence', 'https://example.sa/n', 10, 0);

  db.prepare('UPDATE leads SET user_id = 1').run();
  db.prepare('UPDATE intent_signals SET user_id = 1').run();

  const all = buildCohort(db, {}, 1);
  // live + attached: lead-a funding, lead-b hiring, lead-b news (low confidence is
  // only dropped when the caller asks for a minimum). Dismissed and orphan excluded.
  check('buildCohort returns only live, attached signals', all.count === 3, `count=${all.count}`);
  check(
    'each member carries its confirming URL and reason',
    all.members.every((m) => m.confirming_url && m.reason.includes(String(m.confirming_url))),
  );

  const funding = buildCohort(db, { signalType: 'funding' }, 1);
  check('cohort filters by intent type', funding.count === 1 && funding.members[0].lead_id === 'lead-a');
  check('the live count matches the rows returned', funding.count === funding.members.length);

  const strong = buildCohort(db, { minConfidence: 70 }, 1);
  check(
    'a dismissed and an orphan signal are both excluded',
    strong.count === 1 && strong.members.every((m) => m.lead_id !== 'lead-ghost'),
  );

  const none = buildCohort(db, { signalType: 'does-not-exist' }, 1);
  check('an empty cohort returns zero, not invented rows', none.count === 0 && none.members.length === 0);

  const saved = saveCohort(db, 'Funding KSA', { signalType: 'funding' }, 1);
  const listed = listCohorts(db, 1);
  check(
    'saveCohort and listCohorts round-trip',
    saved.name === 'Funding KSA' && listed.length === 1 && listed[0].filters.signalType === 'funding',
  );
} finally {
  db.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
