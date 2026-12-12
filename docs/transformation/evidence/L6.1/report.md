# L6.1 Evidence — Detect Ollama, LM Studio, llama.cpp, Hermes-managed engine

Lane L6.1 (M), depends L4.1 and L3.1. Component: Detector. Scope: desktop, Core.
Base: `origin/transform/main` at `2106bbd` (this lane was rebased onto it).

## Delivered

| File | What |
|---|---|
| `app/src/services/localModelDetector.ts` | Detector module |
| `app/tests/localModelDetector.test.ts` | 10 tests (injectable fetch + loopback stub sockets) |
| `app/vitest.localmodel.config.ts` | Isolated test runner for the suite above |

Public API:

```ts
detectLocalEngines(config?: DetectorConfig): Promise<LocalEngineDetection>
// LocalEngineDetection = {
//   engines: EngineDetection[];   // ollama, lmstudio, llamacpp, hermes (fixed order)
//   detected: EngineDetection[];  // only detected: true
//   elapsedMs: number;
//   budgetMs: number;
// }
// EngineDetection = { engine, endpoint, detected, models, reason? }
getDetectedEngines(detection): EngineDetection[]
isEngineDetected(detection, engine): boolean
```

`DetectorConfig` carries `ollamaPort`, `lmstudioPort`, `llamacppPort`,
`hermesEndpoint` (full URL, no default), `probeTimeoutMs` (default 700),
`budgetMs` (default 2500) and `fetchImpl` (injectable, for tests).

## Detection rules

| Engine | Endpoint probed | Detected when | Models returned |
|---|---|---|---|
| Ollama | `http://127.0.0.1:11434/api/tags` | HTTP 200 and JSON body with a `models` array | `models[].name`, falling back to `models[].model` |
| LM Studio | `http://127.0.0.1:1234/v1/models` | HTTP 200 and JSON body with a `data` array | `data[].id` |
| llama.cpp | `http://127.0.0.1:8080/v1/models` | HTTP 200 and JSON body with a `data` array | `data[].id` |
| Hermes | `<hermesEndpoint>/health`, then `<hermesEndpoint>/v1/models` | `/health` returns 200 with `status` `ok`, `healthy` or `true`; then `/v1/models` if listed | `data[].id`; empty when the endpoint does not list models |

Notes:

- llama.cpp is probed at `/v1/models` (the spec allows `/health` **or**
  `/v1/models`). `/v1/models` is used because the contract also requires the
  model list, which `/health` does not provide.
- Hermes has **no default port**. If `hermesEndpoint` is not configured the
  result is `detected: false`, `reason: "endpoint_not_configured"`, and no
  request is made. The endpoint comes from configuration, never from a guess.
- A non-2xx, a connection failure, a timeout, a budget expiry or a
  malformed/wrong-shaped body all yield `detected: false` with a specific
  `reason`; they never throw.

Not-detected reasons: `endpoint_not_configured`, `unreachable`, `timeout`,
`budget_exceeded`, `invalid_response`.

## Timeout and budget

- Hard per-probe timeout: **700 ms** default (`probeTimeoutMs`), enforced with
  `AbortController`; each probe gets at most the remaining budget.
- Total budget for the whole probe: **2500 ms** default (`budgetMs`), i.e.
  under the 3000 ms ceiling. A shared abort controller fires at the deadline
  and aborts every in-flight probe, so the call cannot outlive it.
- **No retries**: exactly one attempt per URL per run. A timed-out probe is
  not re-issued.
- Probes run in parallel. Worst case is bounded by the 2500 ms budget; Hermes
  makes at most two sequential probes (`/health` then `/v1/models`) but only
  after a healthy `/health`, i.e. at most 2 × 700 ms, still inside budget.
- The function never throws: every probe failure is a result entry.

## Tests

10 tests, all with an injectable fetch or loopback stub sockets on ephemeral
`127.0.0.1` ports. No real engine is started and no server listens on a public
port; the stub servers are closed in `finally` and asserted not listening.

| # | Test | Proves |
|---|---|---|
| 1 | detects all four engines and lists the models they report | Ollama `name`/`model` fallback, LM Studio and llama.cpp `data[].id`, Hermes `/health` + `/v1/models`, configured endpoint used |
| 2 | reports every engine as not detected when nothing is listening | all `detected: false`, empty models, `unreachable` |
| 3 | applies a hard per-probe timeout and does not hang | hanging fetches abort at `probeTimeoutMs` (≈150 ms), all `timeout`, no hang |
| 4 | enforces the total budget when probes outlive it | `budgetMs` 300 with 5000 ms probes ends in ≈300 ms, all `budget_exceeded` |
| 5 | makes exactly one attempt per probe (no retries) | 4 probes → 4 requests, no repeat on HTTP 500 |
| 6 | does not retry a timed-out probe | 4 probes → 4 requests, no repeat on abort |
| 7 | does not assume a port for Hermes when no endpoint is configured | `endpoint_not_configured`, empty endpoint, no request to any 8642 URL |
| 8 | reports malformed or wrong-shaped responses as not detected | non-JSON, wrong shapes, unhealthy Hermes → `invalid_response` |
| 9 | uses a total budget under three seconds by default | `budgetMs === 2500 < 3000`, elapsed under 3 s |
| 10 | detects engines through loopback stub sockets and leaves no listener behind | real HTTP path over loopback, all four detected with models, all stubs closed and not listening |

## Test output

```
$ npx vitest run --config vitest.localmodel.config.ts --reporter=verbose

 ✓ tests/localModelDetector.test.ts > detectLocalEngines > detects all four engines and lists the models they report 4ms
 ✓ tests/localModelDetector.test.ts > detectLocalEngines > reports every engine as not detected when nothing is listening 1ms
 ✓ tests/localModelDetector.test.ts > detectLocalEngines > applies a hard per-probe timeout and does not hang 154ms
 ✓ tests/localModelDetector.test.ts > detectLocalEngines > enforces the total budget when probes outlive it 301ms
 ✓ tests/localModelDetector.test.ts > detectLocalEngines > makes exactly one attempt per probe (no retries) 1ms
 ✓ tests/localModelDetector.test.ts > detectLocalEngines > does not retry a timed-out probe 103ms
 ✓ tests/localModelDetector.test.ts > detectLocalEngines > does not assume a port for Hermes when no endpoint is configured 0ms
 ✓ tests/localModelDetector.test.ts > detectLocalEngines > reports malformed or wrong-shaped responses as not detected 0ms
 ✓ tests/localModelDetector.test.ts > detectLocalEngines > uses a total budget under three seconds by default 0ms
 ✓ tests/localModelDetector.test.ts > detectLocalEngines > detects engines through loopback stub sockets and leaves no listener behind 31ms

 Test Files  1 passed (1)
      Tests  10 passed (10)
   Duration  740ms
```

Exit code: **0**.

## Checks and exit codes

| Check | Command | Exit |
|---|---|---|
| Typecheck (app, includes tests) | `npx tsc --noEmit` | 0 |
| Typecheck (server project, includes `src/services/**`) | `npx tsc --noEmit -p tsconfig.server.json` | 0 |
| Lint (`npm run lint` = `tsc --noEmit`) | `npm run lint` | 0 |
| Server build (`npm run build:server`) | `npm run build:server` | 0 |
| Frontend build (`npm run build` = vite) | `npm run build` | 0 (chunk-size warning only) |
| Tests | `npx vitest run --config vitest.localmodel.config.ts` | 0 (10/10) |

## Live read-only check on the 10 GB box (no engine started by this lane)

Host: NVIDIA RTX 3080, 10240 MiB, 30 GB RAM. Ollama was already listening on
11434; nothing was started for this check. The detector was called with the
default ports and **no** Hermes endpoint:

```json
{
  "engines": [
    { "engine": "ollama", "endpoint": "http://127.0.0.1:11434/api/tags",
      "detected": true,
      "models": ["qwen3-embedding:0.6b", "qwen2.5:1.5b", "embeddinggemma2:latest", "gemma4:e4b"] },
    { "engine": "lmstudio", "endpoint": "http://127.0.0.1:1234/v1/models",
      "detected": false, "models": [], "reason": "unreachable" },
    { "engine": "llamacpp", "endpoint": "http://127.0.0.1:8080/v1/models",
      "detected": false, "models": [], "reason": "unreachable" },
    { "engine": "hermes", "endpoint": "", "detected": false, "models": [],
      "reason": "endpoint_not_configured" }
  ],
  "elapsedMs": 23,
  "budgetMs": 2500
}
```

This is a real detection of Ollama (4 models) on the 10 GB box and confirms
the not-detected paths. Hermes was not probed because no endpoint is
configured in this lane; note that a Hermes API on this host listens on
`100.76.232.155:8642` (LAN-bound), not loopback, which is why an endpoint must
be supplied by configuration rather than assumed.

## What is not verified (external)

- All four engines running **simultaneously** and detected on the 10 GB box is
  not demonstrated here: LM Studio and llama.cpp are not running, and starting
  real engines is outside this lane's scope. Each detection rule is proven
  with stubs and loopback sockets instead. The "each engine detected" lane
  verification is therefore external/manual on a box with all four running.

## Scope and safety

- Work only in `work/leadjin/lane-L6.1` on branch `transform/L6.1`; no push.
- No real engine or server started; no listener left behind (checked with
  `ss -tlnp` for this lane's pids).
- No test against port 3001. No secrets committed or logged.
- The prior test and runner paths were replaced in place (same paths, no
  deletions); the old implementation that assumed port 8642 and had no total
  budget is gone.

## Commits

- Implementation: `87704f944f73510b681a85a07d931529a06b3a8a`
  (`L6.1: detect Ollama, LM Studio, llama.cpp and the Hermes-managed engine`)
- Base: `2106bbd` (`origin/transform/main`)