# LeadJin V2 — UI overhaul + backend trust (plan of record)

Branch model
- Base: `main` @ 885bdd4 (shared base).
- `backend-fixes` = base + backend defect repairs (D-01, D-03, D-06, D-07, validation/idempotency). One commit per defect.
- `ui-overhaul` = base + frontend rebuild (tokens, type scale, board/table/panel/palette, a11y, RTL, responsive).
- No merge to main, no deploy.

Phases
0. Baseline: axe (light/dark × 390/1280) on every route, control inventory pass/fail/skip, screenshots → `audit/baseline/`.
1. Backend: fix at cause + API tests (`tests/v2-*.test.ts`), cleanup script with dry-run.
2. Defects: 8 axe button-name, 23 fail / 31 skip control triage, token migration of remaining literals, real type scale.
3. Attio parity: board (dots, counts, totals, sticky, drag-snap, density), table view (sort/resize/hide/filter/views/inline edit/bulk), record panel (details/activity/notes/contacts, keyboard+focustrap), command palette, states, mobile card table, live-hunt dock, 4/8 grid + 44px targets + reduced motion + 200% zoom.
4. Self-attack: double-submit, offline, expired session, two tabs, huge CSV, wrong MIME, 200% zoom, RTL, 3G.
5. Scoring: 12 criteria 0-10 with screenshot pairs + Attio delta; axe, controls, API tests.

Evidence root: `audit/baseline/` (before), `audit/v2/` (after), report `FINAL-V2.html` at `work/leadjin/main-ci/audit/FINAL-V2.html`.

Assumptions log: `audit/v2/ASSUMPTIONS.md`
