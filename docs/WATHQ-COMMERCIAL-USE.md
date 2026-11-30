# Wathq commercial use (G6)

## (a) What the API is

The Wathq integration performs the **KSA commercial-registration lookup**: a
Wathq-issued consumer key authenticates requests to the Wathq Saudi
commercial-registration API:

```
GET {BASE}/fullinfo/{cr}?language=ar|en     header: apiKey: *** key>
```

- Sandbox base: `https://api.wathq.sa/sandbox/commercial-registration`
- Production base: `WATHQ_BASE` (set as an environment variable — no code
  change required)
- A Wathq consumer key is issued by Wathq and must be held in
  `WATHQ_CONSUMER_KEY` (never committed to the repo).

The API returns, for a registered commercial entity: the company record,
decision-makers and contact info. The lookup is read-only registry data.

## (b) Commercial-use / reuse terms: NOT verified

Commercial-use and reuse terms for the Wathq API are **NOT verified** in this
repository, and **no vendor text is asserted as fact** anywhere in this
module or its documentation. Nothing here states what Wathq's pricing,
terms of service, or permissions are.

This document records the activation requirements that must be satisfied
before Wathq is ever enabled. It asserts nothing about the outcome of that
verification and records no license as granted.

## (c) Activation checklist

Before any Wathq call is ever enabled, the following must be in place and
reviewed (this is a checklist of requirements, not a record of verified
terms):

1. **Signed terms** — Wathq commercial-registration terms signed by the
   owner.
2. **Licensed use scope** — the scope of data the integration may read
   (CR-number lookup only; national IDs are never stored per D11).
3. **Key custody** — `WATHQ_CONSUMER_KEY` held securely; never committed to
   the repo; rotation handled out-of-band.
4. **Rate limits** — the integration must stay within Wathq's published
   rate limits.
5. **Storage rules** — any stored Wathq-derived fields (for example
   `cr_national`) must follow the repo's D11 national-ID rules.

## (d) Disabled-by-default posture

`WATHQ_ENABLED` is **disabled by default**. A real Wathq lookup happens
only when `WATHQ_ENABLED='true'` AND `WATHQ_CONSUMER_KEY` is present. Any
other combination runs the existing typed "not set/disabled" degradation:

- flag off → stubbed lead, `provenance.verified_real = false`,
  `error: WATHQ_DISABLED` (a clear named error);
- flag on, key missing → stubbed lead, `error: WATHQ_CONSUMER_KEY not set`.

Wathq is optional enrichment only and never blocks a hunt or lead
assembly. The integration never makes a network call and never throws while
disabled.

No new dependency is added by this module. This document asserts nothing
about Wathq's terms and records no license as granted.
