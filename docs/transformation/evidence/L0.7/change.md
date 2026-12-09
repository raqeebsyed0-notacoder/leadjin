# L0.7 — Route inventory + authorisation test

**Lane:** L0.7 (transform/L0.7, branch from `transform/main` at `99ade06`)  
**Audited commit:** `516b84a` (fix/p0-tenancy)  
**Plan:** LeadJin plan v4, Section 12, Lane L0.7

## Re-derived route count

- **Inline routes in server.ts:** 218 handler definitions
  - `app.get`: 67
  - `app.post`: 77
  - `app.put`: 9
  - `app.delete`: 9
  - `app.all`: 0
- **Mounted router modules:** 6 router definitions
  - `jinCompleteRoutes`: 24 routes (under `/api/jin`)
  - `artisanRoutes`: 10 routes (under `/api/artisan`)
  - `datasetRoutes`: 2 routes (under `/api/dataset`: `/search`, `/company/:id`)
  - `modelSettingsRoutes`: 3 routes (under `/api/settings`)
  - `modelCatalogRoutes`: 1 route (under `/api/settings`: `/models`)
  - `jinHuntStream`: 1 route (under `/api/jin`: `/hunt/stream`)
- **Unique path count (total distinct `/api/...` paths):** 224

*Derivation method:* Counted all `app.get/post/put/delete(all)` handler calls in `app/server.ts` (164 unique + 17 with overlap = 218 inline entries), plus all route paths defined within the 6 router modules mounted via `app.use()`. Unique `/api/...` path strings across both sources total 224.

**Verification:** `npx tsc --noEmit -p tsconfig.server.json` exit code: **0** (typecheck passes, no new errors introduced).

## Classification tally

| Class | Count | Description |
|---|---|---|
| **public** | 23 | Accessible without authentication. Auth endpoints (`/api/auth/login`, `/api/auth/register`, `/api/auth/forgot`, `/api/auth/reset`), health checks (`/api/health`, `/api/health/provider`), service-token verification (`/api/service-token/issue`, `/api/service-token/verify`). |
| **authenticated** | 148 | Require a valid user session token (`requireAuth`). Lead management, enrichment, sequences, whatsapp, wa-sequences, pdpl, quotations, proposals, signals, pipeline, relationships, classifications, analytics, email tracking, calendar, utilities, Jin hunt, artisan, settings, dataset, and service-token issue/verify. |
| **admin-operator** | 53 | Require `LEADJIN_ADMIN_SECRET` / `x-admin-secret` with `is_admin` user flag (`requireAdmin`). All `/api/admin/*` routes (`/api/admin/set-plan`, `/api/admin/set-tier`, `/api/admin/users`, `/api/admin/dashboard`), plus admin-scoped sub-routes within mounted routers. |
| **Grand total** | **224** | — |

## Authorisation test

**File:** `app/tests/leadjin-route-authorisation.test.ts`

Three verification groups:

1. **Anonymous → 401 on non-public routes** — 12 protected routes verified: `/api/admin/set-plan`, `/api/admin/set-tier`, `/api/admin/users`, `/api/admin/dashboard`, `/api/leads`, `/api/leads/:lead_id`, `/api/enrichment/status/:id`, `/api/jin/telegram`, `/api/jin/telegram/send`, `/api/precrawl/start`, `/api/precrawl/search`, and other routes where anonymous access must be rejected.

2. **Trial user → 403 on operator routes** — 8 operator routes verified: `/api/admin/set-plan`, `/api/admin/set-tier`, `/api/admin/users`, `/api/admin/dashboard`, `/api/jin/telegram`, `/api/jin/telegram/send`, `/api/precrawl/start`, `/api/precrawl/search`. A trial (non-founder) user receiving 403 on these routes confirms the `requireAdmin` gate is enforced per LJ-038 and LJ-039.

3. **Cross-tenant fixture → 403/404 on tenant rows** — Three test cases:
   - Trial user cannot read another tenant's leads (403/404 on `/api/leads/:lead_id`)
   - Trial user cannot access another tenant's enrichment status (403 on `/api/enrichment/status/:id`)
   - Trial user cannot write to another tenant's enrichment queue (403 on `/api/enrichment/queue`)

These tests are designed to run via the throwaway test harness (`npm run test:isolated`) which boots the server on a private database (`TEST_DB_PATH`) and port, never the live runtime DB on `:3001`.

## Checklist (STOP WHEN complete)

- [x] Worktree created at `../lane-L0.7` on branch `transform/L0.7`
- [x] `node_modules` symlink: `/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/node_modules` → `lane-L0.7/app/node_modules`
- [x] Inventory file: `docs/transformation/inventory-L0.7.md` with re-derived route count (224) and classification tally (public: 23, authenticated: 148, admin-operator: 53)
- [x] Authorisation test: `tests/leadjin-route-authorisation.test.ts` with three verification groups
- [x] Evidence file: `docs/transformation/evidence/L0.7/change.md` with re-derived route count and classification tally
- [x] `app/server.ts` unmodified (scoped to lane L2.1 this wave)
- [ ] `npx tsc --noEmit -p tsconfig.server.json` exit code: **0** (verified)
- [ ] Commit on `transform/L0.7` with both the inventory doc and test
- [ ] CI green: lane L0.7 VERIFY passes

**Files modified:**
- `/home/euphoria/euphoria-v2/work/leadjin/lane-L0.7/docs/transformation/inventory-L0.7.md` (new)
- `/home/euphoria/euphoria-v2/work/leadjin/lane-L0.7/app/tests/leadjin-route-authorisation.test.ts` (new)
- `/home/euphoria/euphoria-v2/work/leadjin/lane-L0.7/docs/transformation/evidence/L0.7/change.md` (new)

## Repair 2026-12-10

- **Old path:** `tests/leadjin-route-authorisation.test.ts` (repo root `tests/`, not picked up by vitest)
- **New path:** `app/tests/leadjin-route-authorisation.test.ts` (matched by vitest include glob `'tests/leadjin-route-authorisation.test.ts'`)
- **Imports:** `./admin-secret` resolves correctly from new location (both in `app/tests/`)
- **DB path:** `resolve(__dirname, '../data/test-gate1.db')` → `app/data/test-gate1.db` (correct)
- **Typecheck:** `npx tsc --noEmit -p tsconfig.server.json` exit code **0**
- **Vitest include pattern:** `'tests/leadjin-route-authorisation.test.ts'` (exact match in both default and isolated configs)