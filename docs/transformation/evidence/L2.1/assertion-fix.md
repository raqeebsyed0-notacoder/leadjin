# L2.1 — assert the coded fields, tolerate additive diagnostic keys

Branch: `transform/envelope` (worktree off `transform/main` @ `4b4a7e6`)
Date: 2026-12-10
Product file changed: `app/tests/error-middleware.test.ts` only. `app/server.ts` and the error middleware are untouched.

## Why

`tests/error-middleware.test.ts > L2.1 error middleware > provider down on /api/jin/chat answers within 5 s with a coded error, not a hang` was red on CI run `48444353552` after seven lanes merged. A merged lane added diagnostic keys (`detail`, `provider`) to the `/api/jin/chat` provider-down error body, and the helper's exact key-set assertion no longer held. The ruling: keep the richer envelope — `detail` is what L2.1's truthful-codes goal exists to carry, and additive keys break no caller — and widen the assertion to require `code` plus `error` present while tolerating extra keys.

## Before

`app/tests/error-middleware.test.ts:75` (helper `assertJsonErrorShape`):

```ts
  expect(Object.keys(body).sort()).toEqual(['code', 'error']);
```

Reproduced on `lane-envelope` before the edit (`cd app && npx vitest run tests/error-middleware.test.ts`):

```
 FAIL  tests/error-middleware.test.ts > L2.1 error middleware > provider down on /api/jin/chat answers within 5 s with a coded error, not a hang
AssertionError: expected [ 'code', 'detail', 'error', …(1) ] to deeply equal [ 'code', 'error' ]

- Expected
+ Received

  [
    "code",
+   "detail",
    "error",
+   "provider",
  ]

 ❯ assertJsonErrorShape tests/error-middleware.test.ts:75:36
...
 Test Files  1 failed (1)
      Tests  1 failed | 3 passed (4)
EXIT=1
```

The received body keys were `code`, `detail`, `error`, `provider` — the coded envelope plus the diagnostic fields.

## After

`app/tests/error-middleware.test.ts:75-76`:

```ts
  expect(body).toHaveProperty('code');
  expect(body).toHaveProperty('error');
```

What this changes and does not change:

- Requires `code` and `error` to be present in the JSON error body; extra keys (`detail`, `provider`, …) are tolerated.
- The following assertions are untouched: `typeof body.error === 'string'`, `typeof body.code === 'string'`, and `body.code.length > 0` — so `code` must still be a non-empty coded string.
- Every other assertion in the file is untouched, including the `elapsed` `< 5000` 5-second timing check, the 404/400/413 status assertions, and the specific `bad_request` / `payload_too_large` code expectations.

After (`cd app && npx vitest run tests/error-middleware.test.ts`), with the exit code captured:

```
EXIT=0

 RUN  v4.1.2 /home/euphoria/euphoria-v2/work/leadjin/lane-envelope/app


 Test Files  1 passed (1)
      Tests  4 passed (4)
   Start at  04:23:01
   Duration  1.75s (transform 766ms, setup 0ms, import 21ms, tests 1.55s, environment 0ms)
```

## Verification

```
cd /home/euphoria/euphoria-v2/work/leadjin/lane-envelope/app
npx vitest run tests/error-middleware.test.ts
# exit code: 0
# Test Files  1 passed (1)
#      Tests  4 passed (4)
```

The test's own in-process server on a throwaway DB copy (port 3762) is part of the test; this lane started no server, touched no live database, and pushed nothing.