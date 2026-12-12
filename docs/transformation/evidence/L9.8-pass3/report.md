# L9.8 pass 3 — third and final integration pass

Worktree: `/home/euphoria/euphoria-v2/work/leadjin/lane-L9.8`, branch `transform/integrated`.
Start: `fef146d` (pass 2 HEADs present: L7.5c, L4.4, L4.5, L4.6, L2.7, L9.9, L9.10,
L9.11, L9.12, L10.1, L10.3, L8.8, L9.13 — none re-merged).
Pre-step done: `git checkout -- app/data/test-gate1.db` (the one modified tracked
file left by a test run) — tree clean before merge 1.
Final merge HEAD: `f2e3c40`. This report is committed as its child.
Not pushed. No rebase/force/amend/reset. No port 3001 used by any test run
(the box's pre-existing live listener on 3001 was never touched; harness
targets were 3456 or ephemeral). No live DB touched (fixture copies / tmp DBs).

## Per-merge table

| # | Branch | Result | Merge commit |
|---|--------|--------|--------------|
| 1 | origin/transform/L4.7 | clean (ort, server.ts auto-merge) | `5ec4d59` |
| 2 | origin/transform/L2.10 | conflicts: server.ts, vitest.config.ts | `b36c913` |
| 3 | origin/transform/L9.15 | conflicts: server.ts, mcp/audit.ts, mcp/router.ts, mcp/secret.ts | `4b10eae` |
| 4 | origin/transform/L9.16 | conflict: tests/global-setup.ts (also carries L10.6 commits `710b73f`, `f124a35`) | `e4aa253` |
| 5 | origin/transform/L10.6 | **already up to date** — both commits already ancestors via merge 4; `git merge` returned "Already up to date.", no empty commit made | (in `e4aa253`) |
| 6 | origin/transform/L8.11 | clean (ort, 63 files: index.css + evidence) | `f2e3c40` |

Skips: none absent. All six branches present on origin.

## Conflicts and resolutions (all union, never one side wholesale)

### L2.10 (`b36c913`)
- `app/server.ts` (1 hunk): HEAD `bookingLimiter` (L4.5) and L2.10
  `webhookLimiter` + mount `app.use("/api/webhooks/email-events", webhookLimiter)`
  both kept.
- `app/vitest.config.ts` (2 hunks, default + isolated lists): union — HEAD
  entries (security-invariants, lead-compliance-panel, L9.12 guard suites,
  l7-3-signout-everywhere) plus L2.10 `outreach-webhook-idempotency` +
  `webhook-limiter`. No duplicates (verified programmatically per list).

### L9.15 (`4b10eae`)
- `app/src/mcp/secret.ts` (1 hunk, comment only): HEAD sentence kept.
- `app/src/mcp/audit.ts` (5 hunks, add/add): L9.15 superset taken — widened
  `AuditActorType` (+user/anonymous) and `AuditTargetType` (+lead, user,
  privacy_request, mail_account, …), `runAudited`/`recordRefusal` added;
  HEAD's `details` example (`{ already_revoked: false }`) kept in the comment.
  One extension: `AuditedResult<T>` success variant gained optional
  `details`, and `runAudited` writes `outcome.details ?? entry.details` —
  this preserves HEAD's secret-free boolean audit details inside L9.15's
  transaction instead of dropping them.
- `app/src/mcp/router.ts` (6 hunks): L9.15 transactional `runAudited`/
  `recordRefusal` flow taken; union details preserved — admin revoke returns
  `details: { already_revoked }`, self-revoke success row carries
  `details: { actor_via: 'self' }` (both booleans/fixed strings, no secrets).
- `app/server.ts` (6 hunks):
  1. imports: both `ensureMcpSchema` and L9.15 audit imports kept.
  2. boot: both `ensureMcpSchema(db)` and `ensureMcpAuditSchema(db)` called.
     Boot DDL gain verified present: `CREATE TABLE IF NOT EXISTS mail_accounts`
     (7 `mail_accounts` refs in server.ts).
  3. `/api/test/seed`: HEAD founder-only-in-every-environment gate kept
     (403 `{error:'Only founder can seed'}`), plus L9.15 audited refusal
     (`recordRefusal`, reason `production_non_foundor` in production,
     `non_founder` otherwise; production fails closed 500 if the refusal
     cannot be recorded). Satisfies both L9.10's exact-body test and
     L9.15's production audit test.
  4. WhatsApp subscribe: identical line, indentation only.
  5. classify-reply: HEAD `if (requestedLeadId)` kept — ownership is already
     enforced at route entry (`ownedLead` 404 at server.ts:8789-8794);
     L9.15's intent is thus already satisfied upstream.
  6. privacy delete: `runAudited` wrapper (L9.15) around HEAD's tenant-scoped
     `deleteData(db, id, String(user.id))`; refusal reason audited and
     returned is HEAD's stable reason (not L9.15's older-signature
     `delete_failed` mapping).

### L9.16 (`e4aa253`)
- `app/tests/global-setup.ts` (1 hunk): L9.16 body taken (resolve + guard via
  `harness-target` BEFORE boot/user creation; refuses port 3001 and live DB
  by realpath; ephemeral 127.0.0.1 default). Union element preserved from
  HEAD's superseded body: `LEADJIN_OPT_OUT_KEY` test-only env added to
  `spawnThrowaway` childEnv (send gate fails closed without it; same dummy
  value `tests/test-utils.ts` uses). Guard suites not disabled: harness has
  no exclusion logic; `security-invariants` remains in both vitest lists.

### Post-L10.6 coexistence check (after merge 4, rechecked after 6)
In `app/server.ts`: `/api/health/ready` (1), `/api/health/provider` (1),
`mail_accounts` DDL (7 refs), `webhookLimiter` mount (2), L4.7 `timed_out`
branch (5 refs, incl. lines 4092-4096, 4206-4209) — all coexist.
`src/services/itemDeadline.ts`, `readiness.ts`, `providerHealth.ts`,
`webhookDedupe.ts`, `mcp/audit.ts`, `tests/harness-target.ts` all present.
## Gates (quoted)

### (a) Conflict markers outside node_modules — PASS (zero)
Precise check `^(<{7} |={7}$|>{7} )` over the worktree excluding
node_modules/.git: `''` / 0 lines. (One decorative 30-char `====` line in
`app/src/fonts/NotoKufiArabic/README.txt` is not a marker.)

### (b) tsc — PASS both configs exit 0
```
$ npx tsc --noEmit -p tsconfig.json        (app/)
EXIT:0
$ npx tsc --noEmit -p tsconfig.server.json (app/)
EXIT:0
```
(both produced no output)

### (c) Guard suites — PASS; ratchets unchanged
```
$ npm run test:security-invariants
 Test Files  1 passed (1)
      Tests  11 passed (11)

$ npm run test:billing-invariants
 Test Files  1 passed (1)
      Tests  10 passed (10)
```
Ratchet files unchanged in meaning: `git diff fef146d..HEAD --` on
`security-invariants.test.ts`, billing-invariant suite/config and
`vitest.security-invariants.config.ts` is empty (no lines). The L9.15 copy
of `vitest.security-invariants.config.ts` was byte-identical to HEAD's.
Both guards (L9.9/L9.11) remain exactly as their branches left them; the
L9.16 harness guard does not skip them (they also run in the default and
isolated lists).

### (d) Feature suites
```
$ npx vitest run --config vitest.config.l4.7.json
 Test Files  1 passed (1)   Tests  4 passed (4)        [L4.7 deadline]

$ npx vitest run --config vitest.config.l4.4.json
 Test Files  1 passed (1)   Tests  6 passed (6)        [L4.4 budget]

$ LEADJIN_OPT_OUT_KEY=<test dummy> npx vitest run tests/webhook-limiter.test.ts
 Test Files  1 passed (1)   Tests  1 passed (1)        [L2.10 limiter]

$ npx vitest run tests/outreach-webhook-idempotency.test.ts   (same env)
 Test Files  1 failed (1)   Tests  6 failed | 3 passed (9)   [L2.10 idempotency — see failures]

$ npx vitest run --config vitest.admin-audit.config.ts
 Test Files  1 passed (1)   Tests  20 passed (20)      [L9.15 audit]

$ npx vitest run tests/health-honesty.test.ts
 Test Files  1 passed (1)   Tests  7 passed (7)        [L10.6 health]

$ npx vitest run --config vitest.mcp.config.ts tests/mcp/mcp.admin-hardening.test.ts
 Test Files  1 passed (1)   Tests  10 passed (10)      [bonus: HEAD audit-details expectation]
```
The hardening run proves the union preserved HEAD's
`details: { already_revoked: false }` assertion inside L9.15 transactions.
### (e) `npm run test:isolated` — FAIL (named below)
```
$ npm run test:isolated
 Test Files  7 failed | 80 passed | 1 skipped (88)
      Tests  16 failed | 597 passed | 4 skipped (617)
   Duration  98.45s
```
Harness target for this run: `api=http://localhost:3456
db=.../lane-L9.8/app/data/test-gate1.db (explicit)` — no 3001, no live DB.

Every failure, with cause checked:

**L2.10 idempotency (6)** — all six fail at `queueMail(...).status` expected
200, got 409 (tests a, a2, b, c, h), and (e) fails downstream:
- (a) replaying one identical soft bounce twice processes it once
- (a2) replaying one identical hard bounce suppresses once…
- (b) three distinct soft-bounce events reach the bound and suppress…
- (c) the same third soft bounce replayed after suppression…
- (e) a wrong secret writes one audit-visible refusal… (`SqliteError: no such
  table: bounce_counts` — table is created lazily on first processed bounce;
  none was ever processed, cascade from the 409s)
- (h) a duplicate arriving while the first delivery owns the key…
Cause (checked in code): **integration incompatibility, not an L2.10 code
defect.** The queue route's single send gate
(`app/server.ts:6576-6585` → `assertEmailSendable(..., pdpl:'apply')`,
`emailSendGate.ts:179-190`) denies queueing to a basis-less random
`@example.test` recipient with 409 `address_blocked`. That gate is L2.4
commit `b29b8b9`, which `git branch --contains` shows is **not** in
`origin/transform/L2.10`'s history — the L2.10 test was written against a
base without the queue gate. Fixing it would require either weakening the
PDPL gate or rewriting the lane test to seed `outreach_basis`; neither was
done in this pass (no test weakened, no guard weakened). Also note the
first combined run additionally lacked `LEADJIN_OPT_OUT_KEY` in the
in-process test env (`gate_opt_out_key_missing` path); with the harness
dummy key set, the failures reduce to the PDPL 409 above (same 6).

**register -> 500 (9)** — `privacy-dsar-actions` (1: "another tenant gets
404…"), `tenant-isolation` (4: drafts approve, drafts reject, social posts,
jin telegram), `tenant-isolation-b` (2: cohorts preview, hiring scan),
`tenant-isolation-activity` (1), `tenant-isolation-jin` (1).
Cause (checked): shared-fixture-DB interaction in these suites, **not**
pass-3 code — the `/api/auth/register` handler does not appear in this
pass's `fef146d..HEAD` server.ts diff at all; failures are intermittent and
move between tests across runs (alone on a fresh fixture,
tenant-isolation failed tests 3+5; previous run tests 6+7); manual repro
against a fresh fixture copy registers 20/20 users with 200. These suites
write the shared `test-gate1.db` directly via their own `Database`
connections, which intermittently lock/conflict with the spawned server's
writes (500 `internal_error`).

**password reset -> 500 (1)** — `security-hardening`: "password reset
revokes every existing session…".
Cause (checked): same suite/shared-DB class, not the L9.15 reset-audit
code — deterministic *inside* that file on a fresh fixture (failed in the
full run and alone-with-fresh-fixture, 6/7 otherwise), but a manual repro
on a fresh fixture copy (register → insert reset-token hash → POST reset)
returns 200 and writes the `auth.password.reset` success audit row; the
fixture's `mcp_admin_audit` schema matches the writer exactly. The in-suite
difference is the prior tests' direct-DB activity against the shared
fixture. Not reproduced standalone; no pass-3 code change made for it.

### (f) Route count — never decreased
Definition (same both sides): `(app|router).(get|post|put|patch|delete|all)(`
call sites in `app/server.ts`.
- Before (fef146d): **223**
- After (f2e3c40): **223**
Duplicates present after are pre-existing, not introduced by this pass
(absent from the pass diff): `GET /api/enrichment/stats` ×2 (second handler
unreachable — pre-existing), `GET *` ×2 (dev/prod if-else branches).

## Final state
- Merge HEAD: `f2e3c40` (L8.11). Report commit is its child.
- `app/data/test-gate1.db` restored to committed fixture after all runs.
- **push owed to parent** — nothing pushed.
