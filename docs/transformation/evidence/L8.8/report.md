# L8.8 — CRM narrow-width crush: audit, one shared fix, proof

Lane: `transform/L8.8` · worktree `work/leadjin/lane-L8.8` · base `c8190d8` (=`origin/transform/integrated` tip; `cc11a44` is an ancestor)
Date: 2026-12-12
Code commit: `7bb124a` (`fix(crm): stack every fact grid at phone width and wrap long tokens`)
Evidence commit: see §10 (the commit that adds this report and the screenshots)

**Verdict:** the class is fixed with one mechanism, not per component. Every audited panel stacks at ≤480 (record facts 112px + value → single full-width column; table already stacked at ≤768 and now wraps long tokens). At 390 the record panel's value column goes **237px → 357px**, the Email value goes 3 → 2 lines and the Website URL 8 → 6 full-width lines; the table's clipped Email cell (669px content in a 332px cell) is fixed. `documentElement.scrollWidth === innerWidth` at every width tested, zero clipped labels, zero outside-viewport elements. At **1440 both audited panels are pixel-identical before/after (0 differing pixels of 1,296,000)**. `tsc --noEmit` exits 0; the component suite is 5/5. **Push is owed to the parent — no push was performed.**

Tooling limitation, stated plainly: `vision_analyze` returned **HTTP 429** (`free-models-per-day-high-balance`, reset per the response header) on every attempt, so I did **not** read the screenshots with vision. The pixels were read with Tesseract OCR (full frame, psm 6) and every layout claim is backed by measured DOM geometry quoted below. No claim is made that a visual model looked at these images.

---

## 1. Harness and boundaries

- App: lane-L8.8 `app/` built with `npm run build` (vite 6.4.1), served by `server.ts` on **43773** (never 3001; port 3001 was already held by another process and was not touched).
- Data: a throwaway copy of the committed fixture DB (`/tmp/l88-shots/leads.db`, via sqlite3 `.backup`), seeded with three leads for a throwaway local test account (`l88.audit@example.test`, ephemeral token, no real credentials). **No live DB, no real email/provider call.**
- Browser: Playwright 1.65.1 Chromium, viewport per width, deviceScaleFactor 1, mobile emulation below 500px. Each run opens the CRM, opens the long-token record, opens the no-basis record (refusal panel), switches to Table, and measures the DOM.
- Measurements: `document.documentElement.scrollWidth` vs `innerWidth`; every element's rect outside the viewport (excluding intentional x-scrollers: the board and table wrap); every clipped element (`scrollWidth > clientWidth` under `overflow:hidden`/ellipsis, excluding sr-only and intentional scrollers); every `.crm-field`'s computed `grid-template-columns`, label/value boxes, line counts and `overflow-wrap`; every table cell's `scrollWidth`/`clientWidth`; the panel and compliance-block boxes.
- The long-token lead carries an 81-character unbroken email local part and a 100-character URL path, which is what exposes the crush.

---

## 2. Audit list — every CRM detail component with a field grid / detail table / two-column fact layout (pre-fix)

Search: `grid-template-columns` with a fixed px label column, `<dt>/<dd>` fact lists, `data-label` tables, and fixed-width label columns across `app/src/crm/**`, `app/src/components/{MobileLeadCard,LeadSkeleton,PipelineColumn,CompanyCard}.tsx` and the app shell. Result: one fixed label column (`112px`) and one detail table. No other CRM component renders a label/value grid.

| # | Component | File:line | Layout | Break width (pre-fix, measured) | Pre-fix symptom |
|---|---|---|---|---|---|
| 1 | **RecordPanel — Details facts** (12 `.crm-field` rows: Stage, Days in stage, Value, Watan score, Industry, Email, Phone, Website, LinkedIn, Source, Created, Do not contact) | `app/src/crm/RecordPanel.tsx:136-147`; pre-fix rule `app/src/crm/crm.css:242` (final `246-268`) | fixed 112px label + 1fr value | **≤480**: value column **167px @320, 207 @360, 237 @390, 261 @414, 327 @480**; 415 @568, 615 @768 (panel full-width below 768), 287 @820+ (440px panel) | No stacking rule for `.crm-field` outside the compliance override. At 390 the Email value wraps to **3 lines** and the Website URL to **8** in a 237px column; Stage 2 lines. No page overflow, but the value is crushed. |
| 2 | **ComplianceBlock — facts** (3 `.crm-field` rows: Jurisdiction, Retention, Consent basis) | `app/src/crm/compliance.tsx:163-190` (fields at 165/169/181); pre-fix rule `crm.css:242`; stacking override `crm.css:360` (`.crm-compliance .crm-field`) | fixed 112px + 1fr | **≤480 already stacked by L8.6** (259 @320, 299 @360, 329 @390, 353 @414, 419 @480); two-column ≥568 (387 @568, 587 @768, 259 @820+) | Did **not** crush at ≤480 pre-fix — L8.6 fixed it. The defect here is **duplication**: the stacking lived in a compliance-scoped rule, so the record panel (same `.crm-field` markup) was left unstacked. |
| 3 | **TableView — detail table** (11 columns: checkbox, Company, Contact, Title, Stage, Industry, Value, Score, Days in stage, Email, Owner(hidden), Created) | `app/src/crm/TableView.tsx:223-316`; rule `crm.css:207-209`; stack `crm.css:329-351` (`@media max-width: 768px`: thead hidden, `td` block, `data-label` pseudo-label) | matrix, stacks at 768 into labelled cards | **Stacks at ≤768**; residual defect **≤568**: the Email cell clips — at 390 the 669px unbroken token sits in a **332px** cell (`scrollWidth 669 > clientWidth 332`); 1 overflowing cell at 320/360/390/414/480/568, 0 at 768 (content ~736px fits). At ≥820 the table is the desktop matrix (thead visible, internal wrap 1335px > 820) and the Email cell is ellipsized at the 280px `max-width` (pre-existing desktop behaviour). | At 390 the long email was clipped/overflowing in its stacked cell; no `overflow-wrap: anywhere` on table cells. Headers were never clipped (the 3px `scrollWidth` delta is the 6px resize handle at `inset-inline-end: -3px`). |

Inspected and **not** part of the class: `Board.tsx` cards (name/company/value row, no label/value grid), `CommandPalette.tsx` (list), `CrmWorkspace.tsx` HuntDock (timeline list), `.crm-panel__head` (flex avatar/title/close — no fact grid), `MobileLeadCard` (`App.tsx:352`, dashboard list card, no fixed label column), `CompanyCard.tsx` (unused, `<dl>` with label above value already). `src/utils/pdf.ts:91` and `App.tsx:2437` use `1fr 1fr` print grids, not CRM detail panels.

Break-width summary: the record fact grid breaks at **480px and below** (112px label leaves 167–327px); the compliance fact grid did not break ≤480 (L8.6) but was the only one stacked; the table breaks as a *clipping* defect at **≤568** because its stacked cells lack token wrapping, not because it fails to stack.

---

## 3. The single mechanism (one rule, applied everywhere)

`app/src/crm/crm.css` — the only file changed. Three edits, no per-component copies:

```css
/* 1. The fact row itself: both tracks can shrink and both wrap long tokens.
      Wide screens keep the 112px label column; the value takes the rest. */
.crm-field {
  display: grid;
  grid-template-columns: 112px 1fr;
  gap: 8px;
  padding-block: 6px;
  border-bottom: 1px solid var(--border-subtle);
  font-size: var(--type-label);
  min-width: 0;
}
.crm-field dt {
  color: var(--text-tertiary);
  min-width: 0;
  overflow-wrap: anywhere;
}
.crm-field dd {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
}

/* 2. ONE phone step for every fact grid (record panel + compliance block).
      The old .crm-compliance .crm-field override is deleted. */
@media (max-width: 480px) {
  .crm-field { grid-template-columns: 1fr; gap: 2px; }
}

/* 3. Table cells: the stacked table must break long tokens too. */
.crm-table td {
  ...
  max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; overflow-wrap: anywhere;
}
```

Why this is one mechanism: `.crm-field` is the shared class already used by both `RecordPanel.tsx` and `compliance.tsx`; the phone rule targets the class, not the component, so adding a third fact grid needs no new CSS. `min-width: 0` stops the grid item's automatic minimum from widening the row; `overflow-wrap: anywhere` is the long-token rule (emails, ids, urls, tokens) and was already present on `dd`/refusal paragraphs — now also on `dt` and on table cells. The table keeps its own pre-existing 768 matrix stack; the fix only adds token wrapping inside it, so the two mechanisms do not compete.

Responsive rationale: the record panel is full-width below 768 (`crm.css:350`) and 440px above; 480px is where the 112px label column stops leaving a usable value column (167px at 320, 237px at 390). At 568+ the panel is full-width or 440px and the two-column layout is the intended desktop/tablet form.

---

## 4. Per-width measurements (pre → post), all widths audited

`documentElement.scrollWidth === innerWidth` and `overflowX === 0` at every width, pre and post. `clipped` and `outside` are 0 at every width, pre and post (the board's intentional horizontal scroll is excluded as a scroller).

| Width | Record detail grid (pre → post) | Value col pre → post | Stacked pre → post | Table thead pre → post | Table cell overflows pre → post |
|---|---|---|---|---|---|
| 320 | 112px 167px → 287px 1fr | 167 → 287 | false → true | none → none | 1 → 0 |
| 360 | 112px 207px → 327px 1fr | 207 → 327 | false → true | none → none | 1 → 0 |
| **390** | **112px 237px → 357px 1fr** | **237 → 357** | **false → true** | none → none | **1 → 0** |
| 414 | 112px 261px → 381px 1fr | 261 → 381 | false → true | none → none | 1 → 0 |
| 480 | 112px 327px → 447px 1fr | 327 → 447 | false → true | none → none | 1 → 0 |
| 568 | 112px 415px → 112px 415px | 415 → 415 | true → true | none → none | 1 → 0 |
| 768 | 112px 615px → 112px 615px | 615 → 615 | true → true | none → none | 0 → 0 |
| 820 | 112px 287px → 112px 287px | 287 → 287 | true → true | table-header-group → table-header-group | 1 → 1 (pre-existing desktop email ellipsis) |
| 1024 | 112px 287px → 112px 287px | 287 → 287 | true → true | table-header-group → table-header-group | 1 → 1 (same) |
| 1440 | 112px 287px → 112px 287px | 287 → 287 | true → true | table-header-group → table-header-group | 1 → 1 (same) |

Key post-fix facts at **390×844**: record panel `x0 y181 w390 right390 bottom773`; compliance block `x17 y319 w357 right374 bottom529`, `stacked: true`; all 12 detail fields single-column at **357px** (`Email` 2 lines, `Website` 6 lines, `Stage` label above value); no-basis compliance block `x17 y319 w357`, stacked; table `thead display:none`, 0 cell overflow, wrap scrollWidth = clientWidth = 390.

At **768×900**: record panel full-width (768) with the two-column grid `112px 615px` (Email 2 lines, Website 4) — the pre-existing full-width panel below 768, not a crush; table still stacked, 0 cell overflow; no-basis compliance two-column at 735px wide.

At **1440×900**: record panel 440px (`112px 287px`, Email 3 lines, Website 6 — unchanged); table desktop matrix with thead visible, 0 page overflow; the single 1 cell overflow is the pre-existing 280px Email ellipsis, identical pre/post.

The `1 → 1` at ≥820 is not a regression and not a narrow-width crush: the desktop table is a horizontally laid-out matrix with a 280px cell cap and ellipsis, exactly as before (proven by the 0-pixel diff in §6).

---

## 5. Before/after pair for the worst panel — 390×844

Worst panel: **RecordPanel → Details → long-token lead** (81-char email local part, 100-char URL path).

| | Pre-fix `7bb124a^` | Post-fix `7bb124a` |
|---|---|---|
| Value column width at 390 (computed grid track) | **237px** (`112px 237px`) | **357px** (`357px 1fr` → single column) |
| Email value lines | 3 | 2 |
| Website value lines | 8 | 6 (full-width lines) |
| Pixel diff, bottom-of-panel screenshot | — | **23,026 / 329,160 differing pixels (7.00%)**, bbox x17 y303 → the details list; the compliance block (above the fold at that scroll) is untouched |
| Pixel diff, top-of-panel screenshot | — | **7,583 / 329,160 differing pixels (2.30%)**, bbox y1=555 — below the compliance block bottom 529, so the header/compliance band is untouched; the change is the details list |
| `documentElement.scrollWidth` | 390 = innerWidth | 390 = innerWidth |

Screenshots: `screenshots/pre/record-long-390.png` (top), `screenshots/pre/record-long-bottom-390.png` (scrolled to the long values), `screenshots/post/record-long-390.png`, `screenshots/post/record-long-bottom-390.png`.

Diff JSONs: `diffs/record-bottom-390.json` (23,026 px) and `diffs/record-top-390.json` (7,583 px, bbox y1=555, below the compliance block bottom 529).

OCR (Tesseract psm 6, quoted):

- Pre bottom: `Email` then three token lines; `Website` then `https://example.com/ppppppppppppp` / `PPPP…` / `PPPP…` / `PppppPPPP` — the URL broken into short fragments inside the 237px column.
- Post bottom: `Email` then two lines; `Website` then `https://example.com/ppppp…` / `PPPP…` / `PPPP…` / `PPPPPPPP` — full-width lines, no clipping.

Diff JSON: `diffs/record-bottom-390.json`.

---

## 6. Desktop non-regression — 1440×900, two panels

| Panel | Pre | Post | Differing pixels | Total |
|---|---|---|---|---|
| RecordPanel details (long-token lead) | `screenshots/pre/record-long-1440.png` | `screenshots/post/record-long-1440.png` | **0** | 1,296,000 |
| TableView (desktop matrix) | `screenshots/pre/table-1440.png` | `screenshots/post/table-1440.png` | **0** | 1,296,000 |

Both diffs are `diffBoundingBox: null`, `maxChannelDiff: 0`, `diffPercent: 0`. The diff images (`diff-record-1440.png`, `diff-table-1440.png`) are uniformly black — zero pixels differ. Statement: **at 1440 nothing changed visually**; every added declaration is inside `@media (max-width: 480px)` (stacking) or is `overflow-wrap: anywhere` on a `nowrap` desktop cell (no wrapping effect, no min-content change — verified by the 0-pixel diff). The desktop table's 280px Email ellipsis is pre-existing and unchanged.

---

## 7. TypeScript and tests

```
cd app && npx tsc --noEmit        → exit 0, no output
cd app && npx vitest run --config vitest.lane-l86.config.ts
  Test Files 1 passed (1) / Tests 5 passed (5)
cd app && npx vitest run tests/ui-navigation.test.tsx
  Test Files 1 passed (1) / Tests 5 passed (5)
```

Component tests: the existing `tests/lead-compliance-panel.test.tsx` (5 fixture tests) is green, and `tests/ui-navigation.test.tsx` (5) is green.

`tests/leadjin-route-authorisation.test.ts` (run together with ui-navigation, as the L8.6 report did) reports **6 failed / 19 passed (25)** — all six are admin/operator 401/403 assertions (`anon POST /api/admin/set-plan`, `anon POST /api/admin/set-tier`, `anon GET /api/admin/users`, `anon GET /api/admin/dashboard`, `trial POST /api/jin/telegram/send`, `trial POST /api/precrawl/start`). I stashed the CSS change and re-ran: **the same 6 failures at base `c8190d8`**, so they are pre-existing and unrelated to this CSS-only change. The component suite itself is green.

---

## 8. Screenshots index (absolute paths)

All under `/home/euphoria/euphoria-v2/work/leadjin/lane-L8.8/docs/transformation/evidence/L8.8/`.

**Before (pre-fix, base `c8190d8` build):**
- `screenshots/pre/record-long-390.png` — 390×844 record panel top: shows the 112px label column and the 237px value column; compliance already stacked.
- `screenshots/pre/record-long-bottom-390.png` — 390×844 scrolled to the long Email/URL: the crushed 3-line email and 8-line URL in 237px.
- `screenshots/pre/record-long-1440.png` — 1440×900 record panel desktop (baseline for the pixel diff).
- `screenshots/pre/table-1440.png` — 1440×900 table desktop (baseline for the pixel diff).

**After (post-fix `7bb124a` build):**
- `screenshots/post/record-long-390.png` — 390×844 record panel top: every fact stacked, 357px value, no clipping.
- `screenshots/post/record-long-bottom-390.png` — 390×844 scrolled to the long values: Email 2 lines, URL 6 full-width lines.
- `screenshots/post/record-long-768.png` — 768×900 record panel: two-column desktop/tablet form unchanged (615px value on the full-width panel).
- `screenshots/post/record-long-1440.png` — 1440×900 record panel: identical to pre (0-pixel diff).
- `screenshots/post/record-nobasis-390.png` / `-768.png` / `-1440.png` — the no-basis record panel (refusal block) at each width: refusal text/rule/code wrap, no clipping; compliance stacked at 390, two-column at 768/1440.
- `screenshots/post/record-nobasis-bottom-390.png` — 390×844 scrolled: the refusal block and the tail of the facts.
- `screenshots/post/table-390.png` — 390×844 table: stacked labelled cards (`Stage: New`, `Value: SAR 0`, `Created: …`, `Email: …`), 0 cell overflow, no page overflow.
- `screenshots/post/table-768.png` — 768×900 table: still stacked, 0 cell overflow.
- `screenshots/post/table-1440.png` — 1440×900 table: desktop matrix, identical to pre (0-pixel diff).

**Measurements:** `measurements/measure-pre-*.json` and `measure-post-*.json` (320→1440) — the raw DOM evidence behind §4.
**Pixel diffs:** `diffs/record-1440.json`, `diffs/table-1440.json` (0 differing pixels), `diffs/record-bottom-390.json` (23,026), `diffs/record-top-390.json` (7,583).

What each proves: the pre/post 390 pair proves the worst-panel column change (237→357) and the OCR'd legibility; the 768/1440 pairs prove the tablet/desktop forms are unchanged or correctly stacked; the no-basis set proves the refusal block; the two 1440 diffs prove desktop non-regression; the measurement JSONs prove the zero-overflow/zero-clipped numbers.

---

## 9. Tooling limitation

`vision_analyze` was attempted on the post-fix 390 panel and returned **HTTP 429 / free-models-per-day-high-balance** (reset per the response header). Per the task, I did not claim a visual read. Layout was proven by (a) measured DOM geometry at each width — grid tracks, boxes, line counts, overflow/clipping, `scrollWidth === innerWidth` — and (b) Tesseract 5.3.4 OCR of the rendered PNGs (full frame, psm 6), with the quotes above. The screenshots are in the index for a human/vision read after the quota resets.

---

## 10. Commit and push

- Code commit: `7bb124a` on `transform/L8.8` — `app/src/crm/crm.css` only (30 insertions, 11 deletions).
- Evidence commit: the commit that adds `docs/transformation/evidence/L8.8/**` (this report, screenshots, measurement JSONs, diff JSONs) — SHA recorded in the final `git log` after the evidence commit.
- **Push owed to parent. No push was performed** (scope: no push).

---

## 11. Limits / not verified

- `vision_analyze` was blocked by the free-model quota (429); OCR + DOM geometry stand in (§9).
- The 1440 table Email cell remains ellipsized at 280px — pre-existing desktop behaviour, intentionally untouched to satisfy the desktop non-regression gate; it is not a narrow-width defect.
- No production deployment or real device was exercised; the 390/768/1440 proof is Chromium at those viewports (deviceScaleFactor 1, mobile emulation below 500px).
- The full default API suite was not run (it targets the live runtime); the isolated component suite, `ui-navigation`, `tsc` and the route suite (with its 6 pre-existing failures reproduced at base) are the checks run here.
- `dist/` is gitignored; the parent's build picks up the source/CSS. The evidence screenshots were rendered from a local build of this exact worktree.