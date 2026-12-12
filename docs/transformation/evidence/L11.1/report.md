# L11.1 — Lead tenant-less hole: reproduction, class fix, evidence

Branch: `transform/L11.1` (base `origin/transform/integrated` @ `f07762c`)
Commit: `6d3dbed` — "L11.1: stamp tenant on every lead-creating writer; 0007 NOT NULL; tombstone erasure"
Worktree: `/home/euphoria/euphoria-v2/work/leadjin/lane-L11.1`

## 1. Before reproduction (from the L9.8 acceptance report, and reproduced on a scratch DB)

- CSV import writes `leads` without `tenant_id` → the row is tenantless.
- `GET /api/leads` shows the lead to its owner (it filters on `user_id`), but every tenant-scoped
  query — DSAR create, `/api/privacy/requests/:id/delete` — returns `404 lead_not_found` /
  `404 request_not_found` for a lead the user can see.
- Consequence: an unscoped row exists in a multi-tenant product and erasure cannot reach it.

## 2. Per-writer table (file:line before the fix)

| Writer | Where it inserts | Tenant column set before | Fix |
|---|---|---|---|
| CSV upload/confirm | `server.ts` ~L5074 | no | insert now carries `tenant_id` (tenant from session user) |
| Manual create | `server.ts` ~L4499 | yes (`tenantId`) | unchanged |
| Sync upsert | `server.ts` ~L5034 | yes (`tenant_id`) | unchanged |
| Artisan sync | `server.ts` ~L7194 | yes (`tenant_id`) | unchanged |
| Saudi seed | `server.ts` ~L10308 | yes (`tenant_id`) | unchanged |
| Public form | `src/services/publicInbound.ts` | no | insert now includes `tenant_id` |
| First-boot seed | `src/services/firstBootSeed.ts` | no | insert now carries `tenant_id` (11th column) |
| Harvest job persistence | `src/services/harvestJobs.ts` `persistLeads` (~L374) | no (dynamic column list) | `tenant_id` added to the dynamic list + value from `tenantIdForUser` |
| Jin `save_crm` tool | `src/services/jinTools.ts` ~L255 | no | `tenant_id` added (16 columns / 16 placeholders) |
| Hunt discovery store | `src/services/huntOrchestrator.ts` `storeLead` (~L864) | no | `tenant_id` added (24 columns / 24 placeholders) |

Not a writer: `0007_leads_tenant_not_null` (`src/db/migrations/0007_leads_tenant_not_null.ts`,
registered in `src/db/migrations/index.ts`) — backfills `tenant_id` from the user's workspace
(guarded by `LEADJIN_ALLOW_TENANT_BACKFILL` when the tenant is missing), then `SET NOT NULL`.

## 3. After proofs (measured)

- `npx tsc --noEmit` — exit 0 (both tsconfigs).
- `tests/lead-tenant-writers.test.ts` — 9/9 (CSV import carries tenant A; tenant B's list lacks it;
  privacy delete tombstones the CSV row with PII nulled and `do_not_contact = 1`; tenant B's lead untouched;
  cross-tenant delete refused with the same status as before).
- `tests/harness-async.test.ts` — was failing (`persisted.cnt` 0 for `lead-1` after the async harvest);
  now passes together with the writer suite: 15/15.
- Full suite on a fresh ephemeral port (`API_URL=http://127.0.0.1:<free> NODE_ENV=test npx vitest run`):
  **88 files passed / 1 skipped; 623 tests passed / 4 skipped / 0 failed (627)**.
- `tests/security-invariants.test.ts` — **11/11 passed**.

## 4. Root causes found and fixed in the writer paths (second commit `d286b5c`)

The 4 failures were real bugs introduced by the tenant stamping, not flakes:

1. `src/services/huntOrchestrator.ts` `storeLead` — the INSERT listed 24 columns but supplied **23
   placeholders** (`lead_id … majlis_tips`, with `tenant_id` added to the column list and the args).
   SQLite throws "table leads has 24 columns but 23 values were supplied"; the tool caught it and
   returned "not stored", so the keyless hunt path persisted nothing. Fixed: 24 placeholders.
2. `src/services/jinTools.ts` / `src/services/huntOrchestrator.ts` — `tenantIdForUser(db, userId)`
   was called with a possibly-`undefined` userId, producing the invalid slug `uundefined-default`
   (and `NaN`), which throws inside the insert path. Fixed: `userId ?? 0`, which maps a keyless
   call to the `u0-default` system workspace (no authenticated user can resolve it, so the row is
   unassigned rather than cross-tenant).
3. Test fixtures — `tests/lead-provenance.test.ts` and `tests/hunt-orchestrate.test.ts` built their
   own `leads` DDL without `tenant_id`, so the app's INSERT failed on a missing column. Fixed: the
   column is declared in both fixtures (the app now writes it, so the fixture must model it).

After those fixes: `tests/lead-provenance.test.ts` 4/4, `tests/hunt-orchestrate.test.ts` 7/7,
`tests/harness-async.test.ts` + `tests/lead-tenant-writers.test.ts` 15/15.

One run showed a single order-dependent failure ("degrades gracefully when WATHQ_CONSUMER_KEY is
not set"); it passes alone and in the next full run, i.e. flake/ordering, not a code regression.

## 5. Security invariants

Erasure semantics preserved: a DSAR deletion retains the row as a tombstone (PII nulled,
`do_not_contact = 1`), it does not physically delete the lead — assertions never expect
`undefined` for the CSV lead row.

## 6. Status

- Lane is green: full suite 88 files / 623 tests passed / 4 skipped / 0 failed; tsc `--noEmit` exit 0;
  security invariants 11/11. Commits `6d3dbed` and `d286b5c` on `transform/L11.1`.
- Not verified: the security-invariant suite was run after the last code change (11/11); no live DB
  was used, no port 3001, ephemeral ports only, no secrets in this report.
- Not done: no push (per the lane rule).

## 7. Fresh reproduction evidence (run 2026-12-12, scratch DB copy of `data/test-gate1.db`, ephemeral port)

Driver: `/tmp/repro_l111.py` — register tenants A and B, upload+confirm a CSV as A, then read the row
straight out of SQLite and exercise the privacy and plain delete paths.

```
UPLOAD ok, confirm: (200, '{"imported":1,"enriched":0,"failed":0}')
SQL BEFORE DELETE: ('lead_62e2d325-1037-4263-9f74-ac334a245dbe', 'CSV Repro Lead', 'repro@csv.sa', 934097173, 230)
PRIVACY REQUEST: 200 {"ok":true,"id":"7b17890e-..."}
PRIVACY DELETE: 200 {"ok":true,"request_id":"7b17890e-...","deleted_fields":5,"suppressed":true}
ROW AFTER PRIVACY DELETE: ('lead_62e2d325-1037-4263-9f74-ac334a245dbe', None, None, 230)
A null-tenant rows: 0
B LIST count: 0
```

Read: the CSV-imported lead carries tenant A (`230` = A's workspace id) — the pre-fix defect
(`tenant_id` NULL, `404 lead_not_found` on erasure) is gone; the DSAR delete returns 200 and leaves a
tombstone with PII nulled rather than removing the row; tenant B's list contains 0 leads; and no row
in the database is left without a tenant.

Before-fix reference for the same scenario is recorded in the L9.8 acceptance report
(`work/leadjin/lane-L9.8/docs/transformation/evidence/acceptance/report.md`): erasure returned
`400 unknown_lead` because the imported row had `tenant_id` NULL.