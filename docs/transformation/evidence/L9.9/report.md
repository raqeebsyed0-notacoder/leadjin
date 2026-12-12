# L9.9 — Standing security-invariant guard (evidence report)

A guard, not a fix. Base: `origin/main` at worktree creation (`e18d069`; the brief's `4b449b2` is an ancestor of it). Branch `transform/L9.9`, worktree `lane-L9.9`. No product code changed; no server started, no live DB touched, no secret printed.

## Deliverables

- `app/tests/security-invariants.test.ts` — the suite (9 tests).
- `app/tests/security-invariants.helper.ts` — AST reflection helper (TypeScript compiler API over `server.ts` + `src/**/*.ts`; never imports/runs the product).
- `app/tests/security-invariants.allowlist.json` — platform-scoped allowlist, one entry per line, each with a reason.
- `app/vitest.security-invariants.config.ts` — standalone config with **no** globalSetup (the default config boots a server on :3001; this suite must not). Script: `npm run test:security-invariants`. The test is also added to both include lists in `app/vitest.config.ts` so the standing suite runs it.

Run: `npx vitest run --config vitest.security-invariants.config.ts` (from `app/`).

## Final counts (from the suite's own summary line)

```
[security-invariants] routesChecked=273 adminRoutes=5 tenantTouchingRoutes=88 allowlistEntries=14 allowlistedRoutes=10 knownViolations=3 currentViolations=3 (admin=0 tenant=1 secretEquality=1 nodeEnvPrivilege=1)
```

- **Routes checked: 273** method routes reachable from `server.ts`, including routers mounted at `/api/jin`, `/api/artisan`, `/api/settings`, `/api/dataset`, `/api/mcp`, and `mountRotatingAuth(app, db)`.
- **Admin routes: 5**, all gated today.
- **Tenant-touching routes: 88** (handler expanded depth-2 into callees touches ≥1 of `leads`, `email_queue`, `crawl_jobs`, `privacy_requests`, `client_workspaces`, `leads_credentials` in SQL object position).
- **Allowlisted: 14 entries covering 10 routes.**
- **Known violations: 3** (below). Ratchet fails if the count grows, and also if an entry goes stale.

## What each check proves

Reflection method: route registrations are extracted by AST walk (`app|router|server.<method>(path, …)`), mount prefixes resolved from `server.ts` `app.use` factories and `mountX(app, …)` helpers via its import map. Each handler is expanded with callee bodies (depth 2, same-repo index) so SQL in service helpers is visible. Anything unresolvable (parse error, route file `server.ts` never mounts, `.tsx` route registration, `.prepare(identifier)` with no resolvable literal, admin handler identifier with no definition) fails as **"not provable"** instead of passing silently. Today there are zero such gaps.

1. **Admin gate.** Every route whose full mounted path is under `/api/admin/` must invoke the admin gate (`requireAdmin`/`adminAuth`/`adminGate`) as registration middleware or as the handler's guard. All 5 current admin routes (`set-plan`, `set-tier`, `users`, `dashboard`, `grant-credits`) call `if (!requireAdmin(req, res)) return;` first. An ungated admin route fails naming its path (demonstrated below).
2. **Tenant scope.** For each route touching a tenant table, the expanded handler must show filter evidence — SQL tenant-column predicate (`user_id = ?`, `workspace_id IN …`, `tenant_id = ?`), a row-ownership comparison against the session user, or a scoped INSERT listing the tenant column executed with the session identity — or carry an allowlist entry with a reason. This is a documented source heuristic, not a runtime proof; every candidate it first flagged (17 routes) was read by hand and classified (see Known violations / allowlist).
3. **No secret string equality.** AST scan of the auth/mcp/admin modules (`server.ts`, `src/mcp/**`, `src/**/*{auth,admin,credential,token,secret}*.ts`) for `===`/`==`/`!==`/`!=` where a secret-like variable (`secret|token|password|credential|api-key|signature|hmac`) is compared to a non-trivial value. Existence/type/length checks (`!== undefined`, `=== ''`, `typeof`, `.length`) are excluded. One hit today (known violation below).
4. **No NODE_ENV privilege branch.** AST scan of `server.ts` + `src/**/*.ts` for `process.env.NODE_ENV` inside an `if`/conditional predicate that also names a founder/admin/permission predicate (`isFounder`, `isAdmin`, `requireAdmin`, `permission`, …). One hit today (known violation below).
5. **No stale allowlist.** Every allowlist entry must name a route that still exists, a table that route still touches, carry a substantive reason, and not be duplicated. A rotted entry fails the suite.

`leads_credentials` is in the watched table list but has **zero occurrences** in `server.ts`/`src` today; the guard watches the name if it ever appears.

## Known violations (recorded, not weakened around)

| # | Check | Where | Defect |
|---|-------|-------|--------|
| 1 | tenantScope | `server.ts:7686` (`POST /api/classify-reply`) | Caller-supplied `options.lead_id` flows to `processReplyReceived` → `updateLeadIntelligence`/`trackRelationship`/`advanceLeadStage` (`UPDATE leads WHERE lead_id = ?`, `src/services/intelligenceHub.ts:340` et al.) with no ownership check against the authenticated session user — a cross-tenant lead write surface. |
| 2 | secretEquality | `server.ts:6849` | WhatsApp webhook verify token compared with `===` (`token === expectedToken`) instead of the file's existing `safeSecretEqual` (timing-safe over SHA-256 digests). |
| 3 | nodeEnvPrivilege | `server.ts:6119` | `POST /api/test/seed` gate is `process.env.NODE_ENV === 'production' && !isFounder` — founder-only in production, open to any authenticated user outside production. |

Fixing any of these will trip the ratchet's stale-entry failure until its `KNOWN_VIOLATIONS` entry is deleted — that is intentional.

## Demonstration that the guard bites

A temporary ungated route was added at the end of `server.ts`, the suite run, then the probe removed (`server.ts` has no diff at HEAD):

```ts
app.post("/api/admin/guard-probe", (req, res) => { res.json({ probe: true }); });
```

Result: exit 1, 2 tests failed, naming the probe in both check (1) and the ratchet:

```
× (1) every /api/admin/ route is behind the admin gate
  + [ "POST /api/admin/guard-probe is mounted under /api/admin/ without the admin gate (requireAdmin) (server.ts:9631)" ]
× known-violations ratchet: the list has not grown …
  + [ "adminGate:POST /api/admin/guard-probe at server.ts:9631: …" ]
[security-invariants] routesChecked=274 adminRoutes=6 … currentViolations=4 (admin=1 …)
```

After removal the suite is green again (9/9 passed, counts as above).

## Verification

- Suite: `npx vitest run --config vitest.security-invariants.config.ts` → **9 passed**, exit 0 (standalone; no listening server — the dedicated config has no globalSetup).
- `npx tsc --noEmit` (in `app/`) → **exit 0**, no output.
- The default `npm test` config was not run: its globalSetup boots a server, which the host rule forbids here. The suite is added to its include lists for CI/standing runs.

## Honest limits

- Check (2)'s filter evidence is a source heuristic over depth-2 callee expansion. Three routes that pass it via the scoped-INSERT pattern are **also** explicitly allowlisted with their real platform rationale so the classification is on record, not accidental: `POST /api/service/jin/hunt.start`, `POST /api/hunt-orchestrate` (shared discovery pool, `user_id` NULL), `POST /api/public/form/:slug` (public intake, `user_id` NULL).
- Check (3)'s scope is the auth/mcp/admin modules as specified; secret comparisons elsewhere (e.g. BYOK api-key handling in services) are out of scope for this guard.
- Check (4) requires `NODE_ENV` and a privilege name in the *same* predicate; a `const isDev = NODE_ENV !== 'production'` alias later used in a gate would not be caught (none exists today).

## Commit / push state

- Implementation commit: `7292a52470916e1b9a69bb6e893e416fe5041f02` (`test(security): standing invariant guard over route table (L9.9)`). This report is committed on top of it on the same branch.
- **push owed to parent** — `transform/L9.9` is committed locally and deliberately not pushed.
