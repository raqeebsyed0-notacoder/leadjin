# L1.6 evidence — preferences allowlist and signed click tokens

Branch: `transform/L1.6` (created from `transform/main`, which was taken from `main` HEAD f848807 since no transform branch existed)
Worktree: `/home/euphoria/lane-L1.6` (`../lane-L1.6` from the Hermes workspace root)
HEAD before commit: `transform/L1.6` (verified with `git symbolic-ref --short HEAD`)

## Changes

**app/server.ts** (LeadJin repo, the only `server.ts`; no `app/server.ts` exists on disk)

1. Preferences allowlist — `PUT /api/user/preferences`
   - New explicit `PREFERENCE_ALLOWLIST`: `language`, `theme`, `notifications_email`, `notifications_push`, `digest_frequency`, `marketing_emails`, `whatsapp_opt_in`.
   - Request body must be an object, else 400 `{ code: 'PREFERENCE_INVALID_BODY' }`.
   - Any key outside the allowlist → 400 `{ code: 'PREFERENCE_UNKNOWN_KEY', keys: [...] }`; nothing is written.
   - Allowlisted keys merge into existing preferences and persist as before.

2. Signed click tokens — `GET /api/email/track/:id/click`
   - New signing helpers: `signTarget(target)` / `verifyTarget(token)` — HMAC-SHA256 (keyed by `LEADJIN_CLICK_SECRET` falling back to `LEADJIN_ADMIN_SECRET`), base64url JSON `{ v, t, iat, s }`.
   - Route now requires signed `?t=` token; raw `?url=` is no longer accepted.
   - Missing token → 400 `CLICK_TOKEN_MISSING`; malformed → 400 `CLICK_TOKEN_INVALID`; tampered → 400 `CLICK_TOKEN_TAMPERED`; non-http(s) target → 400 `CLICK_TARGET_UNSAFE` / `CLICK_TARGET_INVALID`.
   - Redirect goes only to the signature-verified, protocol-checked target.
   - `injectEmailTracking` now wraps links as `.../click?t=<signed token>` instead of `?url=<raw url>`, so email click-through targets built from data are signed tokens.

3. Hygiene
   - `startServer()` is guarded by `import.meta.main`, so importing `server.ts` in tests no longer binds port 3001 / exits on missing config.
   - `google_tokens` row cast `as any` to clear a pre-existing type error on `tokens.access_token` / `refresh_token` in this file.

## Verification

`npx tsc --noEmit -p tsconfig.server.json`
- `server.ts`: 0 errors (was the only file I touched besides tests/config).
- Overall exit 2 due to **pre-existing** errors in other lanes' files, untouched and out of scope for L1.6: `src/services/i18n.ts`, `src/services/jinStealthExtractor.ts`, `src/services/linkedinHunter.ts` (`document`/DOM — `tsconfig.server.json` has `lib: ["ES2022"]` only), `src/services/jinCompleteRoutes.ts:83`, `src/services/reply-manager.ts:229`.

`npx vitest run tests/l1-6-security.test.ts` — **10 passed, 10** (no live server; supertest against the exported Express app):
1. rejects unknown preference key → 400 `PREFERENCE_UNKNOWN_KEY`
2. accepts allowlisted keys → 200, persisted and readable via `GET /api/user/preferences`
3. rejects `https://evil.example` → 400
4. rejects `//evil.example` → 400
5. rejects `javascript:` → 400
6. rejects missing click token → 400 `CLICK_TOKEN_MISSING`
7. rejects tampered click token → 400 `CLICK_TOKEN_TAMPERED`
8. rejects malformed token → 400 `CLICK_TOKEN_INVALID`
9. rejects signed `javascript:` target → 400 `CLICK_TARGET_UNSAFE`
10. redirects to valid signed target → 302 with `Location` equal to the signed target

## Files changed

- `app/server.ts` — allowlist, signing helpers, signed click route, tracking-link signing, `import.meta.main` guard
- `tests/l1-6-security.test.ts` — new test (10 cases)
- `vitest.config.ts` — added `tests/l1-6-security.test.ts` to the suite include list
- `L1-6-security-evidence.md` — this file

Scope respected: `/api/hunt` (L1.8), health (L14.1), auth/register + limiter (L1.3), telegram/precrawl (L1.2) untouched. No server left running; nothing deployed.
