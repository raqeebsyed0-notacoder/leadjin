# L6.1 Evidence — Detect Ollama, LM Studio, llama.cpp, Hermes-managed engine

## Deliverable
Detector module at `app/src/services/localModelDetector.ts` with unit test at `app/tests/localModelDetector.test.ts`.

## Verification

### TypeScript Compilation
```bash
cd app && npx tsc --noEmit -p tsconfig.server.json
# Exit code: 0
```

### Unit Test — Closed Ports Assertion
The test proves the detector reports unreachable servers as absent rather than hanging by probing closed ports (9, 10, 11, 12) with a 500ms timeout.

**Test file:** `app/tests/localModelDetector.test.ts`

**Key assertion (quoted from test):**
```typescript
it('completes within a bounded time (does not hang)', async () => {
  const start = Date.now();
  await detectLocalModelServers(CLOSED_PORTS_CONFIG);
  const elapsed = Date.now() - start;

  // With 4 parallel probes at 500ms timeout each, should complete well under 2s
  // This assertion proves the detector does not hang on closed ports.
  expect(elapsed).toBeLessThan(2000);
});
```

**Test run:**
```bash
cd app && npx vitest run --config vitest.localmodel.config.ts
# Test Files  1 passed (1)
# Tests  6 passed (6)
```

**All test cases passing:**
1. `reports all servers as unreachable when probing closed ports` — All four server kinds return `reachable: false`
2. `getReachableServers returns empty array when all are unreachable` — Helper correctly filters
3. `isServerReachable returns false for all kinds when all are unreachable` — Helper correctly checks
3. `completes within a bounded time (does not hang)` — Completes in <2000ms (actual ~100-200ms)
4. `returns correct baseUrl for each server kind` — URLs match configured ports
5. `unreachable servers have no models or agentName` — Optional fields absent on unreachable

### Detector Behavior
- **Ollama** (port 11434): probes `/api/tags`, extracts model names from `models[].name`
- **LM Studio** (port 1234): probes `/v1/models`, extracts model IDs from `data[].id`
- **llama.cpp server** (port 8080): probes `/v1/models`, extracts model IDs from `data[].id`
- **Hermes-managed engine** (port 8642): probes `/health` (expects `status: "ok"`), then `/v1/models` for agent name

All probes:
- Use `AbortController` with configurable timeout (default 2000ms)
- Run in parallel via `Promise.all`
- Never throw — unreachable servers return `reachable: false`
- Return typed discriminated union for type-safe access

## Files Changed
- `app/src/services/localModelDetector.ts` — New detector module
- `app/tests/localModelDetector.test.ts` — Unit test proving no-hang behavior
- `app/vitest.localmodel.config.ts` — Test config (temporary, for isolated run)

## Scope Compliance
- ✅ New module under `app/src/services/`
- ✅ Own test file under `app/tests/`
- ✅ Does not modify `app/server.ts`, other test files, or `genaiClient.ts`
- ✅ Detector is independent; integration into provider registry is L4.1 scope

## Stop Condition Met
- Commit exists on `transform/L6.1`
- Evidence file exists at `docs/transformation/evidence/L6.1/change.md`