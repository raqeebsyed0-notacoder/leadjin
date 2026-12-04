/**
 * tenantScope.ts — the single place that decides "does this row belong to the
 * caller". Every route that takes an object id resolves it through these
 * helpers, so a tenant can never arrive from the path, query or body; the user
 * id always comes from the session.
 *
 * Note: `db.exec` in this project is SQLite DDL execution, not child_process.
 */

import type Database from 'better-sqlite3';

type Db = Database.Database;

const num = (value: number | string): number => Number(value);

/** The caller's lead, or undefined when it does not exist or is not theirs. */
export function ownedLead(
  db: Db,
  leadId: string,
  userId: number | string,
): Record<string, any> | undefined {
  return db
    .prepare('SELECT * FROM leads WHERE lead_id = ? AND user_id = ?')
    .get(String(leadId), num(userId)) as Record<string, any> | undefined;
}

/** The caller's social post, or undefined when it does not exist or is not theirs. */
export function ownedPost(
  db: Db,
  postId: number | string,
  userId: number | string,
): Record<string, any> | undefined {
  return db
    .prepare('SELECT * FROM social_posts WHERE id = ? AND user_id = ?')
    .get(num(postId), num(userId)) as Record<string, any> | undefined;
}

/** The caller's privacy request, or undefined when it does not exist or is not theirs. */
export function ownedPrivacyRequest(
  db: Db,
  requestId: string,
  userId: number | string,
): Record<string, any> | undefined {
  return db
    .prepare('SELECT * FROM privacy_requests WHERE id = ? AND user_id = ?')
    .get(String(requestId), String(userId)) as Record<string, any> | undefined;
}