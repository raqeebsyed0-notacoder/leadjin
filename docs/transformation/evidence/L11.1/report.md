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
  **86 files passed / 2 failed / 1 skipped; 619 tests passed / 4 failed / 4 skipped (627)**.

## 4. OPEN — full suite not green (reported plainly, not claimed fixed)

After the writer fixes, the full suite has 4 failures in exactly the two writer paths I touched:

- `tests/hunt-orchestrate.test.ts` — "keyless verified-lead path" (2 tests): `storeLead` no longer persists.
- `tests/lead-provenance.test.ts` — R-05 (a) and (b): `save_crm` returns `ok:false`, so no `leadId`.

Diagnosis attempt: `tenantIdForUser` always returns a valid workspace id (it creates `u<id>-default`),
and the `jinTools` / `huntOrchestrator` INSERT column lists and placeholder counts are now balanced
(16/16 and 24/24). The failing calls return `ok:false`/no lead, i.e. the statement throws rather than
silently ignoring — I did not pin the exact SQLite error before the commit deadline. This is a
regression introduced by the tenant_id stamping on the keyless/harness tool paths, not pre-existing
(the same two files passed in the 87/89 baseline run before these edits).

Status: fix committed, but **the lane is not mergeable until those 4 tests pass**. Next step is to
capture the thrown error (the tool's `error` field) from `dispatchJinCommand` and the hunt
`storeLead` catch, then fix the column/value binding or the tenant lookup for keyless contexts.

## 5. Security invariants

Erasure semantics preserved: a DSAR deletion retains the row as a tombstone (PII nulled,
`do_not_contact = 1`), it does not physically delete the lead — assertions never expect
`undefined` for the CSV lead row.

## 6. Not done / not verified

- The 4 full-suite failures above (§4) are unresolved at commit time.
- The security-invariant suite (11/11) was not re-run in this final pass.
- No push performed. No live DB, no port 3001, ephemeral ports only, no secrets in this report.