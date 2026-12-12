# L7.5b — AgentMail selection from the tenant credential

Lane: `transform/L7.5b` (worktree `work/leadjin/lane-L7.5b`)
Base: `fde63a7` (`origin/transform/main`)
Fix commit: `6d7b234` — `fix(leadjin): select AgentMail from the tenant credential in the mail resolver`
Report commit: see `git log` (this file)
Push: **not pushed — push owed to parent**

## Defect

`agentMailConfigured()` answered from the process env only, and the resolver
in `server.ts` called it with no tenant. After L7.5 moved mail credentials to
`integration_credentials`, a tenant that had a mail credential but no
`AGENTMAIL_API_KEY`/`AGENTMAIL_INBOX_ID` read as "no AgentMail": system mail
fell to SMTP (wrong sender) or the queue row was FAILED/503 with no transport.
The per-tenant credential was compiled and written but never selected at
runtime.

## Before / after

Before (`app/src/services/agentmailTransport.ts`, and the local resolver in
`app/server.ts`):

```ts
/** Whether the env system-mail transport is configured (readiness / routing). */
export function agentMailConfigured(): boolean {
  return envConfig() !== null;
}
```

```ts
function resolveMailTransport(): MailTransport {
  if (transporter) return { kind: 'smtp', transporter };
  if (agentMailConfigured()) return { kind: 'agentmail' };
  return null;
}
```

After:

```ts
export function agentMailConfigured(db?: Database.Database, tenantId?: number): boolean {
  if (db !== undefined && tenantId !== undefined) {
    if (resolveMailConfigForTenant(db, tenantId) !== null) return true;
  }
  return envConfig() !== null;
}
```

```ts
export function resolveMailTransport(
  db: Database.Database | undefined,
  tenantId: number | undefined,
  smtpConfigured: boolean,
): MailTransportKind | null {
  if (db !== undefined && tenantId !== undefined) {
    if (resolveMailConfigForTenant(db, tenantId) !== null) return 'agentmail';
  }
  if (smtpConfigured) return 'smtp';
  if (agentMailConfigured(db, tenantId)) return 'agentmail';
  return null;
}
```

Both call sites now thread the tenant: `POST /api/auth/forgot` passes
`db, user.id`, and the email worker passes `db, Number(email.user_id)`.
The old local resolver and its `MailTransport` union are gone; the worker
branches on the returned kind (`'smtp' | 'agentmail' | null`).

Precedence: tenant credential → SMTP → process env default → null. A tenant
credential beats SMTP because the send path would use that credential anyway;
SMTP would silently mail from a different sender. A tenant row that exists
but is incomplete or undecryptable **throws** (`not_configured` /
`CredentialDecryptionError`) rather than returning null, so the queue row
fails closed instead of falling through to another mailbox.

## Credential source used

The same call the send path uses — `resolveCredential(db, tenantId, 'mail',
{ provider })` for providers `agentmail` then `default` — reading the
AES-256-GCM ciphertext from `integration_credentials` and decrypting it with
the key derived from `LEADJIN_ADMIN_SECRET` (`keyDerivation`). Nothing is
read from `process.env` for the tenant case; the env default is consulted
only when the tenant has no mail row. No secret is logged, asserted, or
written to the report or tests (tests use dummy values and a local stub).

## Red before the fix

`npx vitest run tests/mail-tenant-resolution.test.ts` against the seam that
preserved base behavior (env-only predicate, no tenant consulted):

```
 FAIL  tests/mail-tenant-resolution.test.ts > resolveMailTransport: the tenant credential selects AgentMail > selects agentmail when the tenant holds the credential, with no env key and no SMTP
AssertionError: expected null to be 'agentmail' // Object.is equality
 FAIL  ... > prefers the tenant credential over a configured SMTP server
AssertionError: expected 'smtp' to be 'agentmail' // Object.is equality
 FAIL  ... > accepts the provider default row as the tenant mail credential
AssertionError: expected null to be 'agentmail' // Object.is equality
 FAIL  ... > fails closed on an incomplete tenant row instead of sending through another mailbox
AssertionError: expected [Function] to throw an error
 Test Files  1 failed (1)
      Tests  4 failed | 3 passed (7)
```

Exit code 1. The three passing tests were the absent-credential and SMTP/env
fallback cases — the defect was exactly the tenant-credential-present case.

## Green after the fix

```
 Test Files  2 passed (2)
      Tests  10 passed (10)
```

(`tests/mail-tenant-resolution.test.ts` 7/7, including the required pair:
credential present → `agentmail`; credential absent with no env/SMTP → `null`.
Plus `tests/agentmail-worker.test.ts` 3/3, including a new end-to-end case:
a real server with no `AGENTMAIL_*` and no SMTP, one tenant mail credential
pointing at a local stub, password reset → the stub receives
`POST /v0/inboxes/tenant-inbox/messages/send` and the queue row fails only
with the stub's 400 `validation_error`.)

## Type-check

```
npx tsc --noEmit -p tsconfig.json        → exit 0 (no output)
npx tsc --noEmit -p tsconfig.server.json → exit 0 (no output)
```

## Credential suite

```
npx vitest run tests/credential-isolation.test.ts
Test Files  1 passed (1)
     Tests  13 passed (13)
```

Exit 0.

## Files changed

- `app/src/services/agentmailTransport.ts` — tenant-aware `agentMailConfigured`,
  new exported `resolveMailTransport`, `agentMailHasCredential` now delegates
  to the same resolver, header doc corrected.
- `app/server.ts` — import the resolver; forgot-password gate and email worker
  pass the tenant; removed the local env-only resolver/union; dashboard status
  comment notes it is process-default (global endpoint, no tenant in scope).
- `app/tests/mail-tenant-resolution.test.ts` — new selection tests (7).
- `app/tests/agentmail-worker.test.ts` — new end-to-end tenant-credential test.
- `app/vitest.config.ts` — register the new test in the default include list.

## Notes / limits

- No server was started by this lane, no public port, no live DB, no real
  send; the e2e test uses a local stub and a throwaway DB on an ephemeral
  port, and the stub answers 400 so nothing reaches AgentMail.
- The global `/api/admin/dashboard` env block has no tenant by construction;
  it still reports the process default, with a comment saying so.
- Push is owed to the parent (this lane does not push).