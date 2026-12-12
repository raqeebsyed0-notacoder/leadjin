/**
 * 0004 — mail_accounts.
 *
 * The mail account routes in server.ts write and read this table, but no
 * migration in this tree created it, so every create/delete returned 500
 * ("no such table: mail_accounts"). This adds the table the routes already
 * use: id, owner, address, SMTP host, the encrypted SMTP password and the
 * creation timestamp, unique per owner+address.
 */
import type { Migration } from '../migrate';

export const migration: Migration = {
  version: 4,
  name: 'mail_accounts',
  up(db: import('better-sqlite3').Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mail_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id),
        address TEXT NOT NULL,
        smtp_host TEXT NOT NULL,
        smtp_pass_enc TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (user_id, address)
      );
      CREATE INDEX IF NOT EXISTS idx_mail_accounts_user ON mail_accounts (user_id);
    `);
  },
  down(db: import('better-sqlite3').Database) {
    db.exec('DROP TABLE IF EXISTS mail_accounts');
  },
};
