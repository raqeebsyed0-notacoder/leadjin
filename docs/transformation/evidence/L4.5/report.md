# L4.5 — calendar booking: ownership before any write, stored recipient only, rate-bound

Lane: `work/leadjin/lane-L4.5` (branch `transform/L4.5`)
Base: `fde63a7` (`origin/transform/main`, merge(transformation): L4.2 …)
Commit: `fe0f02c` — `fix(leadjin): calendar booking validates lead ownership before writing and never emails a request-supplied address`
Push: **owed to parent** — no push performed; the branch is 1 commit ahead of `origin/transform/main`.

## 1. What the base actually had (verified before editing)

The audit said the INSERT preceded the ownership check. At `fde63a7` that ordering is not what the code does for a non-empty lead id: the check at `app/server.ts:6205-6207` (`if (lead_id && !ownedLead(...))`) precedes the INSERT at `6210-6212`. That check was added by the earlier R-04c work. What was still live at the base:

- **The check was skipped when `lead_id` was absent.** `if (lead_id && …)` let a request with no lead id through to the INSERT at `6210-6212`, writing a booking with `lead_id = NULL` and queueing mail to the body address. Proven red: `missing lead_id -> 200 {"status":"ok",…}`.
- **The confirmation recipient came from the request body.** `const { …, email } = req.body` (`6174`) and the lead email was queued to that body value (`6240-6254`), with a second copy to the account holder's own address (`6246-6260`).
- **No limiter on the route.** Nothing was mounted on `/api/calendar/book`, so a burst got 200 every time (proven red: 0×429 in 16 requests).

So the audit's ordering half did not reproduce at this base, but the recipient half and the missing-lead-id half did, and the route was unratented. The four-proof gate below was run against the base with the final test files, not against an earlier revision.

## 2. The handler, before → after (`app/server.ts`)

Before (`fde63a7`, `6171-6266`):

```ts
6171  app.post("/api/calendar/book", async (req, res) => {
6174    const { lead_id, start_time, end_time, summary, email } = req.body;   // body address
6205    if (lead_id && !ownedLead(db, String(lead_id), user.id)) {            // skipped when lead_id absent
6210      db.prepare("INSERT INTO bookings (lead_id, …) VALUES (?,?,?,?,?)").run(lead_id, …);   // write first
…
6240    // Email to lead
6241    db.prepare("INSERT INTO email_queue (… to_email …) VALUES (?,?,?,?,?)").run(
6242      lead_id, user.id, email, …                                            // ← request body address
6246    // Email to self (user)
6247    db.prepare("INSERT INTO email_queue (…) VALUES (?,?,?,?,?)").run(
6248      lead_id, user.id, userEmail, …                                        // ← second copy
6252    replyOnce(res)(200, { status: "ok", message: "…confirmation emails queued." });
```

After (`fe0f02c`, `6183-6277`):

```ts
830   const bookingLimiter = rateLimit({ windowMs: 15*60_000, max: NODE_ENV === 'test' ? 10 : 20, … });
6183   app.use("/api/calendar/book", bookingLimiter);                          // same app.use(prefix, limiter) shape
6185   app.post("/api/calendar/book", async (req, res) => {
6190     const { lead_id, start_time, end_time, summary } = req.body;          // `email` not read
6196     if (!lead_id || !start_time || !end_time) return 400;                  // no NULL-lead write
…
6224     const lead = ownedLead(db, String(lead_id), user.id);                  // target resolved before any write
6225     if (!lead) return replyOnce(res)(404, { error: 'lead_not_found' });   // foreign == unknown
6237     db.transaction(() => {                                                 // booking + one confirmation, atomic
6238       db.prepare("INSERT INTO bookings (…) VALUES (?,?,?,?,?)").run(String(lead_id), …);
6243       if (canEmailLead) db.prepare("INSERT INTO email_queue (…) VALUES (?,?,?,?,?)").run(
6244         String(lead_id), user.id, leadEmail, …                             // ← stored lead address only
6250     })();
6257     // Google Calendar sync (best effort) after commit
6272     replyOnce(res)(200, { status: "ok", message: canEmailLead ? "…confirmation email queued." : "…no confirmation was sent." });
```

Behavioural properties of the after-state:

1. The caller comes from the session (`requireAuth`); the target is one `ownedLead` lookup. A foreign id and an unknown id are the same `404 {"error":"lead_not_found"}`, before any INSERT or queue row.
2. `email` is never read. The single confirmation goes to `leads.email` of the caller's own lead (validated as a syntax-shaped address); a lead with no usable stored email gets the booking and no mail, and the 200 says so.
3. Booking and queue insert share one `db.transaction`, so a refused booking or a failed queue insert rolls back and leaves nothing.
4. The route is rate-limited per client IP with the product's existing `express-rate-limit` pattern (dedicated instance, same `app.use(prefix, limiter)` shape as `authLimiter`/`writeLimiter`): 20 per 15 minutes in production, 10 in test so a burst is provable.

## 3. The four proofs — red before, green after

Runner: `app/vitest.l4-5.config.ts` (no globalSetup), in-process supertest on a temp copy of `data/test-gate1.db`, SMTP sink as the only transport, no live DB, no public port, no real email.

Red-before — `app/server.ts` reverted to `fde63a7`, final tests:

```
$ npx vitest run --config vitest.l4-5.config.ts
 × (a) foreign lead id: … identical to an unknown id
      AssertionError: missing lead_id -> 200 {"status":"ok","message":"Booking confirmed and confirmation emails queued."}: expected 200 to be 400
 × (b) request-supplied address … never receives mail
      AssertionError: exactly one confirmation may be queued: expected [ { id: 8, …(3) }, { id: 9, …(3) } ] to have a length of 1 but got 2
 × (c) positive control: … inserts and delivers one confirmation …
      AssertionError: booking -> 500 {"error":"internal server error"}: expected 500 to be 200
 × (d) a single caller cannot flood the route …
      AssertionError: the burst must be refused with 429 once the limit is reached: expected 0 to be greater than 0
      Tests  4 failed (4)
```

A direct probe on the base (same flow, body `email = attacker-…@example.test`) showed what the two rows were:

```
queue rows [{"id":6,…,"to_email":"attacker-1797058314243@example.test","status":"PENDING"},
            {"id":7,…,"to_email":"dbg_1797058314180-7jx0rd@example.test","status":"PENDING"}]
```

i.e. the caller-supplied address and the account holder's own address — the defect, not just a count.

Green-after — `fe0f02c`:

```
$ npx vitest run --config vitest.l4-5.config.ts --reporter=verbose
 ✓ … (a) foreign lead id: no insert, no queue row, no mail; identical to an unknown id 137ms
 ✓ … (b) request-supplied address that differs from the stored lead never receives mail 475ms
 ✓ … (c) positive control: legitimate booking inserts and delivers one confirmation to the stored address 262ms
 ✓ … (d) a single caller cannot flood the route: burst is capped and then 429 134ms
      Tests  4 passed (4)
```

What each proof asserts:

- **(a)** foreign lead → 404, unknown lead → 404, identical bodies; zero bookings/queue rows for the lead or the caller; missing `lead_id` → 400 with zero writes; no mail on the sink.
- **(b)** owner books their own lead with `email = attacker@…` in the body → 200 and the booking is inserted, but the queue holds exactly one row, to the stored lead address, never the attacker; after the worker drafts, the owner approves through the API and the worker runs, the SMTP transport has **zero** messages to the attacker and exactly one to the stored address.
- **(c)** positive control: owner books with no body address → 200, booking inserted, exactly one queue row to the stored address, and exactly one message over the sink to that address (no self-copy).
- **(d)** 16-request burst from one token: at most 10 accepted, the rest 429 with the limiter message; the first request passes. This also proves the limiter is mounted on the route (an unratented route would answer 200 to all 16).

Test doubles, stated plainly: the proof file replaces `evaluateSendGate` with a wrapper that injects a Wednesday 12:00 Riyadh `now` and `skipDns`, because the suite runs on a Saturday (the product's office-hours guard would otherwise block every send) and the sink is the only transport so no real domain is involved. Warmup, daily cap and pacing still run against real state. No production code path is changed by that double.

## 4. Typecheck and the existing suite

```
$ npx tsc --noEmit -p tsconfig.json          → exit 0
$ npx tsc --noEmit -p tsconfig.server.json   → exit 0
$ npx vitest run tests/tenant-isolation-activity.test.ts
      Tests  5 passed (5)        # includes the existing "B cannot book A's lead: 404 before any booking, queue or activity row"
```

## 5. Files changed (commit `fe0f02c`)

- `app/server.ts` — limiter definition + mount, handler rewrite (no body `email`, lead resolved before write, single transactional queue insert to the stored address, response wording).
- `app/tests/calendar-booking-ownership.test.ts` — proofs (a) incl. missing lead id, (b), (c).
- `app/tests/calendar-booking-rate-limit.test.ts` — proof (d) burst.
- `app/vitest.l4-5.config.ts` — runner with no globalSetup and temp fixtures.

`git show --stat --oneline HEAD`: 4 files changed, 492 insertions(+), 30 deletions(-).

## 6. Deliberate product behaviour change (one line)

A booking now produces exactly one confirmation, addressed only to the address stored on the caller's own lead — the previous copy to the account holder's own address is gone, and a lead with no stored email gets the booking but no mail (the 200 says so); a caller-supplied `email` is ignored, not used.

## 7. Not verified / risks

- No push. The lane is 1 commit ahead of `fde63a7`; the parent must merge and push. Nothing was pushed to any remote.
- The send guard is an external delivery policy; the proof injects its clock and skips DNS as described above, so the proof exercises the route and the queue, not the guard's office-hours/DNS logic (that logic is covered elsewhere and was not touched).
- The demo seed endpoint near `server.ts:6127` still inserts bookings for its own fixed seeded leads; it is not a caller-supplied lead/email path and was left untouched.
- Environment note: `imapflow` was missing from the shared `node_modules` (declared in `package.json`), which failed the base `tsc`; `npm install --offline --no-save imapflow@2.12.2` was run to let the base import resolve. No repo change, no dependency added to `package.json`/`package-lock`.
- All proofs run on temp fixtures with a stub SMTP sink; no live DB, no public port, no real email, no secrets in output.