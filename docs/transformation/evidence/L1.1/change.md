# L1.1 — outbound-fetch guard (LJ-037)

Lane: L1.1 (W2) · Branch: `transform/L1.1` · Base: `transform/main` @ `99ade06`
Date: 2026-12-10

## Outcome

One guard, `app/src/services/safeFetch.ts`, is now the only way the migrated
call sites make an outbound request. It refuses a target **before** any socket
is opened when the host is a local hostname or resolves to a blocked address,
re-checks after DNS resolution, follows at most 5 redirects with a re-check per
hop, and enforces a timeout. Every refusal throws a named `SafeFetchRefusal`
(`code` + `url`); no caller turns a refusal into an empty success.

The canary is green: `127.0.0.1` and `169.254.169.254` each produce **zero**
outbound fetches and **zero** DNS lookups, with the named refusal
`BLOCKED_ADDRESS`.

## The guard

`app/src/services/safeFetch.ts` — `safeFetch(url, init, options)`:

- Refusals (named errors, thrown as `SafeFetchRefusal`):
  - `BLOCKED_HOST` — `localhost`, `*.local`, `*.localhost`, `*.internal`,
    `*.home.arpa`, `*.lan`, `metadata`, `metadata.google.internal`, etc.
  - `BLOCKED_ADDRESS` — the host is an IP literal in a blocked range, or DNS
    resolution returns any blocked address.
  - `REDIRECT_LIMIT` — more than 5 hops.
  - `INVALID_URL` / `UNSUPPORTED_PROTOCOL` — not an absolute http(s) URL.
  - `DNS_FAILED` — resolver failure (named, not a silent empty result).
  - `TIMEOUT` — total budget exceeded (default 10 s, per call).
- Blocked IPv4: `0.0.0.0/8`, `10/8`, `100.64/10` (CGNAT), `127/8`,
  `169.254/16` (link-local + cloud metadata), `172.16/12`, `192.0.0/24`,
  `192.0.2/24`, `192.88.99/24`, `192.168/16`, `198.18/15`, `198.51.100/24`,
  `203.0.113/24`, `224/4`, `240/4`.
- Blocked IPv6: `::`, `::1`, `fc00::/7` (unique-local), `fe80::/10`,
  `ff00::/8`, `2001:db8::/32`, plus IPv4-mapped (`::ffff:127.0.0.1`) and
  NAT64-embedded targets evaluated as their IPv4 address.
- Redirects are followed manually (`redirect: 'manual'`), max 5, and **every
  hop is re-checked** (literal or DNS) before the connection is made.
- Timeout is a total budget across the chain; a timeout is `TIMEOUT`, not an
  abort that a caller can mistake for an empty page.
- `options.lookup` exists so tests can inject a resolver (the canary uses it).

Residual risk, stated plainly: the check and the connect are two DNS lookups.
A name that rebinds between them could still be reached. Closing that needs a
connect-time pinned lookup (undici dispatcher or connecting to the resolved IP
with a `Host` header); this lane implements the plan's contract — re-check after
resolution and per redirect hop — and records the gap here.

## Call sites migrated

| File | Site | Change |
|---|---|---|
| `app/src/services/modelSettingsRoutes.ts` | `POST /model/test` — Ollama `/api/tags`, local `/v1/chat/completions`, byok `/chat/completions` (3 fetch calls) | all three now `safeFetch(...)`; a refusal returns `ok:false`, `reason:'blocked_target'` (local) / `status:0` + `error:'Target refused by the outbound guard: <code>'` (byok), and is never forwarded as a provider error |
| `app/src/services/leadDiscoveryPipeline.ts` | `LiveFetchRegistry.fetch` (line ~239) — the single fetcher every harvest engine receives via `fetcher:` | body now calls `safeFetch(url, init, { timeoutMs })`; a refusal rejects with the named error, so the harvest fails closed instead of reporting an empty site |
| `app/src/services/preCrawler.ts` | `linkedinCheckQuick` (line ~762) — fetches a LinkedIn URL from lead data | now `safeFetch`; a refusal logs `LinkedIn URL refused by outbound guard: <code>` and returns **false** (not verified), never a silent pass |

Before/after migration count, as requested:

```
grep -rn 'fetch(' app/src/services --include=*.ts | wc -l
before (transform/main): 40
after  (transform/L1.1): 35
```

Five direct call sites were replaced (3 model test, 1 registry choke point,
1 preCrawler check). The remaining 35 include the `LiveFetchRegistry.fetch`
method signature itself, which still matches the pattern but is not a request.

## Canary

`app/tests/safe-fetch-canary.test.ts` — 7 tests, no app server (run with the
bundled no-server config `app/vitest.canary.config.ts`):

```
 Test Files  1 passed (1)
      Tests  7 passed (7)
```

The two required cases, verbatim behaviour:

- `http://127.0.0.1/latest/meta-data/` → `SafeFetchRefusal.code = 'BLOCKED_ADDRESS'`,
  `fetch` calls **0**, DNS lookups **0**.
- `http://169.254.169.254/latest/meta-data/iam/security-credentials/` →
  `SafeFetchRefusal.code = 'BLOCKED_ADDRESS'`,
  `fetch` calls **0**, DNS lookups **0**.

Also covered: `localhost` refused as `BLOCKED_HOST` (0/0); a name resolving to
`127.0.0.1` refused as `BLOCKED_ADDRESS` **after** DNS (0 fetches); a public
host still passes through and returns the response (1 fetch); a 302 to metadata
refused on the second hop with only 1 fetch attempt; timeout reported as
`TIMEOUT`.

`app/tests/model-connection-test.test.ts` was updated to assert the route-level
refusal (loopback and metadata → `BLOCKED_ADDRESS`, zero stub requests). The old
cases asserted that the route would happily probe loopback stubs — that is the
SSRF this lane closes — so the provider-success/401/403 paths are now covered
by the canary's public-host pass-through instead.

```
npx vitest run --config vitest.canary.config.ts
 Test Files  2 passed (2)
      Tests  13 passed (13)
```

## Typecheck

```
cd app && npx tsc --noEmit -p tsconfig.server.json
exit 0
```

## Operational consequence (read before shipping)

The guard refuses loopback by design, and the app's default `mode=local`
endpoint is `http://localhost:11434`. With this lane merged, the default local
connection test returns `Target refused by the outbound guard: BLOCKED_HOST`
until the operator sets a non-loopback `baseUrl`, or a separate audited
local-model exception is decided. It was deliberately **not** added here: the
canary contract is that loopback is refused, and an exception in this code path
would be the SSRF hole the lane closes. BYOK to a public endpoint is unaffected.

## Not migrated / out of scope for this lane

- **`app/server.ts` `verifyWebsite` (line 2533)** — owned by lane L1.8 (hunt
  route); this lane must not touch `server.ts`. Ready-to-apply change for L1.8:
  import `safeFetch, SafeFetchRefusal` from `./src/services/safeFetch.js`, replace
  the two `fetch` calls in `verifyWebsite` with `safeFetch(url, { method, signal,
  headers }, { timeoutMs: 5000 })`, and **do not** fall back to GET on a
  `SafeFetchRefusal` — surface it as a blocked result instead of
  `{ reachable: false, status: 0 }` (that fallback is the silent-empty path the
  guard exists to remove).
- Still-direct fetches of user/model-supplied URLs (need a follow-up lane, not
  this lane's named scope): `contactEnrichment.fetchPageText`/`confirmEmailOnPage`,
  `sovereignVerifier.crossReferenceLinkedIn`, `huntOrchestrator.jinaCorroborate`,
  `agentReachLeg.tryDirect`/`tryJina`, and the model chat endpoints
  `brainSlot.ts:114` / `userBrainClient.ts:175` (the connection test is guarded; the
  generation path that reuses the user-configured `baseUrl` is not).
- Fixed-host provider/internal endpoints left untouched by design (public hosts
  keep working): `placesDiscovery`, `wathqService`, `waterfallEnrichment`,
  `phoneDiscovery`, `socialIntelligence` (DuckDuckGo), `linkedinHunter` (Google),
  `whatsappService`, `agentmailTransport`, `layaDecision`, `legacyEngines`
  (internal engine services), `imapReplySource`.

## Files changed

- `app/src/services/safeFetch.ts` (new)
- `app/src/services/modelSettingsRoutes.ts`
- `app/src/services/leadDiscoveryPipeline.ts`
- `app/src/services/preCrawler.ts`
- `app/tests/safe-fetch-canary.test.ts` (new)
- `app/tests/model-connection-test.test.ts` (updated to refusal expectations)
- `app/vitest.config.ts` (canary added to both suite lists)
- `app/vitest.canary.config.ts` (new, no-server runner for the canary)