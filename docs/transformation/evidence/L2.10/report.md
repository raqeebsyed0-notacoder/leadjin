# L2.10 webhook replay protection — UTC parse fix

Lane: `transform/L2.10` (`work/leadjin/lane-L2.10`)
Code commits: `056a9f3` (UTC parse + in-flight proof), `830f4d1` (offset-aware parser + parser-shape test)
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

A second pass (after an integrity check) closed the remaining edge in the same
parser and added a table test for its shapes; see below.

Nothing was pushed; the live DB and port 3001 were never touched.

## What was wrong

SQLite's `datetime('now')` is UTC but is stored as `YYYY-MM-DD HH:MM:SS` with
no zone designator. `Date.parse('2026-12-12 09:01:35')` reads that shape as
**local** time. In a zone behind UTC (e.g. `America/New_York`, UTC−5) a claim
written one minute ago is read as five hours old, falls under the abandoned
claim branch, is deleted, and the retry applies the bounce a second time. That
is exactly how a duplicate slipped through in the live path: the claim aged
into an abandoned one instead of being treated as in flight.

The same helper had a second defect: any stored value that already carried an
offset (`... 09:01:35+00:00`) got a second `Z` appended, producing an invalid
date (`NaN`). A `NaN` age is not finite, so the claim is treated as abandoned
and reprocessed — the same duplicate, via a different route.

## The fix

`app/src/services/webhookDedupe.ts`

```ts
/** A stored value that already carries a zone designator (Z or ±HH:MM). */
const HAS_ZONE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

export function parseStoredTime(value: string | null | undefined): number {
  if (!value) return Number.POSITIVE_INFINITY;
  const withZone = HAS_ZONE.test(value) ? value : `${value.replace(' ', 'T')}Z`;
  return Date.parse(withZone);
}
```

`claimWebhookEvent` uses it for the in-flight grace, so a `processing` row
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

Red — helper body temporarily replaced with the original defect
(`Date.parse` on the raw stored string), final tree otherwise unchanged:

```
× (h) a duplicate arriving while the first delivery owns the key ... 60ms
× reads a bare stored value as UTC and leaves an explicit offset alone 1ms
AssertionError: expected { ok: true, deduplicated: true, …(4) } to match object { deduplicated: false }
AssertionError: expected 1797055295000 to be 1797066095000
Tests  2 failed | 7 passed (9)
```

(h) fails on the retry because the duplicate had already been applied once; the
parser test fails because the bare value is read three hours off under
`TZ=America/New_York`. An earlier red, before the offset guard and the
parser-shape test, showed the same (h) failure with the whole fix stashed:
`deduplicated: false`, 1 failed | 7 passed.

Green — fix restored:

```
Test Files  4 passed (4)
     Tests  19 passed (19)
```

(idempotency + limiter + L2.7 + the existing outreach-webhook suite), and both
`npx tsc --noEmit` configs exit 0 (`tsconfig.json`, `tsconfig.server.json`).

## Gate status

Verified in the final 19/19 run, not inherited from an earlier log:

| Criterion | Result |
| --- | --- |
| Duplicate suppressed exactly once after the parse fix | (a), (a2), (c) pass; (h) passes with the TZ-pinned live claim |
| Three distinct events counting three times | (b) passes: three keys, bound reached, one suppression |
| 429 burst writes zero event rows | (d) in `webhook-limiter.test.ts` passes in the same run |
| Wrong secret audited without secret material | (e) and e2 pass: one refusal line, no `SECRET` in output, zero event rows |
| Both `npx tsc --noEmit` configs exit 0 | Verified, exit 0 each |
| L2.7 suite green | `tests/bounce-handling.test.ts` 4/4 inside the 19/19 run |

The 13-file hardening suite is green at 84/84 (`green-after-hardening.txt`,
predecessor run at 12:02, before the offset guard; the guard only makes parsing
stricter for offset-bearing values and cannot affect that run's scope).

Full-suite runs in this shared worktree are not a valid signal, so none is
claimed: the default config attaches to `:3001`, which has stale `server.ts`
processes from other lanes (L7.5, L9.8, L9.15) listening, and `app/node_modules`
resolves to lane-L7.5's tree (stack traces show `../../lane-L7.5/app/node_modules/...`).
Observed: default config 55 failed / 14 files (12:22); isolated with the shared
`data/test-gate1.db` 96 / 25 (12:24); isolated with a fresh DB copy 48 / 14
(12:26) — missing `privacy_requests`, `jin_telegram_config` and authz status
ordering, all outside L2.10/L2.7. `green-full.txt` (12:02, 4 failures) is kept
as observed, not edited to look green. The lane's own suites are the
verification: 19/19 across the four L2.10/L2.7/limiter/outreach-webhook files.

## Files

- `app/src/services/webhookDedupe.ts` — UTC-aware, zone-aware `parseStoredTime`,
  in-flight grace.
- `app/src/services/emailWebhook.ts` — `in_flight` result shape, branch order.
- `app/server.ts` — 200 `in_flight` response (already in the working tree).
- `app/tests/outreach-webhook-idempotency.test.ts` — proof (h) TZ-pinned, parser
  shape table, helper to age a claim in UTC.
- `docs/transformation/evidence/L2.10/green-after-hardening.txt`,
  `green-full.txt`, `green-full-base.txt` — run logs and baseline.

Not done / not checked: no push (lane rule), no live DB or 3001, no real
provider replay. The 2-minute grace is a fixed constant; it has not been tuned
against measured provider retry latencies. Full-suite green is not claimed
(see above).