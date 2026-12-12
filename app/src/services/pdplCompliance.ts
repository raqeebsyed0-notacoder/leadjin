/**
 * pdplCompliance.ts — read-only view model for one lead's PDPL position.
 *
 * The lead detail panel must answer three questions an operator actually asks:
 * which jurisdiction governs this record, when the recorded basis falls due, and
 * why a send would be refused. This module turns the recorded basis row plus the
 * shipped rule pack into that view. It never writes:
 *
 *   - no INSERT/UPDATE/DELETE, no new table, no write path;
 *   - `checkSendAllowed` is the gate's pure evaluator (its own contract: it never
 *     stamps the single `found` reach, so a display check cannot consume it);
 *   - a country with no pack is reported as recorded, never replaced by SA.
 *
 * Retention is anchored on the basis row's created_at — the same timestamp the
 * gate ages for retention_expired — so the displayed due date cannot disagree
 * with the refusal.
 */

import type Database from 'better-sqlite3';
import { checkSendAllowed, type BasisRow, type SendAllowedResult } from './pdplGate.js';
import { getRulePack, type Basis } from './rulePacks.js';

export interface ComplianceBasis {
  contact_id: string;
  basis: Basis;
  jurisdiction: string;
  consent_key: string;
  consent_at: string | null;
  discovered_at: string | null;
  created_at: string;
  permitted_channels: string[];
  withdrawn_at: string | null;
  purpose: string;
}

export interface ComplianceJurisdiction {
  /** The country recorded on the basis row. Always the recorded value, never a default. */
  code: string;
  /** Pack display name, or null when no rule pack covers the country. */
  name: string | null;
  pack_version: string | null;
  retention_days: number | null;
  /** ISO timestamp when the basis falls outside the pack's window; null when unknown. */
  retention_due: string | null;
  retention_state: 'current' | 'expired' | 'unknown';
  has_pack: boolean;
}

export interface ComplianceSend {
  channel: 'email' | 'reach';
  allowed: boolean;
  /** Stable gate reason; null when the send is allowed. */
  reason: string | null;
  /** The gate's own message, which names the country, window or wording key. */
  message: string | null;
  /** Country the refusal names, when the gate supplied one. */
  country: string | null;
}

export interface ComplianceLead {
  lead_id: string;
  basis: ComplianceBasis | null;
  jurisdiction: ComplianceJurisdiction | null;
  send: ComplianceSend;
}

const parseChannels = (raw: string | null | undefined): string[] => {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((entry) => String(entry).toLowerCase()) : [];
  } catch {
    return [];
  }
};

const DAY_MS = 86_400_000;

/**
 * Build the compliance view for one lead. Read-only: it selects the basis row
 * and runs the gate's pure evaluator. A missing row is `no_basis`, not a
 * default jurisdiction.
 */
export function buildComplianceLead(
  db: Database.Database,
  leadId: string,
  now: Date = new Date(),
): ComplianceLead {
  let row: BasisRow | undefined;
  try {
    row = db.prepare('SELECT * FROM outreach_basis WHERE contact_id = ?').get(leadId) as
      | BasisRow
      | undefined;
  } catch {
    // No basis table (or no row): the lead has no recorded basis.
    row = undefined;
  }

  if (!row) {
    return {
      lead_id: leadId,
      basis: null,
      jurisdiction: null,
      send: { channel: 'email', allowed: false, reason: 'no_basis', message: null, country: null },
    };
  }

  // The gate's channel→purpose mapping: reach channels are 'reach', email is 'service'.
  const channel: 'email' | 'reach' = row.basis === 'found' ? 'reach' : 'email';
  const verdict = checkSendAllowed(db, leadId, channel);
  // The gate's union has no `reason` on the allowed member, so the refused
  // member is named explicitly rather than relying on ternary narrowing.
  const refusal = verdict as Extract<SendAllowedResult, { allowed: false }>;
  const send: ComplianceSend = verdict.allowed
    ? { channel, allowed: true, reason: null, message: null, country: null }
    : {
        channel,
        allowed: false,
        reason: refusal.reason,
        message: refusal.message ?? null,
        country: refusal.country ?? null,
      };

  const pack = getRulePack(row.jurisdiction);
  const createdAt = Date.parse(row.created_at);
  const retentionDue =
    pack && Number.isFinite(createdAt)
      ? new Date(createdAt + pack.retentionDays * DAY_MS).toISOString()
      : null;
  const retentionState: ComplianceJurisdiction['retention_state'] = !pack
    ? 'unknown'
    : !Number.isFinite(createdAt)
      ? 'unknown'
      : retentionDue !== null && now.getTime() > Date.parse(retentionDue)
        ? 'expired'
        : 'current';

  return {
    lead_id: leadId,
    basis: {
      contact_id: row.contact_id,
      basis: row.basis as Basis,
      jurisdiction: row.jurisdiction,
      consent_key: row.consent_key,
      consent_at: row.consent_at,
      discovered_at: row.discovered_at,
      created_at: row.created_at,
      permitted_channels: parseChannels(row.permitted_channels),
      withdrawn_at: row.withdrawn_at,
      purpose: row.purpose,
    },
    jurisdiction: {
      code: row.jurisdiction,
      name: pack?.countryName ?? null,
      pack_version: pack?.version ?? null,
      retention_days: pack?.retentionDays ?? null,
      retention_due: retentionDue,
      retention_state: retentionState,
      has_pack: pack !== undefined,
    },
    send,
  };
}