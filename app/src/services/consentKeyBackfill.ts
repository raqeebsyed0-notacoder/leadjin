/**
 * consentKeyBackfill.ts — L1.11b: backfill tooling for pre-L1.11 basis rows.
 *
 * Since L1.11, `recordBasis` pins the pack's consent wording key on every
 * `outreach_basis` row and the gate refuses a send whose key differs from the
 * pack's current key with `consent_key_outdated` (pdplGate.ts). Rows recorded
 * before that lane carry an empty `consent_key`, so those contacts are refused
 * until the row is backfilled onto a wording version or re-recorded. This
 * module is the tooling only; the choice between backfill and forced
 * re-collection belongs to the owner.
 *
 * Contract:
 *  - Report (`reportEmptyConsentKeys`) is read-only: SELECTs only. It never
 *    creates a table or a column, so a report run leaves the DB byte-identical.
 *  - Apply (`applyConsentKeyBackfill`) requires an explicit wording key that
 *    exists in the wording registry (the consent keys in rulePacks.ts, the
 *    only keys the gate compares a row against). It stamps only empty rows
 *    whose jurisdiction is the pack that key belongs to — a key can never be
 *    stamped onto another pack's rows — optionally narrowed to one tenant.
 *  - Apply refuses, before writing anything, when the in-scope count exceeds
 *    `maxRows` (default 500) unless `iMeanIt` is set.
 *  - Apply runs in one transaction and writes one row per acted-on tenant to
 *    `consent_key_backfill_audit`, naming the key, the count, and
 *    action='backfill' (explicitly not a fresh consent).
 *  - Idempotent: stamped rows are no longer empty, so a second apply acts on
 *    zero rows and writes no audit row.
 *
 * Tenant: `outreach_basis` has no tenant column. A basis row's tenant is the
 * owner (`user_id`) of the lead with `lead_id = contact_id`, when that lead
 * row exists; otherwise the row is grouped under tenant `unassigned` rather
 * than silently dropped from the count.
 */

import type Database from 'better-sqlite3';
import { getRulePack, RULE_PACKS, type RulePack } from './rulePacks.js';
import { ensureConsentSchema } from './pdplGate.js';

export const DEFAULT_MAX_ROWS = 500;
export const UNASSIGNED_TENANT = 'unassigned';
export const BLANK_JURISDICTION = '(blank)';

export type BackfillRefusalCode =
  | 'missing_wording_key'
  | 'unknown_wording_key'
  | 'wording_key_pack_mismatch'
  | 'max_rows_exceeded'
  | 'invalid_max_rows'
  | 'basis_table_missing';

export class BackfillRefusedError extends Error {
  readonly code: BackfillRefusalCode;

  constructor(code: BackfillRefusalCode, message: string) {
    super(message);
    this.name = 'BackfillRefusedError';
    this.code = code;
  }
}

/** The consent wording keys the gate can ever compare a row against. */
export function consentWordingKeys(): string[] {
  return Array.from(new Set(Object.values(RULE_PACKS).map((pack) => pack.consentWordingKeys.consent))).sort();
}

/** The pack a consent wording key belongs to, if it is in the registry. */
export function packForConsentWordingKey(key: string): RulePack | undefined {
  const wanted = key.trim();
  if (!wanted) return undefined;
  return Object.values(RULE_PACKS).find((pack) => pack.consentWordingKeys.consent === wanted);
}

export interface BackfillFilters {
  /** Tenant (`leads.user_id` as text, or 'unassigned'); omit for all tenants. */
  tenant?: string;
  /** Jurisdiction pack code (e.g. 'SA'); omit for all packs. */
  jurisdiction?: string;
  /** Only rows in the scope of this wording key's pack. */
  wordingKey?: string;
}

export interface EmptyConsentKeyGroup {
  tenant: string;
  jurisdiction: string;
  count: number;
  oldestCreatedAt: string | null;
  newestCreatedAt: string | null;
  packConsentKey: string | null;
}

export interface ApplyConsentKeyBackfillOptions extends BackfillFilters {
  wordingKey?: string;
  maxRows?: number;
  iMeanIt?: boolean;
  /** ISO timestamp written to audit rows; defaults to now. */
  now?: string;
}

export interface ConsentKeyBackfillResult {
  wordingKey: string;
  jurisdiction: string;
  totalActed: number;
  groups: Array<{ tenant: string; jurisdiction: string; rowCount: number }>;
  /** Empty-key rows still remaining after the apply (other packs / out of scope). */
  remainingEmpty: number;
}

interface ScopeRow {
  contact_id: string;
  tenant: string;
  jurisdiction: string;
}

interface SchemaShape {
  hasBasisTable: boolean;
  hasLeadsTable: boolean;
  hasConsentKeyColumn: boolean;
  hasJurisdictionColumn: boolean;
  hasCreatedAtColumn: boolean;
}

const tableExists = (db: Database.Database, name: string): boolean =>
  db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) !== undefined;

const columnsOf = (db: Database.Database, table: string): Set<string> =>
  new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
      (column) => column.name,
    ),
  );

function schemaShape(db: Database.Database): SchemaShape {
  const hasBasisTable = tableExists(db, 'outreach_basis');
  const basisColumns = hasBasisTable ? columnsOf(db, 'outreach_basis') : new Set<string>();
  const hasLeadsTable = tableExists(db, 'leads');
  const leadColumns = hasLeadsTable ? columnsOf(db, 'leads') : new Set<string>();
  return {
    hasBasisTable,
    // Tenant resolution needs both join keys; without them every row is unassigned.
    hasLeadsTable:
      hasLeadsTable && leadColumns.has('lead_id') && leadColumns.has('user_id'),
    hasConsentKeyColumn: basisColumns.has('consent_key'),
    hasJurisdictionColumn: basisColumns.has('jurisdiction'),
    hasCreatedAtColumn: basisColumns.has('created_at'),
  };
}

const tenantExpr = (shape: SchemaShape): string =>
  shape.hasLeadsTable
    ? `COALESCE(CAST(l.user_id AS TEXT), '${UNASSIGNED_TENANT}')`
    : `'${UNASSIGNED_TENANT}'`;

const jurisdictionExpr = (shape: SchemaShape): string =>
  shape.hasJurisdictionColumn
    ? `COALESCE(NULLIF(TRIM(b.jurisdiction), ''), '${BLANK_JURISDICTION}')`
    : `'${BLANK_JURISDICTION}'`;

const emptyKeyPredicate = (shape: SchemaShape): string =>
  shape.hasConsentKeyColumn
    ? `(b.consent_key IS NULL OR TRIM(b.consent_key) = '')`
    : '1 = 1';

function scopeClauses(
  shape: SchemaShape,
  filters: BackfillFilters,
  packCountry?: string,
): { clauses: string[]; params: string[] } {
  const clauses = [emptyKeyPredicate(shape)];
  const params: string[] = [];
  const tenant = filters.tenant?.trim();
  if (tenant) {
    clauses.push(`${tenantExpr(shape)} = ?`);
    params.push(tenant);
  }
  const jurisdiction = (filters.jurisdiction ?? packCountry)?.trim().toUpperCase();
  if (jurisdiction) {
    clauses.push(`${jurisdictionExpr(shape)} = ?`);
    params.push(jurisdiction);
  } else if (filters.wordingKey?.trim()) {
    const pack = packForConsentWordingKey(filters.wordingKey);
    if (pack) {
      clauses.push(`${jurisdictionExpr(shape)} = ?`);
      params.push(pack.country);
    }
  }
  return { clauses, params };
}

const fromClause = (shape: SchemaShape): string =>
  shape.hasLeadsTable
    ? 'outreach_basis b LEFT JOIN leads l ON l.lead_id = b.contact_id'
    : 'outreach_basis b';

/**
 * Read-only report: empty-`consent_key` rows grouped by tenant and
 * jurisdiction pack, with the oldest and newest `created_at` per group.
 * SELECTs only — safe to run against any copy of the database.
 */
export function reportEmptyConsentKeys(
  db: Database.Database,
  filters: BackfillFilters = {},
): EmptyConsentKeyGroup[] {
  const shape = schemaShape(db);
  if (!shape.hasBasisTable) {
    throw new BackfillRefusedError(
      'basis_table_missing',
      'outreach_basis table does not exist in this database; nothing to report',
    );
  }
  if (filters.wordingKey?.trim() && !packForConsentWordingKey(filters.wordingKey)) {
    throw new BackfillRefusedError(
      'unknown_wording_key',
      `wording key ${JSON.stringify(filters.wordingKey.trim())} is not in the wording registry ` +
        `(known consent keys: ${consentWordingKeys().join(', ')})`,
    );
  }
  const { clauses, params } = scopeClauses(shape, filters);
  const oldest = shape.hasCreatedAtColumn ? 'MIN(b.created_at)' : 'NULL';
  const newest = shape.hasCreatedAtColumn ? 'MAX(b.created_at)' : 'NULL';
  const rows = db
    .prepare(
      `SELECT ${tenantExpr(shape)} AS tenant, ${jurisdictionExpr(shape)} AS jurisdiction,
              COUNT(*) AS count, ${oldest} AS oldest_created_at, ${newest} AS newest_created_at
         FROM ${fromClause(shape)}
        WHERE ${clauses.join(' AND ')}
        GROUP BY tenant, jurisdiction
        ORDER BY tenant, jurisdiction`,
    )
    .all(...params) as Array<{
    tenant: string;
    jurisdiction: string;
    count: number;
    oldest_created_at: string | null;
    newest_created_at: string | null;
  }>;
  return rows.map((row) => ({
    tenant: row.tenant,
    jurisdiction: row.jurisdiction,
    count: Number(row.count),
    oldestCreatedAt: row.oldest_created_at,
    newestCreatedAt: row.newest_created_at,
    packConsentKey: getRulePack(row.jurisdiction)?.consentWordingKeys.consent ?? null,
  }));
}

function selectScopeRows(
  db: Database.Database,
  shape: SchemaShape,
  filters: BackfillFilters,
  packCountry: string,
): ScopeRow[] {
  const { clauses, params } = scopeClauses(shape, filters, packCountry);
  return db
    .prepare(
      `SELECT b.contact_id AS contact_id, ${tenantExpr(shape)} AS tenant,
              ${jurisdictionExpr(shape)} AS jurisdiction
         FROM ${fromClause(shape)}
        WHERE ${clauses.join(' AND ')}
        ORDER BY tenant, b.contact_id`,
    )
    .all(...params) as ScopeRow[];
}

const BACKFILL_AUDIT_DDL = `
  CREATE TABLE IF NOT EXISTS consent_key_backfill_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant TEXT NOT NULL,
    jurisdiction TEXT NOT NULL,
    wording_key TEXT NOT NULL,
    row_count INTEGER NOT NULL,
    action TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`;

/**
 * Stamp `wordingKey` onto the empty-`consent_key` rows in scope, in one
 * transaction, with one audit row per acted-on tenant. Refuses (writing
 * nothing) on a missing key, an unknown key, a key/jurisdiction pack
 * mismatch, or an in-scope count above `maxRows` without `iMeanIt`.
 */
export function applyConsentKeyBackfill(
  db: Database.Database,
  options: ApplyConsentKeyBackfillOptions,
): ConsentKeyBackfillResult {
  const wordingKey = options.wordingKey?.trim() ?? '';
  if (!wordingKey) {
    throw new BackfillRefusedError(
      'missing_wording_key',
      `refusing to backfill without an explicit --wording-key (known consent keys: ${consentWordingKeys().join(', ')})`,
    );
  }
  const pack = packForConsentWordingKey(wordingKey);
  if (!pack) {
    throw new BackfillRefusedError(
      'unknown_wording_key',
      `wording key ${JSON.stringify(wordingKey)} is not in the wording registry ` +
        `(known consent keys: ${consentWordingKeys().join(', ')})`,
    );
  }
  const requestedJurisdiction = options.jurisdiction?.trim().toUpperCase();
  if (requestedJurisdiction && requestedJurisdiction !== pack.country) {
    throw new BackfillRefusedError(
      'wording_key_pack_mismatch',
      `wording key ${JSON.stringify(wordingKey)} belongs to the ${pack.country} pack, not ${requestedJurisdiction}; ` +
        'refusing to stamp one pack\'s key onto another pack\'s rows',
    );
  }
  const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
  if (!Number.isInteger(maxRows) || maxRows < 0) {
    throw new BackfillRefusedError(
      'invalid_max_rows',
      `--max-rows must be a non-negative integer, got ${String(options.maxRows)}`,
    );
  }

  const shapeBefore = schemaShape(db);
  if (!shapeBefore.hasBasisTable) {
    throw new BackfillRefusedError(
      'basis_table_missing',
      'outreach_basis table does not exist in this database; nothing to backfill',
    );
  }
  const selected = selectScopeRows(db, shapeBefore, options, pack.country);
  if (selected.length > maxRows && !options.iMeanIt) {
    throw new BackfillRefusedError(
      'max_rows_exceeded',
      `refusing to backfill ${selected.length} rows: exceeds --max-rows ${maxRows} ` +
        '(pass --i-mean-it to override, or narrow the scope with --tenant / --jurisdiction)',
    );
  }

  // Only now, past every refusal, do we write: schema first (legacy DBs may
  // lack consent_key), then one transaction over stamps + per-tenant audit.
  ensureConsentSchema(db);
  db.exec(BACKFILL_AUDIT_DDL);
  const appliedAt = options.now?.trim() || new Date().toISOString();

  const stamp = db.prepare(
    `UPDATE outreach_basis SET consent_key = ?
      WHERE contact_id = ? AND (consent_key IS NULL OR TRIM(consent_key) = '')`,
  );
  const insertAudit = db.prepare(
    `INSERT INTO consent_key_backfill_audit (tenant, jurisdiction, wording_key, row_count, action, applied_at)
     VALUES (?, ?, ?, ?, 'backfill', ?)`,
  );

  const runApply = db.transaction((): ConsentKeyBackfillResult => {
    const shape = schemaShape(db);
    const inScope = selectScopeRows(db, shape, options, pack.country);
    if (inScope.length > maxRows && !options.iMeanIt) {
      throw new BackfillRefusedError(
        'max_rows_exceeded',
        `refusing to backfill ${inScope.length} rows: exceeds --max-rows ${maxRows}`,
      );
    }
    const byTenant = new Map<string, { jurisdiction: string; rowCount: number }>();
    for (const row of inScope) {
      const stamped = stamp.run(wordingKey, row.contact_id);
      if (stamped.changes === 1) {
        const group = byTenant.get(row.tenant) ?? { jurisdiction: row.jurisdiction, rowCount: 0 };
        group.rowCount += 1;
        byTenant.set(row.tenant, group);
      }
    }
    const groups = Array.from(byTenant.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([tenant, group]) => ({ tenant, jurisdiction: group.jurisdiction, rowCount: group.rowCount }));
    for (const group of groups) {
      insertAudit.run(group.tenant, group.jurisdiction, wordingKey, group.rowCount, appliedAt);
    }
    const remaining = reportEmptyConsentKeys(db);
    return {
      wordingKey,
      jurisdiction: pack.country,
      totalActed: groups.reduce((sum, group) => sum + group.rowCount, 0),
      groups,
      remainingEmpty: remaining.reduce((sum, group) => sum + group.count, 0),
    };
  });

  return runApply();
}
