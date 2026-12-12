# L9.10 evidence report — closing the three KNOWN_VIOLATIONS

Lane: `transform/L9.10` · worktree `work/leadjin/lane-L9.10` · base `origin/main` `e18d069` · merge `transform/L9.9` `aa97147` · fix commits `8058c6a019cf27a40369bb2f0b9e8752c39307e4` and `8fb05d0f37741dc2e8182bdb22d47b1a84183151` (this report is a follow-up commit).

Verdict: all three findings closed. Guard reports `knownViolations=0 currentViolations=0` with the check still asserting emptiness (10/10). Six proofs green in both `NODE_ENV=test` and `NODE_ENV=production`. Both `tsc --noEmit` configs exit 0. Committed locally, **not pushed — push owed to parent**.

## 1. Cross-tenant reply classification (`POST /api/classify-reply`)

**Before** — `server.ts` at base (`git show HEAD~1:app/server.ts` L7742-7745, route begins ~L7686):

```ts
    if (options?.lead_id) {
      try {
        await processReplyReceived(options.lead_id, result, emailBody);
        (result as any).intelligenceHub = { processed: true, lead_id: options.lead_id };
      } catch (ihError: any) {
```

`options.lead_id` came straight from the request body into `processReplyReceived`, which writes `updateLeadIntelligence`/`trackRelationship`/`advanceLeadStage` on that lead with no ownership check. Any authenticated caller could mutate another tenant's lead (and trigger a model call on it).

**After** — `app/server.ts` L7710-7719, with the two downstream uses at L7735 and L7767-7768:

```ts
  // A lead id from the request body is only ever processed when it belongs to
  // the caller. Resolve it through the caller's own scope before any
  // classification or write: a foreign id is indistinguishable from a missing
  // one (same 404 and body) and is never read, sent to the model, or written.
  // Normalize once: the id may arrive as a JSON number, and the pipeline and
  // the response must carry the same canonical TEXT lead id.
  const requestedLeadId = options?.lead_id != null ? String(options.lead_id) : undefined;
  if (requestedLeadId) {
    if (!ownedLead(db, requestedLeadId, user.id)) {
      return replyOnce(res)(404, { error: "Lead not found" });
    }
  }
```

```ts
    lead_id: requestedLeadId
...
    if (requestedLeadId) {
      try {
        await processReplyReceived(requestedLeadId, result, emailBody);
        (result as any).intelligenceHub = { processed: true, lead_id: requestedLeadId };
```

**Shape chosen and why:** keep the parameter path (it is the reply correlation this endpoint exists for and the processing genuinely needs the lead), but gate it on the caller's scope before the API-key resolution and before any model call or write. A foreign id returns the same 404 and body as a missing id — the caller cannot distinguish "not yours" from "not there", and no work happens on a foreign id. The codebase's `ownedLead(db, leadId, userId)` helper (`src/services/tenantScope.ts`) is reused rather than a new filter.

**Proofs (a) and (b):** foreign lead → 404, lead row byte-identical to a snapshot before the call, and the caller's own lead still processes with `intelligenceHub.processed === true`.

**Variant probe (one-off, not committed) — found a second edge in the same site.** Feeding valid variants through the public entry point caught that a JSON *numeric* `lead_id` returned `200` with `intelligenceHub.processed: true` but wrote nothing: the ownership gate stringified the id while the pipeline and the response used the raw number, so the Intelligence Hub's `WHERE lead_id = ?` matched no row. Red: numeric own lead → response `{processed: true, lead_id: 4243}` and the lead row unchanged. Fix: normalize once (`requestedLeadId`) before the gate and pass that canonical string to `processReplyReceived`, `classifyOptions.lead_id`, and the response (commit `8fb05d0`). Green: the same probe 6/6 — numeric foreign id 404 with no write/model call, numeric own id 200 with the row updated and the canonical string echoed, nonexistent numeric 404 with the same body, caller with no leads 404 and no writes, WhatsApp correct token 200 vs wrong token/wrong mode/empty token 403, and a founder seeding twice returns 200 without duplicating rows. The permanent regression is inside harness test (b) (numeric own-lead positive control); the harness still reports 5/5 in both environments.

## 2. WhatsApp webhook verify-token compare

**Before** — base `server.ts` L6849:

```ts
  if (mode === 'subscribe' && token === expectedToken) {
```

Non-constant-time string equality on the webhook verify token.

**After** — `app/server.ts` L6859, with a SHA-256 helper at L410-413 and the MCP helper imported at L99-100:

```ts
  if (mode === 'subscribe' && safeEqualHex(sha256Hex(token), sha256Hex(expectedToken))) {
```

```ts
function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
```

**Shape chosen and why:** reuse the codebase's `safeEqualHex` from `src/mcp/credentials.ts` (hex buffers, length check, then `timingSafeEqual`) — no second implementation forked. It takes hex, so both operands are SHA-256 hex: fixed-length 32-byte digests, so the comparison is length-invariant and reveals neither token length nor prefix. This mirrors the L3.3 `constantTimeEqual` contract (hash both sides, `timingSafeEqual`). A `safeSecretEqual` already existed in `server.ts` but compares plain strings via SHA-256 of both; `safeEqualHex` is the MCP module's own timing-safe hex comparator, so it is the one the codebase points at.

**Proof (c):** spy on `safeEqualHex` through the module; the WhatsApp subscribe callback must invoke it exactly once with `sha256Hex('harness-wa-verify-token')` on both sides. Asserted by spy, not by timing.

## 3. NODE_ENV branch inside the seed privilege predicate (`POST /api/test/seed`)

**Before** — base `server.ts` L6119-6121:

```ts
  if (process.env.NODE_ENV === 'production' && !isFounder) {
    return replyOnce(res)(403, { error: "Only founder can seed in production" });
  }
```

The effect: in any non-production mode the route was open to every authenticated caller — and CI now runs the service in test mode (`e18d069`), so the destructive seed (deletes the caller's leads/email queue/invoices/bookings, inserts the 10-lead Vision 2030 case study) was available to any authenticated user in CI.

**After** — `app/server.ts` L6119-6121, immediately after `requireAuth`:

```ts
  if (!isFounder) {
    return replyOnce(res)(403, { error: "Only founder can seed" });
  }
```

**Shape chosen and why:** the environment must never widen a privilege gate, so the gate is now unconditional and `NODE_ENV` appears nowhere in the predicate. No new env flag was added: the seed is an operator action, production is deliberately not auto-seeded (`src/services/firstBootSeed.ts`), and nothing in the repo calls the route outside a founder/operator path. If a local-development affordance is ever genuinely needed, it must be an explicit flag defaulting off, never set in CI or production — it is not needed here, so adding one would have re-opened the hole through a different door.

**Proof (d):** two runs (`NODE_ENV=test` and `NODE_ENV=production`): a non-founder gets 403 `{ error: "Only founder can seed" }` and the DB is unchanged; the founder gets 200 and the 10 leads are inserted.

**Harness note (fixture-only):** `/api/classify-reply` selects `users.full_name`, which no schema or migration defines, so a fresh DB 500s before the handler. The harness applies `ALTER TABLE users ADD COLUMN full_name TEXT` in `beforeAll` to its throwaway temp DB only. **App migrations are untouched** — this is a pre-existing schema gap unrelated to L9.10 and should be a separate ticket.

## 4. The guard (proof e)

`app/tests/security-invariants.test.ts` (L9.9) carried three entries in `KNOWN_VIOLATIONS`: `tenantScope:POST /api/classify-reply:leads`, `secretEquality:server.ts:6849`, `nodeEnvPrivilege:server.ts:6119`. Each was fixed at the source, then its entry deleted. The ratchet still fails on a stale entry or a growth, so the list cannot rot.

The list is now empty, and emptiness is itself an assertion that stays true — not a deleted check:

```ts
it('KNOWN_VIOLATIONS is empty, and the ratchet stays armed for any future violation', () => {
  expect(KNOWN_VIOLATIONS, 'KNOWN_VIOLATIONS must stay empty once fixed').toEqual([]);
  expect(unknownViolations(allViolations())).toEqual([]);
});
```

With zero known ids, any current violation is "grown" and the ratchet test fails — the check remains armed. **Arming proof (temporary edit, reverted before commit):** restoring the old `process.env.NODE_ENV === 'production' && !isFounder` gate made the guard fail 3 tests with `currentViolations=1 (nodeEnvPrivilege=1)`; the final tree is green.

Final guard output (`vitest.security-invariants.config.ts`, 10/10):

```
[security-invariants] routesChecked=273 adminRoutes=5 tenantTouchingRoutes=88 allowlistEntries=14 allowlistedRoutes=10 knownViolations=0 currentViolations=0 (admin=0 tenant=0 secretEquality=0 nodeEnvPrivilege=0)
```

## 5. Proofs (a)-(f): red before / green after

Harness: `app/tests/l9-10-security-fixes.test.ts` + `app/vitest.l9-10.config.ts`. It boots the real app in-process (no listener, no port, no live DB) on a throwaway temp file DB with `DATABASE_PATH`/`FOUNDER_EMAIL`/`WHATSAPP_WEBHOOK_VERIFY_TOKEN` test-only values, mocks only the generative client, and runs the production routes otherwise.

| Proof | Red before (old code) | Green after (fixed code) |
|---|---|---|
| (a) foreign lead → 404, no mutation | `× foreign lead must be refused: expected 200 to be 404` | `Tests  5 passed (5)` in `NODE_ENV=test` **and** `NODE_ENV=production`; lead row unchanged vs snapshot; own lead still 200 |
| (b) own lead still processes (positive control) | passed (2 passed in red) | `Tests  5 passed (5)` both envs; `intelligenceHub.processed === true` |
| (c) verify compare via timing-safe helper (spy) | `× expected vi.fn() to be called 1 times, but got 0 times` | `Tests  5 passed (5)` both envs; `safeEqualHex` called once with `sha256Hex('harness-wa-verify-token')` both sides |
| (d) non-founder refused in test **and** production; founder succeeds | `× non-founder must be refused: expected 200 to be 403` (test run) | `Tests  5 passed (5)` in both envs: non-founder 403 + no mutation; founder 200 + 10 leads |
| (e) guard zero known violations, check intact | guard carried 3 entries; arming edit gave `currentViolations=1 (nodeEnvPrivilege=1)` and failed 3 tests | `knownViolations=0 currentViolations=0`; 10/10 incl. the explicit emptiness test |
| (f) both `tsc --noEmit` configs | intermediate broken seed patch gave TS1135 at `server.ts:6120` (syntax repair needed) | `npm run lint` (tsconfig.json) exit 0; `npm run build:server -- --noEmit` (tsconfig.server.json) exit 0 |

Red-before harness output (before the three fixes, after the `full_name` fixture):

```
 - × foreign lead must be refused: expected 200 to be 404
 - × expected vi.fn() to be called 1 times, but got 0 times
 - × non-founder must be refused: expected 200 to be 403
 Tests  3 failed | 2 passed (5)
```

Green-after (both environments):

```
 $ NODE_ENV=test        ./node_modules/.bin/vitest run --config vitest.l9-10.config.ts   → Tests 5 passed (5)
 $ NODE_ENV=production  ./node_modules/.bin/vitest run --config vitest.l9-10.config.ts   → Tests 5 passed (5)
```

## 6. Type checks (proof f)

```
$ npm run lint                                   # tsc --noEmit (tsconfig.json)
> react-example@0.0.0 lint
> tsc --noEmit
EXIT: 0

$ npm run build:server -- --noEmit                # tsc --project tsconfig.server.json --noEmit
EXIT: 0
```

Both configs exit 0 with the lane's changes in place.

## 7. Harness and environment discipline

- Real app booted in-process (`LEADJIN_NO_LISTEN` path used by the export); temp file DB per run via `mkdtempSync`; no port, no server on 3001, no live DB, no real send/provider call.
- Only the generative client is mocked (canned JSON through the real module's exports); everything else is production code.
- No secret in code, tests, or output; harness env values are test-only placeholders.
- `users.full_name` fixture-only ALTER — app migrations untouched.
- No test weakened: the three harness assertions exercise the fixed paths, and the guard keeps its ratchet plus the new emptiness assertion.

## 8. Commit and handoff

- Fix commit 1: `8058c6a019cf27a40369bb2f0b9e8752c39307e4` — `fix(security): L9.10 close three invariant violations` (4 files: `app/server.ts`, `app/tests/security-invariants.test.ts`, `app/tests/l9-10-security-fixes.test.ts`, `app/vitest.l9-10.config.ts`).
- Fix commit 2: `8fb05d0f37741dc2e8182bdb22d47b1a84183151` — `fix(security): normalize classify lead_id to TEXT before processing` (`app/server.ts` + harness positive control).
- This report is committed as a follow-up commit on `transform/L9.10`.
- Branch is ahead of `origin/main` by 7 commits (L9.9's two, merge `aa97147`, the two fixes, this report). **Push owed to parent — do not push from this lane.**