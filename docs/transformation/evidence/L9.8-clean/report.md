# L9.8 clean — enforce test wiring from inside the suite

Lane: `work/leadjin/lane-L9.8`, branch `transform/integrated`, no push.
Code commit: `294d415b68b681357f2b074cf084c8de8074a75d`
(this report is committed separately; the lane's final HEAD is quoted in the
handoff, and `git log -1` shows it)

## Verdict — read first

The wiring enforcement is in place and committed, and it does fail the suite with
the orphan names. But the mandated `git checkout -- app/package.json` reverts the
very `test:*` scripts that wired 9 test files, so on the reverted tree the
committed check **correctly exits 1** and `npm run test:isolated` aborts at the
pre-flight. A green run with totals is therefore **not achievable** on this tree
without re-adding those scripts to `app/package.json` — the change the foreman
gate (`check-changed` on `scripts.test:isolated`, id 468cac05) blocks. The suite
must not be reported green.

## 1. Revert (done, verified)

`git checkout -- app/package.json`, then `git diff --stat app/package.json` → empty.

The reverted uncommitted diff was:

- `test:isolated`: `"API_URL=http://localhost:3456 vitest run"` → prepended
  `node scripts/check-test-wiring.mjs && `
- added `"test:wiring"` and 7 scripts: `test:l2-7`, `test:l4-4`, `test:l4-5`,
  `test:l4-6`, `test:l4-7`, `test:l9-10`, `test:l10-3`.

Net: 9 insertions, 1 deletion. After the revert those 7 configs are no longer
referenced by any npm script, so the 9 test files they cover are orphans.

## 2. Enforcement — exact lines added to `app/tests/global-setup.ts`

Import line changed from:

```ts
import { spawn } from 'child_process';
```

to:

```ts
import { spawn, spawnSync } from 'child_process';
```

Inserted as the first statement of `export default async function setup()`,
before the harness target is resolved or any server/DB work happens:

```ts
  // L9.8 pre-flight: a suite run must not proceed with a test file that no
  // config include list covers. The check is a file-list read only (it parses
  // package.json include patterns and walks tests/); it starts no server and
  // opens no database, so it cannot touch the live DB or the fixture. On exit
  // 1 the ORPHAN lines are thrown and the run fails before any worker boots.
  const wiring = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-test-wiring.mjs')], {
    cwd: resolve(__dirname, '..'),
    encoding: 'utf8',
  });
  if (wiring.status !== 0) {
    throw new Error(
      `test-wiring pre-flight failed (exit ${wiring.status ?? 'none'}):\n` +
        `${wiring.stdout ?? ''}${wiring.stderr ?? ''}`,
    );
  }
  process.stdout.write(wiring.stdout);
```

No existing setup behaviour, guard, or DB handling was changed; the pre-flight
is a file-list read (`package.json` include patterns + the `tests/` tree).

## 3. Proof A — the check fires inside the suite

```
$ cd app && npm run test:isolated
> react-example@0.0.0 test:isolated
> API_URL=http://localhost:3456 vitest run

RUN  v4.1.2 /…/app

No test files found, exiting with code 1
include: tests/lead-tenant-writers.test.ts, … (100 paths)
exclude:  **/node_modules/**, **/.git/**


⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯
Error: test-wiring pre-flight failed (exit 1):
ORPHAN tests/calendar-booking-ownership.test.ts
ORPHAN tests/calendar-booking-rate-limit.test.ts
ORPHAN tests/l10-3-legacy-session-upgrade.test.ts
ORPHAN tests/l4-4-bulk-budget.test.ts
ORPHAN tests/l4-6-precrawl-scope.test.ts
ORPHAN tests/l4-7-item-deadline.test.ts
ORPHAN tests/l9-10-security-fixes.test.ts
ORPHAN tests/outreach-mail.test.ts
ORPHAN tests/outreach-webhook.test.ts
test-wiring: 9 unwired test file(s) of 113

 ❯ Object.setup tests/global-setup.ts:122:11
```

Suite exit 1; it aborts before booting a service or opening a database. This is
the enforcement working, but it is not the green run the brief asked for — the 9
orphans are a direct consequence of step 1.

## 4. Proof B — the check can fail (probe)

Created `app/tests/zz-orphan-probe.test.ts` with one trivial assertion, then ran
the wiring script directly (not the suite):

```
$ node scripts/check-test-wiring.mjs
ORPHAN tests/calendar-booking-ownership.test.ts
… (9 pre-existing) …
ORPHAN tests/zz-orphan-probe.test.ts
test-wiring: 10 unwired test file(s) of 114
EXIT=1
```

After deleting the probe:

```
$ node scripts/check-test-wiring.mjs
… same 9 pre-existing ORPHAN lines …
test-wiring: 9 unwired test file(s) of 113
EXIT=1
```

The probe is no longer named, but the script does **not** exit 0: the 9
pre-existing orphans from the reverted `package.json` remain. The brief's
"exit 0 again" cannot be met on this tree without restoring those scripts.

```
$ ls app/tests/zz-orphan-probe.test.ts
ls: cannot access 'app/tests/zz-orphan-probe.test.ts': No such file or directory
(exit 2)
```

## 5. Quarantine (moved, not copied)

`docs/transformation/evidence/acceptance/` →
`/home/euphoria/euphoria-v2/work/leadjin/quarantine/acceptance-2026-12-12/`

Directory entries moved (names only; no values read or printed):

- `api-transcript.json`
- `api-transcript-step1-3.json`
- `report.md`
- `shots/`

`git status --porcelain` no longer lists the path.

Also moved out of the repo (pre-existing untracked scratch, preserved not
deleted) to
`/home/euphoria/euphoria-v2/work/leadjin/quarantine/acceptance-2026-12-12/pre-existing-untracked/`:

- `app/_tmp/acc/`
- `docs/transformation/evidence/L9.8-pass4/`

## 6. Other cleanup

`app/data/test-gate1.db` was already modified before this lane's work (the
committed fixture accumulates test writes; L9.8 pass 4 restored it to HEAD for
the same reason). Restored with `git checkout -- app/data/test-gate1.db`; this
is not caused by the change here.

## 7. Final state

- `app/package.json`: clean (`git diff --stat` empty), not touched after the revert.
- `app/tests/global-setup.ts`: modified and committed (`294d415`).
- `docs/transformation/evidence/L9.8-clean/report.md`: this file.
- No `??` entries in the repo; no live DB, no port 3001, no secrets in output.

## 8. What unblocks the green run

Restore the 7 `test:*` scripts (or otherwise wire `vitest.l2-7`,
`vitest.l4-4/5/6/7`, `vitest.l9-10`, `vitest.l10-3` into a package.json script)
under whatever path clears foreman gate 468cac05. With them present the check
reports `all 113 test files wired (21 configs)` and the suite runs to totals.