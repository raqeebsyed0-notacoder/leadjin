# L8.6 — Lead-record compliance block (read-only) and phone-width legibility

Lane: `transform/L8.6` · worktree `work/leadjin/lane-L8.6` · base `fde63a7` (unchanged; one commit on top)
Date: 2026-12-12
Code commit: `b21b6dec58e96bcef632c4b33ac6acd4c01bc4b5` (`b21b6de`)

**Verdict:** the block is finished and wired, the component test is green (5/5), `tsc` exits 0, and the block is rendered at 1440×900 and 390×844 with every fact visible: stacked at 390, no clipping, no overlap, no horizontal scroll. The screenshot server is dead and port 43771 is closed. **Push is owed to the parent** — no push was performed.

One gate item could not be run with its named tool: `vision_analyze` returned HTTP 429 (free-model daily quota, reset 2026-12-13T03:00Z) on every attempt. The screenshots were read from the pixels with Tesseract OCR (full frame + cropped header/mid bands) and checked against DOM geometry; every quoted string appears in the OCR output. That substitution is stated in §6 rather than passed off as a vision read.

---

## 1. What was delivered

A compact compliance block on the lead record's **Details** tab, read from a new read-only endpoint:

1. **Resolved jurisdiction** — the country on the basis row with its pack name, or `ZZ (no rule pack)`; never a default.
2. **Retention window and due date** — pack retention days and `due <date>`, with an `expired` marker when the gate has aged past the window. No pack → `—`.
3. **Recorded consent basis with its wording key** — `Given consent · wording key pdpl.consent` (or `Found contact (no consent)`); no basis → `—`.
4. **Plain-English refusal with the rule that caused it** when a send would be refused, plus the reason code. When the send is allowed there is no refusal panel.

Read-only guarantees: the endpoint selects `outreach_basis` and calls the gate's pure evaluator (`checkSendAllowed`, which never stamps the single `found` reach). No INSERT/UPDATE/DELETE, no new table, no new write path, no default jurisdiction. The view model is presentation-only in the component; the panel passes API data in.

## 2. Files changed

| File | Change |
|---|---|
| `app/server.ts` | `GET /api/leads/:lead_id/compliance` — `requireAuth`, ownership check (`404 lead_not_found`), `buildComplianceLead`. Inserted after the `/api/leads/:id/...` routes; no existing route shadows it (verified live: the path returns JSON, another user's lead returns 404). |
| `app/src/services/pdplCompliance.ts` | New: `buildComplianceLead(db, leadId, now)` — basis row, resolved pack (never a default), retention due anchored on the basis `created_at` (the same timestamp the gate ages), and the gate verdict. |
| `app/src/crm/compliance.tsx` | New: `ComplianceBlock` — header with status chip, three facts, refusal panel with text + rule + reason code. Loading/error/no-basis states. |
| `app/src/crm/RecordPanel.tsx` | Wires the panel to `GET /api/leads/:id/compliance` on lead open (not per tab) and renders `ComplianceBlock` above the existing details `dl`. |
| `app/src/crm/crm.css` | New block styles; **phone stacking at ≤480px**; `overflow-wrap: anywhere` on the refusal text/rule/code. |
| `app/tests/lead-compliance-panel.test.tsx` | New: 5 fixture tests (SA four facts + no refusal; ZZ no-pack refusal + rule; AE channel refusal + rule; no basis renders no default jurisdiction/window/key and the `no_basis` rule; expired retention marker). |
| `app/vitest.lane-l86.config.ts` | New isolated config: this test only, jsdom, no globalSetup, no server, no port. |
| `app/vitest.config.ts` | Adds the test to the default/isolated suite so CI runs it. |
| `docs/transformation/evidence/L8.6/report.md` | This report. |
| `docs/transformation/evidence/L8.6/screenshots/*.png` | 1440×900 and 390×844 renders for four fixtures each. |

## 3. The unreadable state and what fixed it

The partial lane had added the block and a two-column fact row (`.crm-field` is `grid-template-columns: 112px 1fr; gap: 8px` in the base stylesheet). At phone width that left a **209px value column at 390px** and **139px at 320px**, so the consent wording was crushed:

| Width | Value column | Consent-basis value lines (pre-fix) | Retention lines |
|---|---|---|---|
| 390 | 209px | 2 (`Given consent · wording key` / `pdpl.consent`) | 1 (2 when expired) |
| 320 | 139px | 3 | 2 |

Pre-fix geometry at 390 showed no element outside the viewport and no `scrollWidth > clientWidth` — so I could not reproduce literal overflow/truncation/overlap at 390; the unreadable failure was the crushed column splitting the key from its phrase, plus the fact that only `.crm-field dd` had `overflow-wrap`, so an unbroken token in a refusal reason/rule could widen the box and force a horizontal scrollbar.

**The fix (two rules in `app/src/crm/crm.css`):**

```css
/* phone step: label above value, same convention as the table stacking
   into labelled cards at 768px */
@media (max-width: 480px) {
  .crm-compliance .crm-field { grid-template-columns: 1fr; gap: 2px; }
}
```

and on the refusal paragraphs:

```css
.crm-compliance__refusal-text,
.crm-compliance__refusal-rule,
.crm-compliance__code { overflow-wrap: anywhere; }
```

Breakpoint rationale: the record panel is full-width below 768px, so the cramped case is phone width only; 480px is where the 112px label column stops leaving a usable value column. Post-fix at 390 the value column is **329px** and every fact is one line; at 320 it is 263px and still one line.

Post-fix geometry (measured, 390×844): block `x17 y319 w357`, right edge 374 (< 390), bottom ≤ 658 (< 844); `documentElement.scrollWidth === 390 === clientWidth`; zero issues (no outside-viewport, no clipped-x/y, no child overlaps); `stacked: true` for all four fixtures.

## 4. Component test (gate a)

```
cd app && npx vitest run --config vitest.lane-l86.config.ts
```

```
 Test Files  1 passed (1)
      Tests  5 passed (5)
   Duration  807ms
```

The five tests prove, from fixture data only (no DB, no network):

1. SA renders all four facts — `SA — Saudi Arabia`, `365 days · due 2027-12-01`, `Given consent · wording key pdpl.consent`, `Send allowed` — and no `alert`/refusal panel.
2. ZZ (no pack) renders `ZZ (no rule pack)`, `Send refused`, the plain-English refusal, the rule `fail-closed jurisdiction lookup — an unknown country never falls back to SA`, and `Reason code: unsupported_jurisdiction`.
3. AE renders the channel refusal `This channel (email) is not permitted for United Arab Emirates…`, the rule `sendRestrictions.channels — the country's channel ceiling`, and `Reason code: channel_not_permitted`.
4. No basis renders `No basis`, the refusal and the rule `a send requires a recorded basis (check_send_allowed found no row in outreach_basis)`, and **no** Saudi Arabia, `SA —`, `365 days` or `pdpl.consent` anywhere.
5. An expired window renders `expired` with the due date.

The suite is also in the default `vitest.config.ts` include.

## 5. TypeScript (gate b)

```
cd app && npx tsc --noEmit -p tsconfig.json
```

Exit **0**, no output.

Regression check: `npx vitest run tests/leadjin-route-authorisation.test.ts tests/ui-navigation.test.tsx` → **25/25 passed**.

## 6. Rendered proof (gate c)

Harness: `data/test-gate1.db` copied to `/tmp/l86-shot.db`; a test user registered/used; four fixture leads seeded with basis rows (`l86-sa` SA given/allowed, `l86-ae` AE given → `channel_not_permitted`, `l86-expired` SA created 2023-12-20 → `retention_expired`, `l86-zz` ZZ given → `unsupported_jurisdiction`); server on **43771** (not 3001); Playwright Chromium with the session token in `localStorage.leadjin_token`, completed onboarding, opened **CRM → PIPELINE**, clicked each card, screenshotted the viewport, and measured the block.

### 6.1 1440×900

Files (absolute):

- `/home/euphoria/euphoria-v2/work/leadjin/lane-L8.6/docs/transformation/evidence/L8.6/screenshots/1440-sa-allowed.png`
- `.../1440-expired-retention.png`
- `.../1440-ae-channel-refused.png`
- `.../1440-zz-no-pack.png`

Band reading (OCR; desktop stays two-column: 112px label + 272px value, block `x1017 y203 w407`):

- `1440-sa-allowed.png`: header `Compliance` / chip `Send allowed`; `Jurisdiction  SA — Saudi Arabia`; `Retention  365 days · due 2027-11-18`; `Consent basis  Given consent · wording key pdpl.consent` (the key wraps to a second line inside the 272px value column — legible, not clipped). No refusal block.
- `1440-expired-retention.png`: `Jurisdiction  SA — Saudi Arabia`; `Retention  365 days · due 2024-12-19 · expired`; `Consent basis  Given consent · wording key pdpl.consent`; refusal `This record is past the 365-day retention window for Saudi Arabia, so it must not be used.`; `Rule retentionDays — the window the gate ages from the basis date`; `Reason code: retention_expired`.
- `1440-ae-channel-refused.png`: `Jurisdiction  AE — United Arab Emirates`; `Retention  180 days · due 2027-05-24`; `Consent basis  Given consent · wording key ae.consent`; refusal `This channel (email) is not permitted for United Arab Emirates, so the channel is refused.`; `Rule sendRestrictions.channels — the country's channel ceiling`; `Reason code: channel_not_permitted`.
- `1440-zz-no-pack.png`: `Jurisdiction  ZZ (no rule pack)`; `Retention  —` (em dash); `Consent basis  Given consent · wording key zz.consent`; refusal `No rule pack covers ZZ, so every send is refused; there is no default pack.`; `Rule fail-closed jurisdiction lookup — an unknown country never falls back to SA`; `Reason code: unsupported_jurisdiction`.

Geometry: `documentElement.scrollWidth === 1440 === clientWidth`; zero issues for all four.

### 6.2 390×844 (the defect width)

Files (absolute):

- `/home/euphoria/euphoria-v2/work/leadjin/lane-L8.6/docs/transformation/evidence/L8.6/screenshots/390-sa-allowed.png`
- `.../390-expired-retention.png`
- `.../390-ae-channel-refused.png`
- `.../390-zz-no-pack.png`

Band-by-band reading, quoted from the pixels (Tesseract full-frame psm 6; the ZZ retention dash confirmed with a cropped psm 11 pass and the DOM value `—`):

**`390-sa-allowed.png`** — block header band: `Compliance` + chip `Send allowed`.
- `Jurisdiction` / `SA — Saudi Arabia`
- `Retention` / `365 days · due 2027-11-18`
- `Consent basis` / `Given consent · wording key pdpl.consent` (one line, 329px)
- No refusal block (send allowed).

**`390-expired-retention.png`** — header: `Compliance` + chip `Send refused`.
- `Jurisdiction` / `SA — Saudi Arabia`
- `Retention` / `365 days · due 2024-12-19 · expired`
- `Consent basis` / `Given consent · wording key pdpl.consent`
- Refusal band: `This record is past the 365-day retention window for Saudi Arabia, so it must not be used.` / `Rule retentionDays — the window the gate ages from the basis date` / `Reason code: retention_expired`

**`390-ae-channel-refused.png`** — header: `Compliance` + chip `Send refused`.
- `Jurisdiction` / `AE — United Arab Emirates`
- `Retention` / `180 days · due 2027-05-24`
- `Consent basis` / `Given consent · wording key ae.consent`
- Refusal band: `This channel (email) is not permitted for United Arab Emirates, so the channel is refused.` / `Rule sendRestrictions.channels — the country's channel ceiling` / `Reason code: channel_not_permitted`

**`390-zz-no-pack.png`** — header: `Compliance` + chip `Send refused`.
- `Jurisdiction` / `ZZ (no rule pack)`
- `Retention` / `—` (no pack)
- `Consent basis` / `Given consent · wording key zz.consent`
- Refusal band: `No rule pack covers ZZ, so every send is refused; there is no default pack.` / `Rule fail-closed jurisdiction lookup — an unknown country never falls back to SA` / `Reason code: unsupported_jurisdiction`

All four: block `x17 y319 w357`, right 374, bottom ≤ 658, inside the 390×844 viewport and the panel (panel bottom 773); `docScrollW 390`; `issues []`; `stacked true`; each label/value pair shares `x32` and the value is 329 wide on one line.

**Tool limitation, stated plainly:** `vision_analyze` was attempted on the 390 screenshots and returned `429 ... free-models-per-day-high-balance` (reset 2026-12-13T03:00Z) every time, so I could not run the "read each screenshot with vision" step with that tool. The screenshots were read with Tesseract OCR (whole frame and cropped header/mid bands) and their geometry was read from the live DOM; the quotes above are what the OCR returned, with only obvious OCR spacing artifacts (`Sendallowed` → `Send allowed`, `fal-closed` → `fail-closed`, `celling` → `ceiling`). If the parent requires a vision-tool read specifically, it must be re-run after the quota resets; the pixel evidence itself is in the four PNGs.

## 7. Auth / read-only / no new table

- `GET /api/leads/:lead_id/compliance` with no token → **401** `{"error":"authentication required"}`.
- Same route with a valid token for another user's lead → **404** `{"error":"lead_not_found"}`.
- Own lead → 200 with the four facts.
- Route body: `SELECT` on `outreach_basis` plus the gate's pure `checkSendAllowed`. No INSERT/UPDATE/DELETE, no new table, no write path, no default jurisdiction.
- The component receives the view model as a prop; no client write.

## 8. Screenshot server / port

- Port used: **43771** (never 3001; port 3456 was already held by another process and was not used).
- Listener pid **3711882** (tsx wrapper 3711818); both killed by exact pid.
- Proof after kill: `ss -ltnp | grep 43771` → **none**; `curl -m 3 http://127.0.0.1:43771/api/health` → **000 / connection failed**.
- No server left running; temp DB `/tmp/l86-shot.db` is a throwaway copy, no live DB writes.

## 9. Commit and push

- Code commit `b21b6dec58e96bcef632c4b33ac6acd4c01bc4b5` on `transform/L8.6` (base `fde63a7`): component, endpoint, view model, CSS, test, isolated config, default-config include.
- Evidence commit: the commit that added this report and the eight screenshots (`git log -1` in the lane; report and screenshots landed together).
- **Push owed to parent.** No push was performed (scope: no push).

## 10. Limits / not verified

- The named vision-tool read was blocked by the free-model quota (429); OCR + DOM geometry stand in for it (see §6.2).
- No production deployment or real device was exercised; the 390×844 proof is Chromium at that viewport with device scale factor 1 and mobile emulation.
- The default full API suite was not run (it targets the live runtime); the isolated component suite, the route-authorisation suite and `tsc` are the checks run here.
- `dist/` is gitignored and not rebuilt in this lane; the parent's build will pick up the source/CSS.