# L3.3.1 — LeadJin MCP: operator-identified CLI revoke audit and timing-safe cursor compare

Branch: `transform/L3.3.1` (worktree `/home/euphoria/euphoria-v2/work/leadjin/lane-L3.3.1`)
Base: `origin/transform/main` at `fde63a77742e3d1644181b26832be9ccc9fc9392`, with L3.3 merged in as `808340f` (L3.3's `constantTimeEqual` and `writeAdminAudit` are reused, not re-implemented).
Deliverable commit: `9d2d2726f01d04ae8b898ecf88262762a33192e1` — `fix(leadjin,mcp): L3.3.1 operator CLI revoke audit and timing-safe cursor compare`
Report commit: the follow-up commit that adds this file (`git log -1 --format=%H -- docs/transformation/evidence/L3.3.1/report.md`)

**push owed to parent.** Nothing was pushed. The branch is ahead of `origin/transform/main` by two commits (`808340f` merge, `9d2d272` fix); the report is a third, docs-only commit.

## Scope

This lane closes exactly the two residuals L3.3 named:

1. `app/scripts/mcp-credential.ts revoke` wrote no audit row because there was no authenticated actor. It now requires an explicit operator identity and writes the L3.3 row shape with `actor_type='operator'` and the revocation reason.
2. `app/src/mcp/tools.ts` cursor HMAC comparison still had a length early-return before `timingSafeEqual`. It now goes through L3.3's `constantTimeEqual` helper.

No redesign: no new endpoints, no second timing-safe implementation, no weakened assertions, no change to the HTTP admin route (already hardened by L3.3). Host rules respected throughout: no app server, no public port, no live DB, no secret in code, tests, logs or audit rows. All runs use in-process supertest and temp SQLite copies of `app/data/test-gate1.db`.

## 1. CLI revoke: explicit operator identity, audit row, refusal

### Flag and resolution

`app/scripts/mcp-credential.ts` (commit `9d2d272`):

- Usage: `revoke <id|prefix> --operator <id> [--reason "<text>"]` (`:61`; usage block `:57-66`); the refusal text names both accepted identities (`:63-64`).
- `MCP_OPERATOR_ENV = 'MCP_OPERATOR_ID'` (`:37`). `resolveOperator` (`:74-80`) prefers `--operator`, trimmed, and falls back to the env only when the flag is absent; the source is recorded as `'flag'` or `'env'` in the audit row.
- `requireOperator` (`:86-94`, exit at `:91`) exits **64** when neither is present (or the flag value is empty). It runs **before `openDb()`** (`:209-222`), so a missing identity does not even open the database: no audit row, no credential write, no lookup.
- `revokeWithOperator` (`:139-204`) resolves the target to exactly one credential id (`resolveCredentialTarget`, `:122-137`): numeric id → that row; unique `token_prefix` → that row; no match → refused row `credential_not_found`; a prefix matching more than one → refused row `ambiguous_prefix` and **no** revocation (the old bulk prefix revoke is gone, because one revocation must produce one attributable row).
- Success writes one row through L3.3's `writeAdminAudit` (`app/src/mcp/audit.ts:65`) with `actor_type: 'operator'`, `actor_id` = the operator id, `action: 'mcp.cli.credential.revoke'`, `target_type: 'credential'`, `target_id` = the resolved credential id, `outcome: 'success'`, and `details` = `{ already_revoked, reason, via, operator_source }`. The credential row itself also carries `revoked_by = 'operator:<id>'` and the reason.
- The reason is operator free text. If it contains the credential's public token prefix, it is replaced wholesale by `[redacted]` before it is written to the credential row or the audit row (`sanitizeReason`, `:106-110`): every token starts with that prefix, so a pasted token cannot survive partial redaction. Normal reasons are stored verbatim.
- `issue` and `list` are untouched and do not require an operator (`list` regression test included).

`app/src/mcp/audit.ts` gained `'operator'` to `AuditActorType` (`:18`) and the file header now names the CLI case; the writer itself is L3.3's, unchanged in behaviour.

### Refusal behaviour (gate a)

No operator → exit 64, two lines on stderr, and nothing written:

```
$ DATABASE_PATH=/tmp/l331-demo/test.db node --import tsx scripts/mcp-credential.ts revoke 1
refusing to revoke: no operator identity (pass --operator <id> or set MCP_OPERATOR_ID)
refusing to revoke: an unattributed revocation must not be written
$ echo $?
64
```

Read back from the same temp DB:

```
audit_rows_after_no_operator: 0
revoked_at: null
```

An empty `--operator ""` is treated as absent (test `(a) refuses when --operator is present but empty`), and a missing target without an operator also refuses before any lookup (test `(a) refuses before touching the database when the target does not exist`).

## 2. Cursor HMAC: the L3.3 helper, no fork

Before (base, `app/src/mcp/tools.ts:150-157`):

```ts
const a = Buffer.from(signature);
const b = Buffer.from(expected);
if (a.length !== b.length || !timingSafeEqual(a, b)) {
  throw new ToolError('invalid_cursor', 'cursor is not a valid continuation token');
}
```

After (commit `9d2d272`, `app/src/mcp/tools.ts:151-160`):

```ts
const expected = createHmac('sha256', process.env.MCP_TOKEN_PEPPER ?? '')
  .update(`cursor-v1.${leadId}`)
  .digest('base64url');
// constantTimeEqual hashes both sides to fixed 32-byte digests before
// timingSafeEqual, so a wrong-length signature costs the same work and no
// length check can short-circuit the comparison.
if (!constantTimeEqual(signature, expected)) {
  throw new ToolError('invalid_cursor', 'cursor is not a valid continuation token');
}
```

The helper is L3.3's, used verbatim: `app/src/mcp/secret.ts:31` — `constantTimeEqual(provided, expected)` SHA-256-hashes both sides to two fixed 32-byte digests and calls `timingSafeEqual` on those, so the length precondition cannot short-circuit and a wrong-length signature costs the same work as a wrong-value one. `timingSafeEqual` is no longer imported by `tools.ts` (`:15`), and there is no second comparator in this lane.

## 3. Four proofs (red before, green after)

Command for the test evidence (run from `app/`):

```
npx vitest run --config vitest.mcp.config.ts tests/mcp/mcp.cli-revoke.test.ts tests/mcp/mcp.cursor-timing.test.ts
```

**Red before** (source stashed to the L3.3 merge, final tests in place): 12 failed | 1 passed (13). Representative assertions:

```
× (a) refuses a revoke without an operator and writes nothing
AssertionError: expected +0 not to be +0 // Object.is equality
× (b) revokes with an operator and writes exactly one audit row naming it
AssertionError: expected [] to have a length of 1 but got +0
× accepts a valid cursor through the helper
AssertionError: expected "vi.fn()" to be called 1 times, but got 0 times
× rejects a wrong-length signature through the helper (no length early-return)
AssertionError: expected "vi.fn()" to be called 1 times, but got 0 times
Test Files  2 failed (2)
     Tests  12 failed | 1 passed (13)
```

The one passing test was the `list` regression (it never depended on the fix).

### (a) Revoke without an operator refuses and writes nothing

Green, unit tests (`app/tests/mcp/mcp.cli-revoke.test.ts`): `(a) refuses a revoke without an operator and writes nothing`, `(a) refuses when --operator is present but empty`, `(a) refuses before touching the database when the target does not exist` — all pass. The end-to-end demo above shows exit 64, the refusal text, `audit_rows_after_no_operator: 0` and `revoked_at: null`.

### (b) Revoke with an operator writes exactly one audit row naming that operator

Green unit tests: `(b) revokes with an operator and writes exactly one audit row naming it`, `(b) accepts the deliberate MCP_OPERATOR_ID fallback and records its source`, `(b) revokes by prefix and audits the resolved credential id`, `(b) refuses an ambiguous prefix instead of revoking a batch unattributed` — all pass. End-to-end demo (same temp DB, second invocation):

```
$ DATABASE_PATH=/tmp/l331-demo/test.db node --import tsx scripts/mcp-credential.ts revoke 1 --operator op-demo --reason "vendor compromise"
revoked credential 1 at 2026-12-12 06:24:29
$ echo $?
0

audit_row_count: 1
audit_row: {
  "id": 1,
  "occurred_at": "2026-12-12T06:24:29.807Z",
  "actor_type": "operator",
  "actor_id": "op-demo",
  "action": "mcp.cli.credential.revoke",
  "target_type": "credential",
  "target_id": "1",
  "outcome": "success",
  "refusal_reason": null,
  "details": "{\"already_revoked\":false,\"reason\":\"vendor compromise\",\"via\":\"id\",\"operator_source\":\"flag\"}"
}
credential_revoked_by: operator:op-demo | revoked_reason: vendor compromise
```

Exactly one row; it names the operator and carries the reason. The env path is recorded with `operator_source: 'env'` and the env value as `actor_id`.

### (c) Cursor: valid accepted, tampered and wrong-length rejected, all through the helper

`app/tests/mcp/mcp.cursor-timing.test.ts` spies on the `secret.js` export that `tools.ts` imports (delegating to the real implementation) and asserts the call, not the timing. Green (verbose run):

```
✓ tests/mcp/mcp.cursor-timing.test.ts > L3.3.1 MCP cursor HMAC comparison > accepts a valid cursor through the helper
✓ tests/mcp/mcp.cursor-timing.test.ts > L3.3.1 MCP cursor HMAC comparison > rejects a tampered cursor through the helper
✓ tests/mcp/mcp.cursor-timing.test.ts > L3.3.1 MCP cursor HMAC comparison > rejects a wrong-length signature through the helper (no length early-return)
```

What each case asserts:

- valid cursor: the helper is called once with `provided === expected` (the valid signature) and the next page returns;
- tampered cursor (same length, one character changed): helper called once with `provided !== expected`, real helper returns false, tool returns `invalid_cursor`;
- wrong-length signature (one character shorter): helper still called once with `provided.length === expected.length - 1`, real helper returns false, tool returns `invalid_cursor` — the assertion the old length early-return could not satisfy, because that path never reached the comparator.

Red output for the same three tests was the spy never being called (`expected "vi.fn()" to be called 1 times, but got 0 times`), which is what the length early-return produced.

### (d) No secret or token material in any audit row

Green unit tests: `(d) writes no token material when the operator is recorded` and `(d) redacts a credential token pasted into the reason` — both pass. The demo scan of the real audit row:

```
contains_token_hash: false
contains_reason: true
```

The redaction test passes the live token inside `--reason` and asserts the audit row and `mcp_credentials.revoked_reason` contain neither the token nor its 12-char prefix, and that the stored reason is `[redacted]`; the normal `(b)` reason stays verbatim.

## 4. Compile evidence

```
$ npx tsc --noEmit -p tsconfig.json;     echo $?  → 0
$ npx tsc --noEmit -p tsconfig.server.json; echo $?  → 0
```

Both exit 0 on the final tree (and before this lane's edits).

## 5. MCP suite result

```
$ npx vitest run --config vitest.mcp.config.ts
Test Files  6 passed (6)
     Tests  72 passed (72)
```

This includes L3.3's admin-hardening suite (helper spy, admin audit rows, no secret in rows, cross-tenant) and the L3.2 contract/credentials suites, so the `tools.ts` and `audit.ts` changes did not regress them. The two new files alone: 13/13 passing (12 failing | 1 passing on red, as quoted above).

## 6. Commit

- `9d2d2726f01d04ae8b898ecf88262762a33192e1` — fix: CLI operator gate + audit, cursor through `constantTimeEqual`, two new test files.
- `808340f` — merge of L3.3 (`3c15581` hardening, `29a3aa3` report) as the lane base; it supplies the helper and the audit writer this lane reuses.
- `git log --oneline origin/transform/main..HEAD` shows the merge and this commit; the report is the docs-only follow-up.

**No push, no force-push, no remote change.** Push owed to parent.

## 7. Residual notes and deliberate changes

- An ambiguous prefix now refuses instead of revoking every match. That is a behaviour change from the old CLI, made so a batch revocation cannot produce one row for several credentials; a unique prefix behaves as before.
- A refused row for an unresolved target records the operator-supplied lookup key in `target_id` (it is not a credential id when nothing matched); every success row carries the resolved credential id.
- The reason is stored verbatim unless it contains the credential's public token prefix, in which case it becomes `[redacted]` in both the audit row and the credential row.
- The HTTP admin surface is unchanged from L3.3; this lane adds the CLI path and the cursor comparison only.
- No secret or token appears in code, tests, logs or audit rows; the demo credential lives only in a temp DB under `/tmp` and the repo.