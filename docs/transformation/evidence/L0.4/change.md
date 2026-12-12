# L0.4 — LJ-013: data dir and prod-DB path config (grep `/home/euphoria` → 0)

Branch: `transform/L0.4` · Base: `transform/main` @ 99ade06 · Date: 2026-12-10
Files: `app/src/services/appPaths.ts` (new), `app/src/services/dbTopology.ts`,
`app/src/services/layaDecision.ts`, `app/src/services/contactHarvest.ts`,
`app/src/services/huntOrchestrator.ts`, `app/src/services/legacyEngines.ts`,
`app/scripts/proposal_test.ts`, `app/tests/appPaths.test.ts` (new)

## What changed

One new config module, `app/src/services/appPaths.ts`, owns every runtime path.
It resolves each value in a fixed order — first non-empty env var, else a
default derived from the module's own location (`import.meta.url`) — and
contains no absolute host path. The five files that previously hard-coded
`/home/euphoria/...` now call it.

| Value | Env override | Default (no env) |
|---|---|---|
| data dir | `LEADJIN_DATA_DIR` | `<app>/data` |
| production / ORIG DB | `LEADJIN_PROD_DB_PATH` | `realpath(<data>/leadjin.db)` when that repaired symlink exists, else the link path |
| runtime / MIG DB | `DATABASE_PATH`, then `DB_PATH` | `./leadjin.db` (cwd-relative — unchanged, same as `server.ts`) |
| tinyfish CLI | `TINYFISH_BIN` | `tinyfish` (resolved from `PATH` at exec) |
| proposal output dir | `LEADJIN_PROPOSAL_DIR` | `<repo>/proposals` (sibling of `app/`) |
| harness `config.yaml` | `LEADJIN_HARNESS_CONFIG` | nearest `.hermes/config.yaml` up from `<app>/src/services`: `<app>/.hermes`, `<repo>/.hermes`, `<repo parent>/.hermes` |

Blank/whitespace-only env values count as unset, so `DATABASE_PATH=""` cannot
silently switch a deployment to a different file.

## Hardcoded paths found → where they come from now

`grep -rn '/home/euphoria' app/src app/scripts --include=*.ts` before: **9**.
After: **0**. The 9 grep matches are rows 1–2 (`dbTopology.ts`), 7
(`contactHarvest.ts`), 8 (`huntOrchestrator.ts`), 9–10 (`proposal_test.ts`) and
11 (`legacyEngines.ts`, 3 comment lines). Rows 3–5 are exported constants built
from the same `APP_DIR` (not grep hits, same hardcode), and row 6 is
`layaDecision.ts`'s resolver, which had no hardcoded path and was consolidated
into the module anyway.

| # | File:line before | What it was | Now |
|---|---|---|---|
| 1 | `dbTopology.ts:17` | `const APP_DIR = '/home/euphoria/euphoria-v2/work/leadjin/app'` — the fixed app root | `appPaths.ts` `APP_ROOT` from `import.meta.url`; `PRODUCTION_DB_LINK = path.join(resolveDataDir(), 'leadjin.db')` (`dbTopology.ts:27`) |
| 2 | `dbTopology.ts:24` | `ORIG_DB_ABSOLUTE` — the ORIG folder path used as a last-resort fallback | gone. Default is the repaired symlink `<data>/leadjin.db`, `realpath`'d when present; if it is absent the link path is returned and reported absent. `LEADJIN_PROD_DB_PATH` is the explicit escape hatch |
| 3 | `dbTopology.ts:20` (exported `PRODUCTION_DB_LINK`) | same fixed app root | `resolveDataDir()` + `'leadjin.db'` (`dbTopology.ts:27`) |
| 4 | `dbTopology.ts:36` (exported `PRODUCTION_DB_PATH`) | `realpath(link)` else `ORIG_DB_ABSOLUTE`, computed at import | `appPaths.ts:resolveProductionDbPath()` (`appPaths.ts:66-80`); constant re-exported for existing importers (`dbTopology.ts:24`) |
| 5 | `dbTopology.ts:37-38` (exported `RUNTIME_DB_PATH`) | `DATABASE_PATH \|\| DB_PATH \|\| './leadjin.db'` | `appPaths.ts:resolveRuntimeDbPath()` (`appPaths.ts:82-84`); precedence and relative default unchanged, now resolved to an absolute path |
| 6 | `layaDecision.ts:52-62` | local `resolveHarnessConfigPath()` with its own candidate list | `appPaths.ts:resolveHarnessConfigPath()` (`appPaths.ts:103-114`), same override and same three candidates in the same order |
| 7 | `contactHarvest.ts:43` | `TINYFISH_BIN = "/home/euphoria/.local/bin/tinyfish"` (CLI binary, not a data file) | `resolveTinyfishBin()` (`contactHarvest.ts:44`); default `tinyfish` on `PATH` |
| 8 | `huntOrchestrator.ts:643` | same absolute path passed to `execFile` | `resolveTinyfishBin()` (`huntOrchestrator.ts:644`) |
| 9 | `proposal_test.ts:3` | `process.env.DATABASE_PATH \|\| "/home/.../app/leadjin.db"` | `resolveRuntimeDbPath()` (`proposal_test.ts:4`) |
| 10 | `proposal_test.ts:36` | `"/home/.../work/leadjin/proposals"` (output dir) | `resolveProposalDir()` (`proposal_test.ts:37`) |
| 11 | `legacyEngines.ts:6,9,10` | comment-only block listing the ORIG tree's absolute paths | reworded to the relative in-tree layout under `preserved-orig-only/`; no information lost, no host path |

Rows 7–8 are CLI binary paths rather than data files, but the acceptance
criterion is `grep` 0 across `app/src` and `app/scripts`, and a hardcoded
tool path has the same clean-install defect, so they route through the same
module. Verified identical on this host: `command -v tinyfish` →
`/home/euphoria/.local/bin/tinyfish`, so the default resolves to the same
binary as the old literal.

### Behaviour note (deliberate)

When `<data>/leadjin.db` does not exist, the old code silently returned the
hard-coded ORIG folder. That fallback is exactly the host layout this lane
removes, so it is gone: the link path is returned and callers report the
database absent. Set `LEADJIN_PROD_DB_PATH` to point at the ORIG file
explicitly. With the symlink in place (the normal repaired layout) the
resolved file is unchanged — see the equivalence check below.

## Test

`app/tests/appPaths.test.ts` — 8 cases, vitest (the project's runner), 99 ms,
server-free: it imports no service and opens no database.

```
$ cd app && npm run test:paths
> vitest run --config vitest.config.paths.test.ts

 Test Files  1 passed (1)
      Tests  8 passed (8)
   Duration  99ms
```

The file is also in the `include` list of `app/vitest.config.ts` (both the
default and the isolated config), so `npx vitest run` — the CI command — runs
it in the real suite. The dedicated config exists because the shared
`tests/global-setup.ts` starts a throwaway service and, when `API_URL` is
unset, would register a user against the live service on :3001; a pure path
test must not pull that in. Running it through the default config with the
CI-identical isolated mechanism (`API_URL` + `TEST_DB_PATH` pointing at a scratch
DB) also passes 8/8.

Covers: env override wins over default; default is module-relative and does not
move with `cwd`; the repaired symlink is still followed; a broken link does
not fall back to a host path; `DATABASE_PATH` > `DB_PATH` > default with blank
values ignored; tool/proposal overrides; harness-config override and fall-through;
and a source guard that the config module itself contains no `/home`, `/Users`
or `/tmp` literal.

## Verification

```
$ grep -rn '/home/euphoria' app/src app/scripts --include=*.ts | wc -l
0

$ cd app && npx tsc --noEmit -p tsconfig.server.json
(no output) exit 0

$ cd app && npm run test:paths
 Test Files  1 passed (1)
      Tests  8 passed (8)
   Duration  99ms          # new test, server-free; also in the default include for CI

$ npx tsc --noEmit -p tsconfig.l04.tmp.json   # same config + scripts/proposal_test.ts
exit 0        # temp config removed after the check
```

### Default resolution is unchanged on a host-like layout

Replicated the pre-change formula against the new module in a scratch tree
(`/tmp/l04-sim/app` with `data/leadjin.db → ORIG db`, no env set):

```
{
  "dataDir": "/tmp/l04-sim/app/data",
  "newProd": "/home/euphoria/LEADJIN COMPLETE FOLDER/.../leadjin/data/leadjin.db",
  "oldProd": "/home/euphoria/LEADJIN COMPLETE FOLDER/.../leadjin/data/leadjin.db",
  "prodIdentical": true,
  "newRuntime": "/tmp/l04-sim/app/leadjin.db",
  "oldRuntime": "/tmp/l04-sim/app/leadjin.db",
  "runtimeIdentical": true
}
```

The production path still resolves through the repaired symlink to the same
ORIG file; the runtime path is still `<cwd>/leadjin.db`.

### End-to-end read of both DBs through the new config

Dry run (writes nothing) with `LEADJIN_DATA_DIR` + `DATABASE_PATH` pointing at
scratch paths, production DB left to the default symlink:

```
production: .../LEADJIN SEPERATE BUSINESS MODULE/leadjin/leadjin/data/leadjin.db exists: true
runtime:    /tmp/l04-sim/app/leadjin.db exists: true
dryRun: true written: 0 inserted(would be): 979
per_table: suppression_list 2, jin_chat_messages 60, email_templates 55, leads 862 (would insert)
```

Source is the same ORIG file as before the lane; the runtime target is the
configured path; `written: 0` confirms the dry run did not touch either DB.

## Scope notes / limits

- `app/server.ts` was not touched (other lanes own it). It keeps its own
  `./leadjin.db` default, which matches `RUNTIME_DB_PATH`'s default.
- No database file was moved or copied. `/tmp/l04-sim` holds only an empty
  scratch runtime DB and a symlink to the existing ORIG file; the real databases
  were opened read-only, and the import was a dry run.
- `app/verify_leadjin.ts` (outside this lane's `app/src`/`app/scripts` scope and
  outside the grep gate) still hardcodes three absolute paths: the provider
  ledger `app/.leadjin/provider-ledger.json`, the `.leadjin` directory, and
  `/home/euphoria/euphoria-v2/.hermes/.env` (read for the API server key in
  `overbudget` mode). It is a verification script, not runtime, and belongs to
  its own lane; flagged here so it is not lost.