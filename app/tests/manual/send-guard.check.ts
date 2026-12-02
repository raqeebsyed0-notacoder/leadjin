/**
 * Acceptance check for src/services/sendGuard.ts (F1 cap, F2 pacing + hours,
 * F3 warmup, F13 SPF/DKIM/DMARC).
 * Run: cd app && npx tsx tests/manual/send-guard.check.ts
 */
import Database from 'better-sqlite3';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  DEFAULT_DAILY_CAP,
  dailyCapState,
  officeHoursState,
  pacingDelayMs,
  PACING_MIN_MS,
  PACING_MAX_MS,
  paceState,
  warmupGate,
  lookupDns,
  deliverabilityGate,
  domainOf,
  evaluateSendGate,
  sentTodayForMailbox,
  warmupDayForMailbox,
  lastSendForMailbox,
} from '../../src/services/sendGuard';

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
  // 1. daily cap arithmetic
  const under = dailyCapState(10, 40);
  const at = dailyCapState(40, 40);
  check(
    'daily cap: under the cap is allowed, at the cap is refused',
    under.allowed === true && under.remaining === 30 && at.allowed === false && at.reason === 'daily_cap_reached',
  );
  check('daily cap defaults to a named ceiling', DEFAULT_DAILY_CAP === 40 && dailyCapState(0).dailyCap === 40);

  // 2. office hours in Riyadh time (UTC+3), Sunday-Thursday
  const inside = officeHoursState(new Date('2026-12-06T09:30:00Z')); // Sun 12:30 KSA
  const early = officeHoursState(new Date('2026-12-06T05:00:00Z')); // Sun 08:00 KSA
  const friday = officeHoursState(new Date('2026-12-04T09:00:00Z')); // Fri 12:00 KSA
  check(
    'office hours: open inside, closed before open, closed on Friday',
    inside.open === true && early.open === false && early.reason === 'before_hours' && friday.open === false && friday.reason === 'weekend',
  );

  // 3. pacing window
  const delays = [0, 0.25, 0.5, 0.99].map((s) => pacingDelayMs(s));
  check(
    'pacing: every delay lands in the 90-240s human window',
    delays.every((d) => d >= PACING_MIN_MS && d <= PACING_MAX_MS) && delays[0] < delays[3],
  );
  const wait = paceState(new Date('2026-12-06T09:00:00Z'), new Date('2026-12-06T09:00:30Z'));
  const clear = paceState(new Date('2026-12-06T09:00:00Z'), new Date('2026-12-06T09:10:00Z'));
  check('pacing: 30s after the last send is too soon, 10 minutes is clear', wait.allowed === false && clear.allowed === true);

  // 4. warmup ramp from sendingPolicy
  const day1 = warmupGate(0, 1);
  const day1Full = warmupGate(10, 1);
  const day6 = warmupGate(10, 6);
  check(
    'warmup: day 1 ceiling is 10, day 6 ceiling is the hard 50',
    day1.dailyCeiling === 10 && day1Full.allowed === false && day6.dailyCeiling === 50,
  );

  // 5. a real DNS lookup returns a structured triple (values are the live truth)
  const dns = await lookupDns('leadjin.ai');
  check(
    'DNS: a real lookup of leadjin.ai returns the three booleans',
    typeof dns.spf === 'boolean' && typeof dns.dkim === 'boolean' && typeof dns.dmarc === 'boolean',
    JSON.stringify(dns),
  );
  const gate = await deliverabilityGate('leadjin.ai');
  check(
    'DNS: the deliverability gate blocks when any record is missing',
    gate.blockSend === (dns.spf && dns.dkim && dns.dmarc ? false : true),
  );
  check('DNS: domainOf reads the recipient domain', domainOf('buyer@Example.SA') === 'example.sa');

  // 6. the whole gate on a real queue table
  const dir = mkdtempSync(join(tmpdir(), 'lj-guard-'));
  const db = new Database(join(dir, 'check.db'));
  try {
    db.exec(`CREATE TABLE email_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, lead_id TEXT, to_email TEXT,
      status TEXT, sent_at DATETIME, scheduled_at DATETIME
    )`);
    db.prepare("INSERT INTO email_queue (user_id, lead_id, to_email, status, sent_at) VALUES (1, 'l1', 'a@b.sa', 'SENT', datetime('now'))").run();
    check('queue read: today count and last send come from email_queue', sentTodayForMailbox(db, 1) === 1 && lastSendForMailbox(db, 1) instanceof Date);
    check('queue read: a fresh mailbox reads warmup day 1', warmupDayForMailbox(db, 999) === 1);

    const blocked = await evaluateSendGate(db, {
      userId: 1,
      toEmail: 'buyer@example.sa',
      now: new Date('2026-12-06T06:00:00Z'), // 09:00 KSA — inside hours
      dns: { spf: true, dkim: false, dmarc: true },
    });
    check(
      'gate: a missing DKIM record blocks the send (fail closed)',
      blocked.allowed === false && blocked.blockers.includes('dns:deliverability'),
    );
    const paceBlocked = await evaluateSendGate(db, { userId: 1, toEmail: 'buyer@example.sa', skipDns: true, now: new Date() });
    check('gate: pacing blocks a send straight after another one', paceBlocked.allowed === false && paceBlocked.blockers.some((b) => b.startsWith('pacing')));
    // Move the last send back so pacing is clear, and evaluate inside Riyadh office hours.
    db.prepare("UPDATE email_queue SET sent_at = '2026-12-06T05:00:00Z' WHERE user_id = 1").run();
    const clear = await evaluateSendGate(db, {
      userId: 1,
      toEmail: 'buyer@example.sa',
      now: new Date('2026-12-06T09:30:00Z'), // Sunday 12:30 KSA
      dns: { spf: true, dkim: true, dmarc: true },
    });
    check('gate: all five gates pass on a clean state', clear.allowed === true && clear.reason === 'allowed');
  } finally {
    db.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.log(`FAIL unexpected error — ${(error as Error).message}`);
  process.exit(1);
});
