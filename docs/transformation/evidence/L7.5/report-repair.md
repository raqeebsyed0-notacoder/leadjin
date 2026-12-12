# L7.5 Repair — Four TS2554 Call Sites

**Workspace:** `/home/euphoria/euphoria-v2/work/leadjin/lane-L7.5`
**Branch:** `transform/L7.5`
**Base (rewire) commit:** `76f7308` — L7.5 rewrite of whatsappService, agentmailTransport, jinTelegram
**Repair commit:** `b2a803e` — L7.5 repair: tenant-aware args for rewired mail/CRM/publisher calls
**Date:** 2026-12-12
**Push:** none. Push owed to parent.

The rewire commit changed the signatures of `sendViaAgentMail`, `crmStatus`,
`publisherStatus` and `decryptSecret` to take `db` + `tenantId` (and the
integration for decrypt), but four call sites still used the old signatures.
`tsc` reported four `TS2554: Expected N arguments, but got 1` errors. The
child's "no new errors introduced" claim was false; this repair fixes all four
and adds the test registration/fixture work the offline credential suite needs
to run green.

## Sites fixed

### 1. `app/server.ts:4851` — AgentMail system send (EmailWorker)

Signature read: `sendViaAgentMail(db: Database.Database, tenantId: number,
input: AgentMailSendInput): Promise<AgentMailSendResult>` in
`app/src/services/agentmailTransport.ts:78`.

Before (`76f7308:4851`):

```ts
        const sent = await sendViaAgentMail({
```

After (`b2a803e:4851`):

```ts
        const sent = await sendViaAgentMail(db, Number(email.user_id), {
```

Tenant source: `email_queue.user_id` of the queued system email. The
`processEmailQueue` background worker has no HTTP request context; the queue row
is scoped to the account, and this codebase treats `user.id` as the tenant
(`app/server.ts:8473`: "scopes rows to the authenticated user (user.id =
tenant)"). The module exports no no-tenant sender (`agentMailConfigured`,
`agentMailHasCredential`, `sendViaAgentMail`), and the row supplies the tenant,
so no tenant constant was invented and no no-tenant helper was faked.

### 2. `app/server.ts:9257` — `GET /api/crm/status`

Signature read: `crmStatus(db: Database.Database, tenantId: number):
CrmStatus[]` in `app/src/services/crmSync.ts:33`.

Before (`76f7308:9257`):

```ts
  res.json({ adapters: crmStatus(process.env) });
```

After (`b2a803e:9257`):

```ts
  res.json({ adapters: crmStatus(db, Number(user.id)) });
```

Tenant source: the authenticated caller from `requireAuth(req, res)` in the
route; `user.id` is the tenant (same `app/server.ts:8473` rule).

### 3. `app/server.ts:9289` — `GET /api/social/posts`

Signature read: `publisherStatus(db: Db, tenantId: number): { publisher:
'postiz'; status: 'ready' | 'unconfigured'; reason: string }` in
`app/src/services/socialPosting.ts:32`.

Before (`76f7308:9289`):

```ts
    publisher: publisherStatus(process.env),
```

After (`b2a803e:9289`):

```ts
    publisher: publisherStatus(db, Number(user.id)),
```

Tenant source: the authenticated caller from `requireAuth(req, res)` in the
same route; `user.id` is the tenant.

### 4. `app/tests/credential-isolation.test.ts:198` — encryption-at-rest round trip

Signature read: `decryptSecret(payload: string, tenantId: number, integration:
Integration): string` in
`app/src/services/integrationCredentials.ts:120`.

Before (`76f7308:198`):

```ts
      const dec = decryptSecret(enc);
```

After (`b2a803e:198`):

```ts
      const dec = decryptSecret(enc, TEST_TENANT_A, 'telegram');
```

Tenant source: the test file's explicit `TEST_TENANT_A = 1`, the tenant whose
telegram credential fixture is installed in the same `telegram` describe; the
secret under test is a Telegram bot token. No no-tenant decrypt helper exists
(the only definition and its internal `resolveCredential` call are the only
call sites), so the fixture tenant is the tenant-aware argument. It is declared
at the top of the test file, not invented at the call.

## Test fixture correction (not a weakening)

The telegram fixture used a fake envelope (`v1:iv:tag:base64(plaintext)` with a
placeholder `tag`, not a 16-byte GCM auth tag), so AES-GCM decryption failed
with `Invalid authentication tag length` and `activeToken` returned null. The
fixture now uses `encryptSecret('bot-token-A')` — real AES-256-GCM ciphertext. Assertions are
unchanged: tenant A has telegram, tenant B does not, `activeToken` returns the
token for A and null for B, and the missing-credential error still names tenant
and integration. This corrects the fixture to real encryption; it does not
remove or relax any assertion.

## Test registration and offline secret

The new test was in no Vitest `include` list, so the required command reported
`No test files found` (exit 1). It was added to both the default and isolated
include lists in `app/vitest.config.ts`.

The module reads `LEADJIN_ADMIN_SECRET` at import time. The test now imports the
repo's existing test-only helper `app/tests/admin-secret.ts`, which fills the
fallback only when the environment variable is unset; a real exported secret
still wins. No new secret value was introduced, and the helper's dummy value is
the repository's pre-existing test-only constant.

## Verification

Run from `app/` (the directory containing `tsconfig.json`), using the project's
pinned toolchain (`app/package.json`: `typescript ~5.8.2`; installed 5.8.3).

### `npx tsc --noEmit -p tsconfig.json`

Full output (zero lines; nothing was printed):

```

```

Exit code: `0`. Line count: `0`.

### `npx tsc --noEmit -p tsconfig.server.json`

Full output (zero lines; nothing was printed):

```

```

Exit code: `0`. Line count: `0`.

### Reproduction note on toolchain/cwd

The lane root has no `tsconfig.json`, so the command must run from `app/`.
Invoking `-p app/tsconfig.json` from the lane root instead resolves the root
`node_modules` TypeScript 7.0.2, which reports 11 pre-existing frontend/test
errors in files no commit on this lane touches (`App.tsx`,
`JinEmployeeDashboard.tsx`, `JinWorkingPane.tsx`, `CrmWorkspace.tsx`,
`main.tsx`, `lead-provenance.test.ts`, `privacy-requests.test.ts`). Those are
not introduced by L7.5; the project's own app toolchain (5.8.3) is clean. The
commands above use the app toolchain and are the authoritative ones.

### Credential test

Command: `cd app && npx vitest run tests/credential-isolation.test.ts`

Full output:

```

 RUN  v4.1.2 /home/euphoria/euphoria-v2/work/leadjin/lane-L7.5/app


 Test Files  1 passed (1)
      Tests  13 passed (13)
   Start at  07:09:49
   Duration  1.67s (transform 28ms, setup 0ms, import 41ms, tests 7ms, environment 0ms)

close timed out after 10000ms
Tests closed successfully but something prevents Vite server from exiting
You can try to identify the cause by enabling "hanging-process" reporter. See https://vitest.dev/guide/reporters.html#hanging-process-reporter

```

Exit code: `0`. 13/13 tests passed. The trailing `close timed out` line is
Vitest's teardown warning after the tests closed successfully; it is not a test
failure and the exit code is 0.

## Commit

The fix commit is `b2a803e`. This evidence report was committed separately on
top, so the current `HEAD` is the report commit; the fix stat is:

`git show --stat --oneline HEAD~1`:

```
b2a803e L7.5 repair: tenant-aware args for rewired mail/CRM/publisher calls
 app/server.ts                          | 6 +++---
 app/tests/admin-secret.ts              | 7 ++++++-
 app/tests/credential-isolation.test.ts | 6 +++---
 app/vitest.config.ts                   | 2 ++
 4 files changed, 14 insertions(+), 7 deletions(-)
```

Commit `b2a803e` contains the four call-site fixes, the telegram fixture
correction, the Vitest include registration, and the offline secret fallback.

**No push was performed. Push is owed to the parent.**

## Observed, not changed (out of scope)

`agentMailConfigured()` in `app/src/services/agentmailTransport.ts` still returns
`false` — the rewire replaced the env check with a stub. `resolveMailTransport()`
therefore never selects the AgentMail transport for system mail, so the repaired
`sendViaAgentMail(db, tenant, input)` call is not reached at runtime until that
helper is fixed to resolve the system/founder tenant. This repair intentionally
did not change that helper; it is a separate lane issue.

## Scope / host rules

- Only lane-L7.5 touched.
- No app server started; no public port; no live DB.
- No secret added to code, tests or logs. The test-only fallback is the repo's
  existing `tests/admin-secret.ts` dummy; a real `LEADJIN_ADMIN_SECRET` wins.
- No function renames, no optional parameters to hide a mismatch, no casts.
- No test weakened: the only test change besides the call-site argument is the
  telegram fixture now using real AES-GCM ciphertext, with every original
  assertion retained.