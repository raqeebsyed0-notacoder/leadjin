# L10.6 — honest health surface (readiness + provider)

Lane: L10.6 · Branch: `transform/L10.6` · Base: `origin/main` e18d069
Worktree: `/home/euphoria/euphoria-v2/work/leadjin/lane-L10.6`
**push owed to parent** (not pushed, per brief)

## Verdict up front

- The live `GET /api/health/ready` → SPA HTML was a **stale process**, not the
  current source: the live PID started Wed Dec 9 06:58:54 +03 (measured again
  this lane), while the readiness route landed Dec 10 (`ab7bf38`). A fresh
  boot of the *current* code already answered JSON — but its schema check was
  `PRAGMA user_version` only, so a database missing a required column still
  reported ready, and the production SPA catch-all had no `/api` guard.
- `/api/health/provider` conflated three different realities into
  `configured:false` and claimed `keyPresent:true` for a blocked local model.
- `local_model_disabled` on the live deployment is **deliberate policy, not a
  misconfiguration** (evidence in §6).

## 1. What was there (file:line, pre-change)

| Defect | Location (pre-change) | Behaviour |
|---|---|---|
| Readiness schema check = version only | `app/server.ts:876-889` (old) | DB with `user_version=1` but a dropped column → 200 ready |
| Prod SPA catch-all unguarded | `app/server.ts:8961` (old) `app.get("*", …)` | any `/api/*` reaching it got `dist/index.html` 200 HTML (dev fallback at :8913 already guarded `/api`) |
| Provider conflation | `app/server.ts:941-976` (old) `getLiveProviderInfo()` | one `configured` bool; silent fallback to ollama on missing key (contradicts `userBrainClient.ts:1092-1112`, which throws when local is disabled); `keyPresent:true` for blocked ollama; no probe, no error class, no setting named for a missing key |

Measured on the live product this morning (quoted in
`docs/transformation/evidence/live-health/report.md:95-105`):

```text
GET /api/health/ready    code=200 time=0.005118s type=text/html; charset=UTF-8 size=2759
<!doctype html><html lang="en">…<title>LEADJIN | Regional Intelligence</title>…

GET /api/health/provider code=200
{"status":"ok","configuredProvider":"ollama","provider":"ollama","model":"gemma4:e4b","keyPresent":true,
 "keyRequired":false,"configured":false,"ready":false,
 "reason":"local_model_disabled: connect your own model in Settings → AI connection","fallback":false,…}
```

Fresh boot of the *pre-change* source on an ephemeral port (39317, temp DB,
production mode) — red-before for the provider/schema defects:

```text
--- GET /api/health/ready
code=200 type=application/json; charset=utf-8 size=105
{"status":"ok","ready":true,"checks":[{"name":"database","status":"ok"},{"name":"schema","status":"ok"}]}
--- GET /api/health/provider
code=200 type=application/json; charset=utf-8 size=299
{"status":"ok","configuredProvider":"ollama","provider":"ollama","model":"gemma4:e4b","keyPresent":true,
 "keyRequired":false,"configured":false,"ready":false,
 "reason":"local_model_disabled: connect your own model in Settings → AI connection","fallback":false,…}
```

(No `state`, no `setting`, `keyPresent:true` while blocked.) The new test
suite run against pre-change code failed as expected:
`Cannot find module '../src/services/providerHealth.js'` (1 failed suite;
the pre-existing stubbed `readiness.test.ts` passed — it never touched a
real database, which is how the version-only check survived).

## 2. New readiness contract

`GET /api/health/ready` (route `app/server.ts:876-885`, checks built by
`createDbReadinessChecks` in `app/src/services/readiness.ts:83`):

- **200 JSON** only when both checks pass:
  `{"status":"ok","ready":true,"checks":[{"name":"database","status":"ok"},{"name":"schema","status":"ok"}]}`
- **503 JSON** naming the failing dependency otherwise:
  `{"status":"not_ready","ready":false,"reason":<first failure>,"missing":[…],"checks":[{name,status,reason?},…]}`
- `database` = `SELECT 1` answers. `schema` = `PRAGMA user_version` equals
  `EXPECTED_SCHEMA_VERSION` **and** every entry of `REQUIRED_SCHEMA`
  (`readiness.ts:69`: `users{id,email,password_hash,created_at}`,
  `leads{lead_id,user_id,email,status,created_at}`,
  `sessions{id,token_hash,user_id,expires_at}`,
  `email_queue{id,lead_id,status,created_at}` — the synchronous CREATE TABLE
  core in `server.ts`) is present via `PRAGMA table_info`. Missing items are
  named: `schema_incomplete: missing users.password_hash`.
- Public, no auth. Cheap: local trivial queries only, no network.
- It can never return SPA HTML: the production catch-all now refuses `/api/*`
  with the JSON 404 shape (`app/server.ts:8999` guard), independent of route
  ordering.

## 3. Provider endpoint state table

`GET /api/health/provider` → always **200 JSON** (the UI reads the body);
verdict carried by `state`/`configured`/`ready`. Logic:
`app/src/services/providerHealth.ts:109` (`evaluateProviderHealth`), handler
`:168`, wired in `app/server.ts:927` (resolution mirroring
`userBrainClient.createJinModelClient`, incl. its no-silent-fallback rule) and
`:981` (probe). Probe: one GET to the provider's model-list/tags URL,
750 ms timeout, 5 s cache; only the error **class** can reach the body.

| `state` | `configured` | `ready` | Body additions |
|---|---|---|---|
| `configured_answering` | true | true | — (no `reason`) |
| `configured_failing` | true | false | `lastErrorClass` (e.g. `ECONNREFUSED`, `HTTP_500`, `AbortError`), `reason:"provider_failing: probe failed (<class>)"` |
| `not_configured` | false | false | `setting:{name,value,requiredValue?}` + `reason` naming the actual switch: `LEADJIN_LOCAL_MODEL` (=`"on"` required, raw value shown, unset → `null`), or the missing key's env var name (`OPENROUTER_API_KEY`, `API_SERVER_KEY`, … — name only, never a value), or `LEADJIN_PROVIDER` for an unknown provider |

Back-compatible fields retained: `status`, `configuredProvider`, `provider`,
`model`, `keyPresent`, `keyRequired`, `configured`, `ready`, `fallback`,
`timestamp`. No secret material in any response (test asserts no
`sk-`/`Bearer …` token shape; only booleans/names/classes are emitted).

## 4. Proofs

New suite `app/tests/health-honesty.test.ts` (registered in both include
lists, `app/vitest.config.ts:91,181`) — real in-memory better-sqlite3
databases, stubbed probe only where a network would otherwise be needed:

```text
 ✓ healthy database yields 200 JSON with the dependency list, never HTML
 ✓ database missing a required column yields 503 JSON naming the schema dependency
 ✓ closed database yields 503 JSON naming the database dependency
 ✓ configured and answering: ready, state named, no reason
 ✓ configured but failing: not ready, last error class named
 ✓ not configured (local model off): reason names the actual setting and its value
 ✓ not configured (provider key missing): reason names the env var, never a secret value
 Test Files  2 passed (2)   Tests  10 passed (10)   (incl. pre-existing readiness.test.ts)
```

Live ephemeral runs (production mode, temp DB, port 39317/39318 — never 3001):

Run 1 — healthy DB, local model off (matches live config):

```text
--- GET /api/health/ready
code=200 type=application/json; charset=utf-8 size=105
{"status":"ok","ready":true,"checks":[{"name":"database","status":"ok"},{"name":"schema","status":"ok"}]}
--- GET /api/health/provider
code=200 type=application/json; charset=utf-8 size=458
{"status":"not_ready","state":"not_configured","configuredProvider":"ollama","provider":"ollama","model":"gemma4:e4b","keyPresent":true,"keyRequired":false,"configured":false,"ready":false,"fallback":false,"setting":{"name":"LEADJIN_LOCAL_MODEL","value":null,"requiredValue":"on"},"reason":"local_model_disabled: LEADJIN_LOCAL_MODEL is unset (required: \"on\") — connect your own model in Settings → AI connection",…}
--- GET /api/health/typo-or-unknown
code=404 type=application/json; charset=utf-8 size=40
{"error":"Not Found","code":"not_found"}
```

Run 2 — degraded DB (pre-created `users` without `password_hash`,
`user_version=1`; old code reported this ready):

```text
--- GET /api/health/ready
code=503 type=application/json; charset=utf-8 size=254
{"status":"not_ready","ready":false,"reason":"schema_incomplete: missing users.password_hash","missing":["schema"],"checks":[{"name":"database","status":"ok"},{"name":"schema","status":"failed","reason":"schema_incomplete: missing users.password_hash"}]}
```

Provider answering, live (same ephemeral server, `LEADJIN_LOCAL_MODEL=on`):

```text
{"status":"ok","state":"configured_answering","configuredProvider":"ollama","provider":"ollama","model":"gemma4:e4b","keyPresent":true,"keyRequired":false,"configured":true,"ready":true,"fallback":false,"setting":null,…}
```

Type checks (both configs, lane `app/`):

```text
npx tsc --noEmit -p tsconfig.server.json   → exit 0
npx tsc --noEmit                           → exit 0
```

Security-invariant suites (routes stayed public; nothing widened):

```text
API_URL=http://localhost:3291 vitest run --config ./vitest.config.ts \
  tests/security-hardening.test.ts tests/l1-6-security.test.ts
 Test Files  2 passed (2)   Tests  17 passed (17)
```

(`close timed out after 10000ms` harness noise follows the green summary;
exit code 0.)

## 5. Files

- `app/src/services/readiness.ts` — `DbLike`, `REQUIRED_SCHEMA`, `createDbReadinessChecks`
- `app/src/services/providerHealth.ts` (new) — three-state evaluation + handler + error-class sanitiser
- `app/server.ts` — readiness checks via builder (:876), provider resolution/probe/handler (:927,:981,:1010), prod SPA `/api` guard (:8999)
- `app/tests/health-honesty.test.ts` (new), `app/vitest.config.ts` (register in both lists)

## 6. Deliberate or broken? — `local_model_disabled` verdict

**Deliberate config (policy default with nothing connected), not a
misconfiguration.** Evidence, names/presence only — no secret values read:

1. The switch is a documented Founder ruling: `app/src/services/userBrainClient.ts:59-64`
   — "Local models are opt-in (Founder ruling, 2026-12-09): the product runs
   on the customer's own key. Set `LEADJIN_LOCAL_MODEL=on` to allow Ollama
   again." Enforced at `userBrainClient.ts:1071-1077` (throws coded
   `model_not_configured`) — exactly the 80 tail log lines in the live-health
   snapshot.
2. The live unit sets neither switch: `LEADJIN_LOCAL_MODEL` and
   `LEADJIN_PROVIDER` appear **0 times** in
   `~/.config/systemd/user/euphoria-leadjin.service` and in both drop-ins
   (`founder.conf`, `whatsapp.conf`) — grep counts measured this lane. The
   process environment listed in the live-health report (§1) carries only
   `NODE_ENV=production`, `PORT`, `DATABASE_PATH`, `LEADJIN_HARNESS_CONFIG`.
3. With `LEADJIN_PROVIDER` unset the code defaults to `ollama`
   (`userBrainClient` / `server.ts:928`), and with the flag unset the ruling
   blocks it. So the deployment is running the policy exactly as written:
   no provider connected, local leg off. Nothing is set-but-wrong.

What the endpoint now makes discoverable: an operator sees
`state:"not_configured"`, `setting:{name:"LEADJIN_LOCAL_MODEL",value:null,requiredValue:"on"}`
and the reason verbatim — and if they instead want a cloud leg, setting
`LEADJIN_PROVIDER` without its key now reports `provider_key_missing`
naming that key's env var instead of a misleading local-model reason.
Turning the model leg on is an operator choice (connect a key in
Settings → AI connection, or set provider+key / `LEADJIN_LOCAL_MODEL=on`
in the unit) — this lane changes no live configuration.

## 7. Commit

- Code commit: `710b73f` (this report is committed on top of it; `git log` on `transform/L10.6` shows both)
- **push owed to parent**
