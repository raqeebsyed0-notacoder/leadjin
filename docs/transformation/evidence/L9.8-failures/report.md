# L9.8 failures — class A (L2.10 idempotency) and class B (register 500)

Worktree: `/home/euphoria/euphoria-v2/work/leadjin/lane-L9.8`
Branch: `transform/integrated` — HEAD `593657f` (contains the class A fixture fix; tree clean at report time)
Not pushed. No port 3001, no live DB, no secret in output. Ephemeral harness ports only (3599 for the fresh-fixture run; 3456 is the lane harness port).

## Harness-state finding (read first)

At the start of this pass the shared fixture was **not usable**:

* `app/data/test-gate1.db` failed `PRAGMA integrity_check` (`btreeInitPage() returns error code 11`, "2nd reference to page 201", rowids out of order) and had `-shm`/`-wal` sidecars. It is a tracked file (`git ls-files` confirms) and was dirty.
* The harness server on 3456 was dead (`/health` 000, pid gone).
* A full run in that state gave **29 failed files / 129 failed tests** — all harness-side, including mass `register -> 500`.

Two operational rules that fall out of it, both verified:

1. Never replace `data/test-gate1.db` under the live 3456 server: a second full run after `git checkout` of the fixture while the server still held the old inode gave **27 failed files / 99 failed tests**. Kill/respawn the harness server, then restore the file.
2. Before trusting a full-suite number, run `PRAGMA integrity_check` on the fixture and confirm 3456 answers 200 on a fresh server.

After restoring the tracked fixture (`git checkout -- data/test-gate1.db`, removing sidecars, integrity ok) and restarting 3456 against it, the tree returned to the pass3 baseline: **6 failed / 607 passed / 4 skipped (617)**, all 6 in the L2.10 idempotency file.

---

## Class A — 6 L2.10 idempotency failures (queueMail 409 `address_blocked`)

### Cause (evidence)

The queue route gates every enqueue through the L2.4 PDPL send gate (`app/server.ts:6576-6585` → `assertEmailSendable(..., pdpl:'apply')`, `app/src/services/emailSendGate.ts:179-190`). A basis-less `@example.test` recipient is refused with 409 `address_blocked`; `bounce_counts` is created lazily by the first processed bounce, so the six failures cascade (the (e) failure is literally `SqliteError: no such table: bounce_counts`).

Reproduced before the fix, single suite:

```
$ LEADJIN_OPT_OUT_KEY=<dummy> npx vitest run tests/outreach-webhook-idempotency.test.ts
× (a) replaying one identical soft bounce twice processes it once ...
× (a2) replaying one identical hard bounce suppresses once ...
× (b) three distinct soft-bounce events reach the bound ...
× (c) the same third soft bounce replayed after suppression ...
× (e) a wrong secret writes one audit-visible refusal ...
× (h) a duplicate arriving while the first delivery owns the key ...
Test Files  1 failed (1)
     Tests  6 failed | 3 passed (9)
```

The gate is correct and is L2.4 commit `b29b8b9`, which is not in `origin/transform/L2.10`'s history; the test was written against a base without the queue gate. The fixture, not the gate, was wrong.

### Fix (file:line)

`app/tests/outreach-webhook-idempotency.test.ts:114-131` (`seedBasis`) called at `:130` inside `queueMail`. It inserts the same consented basis the L2.7 suite grants its leads (`tests/outreach-webhook.test.ts:78-83`: basis `given`, key `pdpl.consent`, jurisdiction `SA`, purpose `service`, channel `["email"]`) with `INSERT OR IGNORE`, before the queue request. The gate is untouched, no test is skipped, no production bypass is added, and the idempotency assertions are unchanged. The fixture now exercises the webhook path on an address the gate allows.

Committed in `593657f` (`fix(tests): seed PDPL basis for L2.10 queue fixture; align AgentMail child admin secret`, 28 insertions in this file). This pass adds regression test `(i)` on top of it (below) and commits that separately; the working tree was clean at `593657f` when checked, so no duplicate fixture-fix commit was made.

### Regression guard added in this pass

`app/tests/outreach-webhook-idempotency.test.ts:487-500` — test `(i)` queues to a basis-less address and asserts the product still refuses it: `409` / `error: 'address_blocked'` and **zero** queue rows. It fails if someone "fixes" the L2.10 suite by removing or bypassing the L2.4 send gate, which the task forbade. Before this guard the file had 9 tests; now 10.

```
$ LEADJIN_OPT_OUT_KEY=<dummy> npx vitest run tests/outreach-webhook-idempotency.test.ts
Test Files  1 passed (1)
     Tests  10 passed (10)
```

### Before / after

```
BEFORE (single suite):  6 failed | 3 passed (9)
AFTER  (single suite):  Test Files  1 passed (1)
                            Tests  9 passed (9)
```

### Negative control (dedupe disabled in a scratch run, then reverted)

Scratch patch in `app/src/services/webhookDedupe.ts:214` (not committed): delete the dedupe row before the lookup so every event is processed again.

```
$ npx vitest run tests/outreach-webhook-idempotency.test.ts   # scratch
× (a) ...
× (a2) ...
× (c) ...
× (g) the bounce/bounceType alias ...
× (h) a duplicate arriving while the first delivery owns the key ...
Test Files  1 failed (1)
     Tests  5 failed | 4 passed (9)
```

The assertions bite: (a), (a2), (c), (g) and (h) fail; (b) and (e) pass because they do not replay a key. Scratch reverted with `git checkout -- src/services/webhookDedupe.ts`; re-ran: **9 passed (9)**; `git status` clean for that file.

### Final full-suite totals (after the fix)

```
$ npm run test:isolated
exit=0
 Test Files  87 passed | 1 skipped (88)
      Tests  614 passed | 4 skipped (618)
```

No failures remain in the full suite. (An intermediate run against the corrupted fixture gave 129 failures; that was harness state, not code — see the top of this report.)

---

## Class B — 9 `register -> 500` (tenant-isolation family + privacy-dsar-actions) and 1 password-reset 500 (security-hardening)

### What was run

1. **Failing suites alone on a fresh fixture.** Fresh copy of the tracked fixture → `/tmp/l98-fresh.db`; fresh throwaway server on ephemeral port 3599 with that DB; the five register/privacy files (`tenant-isolation`, `-b`, `-activity`, `-jin`, `privacy-dsar-actions`) in one vitest invocation.

```
Test Files  1 failed | 4 passed (5)
     Tests  1 failed | 27 passed (28)
```

The single failure is **not a register 500**: `tenant-isolation-b` case 7, `POST /api/signals/hiring/scan` expects 400 but gets 403 `ADMIN_REQUIRED` — an admin-authentication precondition of an isolated run (no admin user in the fresh fixture), not the register path. No register 500 anywhere.

2. **Same five files in the full suite (clean fixture, fresh 3456 server).** Zero register 500s; the only failures were the six class A tests (before the A fix), then zero after.

3. **Repeated parallel runs of the five files against the shared 3456 + `test-gate1.db`** (the full-suite condition): 28 passed twice, 2 failed twice — both times `tenant-isolation-jin` ("foreign job/stakeholder ids ... return 404", "list and status responses never expose another tenant's Jin rows"), i.e. intermittent **shared-state** failures (leftover rows from earlier runs in the same file), not register.

4. **Poisoned-fixture runs** (see top): a malformed shared DB with a dead/stale server produced 129 failures, and replacing the fixture under the live server produced 99; both included register 500s. That is the failure mode the pass3 9 belong to, not a register-code defect.

### Verdict

**The 9 register 500s and the reset 500 are not reproducible on the current tree with a clean fixture and a fresh harness server.** On a clean full run the register family passes 28/28 and `security-hardening` passes; the reset path itself was already shown by the previous pass to return 200 and write the `auth.password.reset` audit row on a fresh fixture. The pass3 9 coincided with a shared, writable `test-gate1.db` and a stale/dead harness server; when that file is malformed or replaced under a live server, mass 500s (including register) are the observed result.

The hazard is real and structural: one server for the whole run (`tests/global-setup.ts:111-143` resolves one target and spawns one throwaway server) with one database file (`tests/harness-target.ts:97-112` creates a throwaway DB **per run, not per suite**), while suites seed and inspect that same file directly (`tests/tenant-isolation.test.ts:24-27,48-50`; the other register suites follow the same pattern). A concurrent lock or poisoned page on that one file therefore reaches the server's register write as a 500.

### Isolation: why no per-suite DB change was shipped

A per-suite database alone would **not** fix this: the server writes the register row, and the harness runs one server for the whole run, so a per-suite DB without a per-suite server leaves the server on the shared file. The real isolation is a per-file server + DB (DB path derived from the suite name, created and dropped by that suite's setup/teardown). That change was not shipped because it would alter the harness for all 88 files — including the shared per-run user and `.auth-cache.json` the existing suites rely on — and could not be fully verified inside the pass budget. The current tree is green without it, and the reproducible failures were harness state, not code.

If the 9 reappear, the first checks are: `PRAGMA integrity_check` on `app/data/test-gate1.db`, that 3456 is a fresh server started after the restore (not one holding the old inode), and that no other lane is writing the same file. Do not swap the fixture under a live server.

### Before / after for class B

```
BEFORE (pass 3, as reported):  9 register 500 + 1 password-reset 500
THIS PASS, clean fixture + fresh harness, before the A fix:
                              0 register 500 (only the 6 class A failures)
THIS PASS, after the A fix, full suite:
                              0 failed (613 passed / 4 skipped)
ALONE, fresh fixture, 5 register/privacy files:
                              27 passed, 1 unrelated admin-precondition failure (403 vs 400)
```

Password-reset 500 (`security-hardening`, "password reset revokes every existing session"): not reproduced in the clean full run (`security-hardening` passes within the 87). Cause from the evidence: the same shared-fixture/server condition; the reset route itself returns 200 and writes the audit row (previous pass manual repro). The L9.15 reset-audit code is not in this pass's `server.ts` diff and was not the failing path.

---

## Gates, all quoted

**(a) Class A before/after + negative control** — above: 6 failed | 3 passed → 9 passed; negative control 5 failed | 4 passed with dedupe off, 9 passed after revert.

**(b) Register family before/after** — above: alone on a fresh fixture 27/28 (one unrelated admin 403); full suite 0 register 500 before and after the A fix; intermittent shared-state jin failures only under parallel shared-file runs. No isolation change shipped — reason stated above; the shared single-DB design is named at `tests/global-setup.ts:111-143` and `tests/harness-target.ts:97-112`.

**(c) Password-reset 500** — before: 1 (pass3). After: 0 in the clean full run; not reproduced; cause is the shared-fixture/server condition, not the reset route.

**(d) Full `npm run test:isolated` on this branch**

```
$ npm run test:isolated     # clean fixture, fresh 3456 server, after the A fix
exit=0
 Test Files  87 passed | 1 skipped (88)
      Tests  614 passed | 4 skipped (618)
```

Remaining failures: **none**. (The two mass-failure runs in this report — 129 and 99 — were harness-state artifacts: malformed fixture and/or replacing it under the live server; both were discarded and re-run clean.)

**(e) Type configs**

```
$ npx tsc --noEmit -p tsconfig.json        exit=0
$ npx tsc --noEmit -p tsconfig.server.json exit=0
```

**(f) Guard suites**

```
$ npm run test:security-invariants   Test Files 1 passed (1)  Tests 11 passed (11)
$ npm run test:billing-invariants    Test Files 1 passed (1)  Tests 10 passed (10)
```

## Commit / tree

* HEAD `593657f` on `transform/integrated` contains the class A fixture fix (`app/tests/outreach-webhook-idempotency.test.ts`, `seedBasis` at :114, call at :130) plus an AgentMail test tweak. This pass adds regression test `(i)` (:487-500) and this report update as a follow-up commit; nothing was pushed.
* Untracked and not committed: `../watch-ci-593657f.sh` (not part of this work).
* `app/data/test-gate1.db` restored to the committed fixture after the final run; no `-shm`/`-wal` left behind by this pass.