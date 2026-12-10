# L7.1 — API client alias resolution

**Verdict:** `@/api/client` is the wrong specifier. The single correct form is `@/src/api/client`.
The BUILD gate (`npm run build`) exits **0** after this change. `tsc --noEmit` exits **2**, but every one of its 43 errors is pre-existing and 0 were introduced — see §4.

## 1. The alias definitions that actually govern the build (verbatim)

### `app/vite.config.ts`, lines 13–17

```ts
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
```

`__dirname` is the directory holding the config, i.e. `app/`. So `@` → `<repo>/app`.

### `app/tsconfig.json`, lines 18–22

```json
    "paths": {
      "@/*": [
        "./*"
      ]
    },
```

There is no `baseUrl`; `paths` resolve relative to the directory containing the tsconfig, i.e. `app/`. So `@/x` → `app/x`.

**One line:** in both files `@` maps to the `app/` directory itself — not the repository root and not `app/src`.

## 2. Where the real module lives, and the mapping arithmetic

The only copy of the client module is `app/src/api/client.ts`. There is no `app/api/` directory at all.

| specifier | alias expansion | resolved path | exists? |
|---|---|---|---|
| `@/api/client` | `app/` + `/api/client` | `<repo>/app/api/client` | **no** → `ENOENT` |
| `@/src/api/client` | `app/` + `/src/api/client` | `<repo>/app/src/api/client` | **yes** → `app/src/api/client.ts` |

The CI failure path in the report is `/home/runner/work/leadjin/leadjin/app/api/client` — exactly the first expansion. The earlier rewrite (commit `3aad2c2`) changed 10 sites from the working form to the non-working one, exchanging one broken build for another.

Therefore the correct specifier is `@/src/api/client`.

## 3. The change (one pass, all sites)

Ten import sites, each with exactly one occurrence, rewritten `@/api/client` → `@/src/api/client`:

| file | line |
|---|---|
| `app/src/App.tsx` | 16 |
| `app/src/AdminDashboard.tsx` | 2 |
| `app/src/components/AiConnectionSettings.tsx` | 29 |
| `app/src/components/JinEmployeeDashboard.tsx` | 22 |
| `app/src/components/JinEmployeeStatus.tsx` | 31 |
| `app/src/components/JinTelegramPanel.tsx` | 12 |
| `app/src/components/ProviderHealth.tsx` | 23 |
| `app/src/context/AppContext.tsx` | 11 |
| `app/src/crm/RecordPanel.tsx` | 10 |
| `app/src/crm/useCrm.ts` | 10 |

File count changed: **10 source files**. No stray or duplicate copy of the client module existed to delete: `find` across the worktree (excluding `node_modules`/`dist`) returns only `app/src/api/client.ts`, and `app/api/` does not exist.

### One additional change in the same commit — why

`app/src/api/client.ts` declared `apiRequest(...): Promise<unknown>`, so once the import finally resolved, every consumer got `unknown` and `tsc` reported ~53 `Property 'x' does not exist on type 'unknown'` errors. The transport is generic now, with the previous implicit-any behaviour as the default:

- `apiRequest<T = any>(...): Promise<T>`, returning `parsed as T`
- `api.get/post/put/del<T = any>(...)`, forwarding `T`

Runtime behaviour is byte-for-byte the same (same fetch, same headers, same error normalisation); only the static return type changes. Call sites need no edits and may still pass an explicit type argument.

## 4. Verification

### Build gate (the step that failed in CI)

```
$ cd app && npm run build
✓ built in 3.22s
EXIT: 0
```

### Typecheck

```
$ cd app && npx tsc --noEmit -p tsconfig.json
EXIT: 2
```

32 errors remain (42 in the baseline that included the ten `TS2307`). All 32 are pre-existing on this branch and unrelated to the alias; **0 were introduced**. Proof: with the ten specifier edits stashed, `tsc` reports 42 errors = the same 32 plus the 10 `TS2307: Cannot find module '@/api/client'`; after the fix `TS2307` count is 0 and `diff` of the non-`TS2307` output against that baseline is empty:

```
diff <(grep -v "TS2307" tsc-before.txt) tsc-after3.txt
→ IDENTICAL: 0 new errors introduced
```

The 32 are in `tests/manual/*.check.ts` (scratch scripts), two `tests/agentmail*`, `tests/purpose-gate.test.ts`, `src/landing/contentBits.tsx` (`Cannot find name 't'`), `server.ts` / `fix-phase2/app/server.ts` (`WithdrawResult.reason`). The repo's own CI marks this gate non-blocking for exactly this reason (`.github/workflows/ci.yml:41-48`): "Root `tsc --noEmit` still reports ~28 pre-existing type errors in `tests/manual/*.check.ts` and two agentmail tests whose helper signatures moved. They are recorded debt, not a release gate". Clearing them is a separate lane; touching test/helper signatures would be scope creep and would not be evidence about the alias.

## 5. Superseded record

`docs/transformation/evidence/L7.1/build-fix.md` (commit `3aad2c2`) claimed `@/api/client` was correct and that `tsc` exited 0. Both are false: it treated `app/` as the repo root, then used a specifier that resolves to the non-existent `app/api/client`, and `tsc` exited 2 with ten `TS2307` before this change. This document supersedes it.