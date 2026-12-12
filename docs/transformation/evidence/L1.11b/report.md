# L1.11b — consent-key backfill CLI (tooling, not the decision)

**Lane:** `leadjin/lane-L1.11b` · **Branch:** `transform/L1.11b` (based on `origin/transform/main` `fde63a7`)
**Commit:** `d9e9ea9` — *feat(L1.11b): consent-key backfill CLI — report-only counts, audited idempotent apply* (this report follows in a docs commit on the same branch)
**Status:** done, committed locally, **not pushed** — push owed to parent
**Date:** 2026-12-12

## Verdict

The hole is measurable and the tooling to close it is safe, but this lane does not close it. Since
L1.11, `recordBasis` pins the pack's consent wording key and the gate refuses any row whose key
differs with `consent_key_outdated` (`app/src/services/pdplGate.ts:577-583`), so every pre-L1.11
basis row (empty `consent_key`) is refused until backfilled or re-recorded. This lane delivers the
instrument the owner needs to size that hole — per tenant, per jurisdiction pack, with dates —
plus a guarded, audited, idempotent apply. No `--apply` was run against any live database; all
proofs ran on temp/in-memory fixtures. No server was started.

## What changed

| File | Change |
|---|---|
| `app/src/services/consentKeyBackfill.ts` | **new** — core: `reportEmptyConsentKeys` (SELECT-only), `applyConsentKeyBackfill` (validated, transactional, per-tenant audit), `consentWordingKeys` / `packForConsentWordingKey` from the pack registry, `BackfillRefusedError` with named refusal codes |
| `app/scripts/consent-key-backfill-cli.ts` | **new** — CLI wrapper: `DATABASE_PATH` required and never defaulted; report opens the DB read-only; exit 0 ok / 2 refused / 1 error |
| `app/tests/consent-key-backfill.test.ts` | **new** — 10 tests covering the five gate proofs plus tenant filter and pack-mismatch refusal |
| `app/vitest.config.l1-11.json` | added `tests/consent-key-backfill.test.ts` to the offline L1.11 suite |

Tenant note: `outreach_basis` has no tenant column, so a row's tenant is `leads.user_id` for
`lead_id = contact_id` when that lead exists; rows with no lead are grouped as `unassigned`
(never dropped from the count). A key is only ever stamped onto rows of the pack it belongs to —
cross-pack stamping is refused, because the gate would reject the result anyway.

## Wording-key source (registry)

The valid keys are the consent wording keys in the shipped packs, `app/src/services/rulePacks.ts`:

- SA pack: `consent: 'pdpl.consent'` — `app/src/services/rulePacks.ts:73`
- AE pack: `consent: 'ae.consent'` — `app/src/services/rulePacks.ts:91`

These are the only keys the gate compares a row against (`pack.consentWordingKeys.consent`,
`app/src/services/pdplGate.ts:409` on record, `:577` on send). Notice/withdrawal keys are not
valid `consent_key` values and are refused as unknown for this tool.

## CLI usage

```bash
# Report only — writes nothing, opens the DB read-only. This is the number the owner rules on.
DATABASE_PATH=/tmp/basis.db npx tsx scripts/consent-key-backfill-cli.ts
DATABASE_PATH=/tmp/basis.db npx tsx scripts/consent-key-backfill-cli.ts --json
DATABASE_PATH=/tmp/basis.db npx tsx scripts/consent-key-backfill-cli.ts --tenant 101 --jurisdiction SA

# Apply — requires an explicit known key; stamps empty rows of that key's pack only,
# inside one transaction, with one audit row per acted-on tenant (action='backfill').
DATABASE_PATH=/tmp/basis.db npx tsx scripts/consent-key-backfill-cli.ts --apply --wording-key pdpl.consent
DATABASE_PATH=/tmp/basis.db npx tsx scripts/consent-key-backfill-cli.ts --apply --wording-key ae.consent --tenant 202

# Row bound: refuses above --max-rows (default 500) unless --i-mean-it is passed.
DATABASE_PATH=/tmp/basis.db npx tsx scripts/consent-key-backfill-cli.ts --apply --wording-key pdpl.consent --max-rows 50 --i-mean-it
```

Refusals (all before any write, exit 2): `--apply` with no key (`missing_wording_key`), a key
outside the registry (`unknown_wording_key`), a key whose pack differs from `--jurisdiction`
(`wording_key_pack_mismatch`), in-scope count above `--max-rows` without `--i-mean-it`
(`max_rows_exceeded`). Apply is idempotent: stamped rows are no longer empty, so a second apply
acts on zero rows and writes no audit row. Audit lands in `consent_key_backfill_audit`
(tenant, jurisdiction, wording_key, row_count, action='backfill', applied_at) — one row per
acted-on tenant, explicitly a backfill and never recorded as a fresh consent.

## Seeded fixture + exact report-mode output

Fixture (`/tmp/l111b-proof.db`, temp only): leads `c-sa-1`/`c-sa-2` → tenant 101, `c-ae-1` →
tenant 202, `c-sa-keyed` → tenant 101 (already `pdpl.consent`), `c-orphan-sa` with no lead row.
Four empty-key rows, one already-keyed row. Report just before any apply:

```text
consent-key backfill report (report-only, nothing written)
database: /tmp/l111b-proof.db
tenant=101 jurisdiction=SA pack_consent_key=pdpl.consent empty_consent_key=2 oldest_created_at=2024-03-01T00:00:00Z newest_created_at=2024-07-15T00:00:00Z
tenant=202 jurisdiction=AE pack_consent_key=ae.consent empty_consent_key=1 oldest_created_at=2025-01-10T00:00:00Z newest_created_at=2025-01-10T00:00:00Z
tenant=unassigned jurisdiction=SA pack_consent_key=pdpl.consent empty_consent_key=1 oldest_created_at=2023-12-31T00:00:00Z newest_created_at=2023-12-31T00:00:00Z
total_empty_consent_key=4 across 3 group(s)
```

## The five proofs (CLI on the seeded temp DB)

```text
== hash before report ==
ec81a79954db49f9a0096555a42fe1e9fab5870a1e59b5b0b50b78f04cda9ea8  /tmp/l111b-proof.db

== report (default, no flags) ==
consent-key backfill report (report-only, nothing written)
database: /tmp/l111b-proof.db
tenant=101 jurisdiction=SA pack_consent_key=pdpl.consent empty_consent_key=2 oldest_created_at=2024-03-01T00:00:00Z newest_created_at=2024-07-15T00:00:00Z
tenant=202 jurisdiction=AE pack_consent_key=ae.consent empty_consent_key=1 oldest_created_at=2025-01-10T00:00:00Z newest_created_at=2025-01-10T00:00:00Z
tenant=unassigned jurisdiction=SA pack_consent_key=pdpl.consent empty_consent_key=1 oldest_created_at=2023-12-31T00:00:00Z newest_created_at=2023-12-31T00:00:00Z
total_empty_consent_key=4 across 3 group(s)
exit=0
== hash after report ==
ec81a79954db49f9a0096555a42fe1e9fab5870a1e59b5b0b50b78f04cda9ea8  /tmp/l111b-proof.db

== apply without key (refused) ==
refused: missing_wording_key: --apply requires an explicit --wording-key (known consent keys: ae.consent, pdpl.consent)
exit=2

== apply unknown key (refused) ==
refused: unknown_wording_key: "nope.unknown" is not in the wording registry (known consent keys: ae.consent, pdpl.consent)
exit=2

== apply over max-rows 2 without override (refused) ==
refused: max_rows_exceeded: refusing to backfill 3 rows: exceeds --max-rows 2 (pass --i-mean-it to override, or narrow the scope with --tenant / --jurisdiction)
exit=2

== apply SA key ==
consent-key backfill apply (action=backfill, not a fresh consent)
database: /tmp/l111b-proof.db
wording_key=pdpl.consent jurisdiction=SA
tenant=101 jurisdiction=SA rows_backfilled=2 action=backfill
tenant=unassigned jurisdiction=SA rows_backfilled=1 action=backfill
total_rows_backfilled=3 remaining_empty_consent_key=1
exit=0

== second apply (idempotent) ==
consent-key backfill apply (action=backfill, not a fresh consent)
database: /tmp/l111b-proof.db
wording_key=pdpl.consent jurisdiction=SA
total_rows_backfilled=0 remaining_empty_consent_key=1
exit=0

== report after apply ==
consent-key backfill report (report-only, nothing written)
database: /tmp/l111b-proof.db
tenant=202 jurisdiction=AE pack_consent_key=ae.consent empty_consent_key=1 oldest_created_at=2025-01-10T00:00:00Z newest_created_at=2025-01-10T00:00:00Z
total_empty_consent_key=1 across 1 group(s)
exit=0

== audit + rows ==
('101', 'SA', 'pdpl.consent', 2, 'backfill', '2026-12-12T05:53:58.726Z')
('unassigned', 'SA', 'pdpl.consent', 1, 'backfill', '2026-12-12T05:53:58.726Z')
audit_sum= 3
('c-ae-1', 'AE', '')
('c-orphan-sa', 'SA', 'pdpl.consent')
('c-sa-1', 'SA', 'pdpl.consent')
('c-sa-2', 'SA', 'pdpl.consent')
('c-sa-keyed', 'SA', 'pdpl.consent')
```

| # | Proof | Evidence above |
|---|---|---|
| 1 | Report writes nothing | DB sha256 identical before/after (`ec81a799…`); report opens read-only and does not even create the audit table (asserted in tests) |
| 2 | Apply stamps only rows in scope | `pdpl.consent` stamped the 3 SA empty rows; the AE row remains `''` (final row dump); already-keyed row not counted |
| 3 | Second apply touches zero rows | `total_rows_backfilled=0`, no new audit row |
| 4 | Unknown key refused (and missing key refused) | `unknown_wording_key` / `missing_wording_key`, exit 2, nothing stamped |
| 5 | Max-rows bound refuses without override; audit matches | `--max-rows 2` refused 3 in-scope rows (exit 2); audit rows sum to 3 = rows acted on, one per tenant, `action='backfill'` |

Unit proofs mirror the same five checks in `app/tests/consent-key-backfill.test.ts` (10 tests: report
grouping + no-write, scope stamping, tenant filter, idempotency, unknown/missing/pack-mismatch
refusals, max-rows refusal and `--i-mean-it` override, audit sum). An early CLI run caught a real
parser bug (value flags rejected their value); fixed and re-proven above — the first red was this
tool's own defect, not a fixture artifact.

## TypeScript + suite

```text
$ npx tsc --noEmit                          → tsc(default)=0
$ npx tsc --noEmit -p tsconfig.server.json  → tsc(server)=0
$ npm run test:l1-11                        → Test Files 9 passed (9), Tests 108 passed (108)
```

Note: the first tsc attempt failed on the pre-existing `imapflow` import in
`src/services/imapReplySource.ts` because the lane's `node_modules` was borrowed from the older
main checkout, which predates that dependency (lockfile pins `imapflow@2.12.2`). Installing that
one package into the lane (gitignored `node_modules`, no lockfile change) made both configs exit 0
with no code change. No test was weakened.

## DECISION FOR OWNER

Backfill the existing empty-`consent_key` rows onto a chosen wording version per pack (e.g.
`pdpl.consent` for SA, `ae.consent` for AE), or force re-collection from those contacts — the
report-mode counts per tenant and pack are the size of the hole on which that choice turns.
