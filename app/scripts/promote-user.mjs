#!/usr/bin/env node
/**
 * promote-user.mjs — the explicit, auditable path to founder/admin rights (L1.3 / LJ-039).
 *
 * Registration never grants founder or admin rights, whatever the signup
 * email address. An operator promotes an existing account with this CLI so
 * elevation is a deliberate, logged action against a named user row:
 *
 *   DATABASE_PATH=/path/to/leadjin.db node scripts/promote-user.mjs user@example.com
 *
 * By default the user becomes founder + admin (is_founder=1, is_admin=1,
 * subscription_plan='founder', plan='founder', monthly_searches_limit=-1,
 * ramadan_override=1) — the same bundle the old email-based auto-elevation
 * granted. Options:
 *
 *   --founder-only   set founder rights only (is_admin left unchanged)
 *   --admin-only     set admin rights only (is_founder left unchanged)
 *   --revoke         clear is_founder and is_admin (plan fields left unchanged)
 *
 * The user must already exist (register first); this tool never creates
 * accounts. It prints the row before and after so the change is auditable.
 */
import Database from 'better-sqlite3';

const args = process.argv.slice(2);
const email = args.find((a) => !a.startsWith('--'))?.toLowerCase().trim();

if (args.includes('--help') || args.includes('-h') || !email) {
  console.log(
    'Usage: DATABASE_PATH=<db> node scripts/promote-user.mjs <email> [--founder-only | --admin-only | --revoke]',
  );
  process.exit(email ? 0 : 1);
}

const dbPath = process.env.DATABASE_PATH || process.env.DB_PATH || 'leadjin.db';
const db = new Database(dbPath);

const before = db
  .prepare(
    'SELECT id, email, plan, subscription_plan, monthly_searches_limit, is_founder, is_admin, ramadan_override FROM users WHERE email = ?',
  )
  .get(email);

if (!before) {
  console.error(`promote-user: no user with email ${email} in ${dbPath}; register the account first`);
  db.close();
  process.exit(1);
}

if (args.includes('--revoke')) {
  db.prepare('UPDATE users SET is_founder = 0, is_admin = 0 WHERE email = ?').run(email);
} else if (args.includes('--admin-only')) {
  db.prepare('UPDATE users SET is_admin = 1 WHERE email = ?').run(email);
} else if (args.includes('--founder-only')) {
  db.prepare(
    "UPDATE users SET is_founder = 1, subscription_plan = 'founder', plan = 'founder', monthly_searches_limit = -1, ramadan_override = 1 WHERE email = ?",
  ).run(email);
} else {
  db.prepare(
    "UPDATE users SET is_founder = 1, is_admin = 1, subscription_plan = 'founder', plan = 'founder', monthly_searches_limit = -1, ramadan_override = 1 WHERE email = ?",
  ).run(email);
}

const after = db
  .prepare(
    'SELECT id, email, plan, subscription_plan, monthly_searches_limit, is_founder, is_admin, ramadan_override FROM users WHERE email = ?',
  )
  .get(email);
db.close();

console.log(JSON.stringify({ db: dbPath, before, after }, null, 2));
