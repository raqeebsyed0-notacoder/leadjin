// @vitest-environment jsdom
/**
 * L8.6 — the lead record compliance block.
 *
 * Proves, from fixture data only (no database, no network):
 *   1. an SA lead renders the four facts: jurisdiction, retention window and
 *      due date, recorded basis with its consent wording key, and an allowed
 *      send (no refusal panel);
 *   2. a lead whose country has no pack renders the refusal reason and the
 *      rule that caused it, naming that country and never a default;
 *   3. an AE lead renders the channel refusal with its rule;
 *   4. a lead with no basis renders no jurisdiction, no window and no wording
 *      key — nothing that implies a default country.
 */
import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { ComplianceBlock } from '../src/crm/compliance';
import type { ComplianceLead } from '../src/services/pdplCompliance';

const basis = (
  overrides: Partial<ComplianceLead['basis']> = {},
): ComplianceLead['basis'] => ({
  contact_id: 'lead-fixture',
  basis: 'given',
  jurisdiction: 'SA',
  consent_key: 'pdpl.consent',
  consent_at: '2026-12-01T09:00:00.000Z',
  discovered_at: null,
  created_at: '2026-12-01T09:00:00.000Z',
  permitted_channels: ['email'],
  withdrawn_at: null,
  purpose: 'service',
  ...overrides,
});

const jurisdiction = (
  overrides: Partial<ComplianceLead['jurisdiction']> = {},
): ComplianceLead['jurisdiction'] => ({
  code: 'SA',
  name: 'Saudi Arabia',
  pack_version: 'sa-1',
  retention_days: 365,
  retention_due: '2027-12-01T09:00:00.000Z',
  retention_state: 'current',
  has_pack: true,
  ...overrides,
});

const send = (
  overrides: Partial<ComplianceLead['send']> = {},
): ComplianceLead['send'] => ({
  channel: 'email',
  allowed: true,
  reason: null,
  message: null,
  country: null,
  ...overrides,
});

const saLead: ComplianceLead = {
  lead_id: 'lead-sa',
  basis: basis(),
  jurisdiction: jurisdiction(),
  send: send(),
};

const aeLead: ComplianceLead = {
  lead_id: 'lead-ae',
  basis: basis({ jurisdiction: 'AE', consent_key: 'ae.consent' }),
  jurisdiction: jurisdiction({
    code: 'AE',
    name: 'United Arab Emirates',
    pack_version: 'ae-1',
    retention_days: 180,
    retention_due: '2027-05-30T09:00:00.000Z',
  }),
  send: send({
    allowed: false,
    reason: 'channel_not_permitted',
    message: 'United Arab Emirates pack does not permit email',
    country: 'AE',
  }),
};

const noPackLead: ComplianceLead = {
  lead_id: 'lead-zz',
  basis: basis({ jurisdiction: 'ZZ', consent_key: 'pdpl.consent' }),
  jurisdiction: jurisdiction({
    code: 'ZZ',
    name: null,
    pack_version: null,
    retention_days: null,
    retention_due: null,
    retention_state: 'unknown',
    has_pack: false,
  }),
  send: send({
    allowed: false,
    reason: 'unsupported_jurisdiction',
    message: 'No rule pack for jurisdiction "ZZ"; refusing to process or send',
    country: 'ZZ',
  }),
};

const noBasisLead: ComplianceLead = {
  lead_id: 'lead-none',
  basis: null,
  jurisdiction: null,
  send: send({ allowed: false, reason: 'no_basis', message: null, country: null }),
};

describe('ComplianceBlock', () => {
  it('renders the four facts for a lead with a pack (SA)', () => {
    render(<ComplianceBlock data={saLead} />);

    // Fact 1 — the resolved jurisdiction.
    expect(screen.getByText('SA — Saudi Arabia')).toBeInTheDocument();
    // Fact 2 — the retention window and the date the record falls due.
    expect(screen.getByText(/365 days · due 2027-12-01/)).toBeInTheDocument();
    // Fact 3 — the recorded basis and its consent wording key.
    expect(screen.getByText(/Given consent · wording key pdpl.consent/)).toBeInTheDocument();
    // Fact 4 — no refusal: the send is allowed and no reason panel appears.
    expect(screen.getByText('Send allowed')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();

    // The three row labels are present and labelled.
    expect(screen.getByText('Jurisdiction')).toBeInTheDocument();
    expect(screen.getByText('Retention')).toBeInTheDocument();
    expect(screen.getByText('Consent basis')).toBeInTheDocument();
  });

  it('renders the refusal reason and rule when the country has no pack (ZZ)', () => {
    render(<ComplianceBlock data={noPackLead} />);

    expect(screen.getByText('ZZ (no rule pack)')).toBeInTheDocument();
    expect(screen.getByText('Send refused')).toBeInTheDocument();
    expect(
      screen.getByText(/No rule pack covers ZZ, so every send is refused; there is no default pack\./),
    ).toBeInTheDocument();
    expect(screen.getByText(/fail-closed jurisdiction lookup — an unknown country never falls back to SA/)).toBeInTheDocument();
    expect(screen.getByText('Reason code: unsupported_jurisdiction')).toBeInTheDocument();
  });

  it('renders the channel refusal with its rule (AE)', () => {
    render(<ComplianceBlock data={aeLead} />);

    expect(screen.getByText('AE — United Arab Emirates')).toBeInTheDocument();
    expect(screen.getByText(/180 days · due 2027-05-30/)).toBeInTheDocument();
    expect(screen.getByText(/Given consent · wording key ae\.consent/)).toBeInTheDocument();
    expect(screen.getByText(/This channel \(email\) is not permitted for United Arab Emirates/)).toBeInTheDocument();
    expect(screen.getByText(/sendRestrictions\.channels — the country’s channel ceiling/)).toBeInTheDocument();
    expect(screen.getByText('Reason code: channel_not_permitted')).toBeInTheDocument();
  });

  it('renders nothing that implies a default country when no basis is recorded', () => {
    render(<ComplianceBlock data={noBasisLead} />);

    expect(screen.getByText('No basis')).toBeInTheDocument();
    expect(screen.getByText(/No consent basis is recorded for this contact/)).toBeInTheDocument();
    expect(screen.getByText('Reason code: no_basis')).toBeInTheDocument();
    // The refusal names the rule that caused it, not just the reason code.
    expect(
      screen.getByText(/a send requires a recorded basis \(check_send_allowed found no row in outreach_basis\)/),
    ).toBeInTheDocument();

    // No jurisdiction, window or wording key from any pack — in particular not SA.
    expect(screen.queryByText(/Saudi Arabia/)).toBeNull();
    expect(screen.queryByText(/SA —/)).toBeNull();
    expect(screen.queryByText(/365 days/)).toBeNull();
    expect(screen.queryByText(/pdpl\.consent/)).toBeNull();
  });

  it('marks a past retention window as expired', () => {
    render(
      <ComplianceBlock
        data={{
          ...saLead,
          basis: basis({ created_at: '2025-01-01T00:00:00.000Z', consent_at: '2025-01-01T00:00:00.000Z' }),
          jurisdiction: jurisdiction({
            retention_days: 365,
            retention_due: '2026-01-01T00:00:00.000Z',
            retention_state: 'expired',
          }),
        }}
      />,
    );

    expect(screen.getByText(/365 days · due 2026-01-01/)).toBeInTheDocument();
    expect(screen.getByText('expired')).toBeInTheDocument();
  });
});