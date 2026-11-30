# LeadJin UI overhaul — progress log

Branch: `ui-overhaul` (from `main` @ `885bdd4`). Resumable: read this file first, continue at the first milestone not marked DONE.

| Milestone | State | Evidence |
|---|---|---|
| M1 evidence gate | RUNNING | `audit/m1-grid.cjs` → `audit/m1-grid.json`, `audit/shots/` |
| M2 theme foundation | IN FLIGHT | lanes: tokens (index.css + index.html), components (CampaignBoard, JinEmployeeStatus), ci check |
| M3 layout / RTL | NOT STARTED | overlap checker written: `audit/checks/overlap.mjs` |
| M4 typography | NOT STARTED | |
| M5 honesty + data | PARTIAL (App.tsx done) | Math.random removed; `formatSAR` wired at 6 call sites; Jin status from `/api/health/provider`; analytics range label; avg-score sample size; “Next: Follow up” now data-driven and hidden for NEW |
| M6 control coverage | NOT STARTED | axe sweep written: `audit/checks/axe.mjs` (baseline run in flight) |
| M7 Apple review | NOT STARTED | |
| M8 final verification | NOT STARTED | |

## Decisions
See `audit/DECISIONS.md`.

## Blockers
- Real iOS Safari and a physical Android phone are untestable here — will be reported unverified.
- Backend defects (D-01 filter, D-03 dedupe, D-06 industry, D-07 cost/lead) are out of scope by the brief → backend ticket list in FINAL.html.
