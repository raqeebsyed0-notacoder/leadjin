# LeadJin UI overhaul — progress log

Branch: `ui-overhaul` (from `main` @ `885bdd4`). Resumable: read this file first, continue at the first milestone not marked DONE.

| Milestone | State | Evidence |
|---|---|---|
| M1 evidence gate | RE-RUNNING on the final build (232-cell pass showed 0 duplicate groups; 56 cells lacked an image because the board had no `role=dialog` — fixed, re-running) | `audit/m1-grid.cjs` → `audit/m1-grid.json`, `audit/shots/` |
| M6 control coverage | PARTIAL — axe sweep (16 rule hits left: button-name, scrollable-region-focusable), colour-contrast 206 → 0 after the opacity floor | `audit/checks/axe-after.json` |
| M7 Apple review | DONE (recommendations + quick wins) | `audit/APPLE-REVIEW.md` |
| M2 theme foundation | DONE — `check-tokens.mjs` RESULT: PASS (0 literals outside the token file; 256 excluded as documented document output: html2canvas/PDF region + confetti arrays) | tokens in `src/index.css`; D-12 removed; pre-paint + theme-color live-verified (`audit/checks/visual/probe.json`); CampaignBoard no longer paints #0f0f14; palette utilities bridged to state tokens |
| M3 layout / RTL | PARTIAL — logical dock insets, forced `dir="ltr"` removed, kanban snap + sticky headers + visible scrollbar, drawer closes on Escape; overlap 0/32 cells. NOT done: dockable hunt panel, table→card below 640px, header-chip collapse, drawer focus trap |
| M4 typography | PARTIAL — typography floor (8/9/10/11px → 12px), chart labels 8px → 11px, focus-visible ring, reduced-motion, safe-area padding. NOT done: skeleton loaders, empty-state CTAs, 150–250ms transition audit |
| M5 honesty + data | PARTIAL (App.tsx done) | Math.random removed; `formatSAR` wired at 6 call sites; Jin status from `/api/health/provider`; analytics range label; avg-score sample size; “Next: Follow up” now data-driven and hidden for NEW |
| M6 control coverage | NOT STARTED | axe sweep written: `audit/checks/axe.mjs` (baseline run in flight) |
| M7 Apple review | NOT STARTED | |
| M8 final verification | NOT STARTED | |

## Decisions
See `audit/DECISIONS.md`.

## Blockers
- Real iOS Safari and a physical Android phone are untestable here — will be reported unverified.
- Backend defects (D-01 filter, D-03 dedupe, D-06 industry, D-07 cost/lead) are out of scope by the brief → backend ticket list in FINAL.html.
