# L7.1 — SPA API client with auth injection and JSON error normalisation

## Goal (plan v4, lane L7.1)

One SPA API client module that every screen uses for HTTP: base URL from config (`VITE_API_BASE`, empty = same origin), `Authorization: Bearer` header injection from `leadjin_token`, and JSON error normalisation (every non-ok response throws `LeadJinApiError` with `status`/`message`/`code` from the body). No bare `fetch(` scattered across SPA screens/components.

## Change

- **New:** `app/src/api/client.ts` — single `apiRequest` entry point plus `api.get/post/put/del`. All SPA `/api` calls route through it; service-layer modules calling external providers (Ollama, Telegram, Meta, …) are untouched, they are not SPA screens.
- **Migrated** all direct `fetch(` call sites in SPA screens/components (50 call sites across 10 files) to the client:
  - `src/App.tsx` — 28 (auth flows, harvest, enrichment phases, Jin chat, CSV upload, autopilot decisions, Google auth, user profile, health, logout, …)
  - `src/crm/useCrm.ts` — 5
  - `src/components/AiConnectionSettings.tsx` — 4
  - `src/components/JinTelegramPanel.tsx` — 4
  - `src/components/JinEmployeeStatus.tsx` — 3
  - `src/components/AdminDashboard.tsx` — 2
  - `src/context/AppContext.tsx` — 1
  - `src/components/JinEmployeeDashboard.tsx` — 1
  - `src/components/ProviderHealth.tsx` — 1
  - `src/crm/RecordPanel.tsx` — 1
- Left in place: the centralised `authFetch` wrapper in `App.tsx` (one fetch, not scattered across components), service-layer external-API calls, and superseded `.backup`/`.pre-fix-*` files.

## Before / after — direct `fetch(` call sites in `app/src`

| | Count |
|---|---|
| Before (this lane) | **99** |
| After (this lane) | **51** |

The 51 remaining matches live outside SPA screens: ~40 service-layer external-API call sites, the client module's own `fetch` implementation (plus one doc mention), the centralised `authFetch` wrapper, and 8 matches in superseded backup files. SPA screens/components now have **0** direct `fetch(` call sites.

## Verification

- `npm run build` (`vite build`) — passes (built in ~3s).
- `grep -rn "fetch(" app/src \| wc -l` → 51, matching the stated after-count.
- Scope respected: only `app/src/**` edited; `app/server.ts`, `tests/` and landing content untouched.
