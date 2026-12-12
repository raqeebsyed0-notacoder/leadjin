# L1.11 — PDPL gate enforces per-country rule packs

**Lane:** `leadjin/lane-L1.11` · **Branch:** `transform/L1.11` (based on the L1.10 branch)
**Commit:** `8ca010f` — *feat(L1.11): enforce PDPL sends from per-country rule packs, fail closed*
(follow-up `8172275` removes the remaining country words from gate comments; no code change)
**Status:** done, committed locally, **not pushed** (Founder rule: no push without instruction)
**Date:** 2026-12-12

## Verdict

The pack data built in the earlier child was inert: `resolveSubjectJurisdiction` had zero callers and
`pdplGate.ts` only imported/re-exported `assertRulePack`. The gate now resolves the subject's pack and
decides every send from it — retention window, allowed bases, channel ceiling, Arabic-notice
requirement and consent wording key — with resolution order **tenant override → prospect country →
process default**. An unknown or unsupported country is **denied**, never silently downgraded to SA.

## What changed

| File | Change |
|---|---|
| `app/src/services/rulePacks.ts` | (earlier child, unchanged here) SA/AE packs as data, `getRulePack`, `assertRulePack`, `UnsupportedJurisdictionError` |
| `app/src/services/jurisdiction.ts` | (earlier child, unchanged here) `resolveSubjectJurisdiction`: tenant override > prospect > default, throws `UnsupportedJurisdictionError` naming the country; AE enabled in the registry |
| `app/src/services/pdplGate.ts` | **wired**: `recordBasis` and `checkSendAllowed`/`assertSendAllowed` resolve the pack and enforce it; country literals removed from the gate; `consent_key` column added; `basis_not_permitted`, `retention_expired`, `consent_key_outdated`, `unsupported_jurisdiction` reasons |
| `app/tests/pdpl-rule-packs.test.ts` | **new** — 16 tests, the five required proofs |
| `app/tests/jurisdiction.test.ts` | 4 stale expectations updated (AE is now enabled with a pack); dropped the unused `GCC` constant |
| `app/vitest.config.l1-11.json` | **new** — offline config (no `globalSetup`, no server) for the gate proofs and nearby regressions |
| `app/package.json` | `test:l1-11` script |

No server was started, no live DB was touched, no network was used.

## Pack schema (`rulePacks.ts`)

```ts
interface RulePack {
  country: string;              // ISO upper-case
  countryName: string;
  regime: string;
  version: string;              // bumped on any value change, for audits
  retentionDays: number;        // how long a recorded basis may be used
  allowedBases: readonly Basis[];               // 'given' | 'found'
  sendRestrictions: {
    channels: readonly string[];                // hard ceiling on outbound channels
    requiresArabicNotice: boolean;
    forbidFoundEmail: boolean;
  };
  consentWordingKeys: { consent: string; notice: string; withdrawal: string };
}
```

`getRulePack` returns `undefined` for anything not shipped; `assertRulePack` throws
`UnsupportedJurisdictionError` whose message names the country. There is no default pack and no
"treat unknown as SA" path.

### Both packs' values

| Field | SA (`sa-1`, PDPL) | AE (`ae-1`, UAE PDPL) |
|---|---|---|
| `retentionDays` | 365 | 180 |
| `allowedBases` | `given`, `found` | `given` only |
| `sendRestrictions.channels` | `email`, `reach`, `reach-email` | `reach`, `reach-email` |
| `requiresArabicNotice` | true | false |
| `forbidFoundEmail` | false | true |
| `consentWordingKeys` | `pdpl.consent` / `pdpl.notice.arabic` / `pdpl.withdrawal` | `ae.consent` / `ae.notice` / `ae.withdrawal` |

Differences that the gate now enforces: AE refuses email to a `given` basis and any `found` basis
(record-time and send-time), allows no mail to discovered contacts, and expires a basis after 180 days
where SA allows 365.

## Resolution order and the exact call site

`resolveSubjectJurisdiction` (`app/src/services/jurisdiction.ts:234`) applies:

1. `tenantJurisdiction` (tenant override) — must have a pack, else denial
2. `prospectCountry` (the subject's country) — must have a pack, else denial
3. process default (`LEADJIN_JURISDICTION`, else `SA`) — only when neither subject value is present

Enforcement points:

- **Per-send decision (the enforcement path):** `app/src/services/pdplGate.ts:511` —
  `checkSendAllowed` resolves the pack before evaluating anything else, then at `:527` uses it for
  `:555` allowed bases, `:571` retention, `:580` consent key, and the channel ceiling at `:539`.
  An unsupported country returns `:520` with `country` and a message naming it.
- **Basis recording:** `app/src/services/pdplGate.ts:342` resolves the pack, `:360` refuses a basis
  the pack does not allow, and the row stores the resolved jurisdiction (`:428`) and the pack's
  consent wording key (`:429`).
- **Default channels:** `app/src/services/pdplGate.ts:305` keeps the historical per-basis default
  where the pack still permits it, and falls back to the pack's own channel set where it does not
  (so AE can record a `given` basis with reach instead of inheriting a banned email default).
- **Schema:** `app/src/services/pdplGate.ts:227-234` — `jurisdiction` and `consent_key` default to
  `''` (no country literal in the gate); `consent_key` is a new column on `outreach_basis` and
  `outreach_basis_audit`, written by `recordBasis` and read by the gate.

Fail-closed reasons: `unsupported_jurisdiction` (names the country), `basis_not_permitted`,
`retention_expired`, `consent_key_outdated`, plus the unchanged `channel_not_permitted`,
`purpose_not_permitted`, `missing_sender_identity`, `missing_arabic_notice`, `reach_already_used`.

Legacy rows that predate the gate have an empty `consent_key`; the gate refuses them with
`consent_key_outdated` rather than assume the old wording still matches the pack. **Ops follow-up
(needs owner sign-off, not done here):** re-record affected bases or run an explicit backfill that
pins each row to its current pack key. Sends are fail-closed until then.

## The five proofs — `app/tests/pdpl-rule-packs.test.ts` (16 tests)

Run offline (no server, in-memory SQLite):

```
cd app && npm run test:l1-11
```

```
 Test Files  8 passed (8)
      Tests  98 passed (98)
```

The five required proofs, all green:

| # | Proof | Test(s) | Assertion |
|---|---|---|---|
| a | SA behaves exactly as before | "records the SA pack values and allows the same sends as the pre-pack gate"; "keeps the found-SA refusal shape" | SA row = jurisdiction `SA`, key `pdpl.consent`, channels `["email"]` for a given basis; email/EMAIL allowed, whatsapp refused `channel_not_permitted`, found+email refused the same way, found+reach allowed |
| b | AE prospect gets the AE pack | "stores the AE jurisdiction and consent wording key"; "refuses the SA-allowed email and allows the AE reach channel"; "enforces the AE retention window (180 days) where SA allows 365"; "refuses to record a found basis for an AE prospect…" | AE row = `AE` / `ae.consent`; same basis+email allowed for SA, refused for AE; AE reach allowed; a 200-day-old basis passes for SA (365) and is `retention_expired` for AE (180); `found` refused for AE at record and at send |
| c | Unsupported country denied, named | "refuses to record a basis for a country with no pack"; "denies a send whose prospect country has no pack, naming it"; "denies a tenant override with no pack instead of falling back to SA"; "denies a legacy row carrying an unknown jurisdiction code" | `{ok:false, reason:'unsupported_jurisdiction', country:'XX', message containing 'XX'}` for record, prospect override, tenant override, and a legacy row edited to `ZZ` |
| d | Tenant override beats the process default | "resolves tenant > prospect > default in the resolver"; "applies the tenant pack even when the prospect is SA"; "does not silently allow an AE row when the tenant moves to SA; it needs re-recording" | resolver source = `tenant_override`/`prospect_country`/`process_default`; SA row refused under an AE tenant; AE row refused under an SA tenant until re-recorded (then allowed) |
| e | No country literal in the gate | "names no country as a literal in the gate code"; "keeps the country list in the pack data, not the gate"; "uses a matcher that would catch a literal (positive control)" | comments stripped from `pdplGate.ts`, none of `SA/AE/BH/KW/OM/QA` appears as a quoted literal; `RULE_PACKS` holds them; the same regex matches `SA` in `rulePacks.ts` (control, so the assertion is not vacuous) |

Regression set in the same config (all green): `pdpl-gate`, `pdpl-reach`, `privacy-requests`,
`l1-10-pdpl-data-model`, `sending-policy`, `purpose-gate`, `jurisdiction`.

Note: `privacy-dsar-actions.test.ts` is **not** in this config — it drives a live HTTP server and
cannot run under the no-server host rule; it was not modified or weakened.

## Compile

```
npx tsc --noEmit                     → exit 0
npx tsc --noEmit -p tsconfig.server.json → exit 0
```

Both configs were exit 0 before the change and remain exit 0 after it.

## Countries with no pack

- **Registered but unpacked (disabled, `rules not verified`):** `BH` Bahrain, `KW` Kuwait,
  `OM` Oman, `QA` Qatar. Any subject in these is denied (`unsupported_jurisdiction`) — they are
  recognised for naming, not supported for enforcement.
- **Not registered at all** (e.g. `US`, `DE`, `GB`): also denied, because `assertRulePack` only
  knows `RULE_PACKS` (`SA`, `AE`). Adding a country means one entry in `RULE_PACKS` plus metadata in
  `jurisdiction.ts` if it is a new code.

## Verification summary

- 98/98 tests pass across 8 files (16 new pack proofs + 82 existing/regression).
- `tsc --noEmit` exit 0; `tsc -p tsconfig.server.json --noEmit` exit 0.
- Commit `8ca010f` (feature) + `8172275` (comment cleanup) on `transform/L1.11`;
  working tree clean; **not pushed**.