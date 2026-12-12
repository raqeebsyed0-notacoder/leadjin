# L1.8 / D6 — remove the LinkedIn logged-in cookie path

- Branch: `transform/L1.8` (worktree `work/leadjin/lane-L1.8`)
- Base: `516b84a` (`transform/main` tip)
- Date: 2026-12-10
- Defect D6: `app/server.ts:4073-4088` destructured `linkedinCookie` from the
  request body and forwarded it to `huntExecutives`, whose stealth branch ran
  `page.setCookie({ name: 'li_at', ... })` and scraped LinkedIn as the caller's
  logged-in session. Any authenticated user could hand the server a session
  cookie and have the server scrape LinkedIn with it.

## Removed items

| R# | File | Pre-edit lines | Removed |
|---|---|---|---|
| R1 | `app/src/services/linkedinHunter.ts` | 141-144 | Stealth-Mode banner comment |
| R1 | same | 145-283 | `extractExecutivesViaStealth()` in full — the only `page.setCookie`/`li_at` block |
| R1 | same | 59 | `HuntOptions.linkedinCookie` field |
| R1 | same | 397 | `linkedinCookie` parameter of `huntExecutives` |
| R1 | same | 403 | Mode log (`Stealth (authenticated)`) |
| R1 | same | 406 | Local `method` union — narrowed to `'recon'` |
| R1 | same | 408-422 | Stealth attempt block (cookie branch + fallback) |
| R1 | same | 429 | `method = method === 'stealth' ? 'hybrid' : 'recon'` |
| R1 | same | 480 | `linkedinCookie` parameter of `huntBatch` |
| R1 | same | 500 | Cookie argument at the `huntBatch` call (now `huntExecutives(domain, maxExecutivesPerDomain)`) |
| R2 | `app/src/services/jinStealthExtractor.ts` | 121 | `JinExtractionConfig.linkedinSessionCookie` |
| R2 | same | 381-466 | `searchLinkedIn()` in full (includes the `li_at` setCookie at 399-408) |
| R2 | same | 599-632 | Step-3 authenticated-LinkedIn block and its "LinkedIn Skipped" else |
| R3 | `app/src/services/jinCompleteRoutes.ts` | 118 | `linkedinSessionCookie: process.env.LINKEDIN_SESSION_COOKIE` from the `JinExtractionConfig` literal |
| R4 | `app/src/services/crm-hub.ts` | 222 | `options.linkedinCookie` field |
| R4 | same | 243 | `huntExecutives(domain, options.linkedinCookie, 3)` → `huntExecutives(domain, 3)` |
| R5 | `app/server.ts` | 4073 | `linkedinCookie` removed from the `/api/hunt` destructure |
| R5 | same | 4088 | `huntExecutives(domain, linkedinCookie, …)` → `huntExecutives(domain, maxExecutives || 3)` |
| R5 | same | 4069-4070 | Route comment reworded to indexed public search |
| R6 | `app/server.ts.pre-fix-20261030` | whole file | Deleted (`git rm`; history preserved) — carried the same destructure/forward at 2923/2938 |
| R6 | `app/src/services/jinCompleteRoutes.ts.pre-fix-20261030` | whole file | Deleted (`git rm`; history preserved) — carried the env cookie at 105 |

Net effect: `huntExecutives()`, `huntBatch()` and `orchestrateLeadJourney()`
take no cookie parameter, and `/api/hunt` no longer reads one. A caller that
passes a cookie is now a compile error, not a silent forward.

## New behaviour

- `POST /api/hunt` with any cookie-like key in the body (`/cookie|session/i`)
  returns **400** `{ "error": "SESSION_COOKIE_REJECTED", "message": "..." }`
  before the hunter runs. Nothing is scraped and no stealth branch is entered.
- `POST /api/hunt` without a cookie is unchanged: indexed public search
  (`extractExecutivesViaRecon`) is the only path.
- `POST /api/jin/extract` no longer injects `LINKEDIN_SESSION_COOKIE`; the
  website-scan leg and the recon leg run cookie-free.
- `linkedinHunter.ts` recon mode (`extractExecutivesViaRecon`), `contactHarvest.ts`
  and `socialIntelligence.ts` are untouched — they contain no cookie tokens.

## Acceptance grep

From the repo root, after R1-R6 (and the new test):

```sh
grep -rInE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=transformation \
  -e 'li_at' -e 'LINKEDIN_SESSION_COOKIE' . || echo "PASS: 0 hits"
```

Output: **no matches — 0 hits** (grep exit 1). This is the brief's acceptance
command.

Stricter variant (adds the camelCase plumbing, to prove the identifiers are
gone and not just the literals):

```sh
grep -rInE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=transformation \
  -e 'li_at' -e 'LINKEDIN_SESSION_COOKIE' -e 'linkedinCookie' -e 'linkedinSessionCookie' .
```

Output: **1 hit**, and it is the new test's request fixture, not a code path:

```
./app/tests/hunt-cookie-rejected.test.ts:30:      .send({ domain: 'sabic.com', linkedinCookie: 'FAKE_SESSION_COOKIE_DO_NOT_USE' });
```

That line is the input the test asserts is refused — the exact field the removed
route used to forward. Every source file is at 0; the token appears only as the
payload the route must reject. `--exclude-dir=transformation` hides this
evidence file, which necessarily quotes the tokens it found.

## Verification

- `cd app && npx tsc --noEmit -p tsconfig.server.json` → **exit 0**, no output.
- New test (`app/tests/hunt-cookie-rejected.test.ts`, registered in both
  `vitest.config.ts` include lists):

  ```
  Test Files  1 passed (1)
       Tests  1 passed (1)
  ```

  `vitest` exit 0. The test posts `linkedinCookie` in the body and asserts
  `400` + `SESSION_COOKIE_REJECTED` + no `executives`/`method` in the response,
  with a positive control (no cookie, malformed domain `-nodot.com`) asserting
  the ordinary domain error instead — so the 400 is cookie-specific, not a
  blanket block.

## Deliberately not changed

- The six policy statements (`docs/KNOWN-LIMITATIONS-AND-APPROVALS.md`,
  `docs/INTEGRATIONS.md`, `docs/ARCHITECTURE.md`, `app/AGENTS.md`,
  `app/README.md`, `README.md`) encode the never-cookie rule — kept as-is.
- `extension/content.js` and `app/extension/content.js` (byte-identical)
  contain no cookie use and no `cookies` permission. Nuance from the recon: the
  extension rides the user's own logged-in LinkedIn session and does DOM
  extraction of the page viewed. If the Founder reads "indexed search only" to
  cover that, it is a separate decision, not part of this cookie removal.
- `docs/transformation/PROGRESS.md:13` still carries the literal `li_at` in a
  never-list. Out of scope for this lane; the acceptance command excludes
  `transformation/`, so it does not affect the 0-hit result.
