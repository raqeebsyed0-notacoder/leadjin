/**
 * wathq-optional.test.ts — G6 Wathq commercial use, optional and disabled.
 *
 * Proves:
 *  - The integration is disabled by default: with WATHQ_ENABLED unset (or not
 *    'true'), fetchWathqLead returns a stubbed lead, never a network call, and
 *    the result carries the clear named error WATHQ_DISABLED. This holds even
 *    when WATHQ_CONSUMER_KEY is present.
 *  - A real lookup happens only when WATHQ_ENABLED='true' AND the key is set.
 *    The lookup is exercised with a stubbed fetch so no key or network is
 *    required (and nothing pays Wathq).
 *  - WATHQ_ENABLED='true' with no key yields the existing typed error
 *    "WATHQ_CONSUMER_KEY not set".
 *
 * No network, no Wathq key, no dependencies beyond node's global fetch.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
  fetchWathqLead,
  wathqGate,
  wathqIsDisabled,
  WATHQ_DISABLED,
} from '../src/services/wathqService.js';

// A real Response from node's undici — the service only reads ok/status/text/json.
function fakeResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('wathq-optional (G6)', () => {
  beforeEach(() => {
    delete process.env.WATHQ_ENABLED;
    delete process.env.WATHQ_CONSUMER_KEY;
    delete process.env.WATHQ_BASE;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is disabled by default even when a key exists', async () => {
    // WATHQ_ENABLED unset, WATHQ_CONSUMER_KEY present — the gate must still
    // refuse a real lookup and return the named disabled error.
    process.env.WATHQ_CONSUMER_KEY = '***';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const lead = await fetchWathqLead('1010010813', 'ar');

    expect(lead.error).toBe(WATHQ_DISABLED);
    expect(lead.provenance.verified_real).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('is disabled when WATHQ_ENABLED is not true', async () => {
    process.env.WATHQ_ENABLED = 'false';
    process.env.WATHQ_CONSUMER_KEY = '***';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const lead = await fetchWathqLead('1010010813', 'ar');

    expect(lead.error).toBe(WATHQ_DISABLED);
    expect(lead.provenance.verified_real).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('requires WATHQ_ENABLED=true and the key before any real lookup', async () => {
    // Real path exercised with a stubbed fetch — no key and no network required.
    process.env.WATHQ_ENABLED = 'true';
    process.env.WATHQ_CONSUMER_KEY = '***';
    // A non-sandbox base so verified_real is true (the lookup itself is stubbed).
    process.env.WATHQ_BASE = 'https://api.wathq.sa/commercial-registration';
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => fakeResponse({
        name: 'Test Cooperative',
        crNumber: '1010010813',
        crNationalNumber: '7000000000',
        crCapital: 1000000,
        headquarterCityName: 'Riyadh',
        entityType: { name: 'LLC' },
        hasEcommerce: false,
        status: { name: 'Active' },
        contactInfo: null,
        parties: [],
        management: [],
      }));

    const lead = await fetchWathqLead('1010010813', 'en');

    expect(lead.provenance.verified_real).toBe(true);
    expect(lead.error).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // resolveNationalNumber auto-converts a normal CR number first (crNationalNumber),
    // then the real lookup is the fullinfo call.
    const calls = fetchMock.mock.calls as string[][];
    expect(calls.some(([url]) => url.includes('/fullinfo/'))).toBe(true);
  });

  it('returns the existing typed error when enabled but no key', async () => {
    // WATHQ_ENABLED='true' is set; the consumer key is missing.
    process.env.WATHQ_ENABLED = 'true';
    delete process.env.WATHQ_CONSUMER_KEY;
    const lead = await fetchWathqLead('1010010813', 'ar');

    expect(lead.error).toBe('WATHQ_CONSUMER_KEY not set');
    expect(lead.provenance.verified_real).toBe(false);
  });

  it('wathqGate reports enabled+keySet only when both are true', () => {
    expect(wathqGate().enabled).toBe(false);
    process.env.WATHQ_ENABLED = 'true';
    expect(wathqGate().enabled).toBe(true);
    expect(wathqGate().keySet).toBe(false);

    process.env.WATHQ_CONSUMER_KEY = '***';
    expect(wathqGate().keySet).toBe(true);
    expect(wathqIsDisabled()).toBe(false);

    process.env.WATHQ_ENABLED = 'false';
    expect(wathqIsDisabled()).toBe(true);
  });

  it('does not touch the network when disabled', async () => {
    process.env.WATHQ_ENABLED = 'false';
    process.env.WATHQ_CONSUMER_KEY = '***';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const lead = await fetchWathqLead('1010010813', 'ar');

    expect(lead.error).toBe(WATHQ_DISABLED);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
