/**
 * consent-key-backfill.test.ts — L1.11b: the consent_key backfill tooling.
 *
 * Offline: in-memory SQLite, no server, no network, no live DB.
 *
 * The five required proofs:
 *   (1) report mode writes nothing (no stamps, no audit table, rows identical)
 *   (2) apply stamps only rows in scope (the pack the wording key belongs to)
 *   (3) a second apply touches zero rows (idempotent)
 *   (4) an unknown wording key is refused; a missing key is refused
 *   (5) the max-rows bound refuses without --i-mean-it; audit rows match
 */

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureConsentSchema } from '../src/services/pdplGate.js';
import {
  BackfillRefusedError,
  applyConsentKeyBackfill,
  reportEmptyConsentKeys,
} from '../src/services/consentKeyBackfill.js';

let db: Database.Database;

interface BasisSeed {
  contact_id: string;
  jurisdiction: string;
  consent_key: string;
  created_at: string;
}

const seedBasis = (seed: BasisSeed): void => {
  db.prepare(
    `INSERT INTO outreach_basis
       (contact_id, basis, consent_at, discovered_at, evidence_ref, sender_identity, arabic_notice,
        purpose, permitted_channels, jurisdiction, consent_key, withdrawn_at, withdrawn_action, created_at)
     VALUES (?, 'given', '2026-01-01T00:00:00Z', NULL, 'https://example.org/optin/x',
        'LEADJIN | CR 1 | Riyadh', 'notice', 'service', '["email"]', ?, ?, NULL, NULL, ?)`,
  ).run(seed.contact_id, seed.jurisdiction, seed.consent_key, seed.created_at);
};

const consentKeyOf = (contactId: string): string =>
  (
    db.prepare('SELECT consent_key FROM outreach_basis WHERE contact_id = ?').get(contactId) as {
      consent_key: string;
    }
  ).consent_key;

const backfillAuditRows = (): Array<{ tenant: string; wording_key: string; action: string; row_count: number }> =>
  db
    .prepare(
      'SELECT tenant, wording_key, action, row_count FROM consent_key_backfill_audit ORDER BY tenant',
    )
    .all() as Array<{ tenant: string; wording_key: string; action: string; row_count: number }>;

beforeEach(() => {
  db = new Database(':memory:');
  ensureConsentSchema(db);
  db.exec(
    'CREATE TABLE leads (lead_id TEXT PRIMARY KEY, user_id INTEGER);' +
      "INSERT INTO leads VALUES ('c-sa-1', 101), ('c-sa-2', 101), ('c-ae-1', 202), ('c-sa-keyed', 101);",
  );
  seedBasis({ contact_id: 'c-sa-1', jurisdiction: 'SA', consent_key: '', created_at: '2024-03-01T00:00:00Z' });
  seedBasis({ contact_id: 'c-sa-2', jurisdiction: 'SA', consent_key: '', created_at: '2024-07-15T00:00:00Z' });
  seedBasis({ contact_id: 'c-ae-1', jurisdiction: 'AE', consent_key: '', created_at: '2025-01-10T00:00:00Z' });
  seedBasis({ contact_id: 'c-orphan-sa', jurisdiction: 'SA', consent_key: '', created_at: '2023-12-31T00:00:00Z' });
  seedBasis({ contact_id: 'c-sa-keyed', jurisdiction: 'SA', consent_key: 'pdpl.consent', created_at: '2026-01-01T00:00:00Z' });
});

afterEach(() => {
  db.close();
});

describe('(1) report mode writes nothing', () => {
  it('groups empty rows by tenant and jurisdiction pack with oldest/newest dates', () => {
    const groups = reportEmptyConsentKeys(db);
    expect(groups).toEqual([
      { tenant: '101', jurisdiction: 'SA', count: 2, oldestCreatedAt: '2024-03-01T00:00:00Z', newestCreatedAt: '2024-07-15T00:00:00Z', packConsentKey: 'pdpl.consent' },
      { tenant: '202', jurisdiction: 'AE', count: 1, oldestCreatedAt: '2025-01-10T00:00:00Z', newestCreatedAt: '2025-01-10T00:00:00Z', packConsentKey: 'ae.consent' },
      { tenant: 'unassigned', jurisdiction: 'SA', count: 1, oldestCreatedAt: '2023-12-31T00:00:00Z', newestCreatedAt: '2023-12-31T00:00:00Z', packConsentKey: 'pdpl.consent' },
    ]);
  });

  it('leaves every row and the audit surface untouched', () => {
    const before = db.prepare('SELECT contact_id, consent_key FROM outreach_basis ORDER BY contact_id').all();
    const auditBefore = (db.prepare('SELECT COUNT(*) AS c FROM outreach_basis_audit').get() as { c: number }).c;

    reportEmptyConsentKeys(db);

    expect(db.prepare('SELECT contact_id, consent_key FROM outreach_basis ORDER BY contact_id').all()).toEqual(before);
    expect((db.prepare('SELECT COUNT(*) AS c FROM outreach_basis_audit').get() as { c: number }).c).toBe(auditBefore);
    // Report must not even create the backfill audit table.
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'consent_key_backfill_audit'").get(),
    ).toBeUndefined();
  });
});

describe('(2) apply stamps only rows in scope', () => {
  it('stamps the SA rows for pdpl.consent and leaves the AE row empty', () => {
    const result = applyConsentKeyBackfill(db, { wordingKey: 'pdpl.consent' });

    expect(result.totalActed).toBe(3);
    expect(consentKeyOf('c-sa-1')).toBe('pdpl.consent');
    expect(consentKeyOf('c-sa-2')).toBe('pdpl.consent');
    expect(consentKeyOf('c-orphan-sa')).toBe('pdpl.consent');
    expect(consentKeyOf('c-ae-1')).toBe('');
    // Already-keyed row untouched in value (not part of the acted count).
    expect(consentKeyOf('c-sa-keyed')).toBe('pdpl.consent');
  });

  it('respects a tenant filter', () => {
    const result = applyConsentKeyBackfill(db, { wordingKey: 'pdpl.consent', tenant: '101' });
    expect(result.totalActed).toBe(2);
    expect(consentKeyOf('c-orphan-sa')).toBe('');
  });
});

describe('(3) a second apply touches zero rows', () => {
  it('is idempotent and writes no second audit row', () => {
    applyConsentKeyBackfill(db, { wordingKey: 'pdpl.consent' });
    const auditAfterFirst = backfillAuditRows();

    const second = applyConsentKeyBackfill(db, { wordingKey: 'pdpl.consent' });

    expect(second.totalActed).toBe(0);
    expect(second.groups).toEqual([]);
    expect(backfillAuditRows()).toEqual(auditAfterFirst);
  });
});

describe('(4) unknown or missing wording key is refused', () => {
  it('refuses a key that is not a consent wording key in the registry', () => {
    expect(() => applyConsentKeyBackfill(db, { wordingKey: 'nope.unknown' })).toThrow(BackfillRefusedError);
    try {
      applyConsentKeyBackfill(db, { wordingKey: 'nope.unknown' });
      expect.unreachable();
    } catch (error) {
      expect((error as BackfillRefusedError).code).toBe('unknown_wording_key');
    }
    expect(consentKeyOf('c-sa-1')).toBe('');
  });

  it('refuses apply with no key at all', () => {
    try {
      applyConsentKeyBackfill(db, {});
      expect.unreachable();
    } catch (error) {
      expect((error as BackfillRefusedError).code).toBe('missing_wording_key');
    }
  });

  it('refuses a key that belongs to a different pack than the selected jurisdiction', () => {
    try {
      applyConsentKeyBackfill(db, { wordingKey: 'pdpl.consent', jurisdiction: 'AE' });
      expect.unreachable();
    } catch (error) {
      expect((error as BackfillRefusedError).code).toBe('wording_key_pack_mismatch');
    }
    expect(consentKeyOf('c-ae-1')).toBe('');
  });
});

describe('(5) the max-rows bound refuses without the override; audit matches', () => {
  it('refuses when the in-scope count exceeds maxRows and writes nothing stamped', () => {
    try {
      applyConsentKeyBackfill(db, { wordingKey: 'pdpl.consent', maxRows: 2 });
      expect.unreachable();
    } catch (error) {
      expect((error as BackfillRefusedError).code).toBe('max_rows_exceeded');
    }
    expect(consentKeyOf('c-sa-1')).toBe('');
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'consent_key_backfill_audit'").get(),
    ).toBeUndefined();
  });

  it('proceeds past the bound only with iMeanIt, and audit rows sum to the acted count', () => {
    const result = applyConsentKeyBackfill(db, { wordingKey: 'pdpl.consent', maxRows: 2, iMeanIt: true });

    expect(result.totalActed).toBe(3);
    const audit = backfillAuditRows();
    expect(audit).toEqual([
      { tenant: '101', wording_key: 'pdpl.consent', action: 'backfill', row_count: 2 },
      { tenant: 'unassigned', wording_key: 'pdpl.consent', action: 'backfill', row_count: 1 },
    ]);
    expect(audit.reduce((sum, row) => sum + row.row_count, 0)).toBe(result.totalActed);
    // Per-tenant audit rows name the key and say backfill, never a fresh consent.
    for (const row of audit) {
      expect(row.wording_key).toBe('pdpl.consent');
      expect(row.action).toBe('backfill');
    }
  });
});
