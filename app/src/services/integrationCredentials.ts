/**
 * integrationCredentials.ts — per-tenant credentials for the five integrations
 * (L7.5, LJ-043 / T14): crmSync, social, mail, whatsapp, telegram.
 *
 * One row per tenant per integration (and per provider where an integration has
 * more than one transport, e.g. mail:smtp and mail:agentmail). The secret is
 * AES-256-GCM encrypted with a key derived by keyDerivation.deriveKey() from
 * LEADJIN_ADMIN_SECRET, so the store holds ciphertext only. There is no
 * environment fallback and no process-wide default: a caller that needs a
 * credential for a tenant gets that tenant's row or a typed error.
 *
 * Resolution happens at call time (every send re-reads the row and decrypts it),
 * so rotating or revoking a credential takes effect on the next call with no
 * restart. Revocation sets revoked_at; the row is kept for audit but is never
 * returned.
 *
 * Note: `db.exec` in this project is SQLite DDL execution, not child_process.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import type Database from 'better-sqlite3';
import { deriveKey } from './keyDerivation.js';

export type Integration = 'crmSync' | 'social' | 'mail' | 'whatsapp' | 'telegram';

export const INTEGRATIONS: readonly Integration[] = [
  'crmSync',
  'social',
  'mail',
  'whatsapp',
  'telegram',
];

const KEY_PURPOSE = 'integration-credential';
const KEY_VERSION = 1;
const FORMAT = `v${KEY_VERSION}`;

export interface CredentialMeta {
  [key: string]: unknown;
}

export interface ResolvedCredential {
  tenantId: number;
  integration: Integration;
  provider: string;
  /** The decrypted secret. Never logged, never serialized to a client. */
  secret: string;
  meta: CredentialMeta;
  updatedAt: string | null;
}

export interface CredentialSummary {
  id: number;
  tenantId: number;
  integration: Integration;
  provider: string;
  meta: CredentialMeta;
  keyVersion: number;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

export class MissingIntegrationCredentialError extends Error {
  readonly code = 'missing_integration_credential';
  readonly tenantId: number;
  readonly integration: Integration;

  constructor(tenantId: number, integration: Integration) {
    super(`No ${integration} credential for tenant ${tenantId}`);
    this.name = 'MissingIntegrationCredentialError';
    this.tenantId = tenantId;
    this.integration = integration;
  }
}

export class CredentialDecryptionError extends Error {
  readonly code = 'credential_decryption_failed';
  readonly tenantId: number;
  readonly integration: Integration;

  constructor(tenantId: number, integration: Integration, reason: string) {
    super(`Cannot decrypt ${integration} credential for tenant ${tenantId}: ${reason}`);
    this.name = 'CredentialDecryptionError';
    this.tenantId = tenantId;
    this.integration = integration;
  }
}

export class UnknownIntegrationError extends Error {
  readonly code = 'unknown_integration';
  constructor(integration: string) {
    super(`Unknown integration "${integration}"`);
    this.name = 'UnknownIntegrationError';
  }
}

function assertIntegration(integration: string): Integration {
  if (!(INTEGRATIONS as readonly string[]).includes(integration)) throw new UnknownIntegrationError(integration);
  return integration as Integration;
}

/** The AES-256-GCM key for this store, derived through keyDerivation. */
function key(): Buffer {
  return deriveKey(KEY_PURPOSE, KEY_VERSION);
}

export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return [
    FORMAT,
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    encrypted.toString('base64'),
  ].join(':');
}

export function decryptSecret(payload: string, tenantId: number, integration: Integration): string {
  const parts = String(payload ?? '').split(':');
  if (parts.length !== 4 || parts[0] !== FORMAT) {
    throw new CredentialDecryptionError(tenantId, integration, 'unrecognised envelope');
  }
  const [, ivB64, tagB64, dataB64] = parts;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(dataB64, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  } catch (error) {
    throw new CredentialDecryptionError(tenantId, integration, (error as Error).message);
  }
}

export function ensureIntegrationCredentialsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS integration_credentials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      integration TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'default',
      secret_enc TEXT NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}',
      key_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_integration_credentials_tenant
      ON integration_credentials (tenant_id, integration);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_integration_credentials_active
      ON integration_credentials (tenant_id, integration, provider)
      WHERE revoked_at IS NULL;
  `);
}

interface CredentialRow {
  id: number;
  tenant_id: number;
  integration: string;
  provider: string;
  secret_enc: string;
  meta: string;
  key_version: number;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
}

function parseMeta(raw: string): CredentialMeta {
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as CredentialMeta) : {};
  } catch {
    return {};
  }
}

function toSummary(row: CredentialRow): CredentialSummary {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    integration: row.integration as Integration,
    provider: row.provider,
    meta: parseMeta(row.meta),
    keyVersion: row.key_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revokedAt: row.revoked_at,
  };
}

/** Store or rotate the secret for one tenant/integration/provider. */
export function saveCredential(
  db: Database.Database,
  input: {
    tenantId: number;
    integration: Integration;
    provider?: string;
    secret: string;
    meta?: CredentialMeta;
  },
): CredentialSummary {
  if (!Number.isFinite(input.tenantId)) throw new Error('tenantId must be a number');
  const integration = assertIntegration(input.integration);
  const provider = String(input.provider ?? 'default');
  if (!input.secret || String(input.secret).length === 0) {
    throw new Error('credential secret must not be empty');
  }
  ensureIntegrationCredentialsTable(db);

  const meta = JSON.stringify(input.meta ?? {});
  const existing = db
    .prepare(
      `SELECT id FROM integration_credentials
       WHERE tenant_id = ? AND integration = ? AND provider = ? AND revoked_at IS NULL`,
    )
    .get(input.tenantId, integration, provider) as { id: number } | undefined;

  if (existing) {
    db.prepare(
      `UPDATE integration_credentials
       SET secret_enc = ?, meta = ?, key_version = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
    ).run(encryptSecret(input.secret), meta, KEY_VERSION, existing.id);
  } else {
    db.prepare(
      `INSERT INTO integration_credentials
         (tenant_id, integration, provider, secret_enc, meta, key_version)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(input.tenantId, integration, provider, encryptSecret(input.secret), meta, KEY_VERSION);
  }

  const row = db
    .prepare(
      `SELECT * FROM integration_credentials
       WHERE tenant_id = ? AND integration = ? AND provider = ? AND revoked_at IS NULL`,
    )
    .get(input.tenantId, integration, provider) as CredentialRow;
  return toSummary(row);
}

/** Revoke a credential (all providers for the integration when omitted). */
export function revokeCredential(
  db: Database.Database,
  tenantId: number,
  integration: Integration,
  provider?: string,
): number {
  ensureIntegrationCredentialsTable(db);
  const result = provider
    ? db
        .prepare(
          `UPDATE integration_credentials SET revoked_at = CURRENT_TIMESTAMP
           WHERE tenant_id = ? AND integration = ? AND provider = ? AND revoked_at IS NULL`,
        )
        .run(tenantId, integration, provider)
    : db
        .prepare(
          `UPDATE integration_credentials SET revoked_at = CURRENT_TIMESTAMP
           WHERE tenant_id = ? AND integration = ? AND revoked_at IS NULL`,
        )
        .run(tenantId, integration);
  return result.changes;
}

/** Resolve the active credential for a tenant/integration, or throw typed. */
export function resolveCredential(
  db: Database.Database,
  tenantId: number,
  integration: Integration,
  options: { provider?: string } = {},
): ResolvedCredential {
  const resolved = assertIntegration(integration);
  ensureIntegrationCredentialsTable(db);
  const provider = options.provider ?? 'default';

  const row = db
    .prepare(
      `SELECT * FROM integration_credentials
       WHERE tenant_id = ? AND integration = ? AND provider = ? AND revoked_at IS NULL
       ORDER BY id DESC LIMIT 1`,
    )
    .get(tenantId, resolved, provider) as CredentialRow | undefined;

  if (!row) throw new MissingIntegrationCredentialError(tenantId, resolved);

  let secret: string;
  try {
    secret = decryptSecret(row.secret_enc, tenantId, resolved);
  } catch (error) {
    if (error instanceof CredentialDecryptionError) throw error;
    throw new CredentialDecryptionError(tenantId, resolved, (error as Error).message);
  }

  return {
    tenantId,
    integration: resolved,
    provider: row.provider,
    secret,
    meta: parseMeta(row.meta),
    updatedAt: row.updated_at,
  };
}

/** True when the tenant has an active credential — never returns the secret. */
export function hasCredential(
  db: Database.Database,
  tenantId: number,
  integration: Integration,
  provider?: string,
): boolean {
  ensureIntegrationCredentialsTable(db);
  const row = provider
    ? db
        .prepare(
          `SELECT id FROM integration_credentials
           WHERE tenant_id = ? AND integration = ? AND provider = ? AND revoked_at IS NULL
           LIMIT 1`,
        )
        .get(tenantId, integration, provider)
    : db
        .prepare(
          `SELECT id FROM integration_credentials
           WHERE tenant_id = ? AND integration = ? AND revoked_at IS NULL
           ORDER BY id DESC LIMIT 1`,
        )
        .get(tenantId, integration);
  return Boolean(row);
}

/** Metadata-only listing for status endpoints; secrets are never selected. */
export function listCredentials(db: Database.Database, tenantId: number): CredentialSummary[] {
  ensureIntegrationCredentialsTable(db);
  const rows = db
    .prepare(
      `SELECT * FROM integration_credentials
       WHERE tenant_id = ? AND revoked_at IS NULL
       ORDER BY integration, provider`,
    )
    .all(tenantId) as CredentialRow[];
  return rows.map(toSummary);
}

/** Remove every row for a tenant (onboarding/reset). Secrets gone with the rows. */
export function deleteCredentialsForTenant(db: Database.Database, tenantId: number): number {
  ensureIntegrationCredentialsTable(db);
  return db.prepare('DELETE FROM integration_credentials WHERE tenant_id = ?').run(tenantId).changes;
}