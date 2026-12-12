# L2.10 webhook replay protection — UTC parse fix

Lane: `transform/L2.10` (`work/leadjin/lane-L2.10`)
Code commit: `056a9f3` — `fix(leadjin): parse stored UTC timestamps explicitly; prove the in-flight duplicate`
Report commit: follows this file (see `git log --oneline -1`).

## What the interruption left

The lane was cut mid-run after the replay guard and rate limit were committed
(`2714832`) but before the UTC parse fix was finished or committed. On disk at
resume:

- `app/server.ts` — `in_flight` response branch for a duplicate that arrives
  while the first delivery still owns the key.
- `app/src/services/webhookDedupe.ts` — `CLAIM_IN_FLIGHT_MS` grace and a first
  `parseStoredTime` helper, but `claimWebhookEvent` still computed the age from
  a timestamp it did not parse explicitly, and proof (h) seeded its live claim
  with `datetime('now')` under whatever zone the runner happened to use, so
  the test could not fail on the bug it was meant to catch.
- `app/src/services/emailWebhook.ts` — duplicate path returned the stored
  outcome, or a synthesised one when the outcome was missing.
- uncommitted evidence logs (`green-after-hardening.txt`, `green-full.txt`) and
  an untracked `commit-msg.txt` scratch file.

Nothing was pushed; the live DB and port 3001 were never touched.

## What was wrong

SQLite's `datetime('now')` is UTC but is stored as `YYYY-MM-DD HH:MM:SS` with
no zone designator. `Date.parse('2026-12-12 09:01:35')` reads that shape as
**local** time. In a zone behind UTC (e.g. `America/New_York`, UTC−5) a claim
written one minute ago is read as five hours old, falls under the abandoned
claim branch, is deleted, and the retry applies the bounce a second time. That
is exactly how a duplicate slipped through in the live path: the claim aged
into an abandoned one instead of being treated as in flight.

## The fix

`app/src/services/webhookDedupe.ts`

```ts
function parseStoredTime(value: string | null | undefined): number {
  if (!value) return Number.POSITIVE_INFINITY;
  const withZone = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  return Date.parse(withZone);
}
```

`claimWebhookEvent` now uses it for the in-flight grace, so a `processing` row
younger than 2 minutes is a live claim (`inFlight: true`) and is never
reclaimed; only a claim older than the grace is abandoned and deleted.

`app/src/services/emailWebhook.ts`

- A duplicate answered from a live claim returns `result: null` and
  `in_flight: true`; the route answers 200 without applying the event.
- The branch order was tightened: a live claim is detected by the claim, not
  by the presence of an outcome. A `processed` row with a missing outcome now
  returns `deduplicated: true, result: null` instead of wrongly reporting
  `in_flight: true`.

No other file in the webhook/dedupe path parses a stored timestamp with
`Date.parse`: grep for `Date.parse` across `webhookDedupe.ts`,
`emailWebhook.ts` and `server.ts` returns only the new helper, and nothing
outside `webhookDedupe.ts` reads `webhook_events.received_at`/`processed_at`.
Retention pruning stays in SQL (`datetime('now', ...)`), which is UTC by
definition.

## The proof: red before, green after

Proof (h) pins `TZ=America/New_York` and seeds the live claim at UTC−60s, so
the old parser sees a five-hour-old claim and the new one sees one minute.

Red — fix stashed (`git stash push -- src/services/webhookDedupe.ts`):

```
(h) ... 50ms
AssertionError: expected { ok: true, deduplicated: false, …(6) } to match object
{ deduplicated: true, …(2) }
  - "already_processed": false
  - "deduplicated": true
  - "in_flight": true
  + "deduplicated": false
Tests  1 failed | 7 passed (8)
```

Green — fix restored, same test plus L2.7:

```
Test Files  2 passed (2)
     Tests  12 passed (12)
```

Both `npx tsc --noEmit` configs exit 0 (`tsconfig.json`, `tsconfig.server.json`).

## Gate status

| Criterion | Result |
| --- | --- |
| Duplicate suppressed exactly once after the parse fix | Proof (a)/(a2)/(c) pass; (h) passes with the TZ-pinned live claim |
| Three distinct events counting three times | Proof (b) passes: three keys, bound reached, one suppression |
| 429 burst writes zero event rows | Proof (d) in `webhook-limiter.test.ts` (run in the hardening suite, 84/84) |
| Wrong secret audited without secret material | Proof (e) and e2 pass: one refusal line, no `SECRET` in output, zero event rows |
| Both `npx tsc --noEmit` configs exit 0 | Verified, exit 0 each |
| L2.7 suite green | `tests/bounce-handling.test.ts` 4/4 inside the 12/12 run |

The 13-file hardening suite is green at 84/84 (`green-after-hardening.txt`).

Full-suite log (`green-full.txt`, 12:02) records 4 failures **outside this
lane**, none in L2.10/L2.7 files: `l1-5-token-hashing` (d) access-log surface,
`tenant-isolation-b` 8 (missing `privacy_requests` table in that run),
`enrichment` 3.5 and `signals` 8.3 (both 5 s timeouts under parallel load).
The committed log is kept as observed, not edited to look green.

## Files

- `app/src/services/webhookDedupe.ts` — UTC-aware `parseStoredTime`, in-flight grace.
- `app/src/services/emailWebhook.ts` — `in_flight` result shape, branch order.
- `app/server.ts` — 200 `in_flight` response (already in the working tree).
- `app/tests/outreach-webhook-idempotency.test.ts` — proof (h) TZ-pinned; helper to age a claim in UTC.
- `docs/transformation/evidence/L2.10/green-after-hardening.txt`,
  `green-full.txt`, `green-full-base.txt` — run logs and baseline.

Not done / not checked: no push (lane rule), no live DB or 3001, no real
provider replay. The 2-minute grace is a fixed constant; it has not been tuned
against measured provider retry latencies.