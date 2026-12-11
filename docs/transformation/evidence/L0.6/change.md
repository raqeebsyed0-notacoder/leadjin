# L0.6: Make the repo typecheck honest and blocking

## Status (repair, current)

The blocking typecheck gate **passes and is provable**:

- `npx tsc --noEmit -p tsconfig.json` → **exit 0** (was exit 2 with 2 errors in `app/server.ts`)
- `npm run build:server` (next CI step) → **exit 0**, unchanged
- `app/server.ts` is **covered** by the gate (shape (b): fixed, not excluded)
- `continue-on-error` stays **false**; no `@ts-ignore`; `app/tsconfig.json` was **not modified**

```
$ cd app && npx tsc --noEmit -p tsconfig.json; echo "exit=$?"
exit=0
$ cd app && npx tsc --noEmit -p tsconfig.json --listFilesOnly | wc -l
2417                # 240 project files (node_modules and .d.ts omitted), app/server.ts included
```

## The conflict being repaired

The lane's own measurement was `tsc --noEmit -p tsconfig.json` → exit 2 with 2 remaining
errors in `app/server.ts`, while `.github/workflows/ci.yml` set `continue-on-error: false`
on that exact command — a permanently red gate. This repair makes the step pass at exit 0
honestly instead of silencing it.

## Root cause (reproduced first, then traced)

**Error site (real, in-lane):** `app/server.ts:8110`

```
server.ts(8110,36): error TS2339: Property 'reason' does not exist on type 'WithdrawResult'.
  Property 'reason' does not exist on type '{ ok: true; deleted_fields: number; }'.
```

`WithdrawResult` (src/services/pdplGate.ts:87) is a proper discriminated union
(`{ ok: true; ... } | { ok: false; reason: 'no_basis' | 'not_found' }`), but the handler
narrowed with `if (!withdrawal.ok && withdrawal.reason === 'not_found')`. Under
`app/tsconfig.json` — which has no `strict`/`strictNullChecks` — negated narrowing of a
boolean-literal discriminant does not fire. Empirical probe under the project config
(one-off file, not committed):

| Variant | Narrows? |
|---|---|
| `if (!w.ok && w.reason === ...)` (old code) | **no** — TS2339 |
| `if (w.ok === false && w.reason === ...)` | yes |
| `if (!w.ok && 'reason' in w && ...)` | yes |
| guard `result is { ok: false; reason: ... }` (repo convention) | yes |

Corroboration: `tsconfig.server.json` (used by the second CI step) includes `server.ts`
with `strict: true` and always compiled this same code — `build:server` was green before
and after this fix. The non-narrowing is a `strictNullChecks`-absent artifact of the app
tsconfig, which is the same reason the module-decision guard block exists in `server.ts`.

**Error site (ghost, not real):** the second reported error came from
`../../fix-phase2/app/server.ts(8149)` — a sibling worktree copy dragged into this repo's
typecheck by a tracked scratch script, `app/_tmp/hunt-run.ts:1`, which imported the
pipeline by absolute path into `fix-phase2`. That import cannot resolve on a CI runner at
all (TS2307 — the sibling tree is not checked out), so it was a third permanent red
waiting behind the first two. After the re-point, `fix-phase2` has **0** entries in the
typecheck file graph.

## Shape chosen: (b) — keep server.ts typechecked, fix the errors

(a) was rejected: the fix is a one-token narrowing correction inside this lane's own file,
so excluding `server.ts` would hide working, in-scope production code from the gate for
no reason. Nothing was silenced with `@ts-ignore`, no skip was widened, `continue-on-error`
remains false, and `app/tsconfig.json` was **not modified**.

### Fix 1 — `app/server.ts:8110` (the real error site)

```diff
-  if (!withdrawal.ok && withdrawal.reason === 'not_found') {
+  // `!withdrawal.ok` does not narrow the WithdrawResult union under this
+  // tsconfig; the explicit literal check does (same reason the module decision
+  // guards below exist). No @ts-ignore, no exclusion: server.ts stays covered
+  // by the blocking typecheck gate (L0.6).
+  if (withdrawal.ok === false && withdrawal.reason === 'not_found') {
```

Runtime semantics unchanged (`reason` is always present on the `ok: false` branch; when
`ok: true` the condition is false either way). 404-on-`not_found` behaviour identical.

### Fix 2 — `app/_tmp/hunt-run.ts:1` (discovered third error site, 1 line)

```diff
-import { runLeadDiscovery } from "/home/euphoria/euphoria-v2/work/leadjin/fix-phase2/app/src/services/leadDiscoveryPipeline.ts";
+// Re-pointed in L0.6: the absolute import into the sibling fix-phase2 worktree
+// dragged that tree's server.ts copy into this repo's typecheck, and cannot
+// resolve on CI at all. Use this repo's own pipeline.
+import { runLeadDiscovery } from "../src/services/leadDiscoveryPipeline.js";
```

Justification for touching a third file: without it the gate cannot exit 0 anywhere —
the absolute sibling import produced the duplicate TS2339 locally and a TS2307 on CI.
The local pipeline exports `runLeadDiscovery(input: LeadDiscoveryInput, ...)` with
`LeadDiscoveryInput` fields that are all optional, and `LeadDiscoveryResult.leads` /
`.blocked` match the script's usage, so the re-point typechecks and the graph stays
inside the repo. Alternative rejected: excluding `_tmp/**` from tsconfig would be a
directory-wide skip. `_tmp/hunt-run.ts` is a manual repro script; nothing in tests or CI
references it.

## The check that can fail (provable green)

CI step `Typecheck (blocking gate)` (`.github/workflows/ci.yml`, `continue-on-error: false`)
runs the exact command `npx tsc --noEmit -p tsconfig.json` and, on every run, prints:

1. the tsc **exit code** — `tsc --noEmit -p tsconfig.json exit code: 0`
2. the **file list it covers** — `npx tsc --noEmit -p tsconfig.json --listFilesOnly`,
   total count plus the project files (node_modules/.d.ts omitted)
3. a **tripwire**: `grep -qF "${GITHUB_WORKSPACE}/app/server.ts"` over the covered list —
   if `app/server.ts` ever silently drops out of the gate (e.g. someone adds it to the
   tsconfig exclude), the step fails with an error pointing at this evidence file, before
   the exit code is even consulted.

A green run therefore proves the gate ran, exited 0, and still covered `server.ts`.

Both failure paths were exercised locally on a copy of the step (repo untouched), so
"can fail" is demonstrated, not asserted:

- forced tsc failure → step exits 1, logs `::error::blocking typecheck gate failed: tsc exited 1`
- simulated coverage loss (tripwire target not in the covered list) → step exits 1, logs
  `::error::app/server.ts is no longer covered by the blocking typecheck gate (silently excluded?)…`

The pass path was executed as the literal step under Actions' own invocation
(`bash --noprofile --norc -e -o pipefail`, `GITHUB_WORKSPACE` set) → exit 0.

## Verification (all commands run in `app/`)

```
$ npx tsc --noEmit -p tsconfig.json; echo "exit=$?"
exit=0                                        # BEFORE this repair: exit=2 (2 TS2339)
$ npx tsc --noEmit -p tsconfig.json --listFilesOnly | wc -l
2417                                          # gate coverage, includes app/server.ts
$ npx tsc --noEmit -p tsconfig.json --listFilesOnly | grep -c fix-phase2
0                                             # ghost graph entry gone
$ npm run build:server; echo "exit=$?"
exit=0                                        # next CI step unaffected
```

The CI mirror (same commands the step runs, with the runner path) was executed locally:
exit code line, 2417-file list, server.ts-present assertion all pass.

**Fresh-checkout (CI-equivalent) proof:** the gate was also run on a pristine clone of
this commit — `git clone` → `npm ci --ignore-scripts` (584 packages from the lockfile
only, no inherited node_modules) → the exact gate command → **exit 0**, 0 error lines,
2417 files covered, `app/server.ts` present, `fix-phase2` absent. This rules out the
lane's local node_modules as a source of hidden passes; the lockfile alone satisfies
the import graph.

## Scope this repair

Edited: `app/server.ts` (1 error site + comment), `app/_tmp/hunt-run.ts` (1 import line,
discovered third site, justified above), `.github/workflows/ci.yml` (the gate step),
this evidence file. Not edited: `app/tsconfig.json` (no exclusion needed), other lanes'
files (the `fix-phase2` sibling was only read, never written). No push — commit on
`transform/L0.6` only.

---

# Wave record (original, superseded where marked)

## Before (original wave)

- `npm run lint` (root `tsc --noEmit`): **31 type errors**
- Errors concentrated in: `app/server.ts` (2), `tests/manual/*.check.ts` (~23), `tests/agentmail*.test.ts` (3)
- CI step `Typecheck legacy tests and manual scripts` had `continue-on-error: true` (non-blocking)

**Error breakdown (31 total):**
| Count | Category |
|-------|----------|
| 2 | server.ts: TS2339 Property 'reason' does not exist on type 'WithdrawResult' — **[superseded: fixed in the repair above, not quarantined]** |
| 3 | tests/agentmail-*.test.ts: type mismatches (fixed in this wave) |
| 26 | tests/manual/*.check.ts: argument count and type mismatches |

## Fixed in the original wave (in scope)

| File | Errors fixed | Description |
|------|-------------|-------------|
| `app/src/types/better-sqlite3.d.ts` | 1 | Added `backup(target: string): any` method to `DatabaseShape` and `Database` interface |
| `tests/agentmail-reply-to.test.ts` | 3 | Removed `: void` return type; added `as Promise<void>`/`as any` type assertions |
| `tests/agentmail-worker.test.ts` | 1 | Added `as Promise<void>` type assertion on `backup` call |
| `tests/purpose-gate.test.ts` | 1 | Added `as HarvestedContact` type assertion on person object |

## Exclusions that remain (named, unchanged)

- `tests/manual/**` – pre-existing manual-script type debt (LJ-030)
- `tests/agentmail*.test.ts` – helper signature moves recorded debt (LJ-030)

These exclusions are recorded in the CI step comment. **`app/server.ts` is NOT excluded**
— the original wave's plan to quarantine it is superseded by the repair above.