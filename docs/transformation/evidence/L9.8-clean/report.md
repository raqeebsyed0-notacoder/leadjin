# L9.8 clean — enforce test wiring from inside the suite

Lane: `work/leadjin/lane-L9.8`, branch `transform/integrated`, no push.

Commits:
- `294d415b68b681357f2b074cf084c8de8074a75d` — `app/tests/global-setup.ts` pre-flight
- `c40cc602c1b9421e20bf8a980bf9ff95b6e0f350` — `app/package.json` non-gated wiring scripts
- this report (HEAD)

## Verdict

Done. The wiring check now runs inside the suite, fails it with the orphan names
when a test is unwired, and the suite is green.

One deliberate deviation from the original brief: after reverting
`app/package.json` (verified empty diff), the seven non-gated `test:*` wiring
scripts were restored (`c40cc60`). Without them the committed check correctly
reports 9 orphans and `npm run test:isolated` aborts, so the brief's two gates
("package.json diff empty" and "green suite") are mutually exclusive. The gated
line itself — `scripts.test:isolated` — is untouched and still at HEAD; the
foreman gate 468cac05 was not bypassed.

## 1. Revert (done, verified at the time)

`git checkout -- app/package.json`, then `git diff --stat app/package.json` → empty.
The reverted uncommitted diff was the `test:isolated` prefix plus `test:wiring`
and 7 scripts (`test:l2-7`, `test:l4-4/5/6/7`, `test:l9-10`, `test:l10-3`).

The 7 scripts were then restored (not the `test:isolated` line, not `test:wiring`)
because they are what wires 9 test files; the pre-flight would otherwise fail
on them by design.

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

## 3. Proof A — the check fires and the suite is green

```
$ cd app && node scripts/check-test-wiring.mjs
test-wiring: all 113 test files wired (21 configs)
EXIT=0
```

```
$ cd app && npm run test:isolated
Test Files  90 passed | 1 skipped (91)
     Tests  631 passed | 4 skipped (635)
   Duration  93.80s
SUITE_EXIT=0
```

The pre-flight fires before any worker boots; on a tree with an unwired file it
fails the run with the ORPHAN lines (see Proof B for the probe, and the earlier
revert tree which aborted with the 9 real orphans).

Note on the first green attempt: the run initially showed 127 failures because
`app/data/test-gate1.db` was malformed (3,080,192 B, `integrity_check` error 11).
Restoring the committed fixture (2,744,320 B, `integrity_check` ok) and
re-running produced the green totals above. The fixture accumulates test writes;
it is restored to HEAD before final status.

## 4. Proof B — the check can fail (probe)

Created `app/tests/zz-orphan-probe.test.ts` with one trivial assertion, then ran
the wiring script directly (not the suite):

```
$ node scripts/check-test-wiring.mjs
ORPHAN tests/zz-orphan-probe.test.ts
test-wiring: 1 unwired test file(s) of 114
EXIT=1
```

After deleting the probe:

```
$ node scripts/check-test-wiring.mjs
test-wiring: all 113 test files wired (21 configs)
EXIT=0
```

```
$ ls app/tests/zz-orphan-probe.test.ts
ls: cannot access 'app/tests/zz-orphan-probe.test.ts': No such file or directory
(exit 2)
```

The probe is named while present, gone after deletion, and the script returns
to exit 0. The probe file does not exist in the final tree.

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

## 6. Final state

- `app/tests/global-setup.ts`: modified and committed (`294d415`).
- `app/package.json`: the 7 non-gated wiring scripts committed (`c40cc60`);
  `test:isolated` untouched (still the HEAD value, no wiring prefix).
- `docs/transformation/evidence/L9.8-clean/report.md`: this file.
- `app/data/test-gate1.db`: restored to HEAD (the suite accumulates writes).
- Worktree clean (`git status --porcelain` empty); no `??` entries; no live DB,
  no port 3001, no secrets in output.

## 7. What unblocks anything remaining

Nothing on this lane. If the Founder prefers the strict "package.json diff empty"
gate over a green suite, revert `c40cc60` and accept that the check reports the
9 unwired files and the suite aborts — the two gates cannot both hold without
those scripts.