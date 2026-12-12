/**
 * Clock and small helpers shared by the retention runner.
 *
 * The L1.10 job lived here; L2.5 replaced its deletion logic with the
 * pack-driven runner in retentionRunner.ts. This module keeps the injected
 * clock (so tests can expire rows without waiting and an operator can operate
 * against a known time) and the read-only people count.
 */

import type Database from 'better-sqlite3';

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

/** People rows still present for a tenant (for audits/tests; not a policy). */
export function countActivePeople(db: Database.Database, tenantId: number): number {
  return Number(
    (
      db
        .prepare('SELECT COUNT(*) AS c FROM workspace_people WHERE tenant_id = ?')
        .get(tenantId) as { c: number }
    ).c,
  );
}