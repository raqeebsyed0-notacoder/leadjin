# W0 Baseline — LeadJin transformation evidence

Captured 2026-12-09 from worktree `work/leadjin/transform-wt` at `transform/main`.
Read-only capture: no servers started, no suites run, no pushes, no files modified other than this one.

## 1. Git HEAD

- HEAD SHA: `516b84ac751f20b072653c1134ea3ca372aa90f9`
- Branch: `transform/main`
- Commit subject: `fix(security,ui,config): boot guard, signed feed token, masked logs, scope allowlist, own-key only, empty states`

## 2. Toolchain

- Node: `v24.22.1`
- npm: `10.9.2`

## 3. Route registrations in `app/server.ts`

Command: `grep -cE 'app\.(get|post|put|patch|delete)\(' app/server.ts`

- Route registrations: **218**

## 4. Line count of `app/server.ts`

Command: `wc -l app/server.ts`

- Total lines: **9060**

## 5. Test files under `app/` (excluding `node_modules`)

Command: `find app -name '*.test.ts' -not -path '*/node_modules/*' | wc -l`

- `*.test.ts` files: **57**
- All 57 live under `app/tests/` (no `*.test.ts` elsewhere under `app/`).

## 6. Scripts block of `app/package.json`

```json
{
  "dev": "tsx server.ts",
  "start": "NODE_ENV=production tsx server.ts",
  "build:server": "tsc --project tsconfig.server.json",
  "kill": "npx kill-port 3000 3001 24700",
  "build": "vite build",
  "preview": "vite preview",
  "clean": "rm -rf dist",
  "test": "vitest run",
  "test:isolated": "API_URL=http://localhost:3456 vitest run",
  "test:watch": "vitest",
  "lint": "tsc --noEmit",
  "cap:init": "npx cap init LeadJin com.leadjin.app --web-dir=dist",
  "cap:add-android": "npx cap add android",
  "cap:copy": "npx cap copy android",
  "cap:open": "npx cap open android",
  "cap:sync": "npm run build && npx cap copy android",
  "check:tokens": "node ../audit/checks/check-tokens.mjs"
}
```

Full key order in the file: `dev`, `start`, `build:server`, `kill`, `build`, `preview`, `clean`, `test`, `test:isolated`, `test:watch`, `lint`, `cap:init`, `cap:add-android`, `cap:copy`, `cap:open`, `cap:sync`, `check:tokens`.

## 7. Step names of `.github/workflows/ci.yml`, in order

1. `Install` (`actions/checkout`)
2. `Typecheck legacy tests and manual scripts (non-blocking)` (`actions/setup-node`, `continue-on-error: true`)
3. `Typecheck`
4. `Dependency audit`
5. `Build`
6. `Start service`
7. `Tests`

Notes: the two action-only entries (`actions/checkout`, `actions/setup-node`) carry no `name:`; the list above is the ordered sequence of named steps. Job is `build-and-test` (runs-on `ubuntu-latest`, timeout 15 min, working-directory `app`).

## 8. SHA-256 of `app/src/landing/landingTranslations.ts`

```
0399c68d9e47000081d921aa8293c10620b42e9c0c7ce2befddb7cae3d5920af
```

## Provenance / limits

- All values above were measured directly in this worktree during the capture run; nothing was inferred, sampled, or approximated.
- Not executed by this capture: `npm test`, any test suite, builds, servers, or port 3001. Those are out of scope for the baseline snapshot.
- No `.db` files were read or written; `app/data/test-gate1.db` was not touched.