# L11.3 — LeadJin UI defects: PIPELINE crash, composer/calendar reachability, 390 px settings

- Base: `transform/integrated` @ `f07762c` (worktree `/home/euphoria/euphoria-v2/work/leadjin/lane-L11.3`)
- Branch: `transform/L11.3` — committed, **not pushed**
- Runtime: built `dist/` served by `app/server.ts` on `http://127.0.0.1:38441` (ephemeral; not 3001), temp SQLite `/tmp/l113-acc/leadjin.db` copied from the acceptance scratch DB, acceptance test user login. No live DB, no real send, no secret in this report.

## 1. PIPELINE crash (reproduced before, fixed at the cause)

**Before (1440×900).** Open the app → PIPELINE → the view replaced itself with:

```
Something went wrong.
TypeError: Cannot read properties of null (reading 'toLowerCase')
RELOAD APPLICATION
```

Console:

```
console.error: TypeError: Cannot read properties of null (reading 'toLowerCase')
    at .../index-*.js:106:15269
    at Array.filter (<anonymous>)
    at Array.map (<anonymous>)
    at a0 (App) (...js:106:15207)
```

Screenshot: `shots/before-pipeline-1440.png`. (At 390 the CRM button opens the mobile record list, which does not render the pipeline board; the board crash is the desktop PIPELINE view.)

**Cause.** The pipeline filter read the lead name/company with no guard: `App.tsx` old line 3556 `l.name.toLowerCase() / l.company.toLowerCase()`. The API returns one seeded lead `lead_fdc9ace9-59a9-4c10-ba4a-436a4e678d2f` (Dawahi Logistics) with `name = NULL`, `email = NULL`, `lead_score = NULL`, so `filter` threw and the error boundary rendered nothing.

**Fix (missing guard at the render, not try/catch):** `app/src/App.tsx:3593`

```ts
const matchesSearch = (l.name || '').toLowerCase().includes(pipelineSearch.toLowerCase())
  || (l.company || '').toLowerCase().includes(pipelineSearch.toLowerCase());
```

**After (1440).** PIPELINE renders all 11 records including Dawahi (empty name shown as an empty card), `scrollWidth 1440/1440`, body text 1908, **0 app console errors**. Screenshot: `shots/f-pipeline-1440.png` (copied as `shots/after-pipeline-1440.png`). 390: `shots/f-pipeline-390.png` / `after-pipeline-390.png`, `390/390`, 0 errors.

## 2. Composer and calendar unreachable (now reachable from the existing navigation)

**Before.** No composer or calendar surface: the mobile/desktop navigation had no such entry and the body text contained neither `Composer` nor `Calendar` (`shots/before-nav-390.png`, `shots/before-openadvanced-390.png`).

**Fix.** Two entries added to the app's own sidebar navigation (no second navigation), and two views:

- Nav: `app/src/App.tsx:2759` (Email composer), `app/src/App.tsx:2778` (Calendar), same button pattern as Autopilot/CRM.
- Leads load when the view opens so it is reachable without visiting CRM first: `app/src/App.tsx:1657`.
- Composer: `app/src/components/ComposerView.tsx` → `POST /api/email/queue`.
- Calendar: `app/src/components/CalendarView.tsx` → `GET /api/calendar/events`, `POST /api/calendar/book`.

**Gated states, shown honestly.**
- Queued: API `200 {"queued":true}` → green **Queued** panel: "The email is queued for the worker. Status: queued." Verified 1440 and 390 (`shots/f-composer-queued-1440.png`, `shots/f-composer-queued-390.png`).
- Refused: API `409 {"error":"address_blocked","code":"pdpl_no_basis","reason":"no_basis"}` → red **Send refused — nothing was queued**, with `code`/`reason` and the next action (open the lead → Compliance → add a basis, then queue again). Verified both widths (`shots/f-composer-refused-1440.png`, `shots/f-composer-refused-390.png`).
- Calendar booking: `200` → confirmation message and the new event in the list (verified 21 Dec 11:00–11:30 plus the seeded Dawahi booking, both widths, `shots/f-calendar-booked-1440.png`, `shots/f-calendar-booked-390.png`). A lead without an email says the booking is confirmed and no confirmation was sent. Invalid range (`end <= start`) shows "End time must be after start time"; a prayer conflict would show the server's message and a "Use suggested time" action (code path implemented; the test slot did not conflict).

**Measured.** Composer 1440: `scrollWidth 1440/1440`, 0 errors; 390: `390/390`, 0 errors. Calendar 1440: `1440/1440`; 390: `390/390`; booking success and list update both widths. The only `console.error` in these action runs is the browser's own network log for the intentionally refused 409; a clean reload pass after the refusal has **0 errors**.

## 3. Settings entry at 390 px

**Before.** At 390 the always-visible bar offered CRM / LEADJIN / AR / OPEN ADVANCED / Ask Jin; the settings entry sat at the bottom of the drawer (`shots/before-drawer-390.png`), and the acceptance's 390 capture stayed on the dashboard with no settings entry.

**Fix.** Settings moved to the **first item** of the existing drawer navigation: `app/src/App.tsx:2676` (same button, removed from the bottom block). No second navigation was added.

**After.** At 390 the drawer opens with `APPLICATION SETTINGS` as the first item; clicking it loads the settings view, `scrollWidth 390/390`, 0 errors (`shots/f-settings-390.png`, `shots/f-settings-1440.png`). Composer and Calendar are likewise reachable from the same drawer at 390 (`shots/f-composer-390.png`, `shots/f-calendar-390.png`).

## Re-measurement (both widths, after)

| View | 1440 scrollWidth/innerWidth | 390 scrollWidth/innerWidth | App console errors |
|---|---|---|---|
| Dashboard | 1440/1440 | 390/390 | 0 |
| Pipeline (fixed) | 1440/1440 | 390/390 | 0 |
| Analytics | 1440/1440 | 390/390 | 0 |
| Email composer | 1440/1440 | 390/390 | 0 (plus the expected 409 network log on refusal) |
| Calendar | 1440/1440 | 390/390 | 0 |
| Settings | 1440/1440 | 390/390 | 0 |
| Autopilot | 1440/1440 | 390/390 | 0 |
| Harvest | 1440/1440 | 390/390 | 0 |
| Advanced | 1440/1440 | 390/390 | 0 |

No horizontal overflow at either width on any view.

## Suites and type checks

- UI suites: `tests/ui-navigation.test.tsx`, `tests/lead-compliance-panel.test.tsx`, `tests/ai-connection-settings.test.tsx` → **3/3 files, 17/17 tests pass**.
- Full `npx vitest run`: 75 files / 566 tests pass, **48 fail** — every failure is `ECONNREFUSED 127.0.0.1:3291` (the tenant/security suites' fixture server is not running in this environment), not an assertion failure and not from this diff. Reported as not-green-with-cause; the UI suites are green.
- `npx tsc --noEmit` (app) → exit **0**; `npx tsc --noEmit -p tsconfig.server.json` → exit **0**.

## Screenshots (`docs/transformation/evidence/L11.3/shots/`)

Before: `before-pipeline-1440.png` (crash screen), `before-pipeline-390.png` (390 CRM list, no board crash), `before-dashboard-390.png`, `before-drawer-390.png`, `before-nav-390.png`, `before-openadvanced-390.png`.
After: `f-pipeline-{1440,390}.png`, `f-composer-{1440,390}.png`, `f-composer-queued-{1440,390}.png`, `f-composer-refused-{1440,390}.png`, `f-calendar-{1440,390}.png`, `f-calendar-booked-{1440,390}.png`, `f-settings-{1440,390}.png`, `f-dashboard-{1440,390}.png`. Copies are also named `after-*` for the three defects.

## Not changed / out of scope

- The same acceptance report's backend item 5 (basis purpose `reach` still returns `409 pdpl_purpose_not_permitted` from `/api/email/queue`) is a server gate mismatch (`assertSendAllowed(..., 'email')` maps email to purpose `service`), not a UI defect; the composer shows that refusal honestly, and a basis with purpose `service` does queue (verified). Not changed here.
- CSV-import `tenant_id` NULL (erasure returns `unknown_lead`) and the missing `/api/me` route are backend/route gaps from the same report; untouched.
- No design decision was blocked; nothing needed a screenshot-only judgement call.

Commit on `transform/L11.3`, not pushed.