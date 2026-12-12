# L3.2 — LeadJin MCP surface: commit and verification report

Branch: `transform/L3.2` · Worktree: `/home/euphoria/euphoria-v2/work/leadjin/lane-L3.2`
Base after merge: `origin/transform/main` at `3c1a977` (merge result below)
Delivery: ONE commit on top of main, containing the MCP surface, its tests,
its offline vitest config, and this report.
MCP commit SHA: `d472fb35808f8b7df6272b09d9415a4e99024dec`
(`d472fb3 feat(leadjin,mcp): L3.2 MCP surface … proofs: (a) token never
stored plaintext, (b) cross-tenant credential rejected, (c) revoked
credential refused immediately` — verified via `git show --stat --oneline HEAD`.)
This SHA line was written into the on-disk report after that commit, since
a commit cannot contain its own SHA; it is the one-file follow-up owed
alongside the push.

push owed to parent.

## Merge result against main

- Started 57 commits behind `origin/transform/main`, 0 ahead; 2 modified
  files (`app/server.ts`, `app/tsconfig.server.json`) and 12 untracked MCP
  files already on disk from the interrupted child. Nothing was rewritten
  from scratch; every dirty file was read first.
- `git fetch origin && git merge origin/transform/main`: because the branch
  had no commits of its own, this was a **fast-forward** (`6986aa7..3c1a977`,
  85 files). The dirty MCP work was stashed (`git stash push -u`), the
  fast-forward applied, then `git stash pop` auto-merged `app/server.ts`
  cleanly — **0 conflicts**, no conflict markers, MCP mount preserved at
  `app.use('/api/mcp', …)` with main's server.ts changes intact around it.

## Files added and their roles

| File | Role |
|---|---|
| `app/src/mcp/types.ts` | Shared JSON-RPC 2.0 / tool / scope types for the surface. |
| `app/src/mcp/schema.ts` | Dependency-free JSON Schema validator for the exact keyword subset the contracts use (type, properties, required, additionalProperties, enum, bounds, pattern, items, $ref). |
| `app/src/mcp/tools.ts` | Declarative tool registry — single source of truth: `list_leads`, `get_lead`, `search_leads` (read-only, tenant-scoped queries, HMAC-signed cursors). `tools/list` serialises these same objects. |
| `app/src/mcp/credentials.ts` | Hashed credentials: 256-bit CSPRNG bearer tokens stored only as HMAC-SHA256 (`token_hash`) + short public prefix; bound to one (user, workspace); verification re-checks the binding on every call; no cache, so revocation is immediate; idempotent revoke. |
| `app/src/mcp/jsonrpc.ts` | Protocol dispatcher: `initialize`, `tools/list`, `tools/call`, `ping`; protocol errors vs tool `isError` results; notifications unanswered. |
| `app/src/mcp/router.ts` | HTTP transport mounted at `/api/mcp`: credential auth on every route except operator revoke, `GET /credentials/me`, `POST /credentials/self-revoke`, `POST /admin/credentials/:id/revoke` (admin-secret authenticated). |
| `app/src/mcp/app.ts` | Minimal Express app carrying only the MCP router (test harness / embedding). |
| `app/scripts/mcp-credential.ts` | Operator CLI: `issue` (token printed once), `list`, `revoke`. Never prints hashes. |
| `app/tests/mcp/helpers.ts` | Hermetic harness: fresh temp SQLite copy of `data/test-gate1.db` per suite, tenant matrices (A/a1, A/a2, B/b1 + mixed-ownership row), supertest in-process. No live DB, no listening port. |
| `app/tests/mcp/mcp.contract.test.ts` | Contract: handshake, tool enumeration/schemas, argument validation, output-schema conformance, pagination/cursor scoping. |
| `app/tests/mcp/mcp.cross-tenant.test.ts` | Cross-tenant isolation end-to-end (proof b). |
| `app/tests/mcp/mcp.credentials.test.ts` | The three credential proofs (a), (b), (c) — added in this pass; they did not exist as explicit tests before. |
| `app/vitest.mcp.config.ts` | Offline config: `include: tests/mcp/**`, no globalSetup, no server. |
| `app/server.ts` (modified) | Mounts `createMcpRouter({ db, adminSecret })` at `/api/mcp`. |
| `app/tsconfig.server.json` (modified) | Includes `src/mcp/**` in the server build. |

### Fixes made in this pass (minimal, on top of the interrupted child's work)

1. `app/tests/mcp/helpers.ts` — `mcpNotify` now returns `text`; this was the
   sole `tsconfig.json` error (TS2339 in `mcp.contract.test.ts:50`).
2. `app/src/mcp/credentials.ts` — `listCredentials` used
   `db.prepare(sql).run(userId)` (a `RunResult` has no `.all()`), crashing
   whenever a user filter was given; now `.all(Number(userId))`.
3. `app/src/mcp/router.ts` — the admin-revoke route was registered *after*
   `router.use(authenticate)`, contradicting the documented contract
   ("every route except the admin revoke requires a credential"): an
   operator holding only the admin secret got 401. The route now sits
   before the authenticate middleware; its own secret check is unchanged.

## Compile evidence

```
$ cd app && npx tsc --noEmit -p tsconfig.json;        echo exit:$?
exit:0
$ cd app && npx tsc --noEmit -p tsconfig.server.json; echo exit:$?
exit:0
```

(Both were failing/partial before fix 1: `tsconfig.json` exit 2 with the
single TS2339 above; `tsconfig.server.json` exit 0.)

## Test evidence (offline, no server started)

```
$ cd app && npx vitest run --config vitest.mcp.config.ts
 Test Files  3 passed (3)
      Tests  49 passed (49)
```

Verbose run additionally confirms every named test passes, including:

- Contract (25 tests): handshake, exactly-three-tools enumeration,
  schema accept/reject, `-32602/-32601/-32600` protocol errors, 400/415
  body handling, output-schema conformance, pagination with no
  duplicates/omissions, tampered-cursor rejection.
- Cross-tenant (9 tests): A1 sees exactly its two leads; A1 cannot
  `get_lead` B's row or its own other workspace's row; B1 cannot read the
  mixed-ownership row; search cannot reach another tenant; no tool accepts
  a scope-changing argument; `credentials/me` leaks neither token nor hash.

## The three proofs

**(a) A token is never stored in plaintext** —
`mcp.credentials.test.ts > (a) stores only the hash of a token, never the plaintext token`:
the full `mcp_credentials` row serialised contains no plaintext token;
`token_hash` matches `/^[a-f0-9]{64}$/` and equals `hashToken(token)`;
only a 12-char public prefix is stored. Companion test
`(a) listCredentials returns no secret material and honours the user filter`
asserts no 64-hex hash appears in list output.

**(b) Tenant A's credential is rejected for tenant B's request** —
`mcp.credentials.test.ts > (b) tenant A credential is rejected for tenant B rows`
plus the whole `mcp.cross-tenant.test.ts` suite (notably
`A1 cannot get_lead a row in B workspace (user B)`, where the response
contains neither B's company nor email).

**(c) A revoked credential is refused immediately** — three tests, all with
no sleep and no cache in between:
- `(c) a revoked credential is refused on the very next call (direct revoke)`:
  200 before `revokeCredential`, 401 on the immediate next call,
  `verifyCredential` → `{ ok: false, reason: 'revoked' }`, second revoke
  idempotent with the original timestamp.
- `(c) self-revoke refuses the credential immediately after`.
- `(c) admin revoke needs no MCP credential and refuses the token immediately after`:
  wrong admin secret → 403 and token still works; correct secret with no
  bearer token → 200, next MCP call → 401.

## Host-rule compliance

No server was started in the worktree (tests use supertest's in-process
listener on temp DB copies), no migration ran against any live DB, no
push, no force-push, no secrets in code/tests/logs (the only credential
material in tests is generated per-run in temp databases; the admin secret
in the test file is a literal test-only string, never a real deployment
secret).

## Commit

One commit on `transform/L3.2` whose message names the MCP surface and the
three proofs; verified with `git show --stat --oneline HEAD` (see parent
handoff for the exact SHA).

push owed to parent.
