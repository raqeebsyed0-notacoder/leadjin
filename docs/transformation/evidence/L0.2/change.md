# L0.2 — LJ-011: background workers/timers moved out of module import

Branch: `transform/L0.2` · Date: 2026-12-09 · Files: `app/server.ts`, `app/tests/ai-settings-wiring.test.ts`

## What changed

`app/server.ts` started eight `setInterval` workers (plus two self-rescheduling
`setTimeout` chains and the initial worker runs) at module import, so merely
importing the file started live timers. Every start call now lives inside
`startServer()`; every long-lived timer is unref'd and registered so the new
exported `stopServer()` clears all of them. Importing `server.js` in-process now
starts nothing — the server runs only via the entry module or an explicit
`startServer()` call.

Mechanics:

- `app/server.ts:8477-8499` — new timer registry: `backgroundTimers` array,
  `startBackgroundTimer(fn, ms)` (creates the interval, calls `.unref()`,
  registers it), and `stopServer()` which clears every registered interval plus
  the two tracked one-shot/chain timeouts (`perpetualCrawlDelay`,
  `verificationTimer`). Idempotent.
- `app/server.ts:9106` — `export { app, startServer, stopServer };`
  (`startServer` export added for the in-process test harness, per the CI fix).
- The harvest reaper (already inside `startServer`) was converted to the tracked
  helper, so `stopServer()` covers it too; `perpetualCrawlDelay` and the
  self-rescheduling verification chain also got `.unref()` and are cleared by
  `stopServer()`.

## Moved sites (before → after file:line)

"Before" line numbers are the pre-edit file (verified by the greps below);
"after" numbers are the post-edit file. Job bodies stayed where they were; only
the start calls moved.

| # | Worker / timer | Cadence | Before (start at module import) | After (body → start) |
|---|---|---|---|---|
| 1 | Session cleanup (`[SessionCleanup]`) | 60 min | `server.ts:1627` `setInterval(...)` at import | body `runSessionCleanup()` `server.ts:1628`; start `server.ts:8585` |
| 2 | In-memory session cache prune | 5 min | `server.ts:1977` | body `pruneSessionCache()` `server.ts:1978`; start `server.ts:8587` |
| 3 | CSV upload store expiry | 5 min | `server.ts:3574` | body `pruneCsvUploadStore()` `server.ts:3575`; start `server.ts:8589` |
| 4 | Email queue processor (`[EmailWorker]`) | `EMAIL_WORKER_INTERVAL_MS` else 60 s | interval `server.ts:4749`, initial run `server.ts:4751` | start block `server.ts:8591-8602` (interval `:8594`, initial call `:8599`) |
| 5 | Inbox reply poller (`[InboxPoller]`) | 5 min | `server.ts:4769` (whole try-block at import, initial poll `:4766`) | start block `server.ts:8605-8630` (interval `:8617`) |
| 6 | Intent signals monitor (`[SignalsMonitor]`) | 6 h | `server.ts:7411` | body `runIntentSignalsScan()` `server.ts:7378`; start `server.ts:8633` |
| 7 | WhatsApp sequence processor (`[WaSeqProcessor]`) | 60 s | `server.ts:7662`, initial run `:7664` | start `server.ts:8636-8637` |
| 8 | Email sequence processor (`[SequenceWorker]`) | 60 s | `server.ts:8110`, initial run `:8111` | start `server.ts:8640-8642` |
| 9 | Harvest reaper (already in `startServer`) | 10 min | `server.ts:8592` (module-level start never; untracked) | tracked start `server.ts:8578-8580` |
| 10 | Perpetual crawl delay (inside listen callback) | one-shot 10 s | `server.ts:8664` (no unref) | tracked + unref `server.ts:8711-8716` |
| 11 | Verification chain (inside listen callback) | self-rescheduling, default 6 h | `server.ts:8678` (no unref) | tracked + unref `server.ts:8725-8736` |

Inline-arrow callbacks (sites 1, 2, 3, 6) became named function declarations at
the same location so the bodies could stay in place; sites 4, 5, 7, 8 kept their
existing named functions (`processEmailQueue`, the poller closure,
`processWaSequences`, `processEmailSequences`) and only the start lines moved.

## CI fix riding this lane: tests/ai-settings-wiring.test.ts

That test did `await import('../server.js')` in-process and relied on the old
import-time auto-start, so after the LJ-010 entry-module guard it hung in
`waitForHealth()` ("throwaway server on :3761 did not become healthy") — the one
failing file in the 56/57 CI run. Fixed the start mechanism only, no assertion
touched:

- `app/tests/ai-settings-wiring.test.ts:86` — new `serverModule` handle.
- `:145-149` — comment updated (old line 144 claimed the server starts on
  import); after the import it now calls `await serverModule.startServer()`
  before `waitForHealth()`.
- `:156-159` — `afterAll` calls `serverModule?.stopServer()` to stop the tracked
  timers.

## Greps used

Discovery (module-import timer/worker sites):

```
grep -n "setInterval\|setTimeout\|worker\|Worker\|cluster\|spawn" server.ts
grep -n "^setInterval\|^ *setInterval(" server.ts   # -> 1627 1977 3574 4749 4769 7411 7662 8110 (8592 inside startServer)
grep -n "function startServer\|module\.isMain\|require\.main\|process\.argv\[1\]" server.ts
```

Post-edit verification (every `setInterval(` now inside the registry/startServer;
start calls only between `async function startServer()` at 8502 and `app.listen`):

```
grep -n "setInterval\|perpetualCrawlDelay = setTimeout\|verificationTimer = setTimeout" server.ts
grep -n "startBackgroundTimer(\|function stopServer\|export { app" server.ts
```

## Sites NOT moved (none)

All eight module-import intervals moved. The two `setTimeout` chains (10, 11)
were already inside `startServer()`; they were left in place and additionally
unref'd + tracked so `stopServer()` is complete. No site was left unmoved.

## Verification

```
cd /home/euphoria/euphoria-v2/work/leadjin/transform-wt/app
npx tsc --noEmit -p tsconfig.server.json
# exit code: 0
```

Behaviour when the server is the entry point (`tsx server.ts`) is unchanged:
same workers, same cadences, same initial runs, same log lines, and every timer
is now unref'd (the listening HTTP server keeps the process alive, as before).
Test suite not run locally per lane rules; CI runs it.
