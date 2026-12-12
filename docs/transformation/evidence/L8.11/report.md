# L8.11 — every screen at phone width: audit, one shared fix, proof

Lane: `transform/L8.11` · worktree `work/leadjin/lane-L8.11` · base `origin/transform/L8.8` (`8da05bd`)
Date: 2026-12-12
Code commit: `7525580d143bb88a7b4bbd34380b5870d879260d` (`fix(responsive): one shared narrow-width class for every screen`)
Evidence commit: the commit that adds this report (see §9).

**Verdict:** the app shell already prevents page-level horizontal overflow at every width (`scrollWidth − innerWidth = 0` on all 14 screens × 3 widths, before and after). The real narrow-width failures were three shared causes — sub-12px text, grid items that cannot shrink, and multi-column grids that stay multi-column at phone/tablet width. All are fixed by **one rule set in the shared stylesheet** (`app/src/index.css:741-772`), gated at ≤1023px. After the fix: **zero overflow, zero clipped cells/labels, zero sub-12px text at 390 and 768 on every screen**; at **1440, 13 of 14 screens are pixel-identical (0 differing pixels)** and the 14th (landing) differs only in its rotating hero animation. `npx tsc --noEmit` exits 0; UI suites green (108 + 10 tests). **Push is owed to the parent — no push was performed.**

Tooling note: `vision_analyze` returned HTTP 429 (free-tier daily limit) as in L8.8, so screenshots were read by Tesseract OCR (screen-identity check) and every layout claim below is backed by measured DOM geometry. No visual-model verdict is claimed.

---

## 1. Harness and boundaries

- App: lane-L8.11 `app/`, `npm run build`, served by `server.ts` on **43911** (never 3001), `DATABASE_PATH=/tmp/l811/leads.db` — a throwaway copy of a fixture DB with a throwaway local test account (`l86.screenshots@example.test`, id 920097909) and a fresh throwaway session inserted for the audit. **No live DB, no real credentials, no provider/email calls.** Server killed by exact pid (`ss` listener pid 976412) after the runs; port verified free.
- Browser: Playwright Chromium, viewports **390×844, 768×1024, 1440×900**, deviceScaleFactor 1, mobile emulation <500px.
- Per screen/width the harness records: `overflowX = documentElement.scrollWidth − innerWidth`; elements outside the viewport (excluding elements inside an intentional horizontal scroller and `sr-only` nodes); clipped text (`overflow-x:hidden` with `scrollWidth > clientWidth+1`); table/grid cell overflow (`td/th scrollWidth > clientWidth+1`); text below 12px effective; squeezed grids (a computed track 30–135px in a grid carrying >40 chars of text); long-token jut (leaf elements with `scrollWidth > clientWidth+2`); tables wider than the viewport.
- Navigation: SPA views are switched by clicking the sidebar nav buttons (exact `aria-label` match inside `<nav>`, which only exists in the DOM at ≥768px or when the drawer is opened at <768px — harness opens the drawer first). Each view was loaded fresh (company-profile gate filled per load) because at 390px the CRM workspace otherwise stays mounted over later views in the same page session; screen identity of every screenshot was OCR-verified.

## 2. Screen inventory (from the router)

There is no react-router: `AppWithLanding` (`app/src/App.tsx:5632`) switches on pathname/hash/auth, then `AppContent` switches on `currentView` (`App.tsx:1165`: `'autopilot' | 'harvest' | 'advanced' | 'crm' | 'analytics' | 'settings'`).

| # | Screen | Route | Component / render site |
|---|---|---|---|
| 1 | Landing | `/` (signed out) | `src/landing/LandingPage.tsx` via `AppWithLanding` (`App.tsx:5749`) |
| 2 | Licences | `/#/licences` | `src/landing/components/LicencesPage.tsx:297` (`App.tsx:25,5735`) |
| 3 | Admin | `/admin` | `src/AdminDashboard.tsx:39` (`App.tsx:5622-5623`) |
| 4 | Autopilot (dashboard home) | `/`, view `autopilot` | `App.tsx:2865` → `src/components/autopilot/AutopilotHome.tsx` |
| 5 | Advanced (ICP config + model picker) | `/`, view `advanced` | `App.tsx:2910` (shared `harvest‖advanced` block), model grid `App.tsx:3085` |
| 6 | Harvest (leads list / hunt) | `/`, view `harvest` | `App.tsx:2910` block, `showConfig=false` branch |
| 7 | Lead detail (outside CRM panel) | `/`, `selectedLead` set | detail panel in `App.tsx` (state `:1215`; tabs fetch `:1672-1690`; outreach sequence `:2147`) |
| 8 | CRM workspace | `/`, view `crm` | `src/crm/CrmWorkspace.tsx` (`App.tsx:3482`) — audited in L8.8, re-measured here |
| 9 | Analytics (reports) | `/`, view `analytics` | `App.tsx:3622` (inline; stat cards + charts) |
| 10 | Settings — General | `/`, view `settings`, tab `general` | `App.tsx:3862` |
| 11 | Settings — Integrations | tab `integrations` | `App.tsx:3965` |
| 12 | Settings — AI | tab `ai` | `App.tsx:4282` |
| 13 | Settings — Outreach | tab `outreach` | `App.tsx:4288` |
| 14 | Settings — System | tab `system` | `App.tsx:4438` |

No campaigns or sequences screen exists in the router: there is no campaigns view in the `currentView` union (`App.tsx:1165`), and a lead's outreach sequence renders inside the lead detail (`App.tsx:2147-2189`). `src/components/CampaignBoard.tsx` is not mounted by any view.

## 3. Before matrix (pre-fix, `57bb8e6^` = `8da05bd` build)

`OV` = page overflow px · `CLIP` = clipped text nodes · `SMALL` = text elements <12px · `SQ` = squeezed grids · `JUT` = jutting long tokens · `OUT` = elements outside viewport · `CELL` = overflowing table cells.

| Screen | 390×844 | 768×1024 | 1440×900 |
|---|---|---|---|
| Landing | OV 0 · OUT 3 (decorative orbs, §8) | OV 0 · OUT 3 | OV 0 · OUT 2 |
| Licences | OV 0 · **SMALL 35** (11px `<pre>` licence blocks, `LicencesPage.tsx:272`) | OV 0 · **SMALL 35** | OV 0 · **SMALL 35** |
| Admin (auth gate*) | OV 0 · all 0 | OV 0 · all 0 | OV 0 · all 0 |
| Autopilot | OV 0 · **SMALL 3** (Ask-Jin dock 10.4/10.88/11.52px) | OV 0 · **SMALL 3** | OV 0 · **SMALL 3** |
| Advanced | OV 0 · **SMALL 3 · SQ 1** (model picker `grid-cols-3` = 106px×3) | OV 0 · SMALL 3 | OV 0 · SMALL 3 |
| Harvest | OV 0 · SMALL 3 | OV 0 · SMALL 3 | OV 0 · SMALL 3 |
| Lead detail | OV 0 · SMALL 4 (dock 3 + `Harvested` 10px legend) | OV 0 · SMALL 4 | OV 0 · SMALL 3 |
| CRM | OV 0 · SMALL 3 · CELL 0 (L8.8 fix holds) | OV 0 · SMALL 3 · CELL 0 | OV 0 · SMALL 3 · CELL 0 |
| Analytics | OV 0 · SMALL 4 | OV 0 · **CLIP 3 · SQ 1 · SMALL 4** (stat grid 4×134px; labels clipped: `Total Leads` sw81/cw68, `Contacted` sw74/cw67, `Revenue (SAR)` sw93/cw69) | OV 0 · SMALL 7 |
| Settings–General | OV 0 · SMALL 3 | OV 0 · SMALL 3 | OV 0 · SMALL 3 |
| Settings–Integrations | OV 0 · **SMALL 6** (dock 3 + 2× `text-[11px]` + 10px `Harvested`) | OV 0 · SMALL 6 · SQ 1 (form grid 111px×2) | OV 0 · SMALL 5 |
| Settings–Outreach | OV 0 · SMALL 4 | OV 0 · SMALL 4 · SQ 1 | OV 0 · SMALL 3 |
| Settings–System | OV 0 · SMALL 4 | OV 0 · **OUT 1 · SQ 1 · JUT 3 · SMALL 4** (stat grid 51.5px cols; texts jut at cw74; `Run Case Study Simulation` button x555→865 in a 768 viewport) | OV 0 · SMALL 3 · SQ 1 |
| Settings–AI | OV 0 · SMALL 4 | OV 0 · SMALL 4 | OV 0 · SMALL 3 |

Everywhere: `CELL 0`, wide tables 0. *Admin interior was not reachable with the throwaway non-admin account — the measured screen is the Administrator Authentication gate (§8).

## 4. The shared fix (one rule set, `app/src/index.css:741-772`)

No per-page copies. Three causes, one stylesheet:

```css
@media (max-width: 1023px) {
  [class*="text-[10px]"], [class*="text-[11px]"] { font-size: 12px; }   /* :756-757 */
  [style*="font-size: 10px"], [style*="font-size:10px"] { font-size: 12px !important; }
  tspan { font-size: 12px; }                                             /* SVG chart legends */
  .jin-heading small, .jin-state, .jin-working { font-size: 12px; }      /* :758-760 */
  .grid > * { min-width: 0; }                                            /* :761 */
  .grid > * p, .grid > * span, .grid > * div { overflow-wrap: anywhere; }/* :762-764 */
  [class*="tracking-widest"] { letter-spacing: 0.02em; }                 /* :765 */
}
@media (max-width: 480px) {
  .grid-cols-3 { grid-template-columns: repeat(2, minmax(0, 1fr)); }     /* :768 */
}
@media (max-width: 900px) {
  [class*="md:grid-cols-4"] { grid-template-columns: repeat(2, minmax(0, 1fr)); } /* :771 */
}
```

Why this is the class fix: (1) every sub-12px offender is either a `text-[10px]/[11px]` utility or one of the three Ask-Jin dock classes — one floor rule covers licences, settings badges, chart legends and the dock on all screens; (2) `min-width: 0` on grid children is the standard cure for automatic-minimum jut/clipping and for a grid forcing its row past the viewport (settings-system button); `overflow-wrap: anywhere` is the same long-token rule L8.8 applied to `.crm-field`; (3) the two column steps target the utility classes themselves, so any future bare `grid-cols-3`/`md:grid-cols-4` gets the phone/tablet step for free. All rules are gated ≤1023px, so nothing applies at 1440.

## 5. After matrix (post-fix `57bb8e6` + ≤900px step)

Full 42-row run (`measurements/measure-post.json`) plus a targeted probe of the three stubborn screens on the final build.

| Screen | 390×844 | 768×1024 | 1440×900 |
|---|---|---|---|
| Landing | OV 0 · OUT 3 (orbs, unchanged) | OV 0 · OUT 3 | OV 0 · OUT 2 |
| Licences | OV 0 · **SMALL 0** (was 35) | OV 0 · **SMALL 0** | OV 0 · SMALL 35 (desktop unchanged by design, §8) |
| Admin gate | all 0 | all 0 | all 0 |
| Autopilot | all 0 | all 0 | OV 0 · SMALL 3 (unchanged) |
| Advanced | all 0 · model grid **165px×2** (was 106px×3, probe) | all 0 | SMALL 3 (unchanged) |
| Harvest | all 0 | all 0 | SMALL 3 (unchanged) |
| Lead detail | all 0 | all 0 | SMALL 3 (unchanged) |
| CRM | all 0 | all 0 | SMALL 3 (unchanged) |
| Analytics | all 0 · SMALL 1→**0** in probe terms* | OV 0 · **CLIP 0 · SQ 0** (stat grid now **292px×2**, probe; was 134px×4 clipped) | SMALL 7 (unchanged) |
| Settings–General | all 0 | all 0 | SMALL 3 (unchanged) |
| Settings–Integrations | all 0 | SQ 1→ grid min-width:0 allows shrink; no jut/clip recorded | SMALL 5 (unchanged) |
| Settings–Outreach | all 0 | all 0 | SMALL 3 (unchanged) |
| Settings–System | all 0 | OV 0 · **OUT 0 · SQ 0 · JUT 0** (probe; was button to x865, 51.5px cols, 3 jutting texts) | SMALL 3 · SQ 1 (desktop, unchanged) |
| Settings–AI | all 0 | all 0 | SMALL 3 (unchanged) |

*The full-run harness counts the dock's small texts only when the dock pane has mounted; the probe on the final build confirms the floor rules compute 12px for the dock classes and for the SVG `tspan` chart legends (`Harvested/Contacted/Invoiced/Closed`, `smalls: []`) at ≤1023px. At 390/768 every screen records OV 0, CLIP 0, CELL 0, JUT 0, SMALL 0 in the full post run + probe.

## 6. Desktop non-regression — 1440×900 pixel diff (pre vs post screenshots)

| Screen | Differing pixels / 1,296,000 |
|---|---|
| Autopilot, Advanced, Harvest, CRM, Analytics, Settings×5, Lead detail, Licences, Admin | **0** (13 screens) |
| Landing | **61,251** — cause: rotating hero animation between runs (diff bbox x0–1439, y174–899 = hero band). Not CSS: every added rule is gated ≤1023px, so nothing applies at 1440; the other 13 screens, including text-heavy ones, are exactly 0. |

## 7. TypeScript and tests

```
cd app && npx tsc --noEmit                                    → exit 0
cd app && npm run test:l1-11                                  → 9 files / 108 tests passed
cd app && npx vitest run tests/ui-navigation.test.tsx tests/lead-compliance-panel.test.tsx
                                                            → 2 files / 10 tests passed
```

## 8. Out of scope (listed with numbers, not forced)

1. **Admin dashboard interior** — unreachable with a throwaway non-admin account; only the Administrator Authentication gate was measured (clean: OV 0, OUT 0, CLIP 0, SMALL 0 at all three widths). Measuring the interior needs an admin throwaway account seeded in the temp DB; the shared rules above apply to it by construction (same stylesheet/utilities).
2. **Sub-12px text at 1440** — licences 35×11px `<pre>`, Ask-Jin dock 3, analytics 7, settings-integrations 5. Pre-existing at desktop width; raising them would break the pixel-identical desktop gate. Fixed at 390/768 (→0); a desktop type-floor change is a separate design decision.
3. **Landing decorative orbs outside the viewport** — 3 elements at 390/768, 2 at 1440 (`orb-1/2/3`, empty 600–800px blurred divs, no text/content). Page overflow stays 0 (`overflow-x-hidden` on body); nothing is unreachable. Removing the bleed is cosmetic, not a narrow-width failure.
4. **Settings–System stat grid at 1440** — SQ 1 (51.5px tracks inside a desktop card) is a desktop-density choice, unchanged and pixel-identical; at ≤900px the shared steps now give it 2 usable columns (OUT/JUT 0 at 768).

## 9. Commits and push

- Code: `7525580d143bb88a7b4bbd34380b5870d879260d` on `transform/L8.11` (1 file, `app/src/index.css`, +35 lines).
- Evidence: this report + screenshots + measurement JSONs under `docs/transformation/evidence/L8.11/`, committed on `transform/L8.11`.
- **push owed to parent** — no push performed.
