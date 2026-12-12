# L1.8 recon — every LinkedIn logged-in cookie path in LeadJin

- Repo: `/home/euphoria/euphoria-v2/work/leadjin/transform-wt` (worktree of `work/leadjin/app`, branch tip `516b84a`).
- Date: 2026-12-09. Method: read-only `grep -rIn` / `find` over the whole worktree, `--exclude-dir=node_modules --exclude-dir=.git`. No `.db` opened, no file besides this one written, no server, no tests, no push.
- Matching semantics: the five briefed tokens were greped literally (`li_at`, `LINKEDIN_SESSION_COOKIE`, `LINKEDIN_COOKIE`, `linkedin cookie` (ci), `stealth extractor` (ci, also matches the `jinStealthExtractor` module name)). Because the real plumbing uses camelCase identifiers that no briefed literal matches, the camelCase mechanism tokens `linkedinCookie` / `linkedinSessionCookie` were greped separately and are listed in their own table. **A recon scoped only to the five literal tokens would miss the live `/api/hunt` client-supplied-cookie path entirely.**

## Totals

| Metric | Count |
|---|---|
| Unique file:line token/mechanism hits | **34** |
| — literal briefed-token rows | 16 |
| — camelCase-mechanism-only rows (`linkedinCookie`/`linkedinSessionCookie`) | 18 |
| COOKIE-PATH hits | **24** |
| INDEXED-SEARCH hits (token rows) | 0 (the indexed-search code — `extractExecutivesViaRecon`, `contactHarvest.ts`, `socialIntelligence.ts` — contains **no** cookie tokens) |
| UNRELATED hits (policy text / doc inventories / audit evidence) | 10 |
| Named files inspected with zero token hits | 2 (`extension/content.js`, `app/extension/content.js`) |
| Token `LINKEDIN_COOKIE` (exact) | 0 occurrences |

## Table 1 — literal briefed-token hits (16)

| # | Token | File:line | Surrounding code purpose | Class |
|---|---|---|---|---|
| 1 | `li_at` | `docs/transformation/PROGRESS.md:13` | Transformation never-list: "never implement browser-session extraction or the LinkedIn `li_at` path" — policy prose, not code | UNRELATED (reword per R7 so the acceptance grep can go repo-wide) |
| 2 | `li_at` | `app/src/services/linkedinHunter.ts:179` | `page.setCookie({ name: 'li_at', value: linkedinCookie, domain: '.linkedin.com' })` inside `extractExecutivesViaStealth()` — injects the session cookie into a headless Puppeteer before scraping LinkedIn company pages | COOKIE-PATH |
| 3 | `li_at` | `app/src/services/jinStealthExtractor.ts:401` | Same injection inside `searchLinkedIn()` — sets `li_at` then drives `linkedin.com/search/results/people/` | COOKIE-PATH |
| 4 | `LINKEDIN_SESSION_COOKIE` | `app/src/services/jinCompleteRoutes.ts:118` | `POST /api/jin/extract` route builds `JinExtractionConfig` with `linkedinSessionCookie: process.env.LINKEDIN_SESSION_COOKIE`, feeding the env-stored session cookie into the background extractor | COOKIE-PATH |
| 5 | `LINKEDIN_SESSION_COOKIE` | `app/src/services/jinCompleteRoutes.ts.pre-fix-20261030:105` | Same line in the stale pre-2026-10-30 backup copy of the router | COOKIE-PATH |
| 6 | `linkedin cookie` (ci) | `docs/KNOWN-LIMITATIONS-AND-APPROVALS.md:66` | Policy statement: contact harvest is "indexed search only; never a LinkedIn cookie or logged-in scrape" | UNRELATED (keep — encodes the rule) |
| 7 | `linkedin cookie` (ci) | `docs/INTEGRATIONS.md:25` | Same policy statement for `contactHarvest.ts` | UNRELATED (keep) |
| 8 | `linkedin cookie` (ci) | `docs/ARCHITECTURE.md:51` | Same policy statement in the architecture doc | UNRELATED (keep) |
| 9 | `linkedin cookie` (ci) | `app/AGENTS.md:34` | "a LinkedIn cookie or logged-in scrape is a failure condition, not an option" — agent directive | UNRELATED (keep) |
| 10 | `linkedin cookie` (ci) | `app/README.md:35` | README: people found via indexed search, "never a LinkedIn cookie" | UNRELATED (keep) |
| 11 | `linkedin cookie` (ci) | `README.md:74` | Root README: same policy line | UNRELATED (keep) |
| 12 | `stealth extractor` (name ref) | `app/src/services/jinCompleteRoutes.ts:20` | `import { … runStealthExtraction … } from './jinStealthExtractor.js'` — the router that wires the env cookie into the stealth extractor | COOKIE-PATH (wiring; line itself survives R2/R3 — the module stays for website-scan/email work, only the LinkedIn leg dies) |
| 13 | `stealth extractor` (name ref) | `app/src/services/jinCompleteRoutes.ts.pre-fix-20261030:20` | Same import in the stale backup | COOKIE-PATH (dies with file deletion R6) |
| 14 | `stealth extractor` (name ref) | `docs/architecture/IMPLEMENTATION_STATUS.md:46` | Implementation inventory listing `jinStealthExtractor.ts` | UNRELATED (doc inventory) |
| 15 | `stealth extractor` (name ref) | `app/IMPLEMENTATION_STATUS.md:46` | Same inventory, app copy | UNRELATED (doc inventory) |
| 16 | `stealth extractor` (name ref) | `audit/checks/no-fabrication.txt:11` | Historical audit-check output referencing `services/jinStealthExtractor.ts:445` | UNRELATED (audit evidence; keep) |

Literal-token zero-hits: `LINKEDIN_COOKIE` — 0 occurrences repo-wide; `linkedin cookie` exact lowercase — 0 (all 6 phrase hits are capitalized "LinkedIn cookie"); `stealth extractor` with a literal space — 0 (all refs are the camelCase module name).

## Table 2 — camelCase mechanism hits (18) — the actual logged-in plumbing

| # | Identifier | File:line | Surrounding code purpose | Class |
|---|---|---|---|---|
| 17 | `linkedinCookie` | `app/server.ts:4073` | `POST /api/hunt` destructures `linkedinCookie` **from the client request body** (route is auth-gated by `getUserFromTokenCached`) — any logged-in user can hand the server a LinkedIn session cookie | COOKIE-PATH (highest severity: cookie transits client → server) |
| 18 | `linkedinCookie` | `app/server.ts:4088` | Route forwards the body cookie into `huntExecutives(domain, linkedinCookie, maxExecutives \|\| 3)` | COOKIE-PATH |
| 19 | `linkedinCookie` | `app/server.ts.pre-fix-20261030:2923` | Same destructure in the stale backup (that copy had no auth on the route) | COOKIE-PATH |
| 20 | `linkedinCookie` | `app/server.ts.pre-fix-20261030:2938` | Same forwarding in the stale backup | COOKIE-PATH |
| 21 | `linkedinCookie` | `app/src/services/linkedinHunter.ts:59` | `HuntOptions.linkedinCookie?: string` — exported option type (no consumer in repo) | COOKIE-PATH |
| 22 | `linkedinCookie` | `app/src/services/linkedinHunter.ts:147` | Parameter of `extractExecutivesViaStealth(companyDomain, linkedinCookie, maxExecutives)` | COOKIE-PATH |
| 23 | `linkedinCookie` | `app/src/services/linkedinHunter.ts:180` | `value: linkedinCookie` in the `page.setCookie` call (with `name: 'li_at'`) | COOKIE-PATH |
| 24 | `linkedinCookie` | `app/src/services/linkedinHunter.ts:397` | Parameter of exported `huntExecutives(companyDomain, linkedinCookie?, maxExecutives)` | COOKIE-PATH |
| 25 | `linkedinCookie` | `app/src/services/linkedinHunter.ts:403` | Mode banner: logs "Stealth (authenticated)" when a cookie is present | COOKIE-PATH |
| 26 | `linkedinCookie` | `app/src/services/linkedinHunter.ts:409` | `if (linkedinCookie)` — stealth branch selector | COOKIE-PATH |
| 27 | `linkedinCookie` | `app/src/services/linkedinHunter.ts:411` | Calls `extractExecutivesViaStealth(...)` with the cookie | COOKIE-PATH |
| 28 | `linkedinCookie` | `app/src/services/linkedinHunter.ts:480` | Parameter of `huntBatch(domains, linkedinCookie?, …)` (function has **zero callers** — dead) | COOKIE-PATH |
| 29 | `linkedinCookie` | `app/src/services/linkedinHunter.ts:500` | `huntBatch` passes the cookie into `huntExecutives` per domain | COOKIE-PATH |
| 30 | `linkedinCookie` | `app/src/services/crm-hub.ts:222` | `orchestrateLeadJourney` options field `linkedinCookie?: string` (no caller ever sets it — dead plumbing) | COOKIE-PATH |
| 31 | `linkedinCookie` | `app/src/services/crm-hub.ts:243` | `huntExecutives(domain, options.linkedinCookie, 3)` in Module-1 orchestration | COOKIE-PATH |
| 32 | `linkedinSessionCookie` | `app/src/services/jinStealthExtractor.ts:121` | `JinExtractionConfig.linkedinSessionCookie?: string` — the config slot the env var lands in | COOKIE-PATH |
| 33 | `linkedinSessionCookie` | `app/src/services/jinStealthExtractor.ts:601` | `if (config.linkedinSessionCookie)` — Step 3 "LinkedIn search (if authenticated)" gate inside `runStealthExtraction` | COOKIE-PATH |
| 34 | `linkedinSessionCookie` | `app/src/services/jinStealthExtractor.ts:609` | Passes `config.linkedinSessionCookie` into `searchLinkedIn(...)` | COOKIE-PATH |

Supporting in-range lines that carry no identifier hit but die with the ranges above: `linkedinHunter.ts:141-144` (banner comment), `:406` (`method: 'stealth' | 'recon' | 'hybrid'`), `:429` (`method = … 'hybrid' …`), `jinStealthExtractor.ts:381-384` (`searchLinkedIn` signature incl. `sessionCookie?: string` at `:389`), `:393-396` (skip-log), `:397-408` (cookie set), `:599-600` (Step-3 comment/progress), `:610-632` (log + merge + "LinkedIn Skipped" else).

## Table 3 — named-file inspection (briefed files with zero token hits)

| File | Exists | Contents | Class |
|---|---|---|---|
| `app/src/services/jinStealthExtractor.ts` | yes, git-tracked, 765 lines | The stealth extractor: Puppeteer launcher, Gemini website scan, `searchLinkedIn()` cookie scrape (381–466), Step-3 authenticated LinkedIn leg (599–632), SMTP email verify. Only consumer is `jinCompleteRoutes.ts` (`/api/jin/extract`) | COOKIE-PATH core (LinkedIn leg only — website scan / email verify legs are cookie-free and stay) |
| `app/src/services/linkedinHunter.ts` | yes, git-tracked, 522 lines, only file matching `*linkedinHunter*` | Dual-mode hunter: stealth mode (cookie scrape, 141–283) + recon mode `extractExecutivesViaRecon` (285–287 comment "Recon Mode: Google Dorking for Public Profiles", body 289–373) + email-pattern inference. Consumers: `app/server.ts:123`, `app/src/services/crm-hub.ts:9`, type-only in `intelligenceHub.ts:65` | COOKIE-PATH core (stealth mode) + INDEXED-SEARCH (recon mode — keep) |
| `extension/content.js` | yes, 167 lines | Chrome-extension content script: injects an "Add to LEADJIN" button on LinkedIn profile pages and posts the viewed profile's public fields (name/title/company/URL) to `localhost:3001`. `manifest.json` permissions are `storage, alarms, notifications` — **no `cookies` permission**, no cookie read/write anywhere in the extension | UNRELATED (no credential use; not part of any cookie path). Nuance for the lane: it rides the user's own logged-in LinkedIn session and does DOM extraction of the page being viewed — if the Founder's "indexed search only" rule is read to cover that, it is a separate decision, not a cookie removal |
| `app/extension/content.js` | yes, byte-identical copy of the above (`diff -q` clean) | Same | UNRELATED (same nuance) |

## Cookie-path architecture map (3 live/legacy paths)

1. **Client-supplied cookie → `/api/hunt`** (live): `app/server.ts:4073` → `huntExecutives(cookie)` → `linkedinHunter.ts` stealth branch → `page.setCookie({name:'li_at'})` at `:179`. Any authenticated user can submit a session cookie in the request body; the server then scrapes LinkedIn as that session.
2. **Server env cookie → `/api/jin/extract`** (live): `app/server.ts:2122` mounts `jinCompleteRoutes` → route builds config with `process.env.LINKEDIN_SESSION_COOKIE` (`:118`) → `queueExtractionJob` → `runStealthExtraction` → `searchLinkedIn()` sets `li_at` (`:401`). A server-side env secret enables logged-in scraping on every extraction job.
3. **Dead plumbing**: `crm-hub.ts:222/243` (`options.linkedinCookie`, never set by any caller) and `linkedinHunter.ts` `huntBatch` (`:480/:500`, zero callers). No token flows through them today, but they re-open the path the moment someone fills the option.

## Proposed exact removal set (file:line ranges)

All deletions are surgical — the indexed-search recon path, the website-scan leg and the email-verify leg stay intact. Call-site signature updates are listed where a deleted parameter changes a signature.

- **R1 — `app/src/services/linkedinHunter.ts`**
  - delete `141–144` (Stealth-Mode banner comment)
  - delete `145–283` (`extractExecutivesViaStealth()` in full — the only `page.setCookie`/`li_at` block)
  - delete `59` (`HuntOptions.linkedinCookie` field; the interface then has no consumer — deleting the whole `56–62` is acceptable)
  - delete `397` (param), `403` (mode log), `406` (narrow `method` type to `'recon'`), `408–422` (stealth attempt block), `429` (`method = … 'hybrid' …` line)
  - delete `480` (param) and drop the arg at `500`; or delete `huntBatch` `478–515` outright (zero callers)
- **R2 — `app/src/services/jinStealthExtractor.ts`**
  - delete `121` (`linkedinSessionCookie?: string` in `JinExtractionConfig`)
  - delete `381–466` (`searchLinkedIn()` — comment `381–383` + body `384–466`, includes the `li_at` setCookie at `399–408`)
  - delete `599–632` (Step-3 authenticated-LinkedIn block incl. else "LinkedIn Skipped"; keep `634` Step 4)
- **R3 — `app/src/services/jinCompleteRoutes.ts`**
  - delete `118` (`linkedinSessionCookie: process.env.LINKEDIN_SESSION_COOKIE,`) and fix the trailing comma on `117`. Keep the `:20` import (module still serves the website-scan leg).
- **R4 — `app/src/services/crm-hub.ts`**
  - delete `222` (options field) and update `243` to the recon-only signature (`huntExecutives(domain, 3)` once the cookie param is gone).
- **R5 — `app/server.ts`**
  - `4073`: remove `linkedinCookie` from the destructure; `4088`: call `huntExecutives(domain, maxExecutives || 3)`; optionally reword the `4072` comment to "indexed recon only".
- **R6 — delete the two stale `.pre-fix-20261030` backups that carry the cookie path** (tracked files; `git rm` keeps them in history):
  - `app/server.ts.pre-fix-20261030` (hits `2923`, `2938`)
  - `app/src/services/jinCompleteRoutes.ts.pre-fix-20261030` (hits `20`, `105`)
  - Verified: `app/src/AdminDashboard.tsx.pre-fix-20261030` and `app/src/components/JinEmployeeDashboard.tsx.pre-fix-20261030` contain **no** cookie tokens — untouched by this lane.
- **R7 (optional hygiene) — `docs/transformation/PROGRESS.md:13`** — reword to drop the literal `` `li_at` `` token (e.g. "…or the LinkedIn session-cookie path"); the policy meaning is unchanged. Not required for the acceptance command (which excludes `docs/transformation/`), only if someone later greps repo-wide without that exclude.

**Keep (do not touch):** the 6 policy statements (Table 1 #6–#11) — they encode the never-cookie rule; both `IMPLEMENTATION_STATUS.md:46` inventories and `audit/checks/no-fabrication.txt:11` — historical evidence; `extension/content.js` + `app/extension/content.js` — no cookie use (nuance flagged above); `linkedinHunter.ts` recon mode `285–373`, `contactHarvest.ts`, `socialIntelligence.ts` — the indexed-search paths, which contain zero cookie tokens.

## Acceptance command

From the repo root, after R1–R6 (R7 optional):

```sh
cd /home/euphoria/euphoria-v2/work/leadjin/transform-wt && \
grep -rInE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=transformation \
  -e 'li_at' -e 'LINKEDIN_SESSION_COOKIE' . || echo "PASS: 0 hits"
```

- `--exclude-dir=transformation` excludes this evidence record, which necessarily quotes the tokens it found, and `PROGRESS.md`'s policy line (hit #1, UNRELATED — hidden by the exclude, not by removal).
- **Now (pre-removal; verified live) the same command returns exactly 4 lines**: `app/src/services/linkedinHunter.ts:179`, `app/src/services/jinStealthExtractor.ts:401`, `app/src/services/jinCompleteRoutes.ts:118`, `app/src/services/jinCompleteRoutes.ts.pre-fix-20261030:105`. After R1–R6 it must print `PASS: 0 hits` (grep exit 1).
- Stricter variant (also proves the camelCase plumbing is gone; verified live at **22 lines** pre-removal — the 23 mechanism/token rows minus hit #1 which the exclude hides; must be 0 after R1–R6):

```sh
grep -rInE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=transformation \
  -e 'li_at' -e 'LINKEDIN_SESSION_COOKIE' -e 'linkedinCookie' -e 'linkedinSessionCookie' . \
  || echo "PASS: 0 hits"
```

## Verification notes

- Grep runs were repo-wide (including `mobile/`, `infra/`, `.github/`, `app/docs`, `app/scripts`, `app/_tmp`, untracked files); only the rows above matched. No `.db` was opened; `app/data/test-gate1.db` was left alone.
- Nothing was executed, served, tested or pushed; no file except this one was created or modified (`git status` clean apart from the pre-existing untracked `docs/transformation/`).
- One `jinCompleteRoutes.ts` line (`117`/`114`) is quoted in tool output only as `geminiApiKey: ***` due to a terminal-output redaction guard; that line is not part of any removal range, so the redaction does not affect this recon.
