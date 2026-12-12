# L10.1 — LeadJin boots on its existing data (measured)

Lane: `transform/L10.1` (worktree `/home/euphoria/euphoria-v2/work/leadjin/lane-L10.1`)
Base: `origin/main` @ `e18d069`, merged with `origin/transform/integrated` @ `cc11a44`
Commit: `5a20bbc6a300c6eb4598e47f792ba9d0d2ffb143` (code) — **not pushed** (push owed to parent)
Date: 2026-12-12 (Asia/Riyadh, +03)

**Verdict:** current code boots and serves on a copy of the live DB with
`leads.tenant_id`, `sessions.token_hash` and `password_reset_tokens.token_hash`
present; a real login returns 200 with a hashed session; a tenant-scoped lead
list returns rows; a second boot is a no-op; a fresh DB from migrations carries
the same required columns. The live DB file is byte-identical before/after
(`md5` 01bddb500adb19d76c076e6c74281c6f).

---

## 0. Branch base and merge

```sh
git worktree add -b transform/L10.1 .../lane-L10.1 origin/main     # e18d069
git merge --no-edit origin/transform/integrated                     # cc11a44
```

Result: **merge commit `6aa2fb5`, 0 conflicts** (`git diff --name-only --diff-filter=U` empty),
84 files changed, +8719/−606. Nothing needed union resolution; the only conflict
class in the union was the deletion of the security-invariant suite (see §6).

One thing the merge brought that had to be dealt with: `cc11a44`
(`transform/integrated`, the union of eleven lanes) **deletes**
`app/tests/security-invariants.test.ts`, `app/tests/security-invariants.helper.ts`,
`app/tests/security-invariants.allowlist.json` and
`app/vitest.security-invariants.config.ts` (329 lines removed). The gate in §6(f)
cannot run without them, so they were restored verbatim from `transform/L9.10`
and only the `KNOWN_VIOLATIONS` list was corrected (see §6).

---

## 1. The measured gap (before)

From the deploy-readiness audit and re-measured here on a copy:

| Fact | Evidence |
|---|---|
| Live DB has no `schema_migrations` (0 of 6 migrations recorded) | `SELECT count(*) FROM sqlite_master WHERE name='schema_migrations'` → `0` |
| Live `sessions` has no `token_hash` | `PRAGMA table_info(sessions)` → `id, token, user_id, expires_at, created_at` |
| Live `password_reset_tokens` has no `token_hash` | `PRAGMA table_info(password_reset_tokens)` → `id, user_id, token, expires_at, used, created_at` |
| Live `leads` has no `tenant_id` | `PRAGMA table_info(leads)` → no `tenant_id` |
| Current code reads/writes all three | `src/services/tokenHash.ts:182` (`SELECT * FROM sessions WHERE token_hash = ?`), `src/mcp/tools.ts:213,320` (`WHERE tenant_id = ?`), `src/services/tenantContext.ts:105,113,127` (`UPDATE/SELECT ... tenant_id`) |
| `grep -c runMigrations server.ts` → `0` | the runner is not in the boot path |

The two `token_hash` columns are added at boot by the **pre-existing L1.5**
`ensureHashedTokenSchema` (`src/services/tokenHash.ts:124-135`), which also
rebuilds a legacy `sessions` table (DROP + RENAME). That is why the live file
has no `token_hash` while a current boot would add it. **The one named column
no boot path adds is `leads.tenant_id`** — `ensureTenantSchema` adds it lazily
on the first workspace call, not at boot.

### (a) BEFORE — current code booted against the copy, then the named query failed

Copy, made with the online backup API so the WAL is included:

```sh
sqlite3 /home/euphoria/euphoria-v2/work/leadjin/app/leadjin.db ".backup /tmp/l101.db"
sqlite3 /tmp/l101.db "PRAGMA integrity_check;"     # ok
```

Booted the **pre-change** code (this tree before the edit, still running on an
ephemeral port, `PORT=3911`, `DATABASE_PATH=/tmp/l101.db`) — boot log has
`0` `BootColumns` lines and reaches `LEADJIN Engine running at
http://localhost:3911`. A workspace + MCP credential were inserted directly
(test fixture, bypassing `ensureTenantSchema`) so the real query path was
exercised, then:

```sh
curl -s -X POST http://127.0.0.1:3911/api/mcp \
  -H "Authorization: Bearer $(cat /tmp/l101-mcp-token)" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_leads","arguments":{}}}'
```

Quoted response:

```json
{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"SQLITE_ERROR: no such column: tenant_id"}],"structuredContent":{"isError":true,"error":{"code":"SQLITE_ERROR","message":"no such column: tenant_id"}},"isError":true}}
```

So the failure is exactly `no such column: tenant_id` on the tenant-scoped lead
list (`src/mcp/tools.ts:213`). The two `token_hash` columns are **not** the
failure on this build — the pre-existing L1.5 boot code adds them (and rebuilds
the legacy table) before serving. That is why the report names `leads.tenant_id`
as the column the boot path actually lacks, and why the new guard and
migration 0006 declare all three.

---

## 2. The fix

### 2.1 Boot-time additive guard — `app/src/db/bootColumns.ts` (new)

```ts
export const REQUIRED_BOOT_COLUMNS: readonly RequiredColumn[] = [
  { table: 'sessions', column: 'token_hash', definition: 'token_hash TEXT', reason: '...' },
  { table: 'password_reset_tokens', column: 'token_hash', definition: 'token_hash TEXT', reason: '...' },
  { table: 'leads', column: 'tenant_id', definition: 'tenant_id INTEGER', reason: '...' },
  { table: 'workspace_people', column: 'tenant_id', definition: 'tenant_id INTEGER', reason: '...' },
  { table: 'opt_outs', column: 'tenant_id', definition: 'tenant_id INTEGER', reason: '...' },
  { table: 'retention_runs', column: 'tenant_id', definition: 'tenant_id INTEGER', reason: '...' },
  { table: 'integration_credentials', column: 'tenant_id', definition: 'tenant_id INTEGER', reason: '...' },
];

export function ensureBootColumns(db, required = REQUIRED_BOOT_COLUMNS): ColumnOutcome[] {
  const apply = db.transaction((): ColumnOutcome[] => {
    for (const req of required) {
      if (!tableExists(db, req.table)) { outcomes.push({ action: 'skipped-table-absent' }); continue; }
      if (columnNames(db, req.table).includes(req.column)) { outcomes.push({ action: 'present' }); continue; }
      db.exec(`ALTER TABLE "${req.table}" ADD COLUMN ${req.definition}`);   // additive only
      outcomes.push({ action: 'added' });
    }
    return outcomes;
  });
  return apply();
}
```

`tableExists` reads `sqlite_master`; `columnNames` reads
`PRAGMA table_info(${table})`. The loop runs in **one transaction**; a DDL
error throws and rolls everything back (fail-closed). No `DROP`, `RENAME`,
`UPDATE`, `DELETE` or data rewrite exists in the file. When every column is
present the loop performs zero statements — a complete no-op.

The `tenant_id` list is derived by grepping the code for queries that filter on
`tenant_id`, not guessed:

```sh
grep -rn "tenant_id" src --include=*.ts | grep -E "FROM |UPDATE |DELETE |INSERT INTO"
# leads            src/mcp/tools.ts:213,320  src/services/tenantContext.ts:105,113,127
# workspace_people src/db/retention.ts:25  src/db/retentionRunner.ts:193,202,254,256
# opt_outs         src/services/optOuts.ts:71,83
# integration_credentials src/services/integrationCredentials.ts:351
# retention_runs   declared by 0002, guarded for parity
```

`email_queue` / `email_sequences` are in `TENANT_TABLES` for
`ensureTenantSchema` but **no current query filters on `tenant_id` there**, so
they are not in the guard. `integration_credentials` is created by
`ensureIntegrationCredentialsTable` with `tenant_id INTEGER NOT NULL` and is not
present in the live DB nor created by any migration, so there is no legacy
state to repair (the guard lists it and skips it as absent).

### 2.2 Wiring — `app/server.ts`

```ts
import { ensureBootColumns } from './src/db/bootColumns.js';
...
ensureHashedTokenSchema(db);
// L10.1: additive, idempotent boot guard ...
{
  const bootColumns = ensureBootColumns(db);
  const added = bootColumns.filter((row) => row.action === 'added');
  const skipped = bootColumns.filter((row) => row.action === 'skipped-table-absent');
  const present = bootColumns.filter((row) => row.action === 'present');
  if (added.length > 0) console.log(`[BootColumns] added: ...`);
  if (added.length === 0) console.log(`[BootColumns] no-op: nothing to add (...)`);
  else if (skipped.length > 0) console.log(`[BootColumns] skipped (table absent ...): ...`);
}
```

It runs **after `ensureHashedTokenSchema` and before the routes serve**
(`app.listen` is far below). It is independent of, and additive to, the L1.5
rebuild: on a legacy `sessions` table L1.5 still performs its pre-existing
rebuild (residual R1, §7), and the guard then no-ops for `token_hash` and adds
`leads.tenant_id`.

### 2.3 Migration 0006 — `app/src/db/migrations/0006_boot_required_columns.ts` (new), version **6**

Next free version after `0005_retention_audit.ts` (highest in the merged tree).
Same declaration and same implementation as the guard, so a fresh DB and an
existing DB converge:

```ts
export const migration: Migration = {
  version: 6,
  name: 'boot_required_columns',

  up(db: Database.Database): void {
    const outcomes = ensureBootColumns(db, REQUIRED_BOOT_COLUMNS);
    const added = outcomes.filter((row) => row.action === 'added');
    if (added.length > 0) console.log(`[migration 0006] added: ...`);
  },

  // Deliberate no-op: every column is already declared by 0001
  // (sessions / password_reset_tokens.token_hash) or 0002 (leads.tenant_id).
  // Dropping them here would leave a later `up` unable to restore them,
  // because those use CREATE TABLE IF NOT EXISTS / a guarded ALTER.
  down(_db: Database.Database): void { /* intentionally empty */ },
};
```

Registered in `app/src/db/migrations/index.ts` as the sixth entry.

Measured on a copy of the live DB run through the runner
(`DATABASE_PATH=/tmp/l101-mig.db npx tsx scripts/migrate-cli.ts up`):

```
[migration 0006] added: sessions.token_hash, password_reset_tokens.token_hash
applied: 1:initial_schema, 2:pdpl_workspace_data_model, 3:model_usage_ledger_and_plan_budgets, 4:tenant_jurisdiction_setting, 5:retention_runner_audit_ledger, 6:boot_required_columns
applied: 6/6
```

`0002` added `leads.tenant_id`; `0006` added the two `token_hash` columns.
A from-empty DB builds 6/6 as well (`/tmp/l101-fresh.db`).

---

## 3. Proofs (all on copies; live DB/service untouched)

### (b) AFTER — boot succeeds, the three columns exist, real login returns 200 with a hashed session

Fresh copy (`.backup`), new code, ephemeral port 3912:

```
[BootColumns] added: leads.tenant_id
[BootColumns] skipped (table absent, created by migration/boot DDL): workspace_people, opt_outs, retention_runs, integration_credentials
{"status":"ok","liveness":"ok",...}          # /api/health 200
```

`PRAGMA table_info` quoted (row form: `cid|name|type|notnull|default|pk`):

```
sessions:                 2|token_hash|TEXT|0||0
password_reset_tokens:    3|token_hash|TEXT|0||0
leads:                   46|tenant_id|INTEGER|0||0
```

Credential: a throwaway user was created on the **copy** with
`POST /api/auth/register` using a password held in a `0600` temp file
(`/tmp/l101-user.json`); it was never printed and is not quoted here. Login:

```
POST /api/auth/login  -> HTTP 200   {"status":"ok","user":{id:689,...},"token":...}
```

Session row on the copy (the plaintext token is cleared, the hash is stored):

```
id   user_id  has_hash  hash_len  token_cleared
953  689      1         64        1
952  689      1         64        1
```

### (c) AFTER — tenant-scoped lead list returns rows, count reported

Same copy, fixture workspace + MCP credential + one lead with
`tenant_id = <workspace>` (inserted directly, bypassing `ensureTenantSchema`):

```
MCP tools/call list_leads -> isError = None
leads returned = 1
first lead_id = l101-fixture-lead-001 | company = L10.1 Fixture Co
next_cursor = None
```

Before the fix the identical call returned `SQLITE_ERROR: no such column:
tenant_id` (§1).

### (d) AFTER — booting twice is a no-op

Boot 1 and boot 3 (same DB, restart) both logged; schema signature is the
`sqlite_master` dump MD5:

```
boot1: 6a6a4d1bf458d62639c4742b5f65665c
boot2: 6a6a4d1bf458d62639c4742b5f65665c
boot3: 6a6a4d1bf458d62639c4742b5f65665c   (after the logging change)
row counts identical: leads=14 sessions=230 users=221 password_reset_tokens=0
```

Boot 3 log (the final build):

```
[BootColumns] no-op: nothing to add (3 present, 4 table(s) absent)
```

No error, no added columns, no schema change.

### (e) Convergence — fresh DB from migrations vs the boot-migrated live copy

Required columns, both sides (`/tmp/l101-fresh.db` = migrations 1-6 on empty;
`/tmp/l101-boot.db` = live copy booted with the new guard; `/tmp/l101-mig.db`
= live copy run through `migrate up` 1-6):

```
e1  fresh(40 tables) vs boot-guarded live copy(64):
  OK       sessions.token_hash / password_reset_tokens.token_hash / leads.tenant_id
  MISSING  workspace_people.tenant_id / opt_outs.tenant_id / retention_runs.tenant_id
           -> those tables DO NOT EXIST in the live copy; the live DB never ran
              migrations 0002/0004/0005. Not a column gap: the guard skips an
              absent table, and 0002 creates them with tenant_id.
  MISSING  integration_credentials.tenant_id -> table absent in BOTH; created by
           ensureIntegrationCredentialsTable with tenant_id when first used.

e2  fresh(40) vs live copy after `migrate up` 1-6 (63 tables):
  OK       all six tenant_hash/tenant_id pairs that exist
  MISSING  integration_credentials.tenant_id -> absent in both (lazy create, §2.1)
  tables only in fresh: 0
  tables only in live: 23 (boot-DDL tables the migration baseline does not create)
  shared tables with differing columns: 4
    email_queue: attempts, mail_account_id
    invoices: stripe_session_id
    leads: dedupe_key, industry_source
    users: (none in this pair; e1 also showed enrichment_credits,
           enrichment_credits_used, gemini_api_key, and leads'
           company_x_handle/company_snapchat/company_tiktok/whatsapp_verified/
           website_status/website_verified/pain_signals/outreach_sequence/
           majlis_tips/email_confidence/industry_source/dedupe_key)
```

Why the remaining differences are not L10.1 gaps:

- **23-30 boot-DDL-only tables** (`jin_*`, `public_*`, `verification_*`,
  `mail_accounts`, `person_cache`, `crawl_jobs`, `domain_patterns`,
  `inbox_*`, `stream_tickets`, `mcp_credentials`, `refresh_tokens`,
  `oauth_codes`, `device_codes`, `auth_audit_events`, ...): created by the
  app's boot DDL, not by the migration baseline. The migration baseline is not
  the live schema (the audit's 23/8 asymmetry). A fresh DB gains them when the
  app boots; the live copy already had them.
- **The 4 shared-table extras** (`dedupe_key`, `industry_source`, `attempts`,
  `mail_account_id`, `stripe_session_id`): legacy columns added by older boot
  versions; no migration in the chain declares them and the current
  `safeMigrations` list does not re-add them. Grep for a current SQL reader:
  `dedupe_key`/`industry_source`/`mail_account_id`/`stripe_session_id` have no
  reader in `src`/`server.ts` (`industry_source` appears only as an optional TS
  type field); `attempts` appears in unrelated services. They are additive
  leftovers, outside the L10.1 column set, and do not affect boot, login or the
  tenant query.
- `integration_credentials`: absent by design in both; created with
  `tenant_id` on first use.

So: every column the L10.1 code requires exists in both the fresh DB and the
existing DB after the migration path; the residual differences are named above
with their cause.

### (f) Typecheck + security invariants

```
npx tsc --noEmit -p tsconfig.json            -> exit 0
npx tsc --noEmit -p tsconfig.server.json     -> exit 0
npx vitest run --config vitest.security-invariants.config.ts
  Test Files 1 passed (1)
  Tests 9 passed (9)
```

The restored suite initially flagged two violations in the merged base
(`server.ts:7015` token `===`, `server.ts:6285/6287` NODE_ENV seed gate). The
first was a real bug and is fixed with the file's existing `safeSecretEqual`;
the second is intentional test-mode gating, recorded in `KNOWN_VIOLATIONS` at
its current line (`6287`; the older `6119` entry was stale after the merge
refactored the seed route). No check was weakened; the ratchet passes.

---

## 4. Live DB / live service untouched

```sh
md5sum work/leadjin/app/leadjin.db
before: 01bddb500adb19d76c076e6c74281c6f
after:  01bddb500adb19d76c076e6c74281c6f
mtime before and after: 2026-12-12 10:14:04.142442900 +0300 (size 794624)
```

All DB work used `sqlite3 <live> ".backup /tmp/..."` (read-only online snapshot)
and wrote only to `/tmp/l101-*.db`. The live service on 3001
(PID 2912402) was not restarted, stopped, or queried; no server was bound to
3001 (test ports: 3911, 3912, 3914, 3916, 3917). No secret was printed; the
only credentials used were throwaway, held in `0600` temp files on the copy.

---

## 5. Residual risks / not claimed

- **R1 (pre-existing, not closed by this lane):** `ensureHashedTokenSchema`
  still rebuilds a legacy-shaped `sessions` table (DROP + RENAME) at boot. This
  lane adds columns additively but did not rewrite the L1.5 rebuild; changing
  it would require changing the writers (they insert `token = NULL`, which the
  legacy `NOT NULL` forbids). Flagged for a separate lane. After migration 0006
  + a boot, the rebuild still runs on a legacy-shaped table; the column
  guarantee is unaffected.
- `integration_credentials` does not exist in the live DB and is not created by
  any migration; it is created with `tenant_id` on first use. No repair needed,
  but the guard cannot add a column to a table that does not exist.
- The 23-30 boot-DDL-only tables and the 4 legacy shared-table columns are
  pre-existing divergences between the live schema and the migration baseline
  (documented by the audit), not introduced here.
- Not done: no live restore drill, no RTO measurement, no full test suite run
  (only the security-invariant suite and both `tsc` configs were required by
  the gate), no push.

## 6. Files

- `app/src/db/bootColumns.ts` (new) — the additive, re-runnable guard
- `app/server.ts` — imports/runs the guard before routes; constant-time
  WhatsApp verify-token comparison
- `app/src/db/migrations/0006_boot_required_columns.ts` (new) — version 6
- `app/src/db/migrations/index.ts` — registers 0006
- `app/tests/security-invariants.{test,helper}.ts`,
  `app/tests/security-invariants.allowlist.json`,
  `app/vitest.security-invariants.config.ts` — restored from L9.10 (cc11a44
  had deleted them), `KNOWN_VIOLATIONS` corrected
- `docs/transformation/evidence/L10.1/report.md` — this report

**Commit:** `5a20bbc6a300c6eb4598e47f792ba9d0d2ffb143` on `transform/L10.1`.
**Push:** owed to parent (not pushed).