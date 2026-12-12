# L2.7 — LeadJin outbound deliverability: headers, bounce/complaint suppression, bounded soft bounces

Status: **green**, committed on `transform/L2.7` as `cfcee7f` (base `4b449b2`).
**Push owed to parent** — not pushed.

Scope: only `lane-L2.7`. No real send (stub/no transport), no server on 3001, no live DB, no secret in output, no second suppression list.

---

## 1. What changed

| File | Change |
|---|---|
| `app/src/services/outreachMail.ts` (new) | RFC 8058 `List-Unsubscribe` / `List-Unsubscribe-Post` headers from the existing token-bound unsubscribe URL; `multipart/alternative` with `text/plain` first and `text/html` second; `buildTransactionalMail` for the header-free system path |
| `app/src/services/bounceHandling.ts` (new) | Hard bounce / complaint / soft bounce routing into `suppression_list`; per-address `bounce_counts` with bound 3; pending queue rows cancelled on suppression |
| `app/src/services/emailWebhook.ts` (new) | Payload normalization + constant-time shared-secret check; delegates to `bounceHandling.recordBounce` |
| `app/server.ts` | Outreach built in the Gmail and SMTP send paths; system path uses the transactional builder; new `POST /api/webhooks/email-events` |
| `app/tests/outreach-mail.test.ts`, `tests/bounce-handling.test.ts`, `tests/outreach-webhook.test.ts` (new) | The five proofs |
| `app/vitest.config.ts` | Include the three new suites |

---

## 2. Header construction (file:line)

`app/src/services/outreachMail.ts:79-85` — `outreachHeaders(toEmail, appUrl)`:

```ts
const url = unsubscribeUrl(appUrl || process.env.APP_URL || 'http://localhost:3000', toEmail);
return {
  'List-Unsubscribe': `<${url}>`,
  'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
};
```

The URL is the product's existing token mechanism (`tokenLinks.unsubscribeUrl`, a 64-hex MAC over the normalized address), **not a raw address**. The same URL is what the footer link uses, so header and footer cannot drift.

`app/src/services/outreachMail.ts:120-155` — `buildOutreachMail`:

- emits both headers verbatim in the raw message,
- `Content-Type: multipart/alternative; boundary="…"`,
- part 1 `text/plain; charset=utf-8`, part 2 `text/html; charset=utf-8`,
- returns `headers`, `text`, `html` and the complete `raw` for the Gmail API.

Wiring:

- Gmail path — `app/server.ts:5077-5093`: `buildOutreachMail({ from, to, subject, html: bodyWithFooter, appUrl: process.env.APP_URL })`, then `Buffer.from(outreach.raw).toString('base64url')` into `gmail.users.messages.send`.
- SMTP path — `app/server.ts:5100-5116`: same builder, passed as `html: outreach.html`, `text: outreach.text`, `headers: outreach.headers` to nodemailer.

---

## 3. Text-part approach

`app/src/services/outreachMail.ts:92-110` — `htmlToText`:

- strips `<script>`/`<style>` bodies,
- maps `<br>` and block-closing tags (`p`, `div`, `tr`, `li`, headings, blockquote, section, article) to newlines,
- strips remaining tags, decodes the common entities (`&nbsp;`, `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#39;`/`&#x27;`),
- collapses whitespace runs; never returns markup.

`buildOutreachMail` uses the supplied text when present, otherwise derives it, and `ensureTextUnsubscribe` (line 112-114) appends `Unsubscribe: <url>` when the text does not already contain the token URL — so the plain-text part also carries the one-click target. The HTML body is unchanged (the caller's sanitized/tracked/footer HTML).

The MIME order is `text/plain` first, `text/html` second (the conventional alternative order; clients pick by preference).

---

## 4. Transactional/system mail is header-free by construction — evidence

`app/src/services/outreachMail.ts:162-168` — `buildTransactionalMail` returns `headers: {}`, `text: null` for SMTP (html-only, unchanged) and the derived/plain text for AgentMail, with `html` passed through untouched.

The system branch in `app/server.ts:4933-4964` calls only `buildTransactionalMail`:

- SMTP: `html: transactional.html` only (no `text`, no `headers`) — identical to the pre-change call.
- AgentMail: `text: transactional.text ?? ''` (the same tag-stripped text derived before this lane) and `html: transactional.html`.

So the header pair is absent on transactional mail **by construction**, not by omission. Test `(e)` (`app/tests/outreach-mail.test.ts:118`) asserts `Object.keys(smtp.headers)` is empty and no `List-Unsubscribe` appears in either the SMTP or AgentMail shape.

Note: system mail still carries the pre-existing unsubscribe footer link (`addUnsubscribeFooter` at `app/server.ts:4915`, unchanged). What is absent is the RFC 8058 header pair, which is the deliverability requirement; the footer link is a body link and was already there.

---

## 5. Bounce and complaint routing into the existing suppression list

`app/src/services/bounceHandling.ts:97-146` — `recordBounce(db, email, type, bound = 3)`:

- `hard_bounce` → `suppress(db, address, 'hard_bounce', 'provider_bounce')` and return `suppressed: true`.
- `complaint` → `suppress(db, address, 'complaint', 'provider_complaint')` and return `suppressed: true`.
- `soft_bounce` → increments the durable per-address counter; while below the bound returns `suppressed: false` with the count; at the bound suppresses with `'soft_bounce_exhausted'` / `'provider_bounce'`.

`suppress` is the existing `suppressionGate.ts:89-95` writer into the existing `suppression_list` (columns `email, reason, source, created_at`). There is no second list anywhere in this lane. `cancelPendingFor` (`bounceHandling.ts:76-82`) sets any `PENDING` `email_queue` row for the address to `CANCELLED` with `last_error = 'bounce:<reason>'`, so queued mail is not retried either.

`app/src/services/emailWebhook.ts`:

- `:33-39` `verifyWebhookSecret` — constant-time compare, missing/invalid secret never authorizes.
- `:41-57` `normalizeType` — accepts `hard_bounce`, `soft_bounce`, `complaint`, and `bounce` + `bounceType: hard|soft`; anything else is a 400.
- `:64-76` `handleEmailEvent` — validates the payload, extracts `email`, delegates to `recordBounce`.

Route: `app/server.ts:5812-5842` — `POST /api/webhooks/email-events`:

- `EMAIL_WEBHOOK_SECRET` unset → **503** `webhook_not_configured` (fails closed).
- wrong/missing `x-email-webhook-secret` → **401** `unauthorized`.
- malformed/unknown event → **400** with `{ error, message }`.
- success → **200** `{ ok, email, type, count, bound, suppressed, reason }`.

Every send path already gates on the same list: user queue `assertSendable` at `app/server.ts:4995`, system queue at `app/server.ts:4890`, and `GET/POST /api/email/queue` refuses a suppressed address with 409 and creates no row (`reset-and-unsubscribe.test.ts` covers this over HTTP).

---

## 6. Soft-bounce counter and its bound

`app/src/services/bounceHandling.ts:29` — `SOFT_BOUNCE_BOUND = 3`.

`recordBounce` upserts `bounce_counts (email, count, bound, last_reason, updated_at)` and returns the running count. At `count >= bound` the address is suppressed with `soft_bounce_exhausted` and pending rows cancelled. `getBounceCount` (`:84-91`) reads the durable row (count, bound, last_reason), and `softBounceAllowsRetry` (`:69-73)` is the pure predicate (`count < bound`). The counter is stored per address, not inferred from send attempts, so the retry budget survives restarts.

---

## 7. The five proofs — red before, green after

### Red before (base `4b449b2`)

Same three test files, run in a clean worktree of the base commit (`/tmp/l27-base`, base `4b449b2`, no L2.7 source). Output:

```
 FAIL  tests/bounce-handling.test.ts [ tests/bounce-handling.test.ts ]
Error: Cannot find module '../src/services/bounceHandling.js' imported from .../tests/bounce-handling.test.ts

 FAIL  tests/outreach-mail.test.ts [ tests/outreach-mail.test.ts ]
Error: Cannot find module '../src/services/outreachMail.js' imported from .../tests/outreach-mail.test.ts

 FAIL  tests/outreach-webhook.test.ts > ... > (b) a hard bounce event suppresses ...
AssertionError: expected 404 to be 200
 FAIL  tests/outreach-webhook.test.ts > ... > (c) a complaint event suppresses ...
AssertionError: expected 404 to be 200
 FAIL  tests/outreach-webhook.test.ts > ... > (d) soft bounces retry to the bound of 3 ...
AssertionError: expected 404 to be 200
 FAIL  tests/outreach-webhook.test.ts > ... > an unknown event type is refused with 400 ...
AssertionError: expected 404 to be 400

 Test Files  3 failed (3)
 Tests      5 failed | 5 skipped (10)
```

The webhook route did not exist (404), and the two modules did not exist (collection failure) — every one of the five proofs is red on base.

### Green after (lane `transform/L2.7`, `cfcee7f`)

Per-proof mapping:

| Proof | Test | Result |
|---|---|---|
| (a) outreach headers + token link + text part | `tests/outreach-mail.test.ts:66` and `:94` | pass — both headers present with a 64-hex token URL; multipart with a `text/plain` part; transactional has no headers |
| (b) hard bounce suppresses, later enqueue refused 409 | `tests/outreach-webhook.test.ts:105` | pass — `suppressed: true, reason: 'hard_bounce'`, row `CANCELLED`, enqueue → 409 `address_suppressed`, still 1 row |
| (c) complaint suppresses with reason `complaint` | `tests/outreach-webhook.test.ts:127` | pass — `reason: 'complaint'`, row `CANCELLED`, enqueue → 409, still 1 row |
| (d) soft bounces retry to bound 3 then suppress | `tests/outreach-webhook.test.ts:143` | pass — counts 1,2 stay `PENDING`; third returns `soft_bounce_exhausted` count 3, row `CANCELLED`, enqueue → 409 |
| (e) transactional mail unchanged (positive control) | `tests/outreach-mail.test.ts:118` | pass — `headers` empty, no `List-Unsubscribe` in either transport shape |

Final run:

```
 Test Files  3 passed (3)
      Tests  13 passed (13)
```

---

## 8. Typecheck

```
$ npx tsc --noEmit -p tsconfig.server.json   → exit 0
$ npx tsc --noEmit -p tsconfig.json          → exit 0
```

Both configs clean with the new imports, the webhook route and the send-path builders.

---

## 9. Send-gate suite

```
$ API_URL=http://localhost:3462 TEST_DB_PATH=/tmp/l27-gate1-final.db npx vitest run \
    tests/reset-and-unsubscribe.test.ts tests/agentmail-worker.test.ts \
    tests/sending-policy.test.ts tests/pdpl-gate.test.ts tests/purpose-gate.test.ts \
    tests/l1-2-admin-gate.test.ts tests/email-ladder.test.ts \
    tests/outreach-mail.test.ts tests/bounce-handling.test.ts tests/outreach-webhook.test.ts

 Test Files  10 passed (10)
      Tests  68 passed (68)
```

Run against the isolated harness on port 3462 with a throwaway copy of `app/data/test-gate1.db` (`TEST_DB_PATH`); the live runtime on 3001 and the live DB were not touched. The run prints a harmless vitest teardown warning ("close timed out … something prevents Vite server from exiting") after the harness child exits; all tests passed and the process exit code was 0.

The send gate itself was not weakened: the 409-on-suppression behaviour is asserted by `reset-and-unsubscribe.test.ts` and by proofs (b)–(d), and `sending-policy`/`pdpl-gate`/`purpose-gate` remain green.

---

## 10. Commit

```
transform/L2.7  cfcee7f  feat(leadjin): L2.7 deliverability headers and bounce/complaint suppression
```

8 files changed, 944 insertions(+), 22 deletions(-). Base: `4b449b2` (parent of `origin/main` head `e18d069`).

**Push owed to parent.** Nothing was pushed; the branch `transform/L2.7` is local only.

---

## 11. Files

New:

- `app/src/services/outreachMail.ts`
- `app/src/services/bounceHandling.ts`
- `app/src/services/emailWebhook.ts`
- `app/tests/outreach-mail.test.ts`
- `app/tests/bounce-handling.test.ts`
- `app/tests/outreach-webhook.test.ts`

Modified:

- `app/server.ts` (outreach builders in both user transports, transactional builder in the system path, webhook route)
- `app/vitest.config.ts` (include the three suites)

No secrets are present in the code, tests, report or commits: the webhook secret is read from `EMAIL_WEBHOOK_SECRET` at request time and the test secret is a dummy literal.