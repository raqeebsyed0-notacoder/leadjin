# L3.3 — LeadJin MCP admin surface: hardening and verification report

Branch: `transform/L3.3` (worktree `/home/euphoria/euphoria-v2/work/leadjin/lane-L3.3`)
Base: `origin/transform/main` at `fde63a77742e3d1644181b26832be9ccc9fc9392`
Deliverable commit: `3c15581` — `fix(leadjin,mcp): L3.3 constant-time admin compare and audit row per admin action`
Report commit: the follow-up commit that adds this file (`git log -1 --format=%H -- docs/transformation/evidence/L3.3/report.md`)

**push owed to parent.** Nothing was pushed. The branch is ahead of `origin/transform/main` by two commits (hardening + this report).

## Scope correction (read first)

The merged L3.2 surface has **one** admin route over HTTP:

`POST /api/mcp/admin/credentials/:id/revoke` — authenticated by `LEADJIN_ADMIN_SECRET` alone.

There is no HTTP create or list endpoint for MCP credentials in the merged base. Credential create/list exist only in the operator CLI (`app/scripts/mcp-credential.ts`: `issue`, `list`, `revoke`), which is a separate tool, not the MCP surface. This lane hardens and audits the route that exists and does not add endpoints.

## 1. Comparison sites found

All sites were located with `grep -n "safeSecretEqual\|sameSecret\|x-admin-secret"` on the base tree (`fde63a7`).

| Site (base) | What it compared before | Verdict on base | Action |
|---|---|---|---|
| `app/src/mcp/router.ts:63-68` — `sameSecret(provided, expected)`, called from the admin revoke at `:108` | Raw `Buffer.from(provided)` / `Buffer.from(expected)`, then `if (a.length !== b.length) return false;` before `timingSafeEqual(a, b)` | Constant-time **only when lengths match**; a wrong-length secret returned before any comparison, so response time encoded the supplied length. Also the only length-dependent path. | Replaced by `constantTimeEqual` (`app/src/mcp/secret.ts:31-37`). The local helper is deleted. |
| `app/server.ts:401-406` — `safeSecretEqual(provided, expected)`, used by `/api/admin/*` via `requireAdmin` (`:2471`) and `/api/service-token/issue` (`:1038`) | SHA-256 of both sides, then `timingSafeEqual` over two 32-byte digests | Already constant-time and length-independent. These are not MCP routes (they are `/api/admin/*` and `/api/service-token/*`), so they are out of this lane's surface and were left unchanged. | No change (recorded so the audit is complete). |
| Any `===` / `==` against `LEADJIN_ADMIN_SECRET` on the MCP surface | None found | — | — |

The MCP router had exactly one secret comparison; after this change it has one call site (`app/src/mcp/router.ts:125`) and no string equality.

## 2. Helper introduced

`app/src/mcp/secret.ts` (new):

```ts
export function constantTimeEqual(provided: unknown, expected: string): boolean {
  if (typeof expected !== 'string' || expected.length === 0) return false;
  if (typeof provided !== 'string') return false;

  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}
```

Why this shape:

- Both operands are SHA-256 hashed, so `timingSafeEqual` always receives two 32-byte buffers — the equal-length precondition holds for every input, including wrong-length secrets.
- There is no length early-return: a wrong-length secret is hashed in full, so its cost matches a wrong-value secret.
- No `===`/`==` string comparison on the path; the supplied value is never logged.

Wiring: `app/src/mcp/router.ts:102` selects `deps.compareSecrets ?? constantTimeEqual`; the admin route calls it at `:125`. The optional `compareSecrets` is a test injection seam (default is the real helper) so a test can prove the route calls the helper rather than comparing inline. The default path is what production uses.

## 3. Audit table and writer

`app/src/mcp/audit.ts` (new) creates and writes `mcp_admin_audit`:

```sql
CREATE TABLE IF NOT EXISTS mcp_admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  refusal_reason TEXT,
  details TEXT
);
CREATE INDEX idx_mcp_admin_audit_target ON mcp_admin_audit (target_type, target_id);
CREATE INDEX idx_mcp_admin_audit_occurred ON mcp_admin_audit (occurred_at);
```

| Column | Meaning |
|---|---|
| `id` | Append-only row id (never updated or deleted by code). |
| `occurred_at` | UTC ISO-8601 timestamp of the attempt. |
| `actor_type` | `admin` or `credential`. |
| `actor_id` | `admin` for operator actions, or `credential:<id>` for the credential acting. Never a token or secret. |
| `action` | `mcp.admin.credential.revoke` or `mcp.credential.self_revoke`. |
| `target_type` | `credential` (or `tenant` if a target ever becomes a tenant). |
| `target_id` | Credential id as text. Never a token or secret. |
| `outcome` | `success` or `refused`. |
| `refusal_reason` | Set when refused: `invalid_admin_secret`, `credential_not_found`, `admin_secret_not_configured`, or `credential_not_found_or_revoked`. Null on success. |
| `details` | JSON secret-free context: `{"already_revoked":false}` on admin success, `{"actor_via":"self"}` on self-revoke. Null otherwise. |

Rows written:

- Admin revoke, every outcome: success (`:140`), wrong secret (`:128`), missing target (`:135`), admin secret not configured (`:119`).
- Self-revoke, success (`:230`) and refused between authentication and write (`:214`).
- The audit write happens before the response is sent; if it throws, the request fails closed (500) rather than reporting an unrecorded admin action.

Sample rows from a real run (temp DB, in-process supertest):

```
id=1 admin  mcp.admin.credential.revoke  credential 1  success      refusal_reason=null  details={"already_revoked":false}
id=2 admin  mcp.admin.credential.revoke  credential 1  refused      invalid_admin_secret  details=null
id=3 credential mcp.credential.self_revoke credential 2  success      refusal_reason=null  details={"actor_via":"self"}
```

The self-revoke `actor_id` is `credential:2` — the credential id, never the bearer token.

What is deliberately not stored: the admin secret, any supplied secret value, any bearer token, any token hash, and free-form self-revoke reason text (the reason stays on the credential row; the audit keeps only the outcome and id).

Schema creation: `ensureMcpAuditSchema` is called from `ensureMcpSchema` (`app/src/mcp/credentials.ts:102`), so the server boot (`app/server.ts:2453`), the CLI and every test harness get the table before the first admin action. `ensureMcpSchema` is idempotent and was already the documented boot-time-safe call; the base tree never called it from `server.ts`, which is why the MCP credential table itself was also missing at boot in the base.

## 4. Refusal-equality proof

`app/tests/mcp/mcp.admin-hardening.test.ts` (new, 10 tests) asserts, for the same target credential:

- wrong-length secret (`ADMIN_SECRET` minus its last byte) and wrong-value secret (same length, first byte changed) both return **403** with **deep-equal bodies** and **identical JSON serialisation**;
- a module spy on `constantTimeEqual` shows **both attempts went through the same helper**, each called once with `(supplied, ADMIN_SECRET)` — asserted by call count and arguments, not wall-clock;
- the real helper returns `false` for both and `true` for the exact secret;
- the credential still works after both refusals (no accidental revoke);
- the 404 path asserts the helper ran exactly once with the real secret before the target lookup;
- the unconfigured-secret path (503) needs no comparison (there is no expected secret) and is audited as `refused / admin_secret_not_configured`.

No timing measurement is used anywhere in the suite.

## 5. Red before / green after

Red run: the final test file against the base wiring — the three wired files reverted to `fde63a7` (`git checkout fde63a7 -- app/src/mcp/router.ts app/src/mcp/credentials.ts app/server.ts`, new helper/audit modules and the test file left in place), then restored from `3c15581`.

```
$ npx vitest run --config vitest.mcp.config.ts tests/mcp/mcp.admin-hardening.test.ts
 ✓ ... 10 tests | 10 failed
 FAIL  ... > routes a wrong-length and a wrong-value secret through the same helper and answers identically
   TypeError: undefined is not a spy or a call to a spy!          (base router does not call the helper)
 FAIL  ... > compares equal secrets as equal, and never throws on a non-string header
   TypeError: probe.real is not a function                        (nothing imports the new helper)
 FAIL  ... > writes a success row with actor, action, target, outcome and timestamp, no secret or token
   SqliteError: no such table: mcp_admin_audit                    (no audit table/writes)
 ...
 Test Files  1 failed (1)
      Tests  10 failed (10)
```

Green run (final tree):

```
$ npx vitest run --config vitest.mcp.config.ts
 Test Files  4 passed (4)
      Tests  59 passed (59)
```

Baseline before this lane (unchanged existing suite): 3 files / 49 tests passed; both tsc configs exit 0.

## 6. Compile evidence

```
$ npx tsc --noEmit -p tsconfig.json;            echo $?  → 0
$ npx tsc --noEmit -p tsconfig.server.json;     echo $?  → 0
```

Both exit 0 on the final tree (also 0 before the change).

## 7. MCP suite result

`npx vitest run --config vitest.mcp.config.ts` → **4 files passed, 59 tests passed** (49 pre-existing L3.2 tests + 10 new L3.3 hardening tests). The pre-existing cross-tenant suite (`mcp.cross-tenant.test.ts`, 9 tests) and the credential proofs (`mcp.credentials.test.ts`) pass unchanged, so cross-tenant isolation is intact; the new suite also re-asserts it end-to-end (admin revoking tenant B leaves tenant A working and unable to read B rows).

## 8. Commit

- `3c15581` — hardening (secret helper, audit table/writer, router wiring, boot call, test). This is the deliverable commit.
- This report is a follow-up commit on top; `git log --oneline origin/transform/main..transform/L3.3` shows both.

No push, no force-push, no remote changes.

## 9. Paths that could not be made constant-time, and residual risks

**Admin paths that could not be made constant-time: none.** Every comparison on the MCP admin route now goes through `constantTimeEqual`; the only path that does not compare is the 503 "not configured" branch, where there is no expected secret by definition, and it is audited as refused.

Residual / out-of-scope items, explicitly not changed here:

1. **CLI revoke** (`app/scripts/mcp-credential.ts revoke`) writes no audit row. It is not the HTTP MCP surface and has no authenticated actor; if the CLI is treated as an admin path, add an audit write with an explicit operator id (recommend L3.3.1).
2. **MCP cursor HMAC comparison** (`app/src/mcp/tools.ts:155-156` base) still has a length early-return before `timingSafeEqual`. It compares a signed cursor, not `ADMIN_SECRET`, and is outside the stated scope; it is the same class of length leak and should be a follow-up if cursors are treated as bearer-equivalent.
3. **`app/server.ts` `safeSecretEqual`** (`:401-406`) is already constant-time and is used by non-MCP admin/service routes; unchanged.
4. **Admin revoke returns 404 for a nonexistent credential id** — a pre-existing credential-existence oracle, unchanged by this lane (the audit records the refusal, which does not remove the oracle).
5. If the audit insert fails, the admin request fails closed with 500 after any revocation already applied; the row is the requirement, so this is intentional rather than swallowed.

## 10. Host-rule compliance

No app server, no public port, no live DB, no migration against a live database. All tests use in-process supertest against a temp SQLite copy of `data/test-gate1.db` (existing harness pattern). The only admin secret in the tree is the test-only literal `l33-hardening-admin-secret` in the new test file; no real secret is in code, tests, logs or audit rows. No secret or token appears in any audit row (asserted by scanning every row).