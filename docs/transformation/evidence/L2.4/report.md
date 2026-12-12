# L2.4 — one gate in front of every outbound email

Branch: `transform/L2.4` (from `origin/transform/main` `fde63a7`)
Worktree: `/home/euphoria/euphoria-v2/work/leadjin/lane-L2.4`
Code commit: `b29b8b9` (`fix(L2.4): gate every outbound email behind opt-out, suppression and PDPL`)

## Result

Every outbound email path in the LeadJin app now passes one gate before a
transport is constructed or called. The gate runs, in this contractual order:

1. the tenant's opt-out list, matched by HMAC-SHA256(normalized address)
2. the address-keyed suppression list and the lead's `do_not_contact` flag
3. the PDPL send gate

A refusal is a typed, named result (`EmailSendDenial`) that the caller logs and
persists as a distinct queue status. It is never a silent skip and never a
thrown error from the queue path. A transport is never called for a refused
address. A clean address still sends (positive control).

No real email was sent, no real credentials were used, and no server, live DB
or public port was touched. Tests use stub transports and in-memory/temp DBs.

## Send entry points found

All send paths in `app/` were enumerated with grep for `sendViaAgentMail`,
`.sendMail(`, `messages.send(` and `assertSendable`. Every one is now behind
the gate.

| # | Entry point | File:line (after change) | How it is gated |
|---|---|---|---|
| 1 | Queue worker — system mail, SMTP transport | `app/server.ts:4883` (transport at `:4887`) | `sendQueueRow` (`app/src/services/emailSend.ts:96`); system loop passes `pdpl:'skip'` only because transactional system mail has no outreach_basis row; opt-out + suppression still run |
| 2 | Queue worker — system mail, AgentMail transport | `app/server.ts:4883` (transport at `:4896`) | same `sendQueueRow`; AgentMail is only reachable through it |
| 3 | Queue worker — user mail, Gmail API | `app/server.ts:5067` (transport at `:5083`) | pre-gate at `:4946` blocks before Ramadan/approval/send-guard holds; `sendQueueRow` gates again immediately before the transport |
| 4 | Queue worker — user mail, SMTP fallback | `app/server.ts:5067` (transport at `:5071`) | same double gate |
| 5 | Connection-test send (`/api/auth/google/test`) | `app/server.ts:5262` (send at `:5297`) | full gate with `pdpl:'skip'` (self-test to the account owner has no outreach basis); opt-out and suppression still apply; refusal returns 403 with `code`/`reason` and logs `EMAIL_SUPPRESSED` |
| 6 | Queue enqueue (`/api/email/queue`, incl. follow-ups) | `app/server.ts:5665` | full gate with `pdpl:'apply'` before any row is inserted; refusal returns 409 `address_blocked` and writes no row, so the worker never sees mail it would block later |
| 7 | Artisan outreach send (`/outreach/send`) | `app/src/services/artisanRoutes.ts:204` | full gate with `pdpl:'apply'` before the `outreach_messages` insert; refusal returns 403 with `code`/`reason` and logs `EMAIL_SUPPRESSED` |

The transport implementation `app/src/services/agentmailTransport.ts` is not a
caller: its only production caller is the `sendAgentMail` lambda inside
`sendQueueRow` (`app/src/services/emailSend.ts`), which is unreachable without
passing the gate. The email-ladder worker is `processEmailQueue` in
`app/server.ts`, covered by rows 1–4.

## The gate

`app/src/services/emailSendGate.ts`:

- `assertEmailSendable(db, input)` — pure read-only gate. Returns
  `{ok:true}` or a typed `EmailSendDenial` with `code`, `source`, `reason` and
  the `queueStatus` to write.
- `isEmailSendDenial(check)` — type guard used by every caller.
- `blockQueueRow(db, emailQueueId, denial, path)` — inserts one
  `email_events` row (`blocked_by_optout`, `blocked_by_suppression` or
  `blocked_by_pdpl`) and updates `email_queue.status` to the denial's
  `queueStatus`.
- `resolveTenantId(db, userId)` — resolves the caller's `client_workspaces.id`
  from `user_id`.

`app/src/services/emailSend.ts`:

- `sendQueueRow(db, row, options)` — the single choke point. Resolves the
  tenant, runs the gate, and on refusal calls `blockQueueRow` and returns
  `{status:'blocked', denial}` without constructing/calling a transport. On
  allow it dispatches exactly one transport, marks `SENT`, and logs
  `EMAIL_SENT`.

### Blocked statuses (distinct, never `sent`/`queued`)

| Source | Code | Queue status |
|---|---|---|
| tenant opt-out | `opted_out` | `BLOCKED_OPT_OUT` |
| suppression list | `suppressed` | `BLOCKED_SUPPRESSION` |
| lead do_not_contact | `do_not_contact` | `BLOCKED_DO_NOT_CONTACT` |
| PDPL no basis / withdrawn / channel / purpose / retention / sender / Arabic notice / jurisdiction / reach | `pdpl_*` | `BLOCKED_PDPL` |
| malformed address | `invalid_email` | `BLOCKED_INVALID_EMAIL` |
| missing tenant or missing/short opt-out key | `gate_tenant_missing` / `gate_opt_out_key_missing` | `BLOCKED_GATE_CONFIG` |

The opt-out key is per-deployment (`LEADJIN_OPT_OUT_KEY` in production) and is
passed explicitly by each caller. A missing or short key is a
`BLOCKED_GATE_CONFIG` refusal — fail closed, never a fallback to plain email.
L1.10 stays minimal: only an HMAC-SHA256 hash per tenant is stored, no plaintext
address.

## Tests

`app/tests/email-send-gate.test.ts` (7 tests, all passing):

- (a) an address on the tenant opt-out list is not sent and its row is
  `BLOCKED_OPT_OUT`
- (b) an address on the suppression list is not sent and its row is
  `BLOCKED_SUPPRESSION`
- (c) a clean address still sends (positive control — the gate is not a
  blanket refusal)
- (d) the check is per tenant: an opt-out for tenant A does not block tenant B
- PDPL no-basis lead is blocked
- opt-out wins over suppression when both apply
- the denial is typed, serializable and loggable, never a silent skip

Every blocked case asserts the transport spy was **not called**, not just that
the return value looked right. The gate order (opt-out → suppression → PDPL)
is asserted directly.

`app/vitest.config.ts` includes the new test in both config blocks.

### Red before the change

With the gate modules absent (the pre-change tree), the suite cannot run and
the server cannot boot because `server.ts` imports the gate:

```
No test files found, exiting with code 1
Error [ERR_MODULE_NOT_FOUND]: Cannot find module '.../app/src/services/emailSendGate.js'
  imported from '.../app/server.ts'
RED_EXIT:1
```

The pre-change defect itself: `assertSendable` in
`app/src/services/suppressionGate.ts` never consulted the L1.10 hashed
`opt_outs` table, so an opted-out address returned `{ok:true}` and the queue
worker sent it.

### Green after the change

```
Test Files  1 passed (1)
      Tests  7 passed (7)
GREEN_EXIT:0
```

Vitest also prints a non-failing teardown warning (`close timed out ... something
prevents Vite server from exiting`) on this run; the process exits 0 and all 7
tests pass. It does not fail the run.

## Type checks

```
npx tsc --noEmit -p tsconfig.server.json   → exit 0, 0 errors
npx tsc --noEmit -p tsconfig.json          → exit 0, 0 errors
```

## Commit / push

- Commit: `b29b8b9` on `transform/L2.4` (6 files, +903/−170).
- **Push owed to parent** — this lane did not push, per the task instruction.
  The parent can fast-forward `origin/transform/main` from this branch or merge
  it.

## Paths not gated

None found among outbound email sends. Explicitly noted boundaries:

- Transactional system mail still passes `pdpl:'skip'` because it has no
  `outreach_basis` row by design; opt-out and suppression are still enforced.
  This is the only intentional PDPL skip, and it is confined to the system
  worker loop and the account-owner connection test.
- WhatsApp/SMS paths are not email and are out of scope for L2.4.
- `agentmailTransport.ts` remains the transport, not a caller; it is only
  reachable through `sendQueueRow`.