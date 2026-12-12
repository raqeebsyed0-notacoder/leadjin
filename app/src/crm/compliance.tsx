/**
 * ComplianceBlock — the compact PDPL facts for one lead, read from the API.
 *
 * Renders exactly what the operator needs on the record: the jurisdiction the
 * record is governed by, the retention window and the date it falls due, the
 * recorded basis with its consent wording key, and — when a send would be
 * refused — the refusal in plain English with the rule that caused it.
 *
 * Presentation only: the data comes from `buildComplianceLead` (read-only) and
 * is passed in, so the block can be tested from fixtures without a database.
 * No default jurisdiction is ever rendered: with no recorded basis the facts
 * show an em dash and the refusal is `no_basis`.
 */
import React from 'react';
import { ShieldCheck } from 'lucide-react';
import type { ComplianceLead } from '../services/pdplCompliance';

export interface ComplianceBlockProps {
  data: ComplianceLead | null;
  loading?: boolean;
  error?: string | null;
}

interface RefusalCopy {
  text: string;
  rule: string;
}

/**
 * Plain English for each gate reason, plus the rule that caused it. The raw
 * reason code is shown alongside so support can trace the refusal without a
 * second lookup.
 */
const refusalCopy = (data: ComplianceLead): RefusalCopy | null => {
  if (data.send.allowed) return null;
  const reason = data.send.reason ?? 'unknown';
  const jurisdiction = data.jurisdiction;
  const country = data.send.country ?? jurisdiction?.code ?? null;
  const name = jurisdiction?.name ?? country ?? 'this jurisdiction';

  switch (reason) {
    case 'no_basis':
      return {
        text: 'No consent basis is recorded for this contact, so no send is permitted.',
        rule: 'a send requires a recorded basis (check_send_allowed found no row in outreach_basis)',
      };
    case 'unsupported_jurisdiction':
      return {
        text: `No rule pack covers ${country ?? 'this country'}, so every send is refused; there is no default pack.`,
        rule: 'fail-closed jurisdiction lookup — an unknown country never falls back to SA',
      };
    case 'channel_not_permitted':
      return {
        text: `This channel (${data.send.channel}) is not permitted for ${name}, so the channel is refused.`,
        rule: 'sendRestrictions.channels — the country’s channel ceiling',
      };
    case 'retention_expired':
      return {
        text: `This record is past the ${jurisdiction?.retention_days ?? 'applicable'}-day retention window for ${name}, so it must not be used.`,
        rule: 'retentionDays — the window the gate ages from the basis date',
      };
    case 'consent_key_outdated':
      return {
        text: `The recorded consent wording key does not match the current ${name} pack.`,
        rule: 'consentWordingKeys.consent — the pack’s current wording key',
      };
    case 'basis_not_permitted':
      return {
        text: `The recorded basis is not permitted in ${name}.`,
        rule: 'allowedBases — the bases the country permits',
      };
    case 'consent_withdrawn':
      return {
        text: 'The contact has withdrawn consent, so the basis is a tombstone and cannot be used.',
        rule: 'withdrawn_at must be empty',
      };
    case 'empty_evidence_ref':
      return {
        text: 'The recorded basis has no usable evidence reference.',
        rule: 'evidence_ref must be an https URL or a sha256 digest',
      };
    case 'purpose_not_permitted':
      return {
        text: 'The contact is recorded for a different purpose than this send.',
        rule: 'purpose must match the recorded purpose',
      };
    case 'missing_sender_identity':
      return {
        text: 'The recorded basis has no sender identity.',
        rule: 'sender_identity must be present',
      };
    case 'missing_arabic_notice':
      return {
        text: 'The jurisdiction requires an Arabic notice and the record does not carry one.',
        rule: 'sendRestrictions.requiresArabicNotice',
      };
    case 'reach_already_used':
      return {
        text: 'This contact’s single permitted first touch has already been used.',
        rule: 'reach_used_at — one reach per found contact',
      };
    default:
      return {
        text: 'This send is refused by the PDPL gate.',
        rule: 'the PDPL gate’s reason codes',
      };
  }
};

const formatDue = (iso: string | null): string => (iso ? iso.slice(0, 10) : '—');

export const ComplianceBlock: React.FC<ComplianceBlockProps> = ({
  data,
  loading = false,
  error = null,
}) => {
  const refused = data ? !data.send.allowed : false;
  const copy = data ? refusalCopy(data) : null;

  const status = loading
    ? { label: 'Checking…', tone: 'neutral' }
    : error
      ? { label: 'Unavailable', tone: 'danger' }
      : !data?.basis
        ? { label: 'No basis', tone: 'warning' }
        : data.send.allowed
          ? { label: 'Send allowed', tone: 'success' }
          : { label: 'Send refused', tone: 'danger' };

  const jurisdiction = data?.jurisdiction;
  const jurisdictionText = jurisdiction
    ? `${jurisdiction.code}${jurisdiction.name ? ` — ${jurisdiction.name}` : ''}${
        jurisdiction.has_pack ? '' : ' (no rule pack)'
      }`
    : '—';

  const retentionText = jurisdiction?.has_pack
    ? `${jurisdiction.retention_days} days · due ${formatDue(jurisdiction.retention_due)}`
    : '—';

  const basisText = data?.basis
    ? `${data.basis.basis === 'given' ? 'Given consent' : 'Found contact (no consent)'} · wording key ${
        data.basis.consent_key || '—'
      }`
    : '—';

  const expired = jurisdiction?.retention_state === 'expired';

  return (
    <section
      className={`crm-compliance${refused ? ' crm-compliance--refused' : ''}`}
      aria-labelledby="crm-compliance-title"
    >
      <header className="crm-compliance__head">
        <span className="crm-compliance__icon" aria-hidden="true">
          <ShieldCheck size={14} />
        </span>
        <h3 id="crm-compliance-title" className="crm-compliance__title">
          Compliance
        </h3>
        <span className={`crm-chip crm-chip--${status.tone}`}>{status.label}</span>
      </header>

      <dl className="crm-compliance__list">
        <div className="crm-field">
          <dt>Jurisdiction</dt>
          <dd>{jurisdictionText}</dd>
        </div>
        <div className="crm-field">
          <dt>Retention</dt>
          <dd>
            {retentionText}
            {expired && (
              <>
                {' · '}
                <span className="crm-compliance__expired">expired</span>
              </>
            )}
          </dd>
        </div>
        <div className="crm-field">
          <dt>Consent basis</dt>
          <dd>{basisText}</dd>
        </div>
      </dl>

      {copy && (
        <div className="crm-compliance__refusal" role="alert">
          <p className="crm-compliance__refusal-text">{copy.text}</p>
          <p className="crm-compliance__refusal-rule">
            <span className="crm-compliance__rule-label">Rule</span> {copy.rule}
          </p>
          <p className="crm-compliance__code">Reason code: {data?.send.reason ?? 'unknown'}</p>
        </div>
      )}
    </section>
  );
};