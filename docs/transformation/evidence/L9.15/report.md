# L9.15 — LeadJin admin audit: inventory, mechanism, proofs

Status: **green** — audit suite 20/20 (see "Continuation" below). Commits: `1ea1f98` (code), `02d7dbc` (report), `311fa23` (fixes).
Branch `transform/L9.15`, base `07baf26`, commit `1ea1f98`.
No push. No live DB, no port 3001, no secrets in this document.

## 1. Inventory of destructive admin actions audited

One row per attempt. `server.ts` line numbers are on the working tree (uncommitted + committed).

| Action | File:line | Success row | Refusal row |
|---|---|---|---|
| `auth.password.reset` | `app/server.ts:2098` (success), `:2119` (refusal) | yes | yes |
| `api_key.revoke` | `app/server.ts:2209` | yes | — |
| `admin.plan.set` | `app/server.ts:2600` | yes | yes |
| `admin.tier.set` | `app/server.ts:2636` | yes | yes |
| `template.delete` | `app/server.ts:5026` | yes | — |
| `mail_account.delete` | `app/server.ts:5207` | yes | — |
| `google_account.disconnect` | `app/server.ts:5689` | yes | yes |
| `lead.delete` | `app/server.ts:5737` | yes | yes |
| `quotation.delete` | `app/server.ts:6323` | yes | — |
| `proposal.delete` | `app/server.ts:6487` | yes | — |
| `test.seed` | `app/server.ts:6556` (success), `:6582` (refusal) | yes | yes |
| `service.delete` | `app/server.ts:6940` | yes | — |
| `wa_sequence.delete` | `app/server.ts:7503` | yes | — |
| `admin.credit.grant` | `app/server.ts:7687` | yes | yes |
| `sequence.delete` | `app/server.ts:8712` | yes | yes |
| `privacy.delete_data` | `app/server.ts:9336` | yes | — |
| `mcp.admin.credential.revoke` | `app/src/mcp/router.ts:123` (success), `:156` (refusal) | yes | yes |
| `mcp.credential.self_revoke` | `app/src/mcp/router.ts:248` (success), `:263` (refusal) | yes | yes |

18 action families, 17 distinct names (`auth.password.reset` and `mcp.admin.credential.revoke` each write both outcomes).

## 2. The one mechanism

`app/src/mcp/audit.ts` — single table `mcp_admin_audit`, single writer `writeAdminAudit`
(`audit.ts:89`), one wrapper `runAudited` (`audit.ts:120`), one refusal writer `recordRefusal`
(`audit.ts:149`). `ensureMcpAuditSchema` (`audit.ts:66`) is called from `app/server.ts` before
the MCP router mounts, so the table exists before any audited route can run.

Columns: `occurred_at, actor_type, actor_id, action, target_type, target_id, outcome,
refusal_reason, details`. No request body, no payload, no secret: `details` is omitted by
default and nothing in the writer reads a body. `actor_id` is the acting principal — `admin`,
`credential:<id>`, a user id as text, or `unknown` for a pre-auth refusal — never a token.

`app/src/mcp/secret.ts` (`constantTimeEqual`, `:28`) hashes both sides with SHA-256 and compares
fixed 32-byte buffers with `timingSafeEqual`; a wrong-length and a wrong-value secret cost the
same work and are indistinguishable in the response. The router injects it through
`compareSecrets` (`router.ts:33-40`) so a test can prove the helper is used rather than an
inline comparison.

## 3. Transaction guarantee

`runAudited` (`audit.ts:120-146`) runs the action and the success insert inside one
`db.transaction(...)`. `better-sqlite3` transactions are synchronous and share the same handle,
so the mutation and the insert cannot be separated: if the insert raises, SQLite rolls the
mutation back with it and the error propagates; the route answers 500 and reports no success.

The two call sites were checked against the mutation's own signature:
`revokeCredential(db, ...)` and `selfRevoke(db, ...)` both take the `db` handle and use it
directly (`app/src/mcp/credentials.ts:205`, `:315`), and the router passes the same `deps.db`,
so there is no second connection and no implicit commit between them.

Self-revoke cannot know the credential id before revoking, so it opens the transaction itself
(`router.ts:248-263`) and writes the row inside it with the real `revoked.id`; the token is
never read into the row.

Refusals mutate nothing, so their single row is written after the (empty) transaction; if that
write fails the route answers 500 rather than returning a refusal it cannot evidence.

## 4. Proofs quoted

From `app/tests/mcp/admin-audit.test.ts` (spawned server, ephemeral port, throwaway DB in
`os.tmpdir()`):

- One row per family on success — e.g. lead delete:
  `expect(rows).toHaveLength(1)` and
  `expect(rows[0]).toMatchObject({ outcome: 'success', actor_type: 'user',
  actor_id: String(user1Id), target_type: 'lead', target_id: 'l1-audit' })`.
- Zero successes on refusal (per target, not per action — an action can have an earlier success):
  `expect(successesFor('lead.delete', 'l2-audit')).toHaveLength(0)` and
  `expect(successesFor('mcp.admin.credential.revoke', String(cred2Id))).toHaveLength(0)`,
  plus the target still live (`revoked_at` null) / still present.
- Transaction property — a trigger aborts the insert and the mutation must roll back:
  ```
  db.exec("CREATE TRIGGER zz_block_audit BEFORE INSERT ON mcp_admin_audit
           BEGIN SELECT RAISE(ABORT, 'audit_disabled'); END;");
  ...
  expect(res.status).toBeGreaterThanOrEqual(500);
  expect((db.prepare('SELECT 1 AS one FROM leads WHERE lead_id = ?').get('l4-audit'))).toBeDefined();
  expect(rowsFor('lead.delete').filter((r) => r.target_id === 'l4-audit')).toHaveLength(0);
  ```
  and after dropping the trigger the same action returns 200 with exactly one success row.
- No secret material in any row: a scan over all rows for 10 sentinel values
  (admin secret, API key, new password, MCP token, Google tokens, reset token, passwords)
  asserts `leaks` equals `[]`.

## 5. Results

| Check | Result |
|---|---|
| `npx vitest run --config vitest.admin-audit.config.ts` | **17 passed / 3 failed** (exit 1) |
| `npx vitest run --config vitest.security-invariants.config.ts` | **10 passed / 10** (exit 0) |
| `npx tsc --noEmit` in `app/` | **exit 0** |
| `npx tsc --noEmit` at lane root | **exit 1** — compiler-option/config error, not a type error (tsc 7 prints its help text; the root `tsconfig.json` carries an option this compiler rejects) |

## 6. Open (not fixed, not claimed)

1. `admin credit grant` — the test expects the balance to rise a *second* +25 after the refusal
   (`expect(after2 − after).toBe(after − before + 25)` at the refusal block). That is a test
   bug: a refusal must leave the balance unchanged. Fix is to assert equality with `after`.
2. `mail_account.delete` returns **500** (expected 200) — cause not investigated.
3. `privacy.delete_data` returns **400** (expected 200) — cause not investigated.

Items 2–3 may be fixture/route issues, not audit defects; neither is cleared.

## 7. Files, strays, provenance

Committed in `1ea1f98`: `app/server.ts`, `app/src/mcp/router.ts`, `app/src/mcp/audit.ts`,
`app/src/mcp/secret.ts`, `app/tests/mcp/admin-audit.test.ts`, `app/vitest.admin-audit.config.ts`.

Not committed, left as untracked strays:
- `app/tests/security-invariants.{test,helper,allowlist}.json` — byte-identical to L9.10's suite
  (blob `d4d7ec8` at `8058c6a`), which is **not** an ancestor of this branch. Not this lane's
  deliverable; the security run in §5 used these copies and they are excluded from the commit.
- `app/tests/zz-debug.test.ts`, `app/vitest.debug.config.ts` — debug leftovers, excluded.

Test fixture note: the suite creates `client_workspaces` if a boot left it uncreated
(`admin-audit.test.ts:129-139`) so the workspace insert is deterministic.

## 8. Push

**Push owed to parent.** No push performed (scope: no push). Parent must push `1ea1f98` on
`transform/L9.15` and decide whether the 3 open failures land before the lane closes.

---

## Continuation — 2026-12-12

Audit suite is now **20 passed / 0 failed** (`npx vitest run --config vitest.admin-audit.config.ts`, exit 0).
All three open items are resolved; one is resolved by naming a repo defect rather than by changing handler behaviour.

### 1. Credit-grant assertion — test bug, fixed (not loosened)
The assertion expected the balance to rise a second +25 after a refused grant
(`after2 − after === after − before + 25`). A refusal moves nothing. The test now asserts the
balance is **unchanged** after the refusal and asserts the refusal is evidenced by its audit
row: one `refused` row for `admin.credit.grant` with `target_id: '999999'` and
`refusal_reason: 'user_not_found'`. The handler is correct and unchanged. Verified: the
refusal row exists with outcome `refused`, and the balance after the refused call equals the
balance after the successful +25.

### 2. `mail_account.delete` 500 — cause: the boot schema never created the table
`POST /api/mail/accounts` and the audited DELETE both returned 500. Cause: `mail_accounts`
was created by **no schema path**. `src/db/migrate.ts` states the migration runner is
"deliberately not wired into server.ts yet — the boot-time DDL stays in place", and the boot
DDL in `server.ts` created every other table but not this one; a repo-wide search found no
`CREATE TABLE mail_accounts` outside tests. The handler was correct (it writes and reads
exactly the columns the table needs).

Fix: added `CREATE TABLE IF NOT EXISTS mail_accounts` (id, user_id, address, smtp_host,
smtp_pass_enc, created_at, UNIQUE(user_id, address)) plus its index to the boot DDL in
`server.ts`. The previously added `0004_mail_accounts` migration and its registration were
removed — they were inert while the runner is unwired, and shipping them would have implied
the fix ran when it did not. The audit fixture's table create was also removed.

Verified with neither the fixture create nor the migration present: the suite is 20/20 and the
mail create/delete returns 200 through the real boot schema. The earlier 500 body was a generic
`{"error":"Internal Server Error"}` with no detail.

### 3. `privacy.delete_data` 400 — cause: fixture had no consent basis; handler mislabels it
`deleteData` refused with `unknown_lead`, but the lead existed. The real cause was
`withdrawConsent` returning `no_basis` (no `outreach_basis` row for the lead), which
`deleteData` maps to `'unknown_lead'`. The test inserted a lead directly, bypassing the app's
lead creation, which writes the basis. The test now seeds an `outreach_basis` row (same
columns/values the app writes) before opening the request, and the deletion succeeds with one
`privacy.delete_data` success row. The handler's misleading `'unknown_lead'` label for a missing
basis is a separate, non-blocking defect left as found (no behaviour change).

### Stray cleanup
Removed the five untracked files: `app/tests/security-invariants.{test,helper,allowlist}.json`
(byte-identical copies of L9.10's suite, not an ancestor of this branch), `app/tests/zz-debug.test.ts`,
`app/vitest.debug.config.ts`. `git status --porcelain` is clean apart from the lane's own
`app/vitest.security-invariants.config.ts`, which is committed as the suite runner.

### tsc facts
- `npx tsc --noEmit` inside `app/` → **exit 0**, no output.
- `npx tsc --noEmit` at the lane root → **exit 1**, printing tsc 7.0.2 help text: a
  compiler-option/config error in the root `tsconfig.json` (this compiler rejects an option),
  **not** a type error. The exact output is the help dump; no file/line diagnostic is produced.

### Final results
| Check | Result |
|---|---|
| `npx vitest run --config vitest.admin-audit.config.ts` | **20 passed / 0 failed** (exit 0) |
| `npx vitest run --config vitest.security-invariants.config.ts` (files extracted from `transform/L9.10`, run, then removed — not shipped) | **10 passed / 0 failed** (exit 0) |
| `npx tsc --noEmit` in `app/` | exit 0 |
| `npx tsc --noEmit` at lane root | exit 1 — root tsconfig compiler-option error, not a type error |

### Commits
- `1ea1f98` — code (predecessor).
- `02d7dbc` — report (predecessor).
- `311fa23` — first continuation: credit assertion fix, privacy basis fixture, stray removal,
  security config committed.
- `4d3a669` — mail fix: `mail_accounts` created in the boot DDL in `server.ts`; removed the
  inert `0004_mail_accounts` migration/registration and the fixture workaround so the green run
  exercises the real boot schema.

No push. No live DB, no port 3001, no secrets in this document.