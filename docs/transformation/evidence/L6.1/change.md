# L6.1 Change — Detect Ollama, LM Studio, llama.cpp, Hermes-managed engine

## What changed

- `app/src/services/localModelDetector.ts` — new detector module.
  - Ollama `127.0.0.1:11434/api/tags` → `models[].name` (`model` fallback).
  - LM Studio `127.0.0.1:1234/v1/models` → `data[].id`.
  - llama.cpp `127.0.0.1:8080/v1/models` → `data[].id`.
  - Hermes: configured endpoint + `/health` then `/v1/models`; no default port,
    no probe when unconfigured.
  - 700 ms hard per-probe timeout, 2500 ms total budget (shared abort), one
    attempt per probe, no retries, never throws.
  - Returns `detected` plus the models each engine lists.

- `app/tests/localModelDetector.test.ts` — replaced with 10 tests covering
  detected cases, not-detected cases, per-probe timeout, total budget, no
  retries, no Hermes port assumption, malformed responses, the sub-3 s default
  budget, and loopback stub sockets (closed afterwards). Tests use an injectable
  fetch or local stub sockets on ephemeral 127.0.0.1 ports; no real engine or
  public-port server is started.

- `app/vitest.localmodel.config.ts` — unchanged runner path, now points at the
  replaced test file.

The prior implementation (assumed Hermes port 8642, 2 s per probe with no total
budget, closed-port-only test) is replaced.

## Verification

See `docs/transformation/evidence/L6.1/report.md` for the full evidence:
endpoints and rules, timeout budget, all 10 test results, tsc/build/lint exit
codes, the read-only live check on the 10 GB box, and the commit SHA.