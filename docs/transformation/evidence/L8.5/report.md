# L8.5 — Installable web app on iPhone (manifest, offline shell, home-screen install)

Lane: L8.5 (S, depends L8.1) · Branch: `transform/L8.5` · Base: `origin/transform/main` @ `2106bbd`
Date: 2026-12-12 · Implementation commit: `1a34477f698208e7ada79f36e5c6570c875bd84b` (`1a34477`)
This report is a follow-up commit on the same branch; the implementation commit above is the one with every check green.

**Verdict:** the manifest, offline shell, service-worker policy and registration are in place and all four checks pass (`tsc`, `build`, `lint`, 13/13 unit tests). **iPhone install and sign-in are not self-verified** — there is no device or HTTPS deployment in this lane. The exact steps a person performs are in "iPhone acceptance (human)" below.

## Files and purpose

| Path | Change | Purpose |
|---|---|---|
| `app/public/manifest.json` | modified | Install metadata: name/short_name, standalone display, start URL, brand colours, standard + maskable icons. Replaces the stale `LEADJIN | Regional Intelligence` / `#0a0a0a` / `#3182ce` manifest. |
| `app/public/sw.js` | modified | Offline shell service worker. Precaches the shell and offline page only; never intercepts/caches `/api/` or non-GET; never stores a navigation response. |
| `app/public/offline.html` | added | Branded offline fallback page, dependency-free, no API calls, served by the worker when a navigation fails. |
| `app/tests/pwa/manifest.test.ts` | added | Unit test: manifest parses, required keys, display/scope, colours equal the dark tokens in `src/index.css`, icon set (192/512 PNG + SVG, maskable present) and files exist, offline page present. |
| `app/tests/pwa/service-worker.test.ts` | added | Unit test: loads the **real** `public/sw.js` in a VM sandbox with fake `self`/`caches`/`fetch`, dispatches synthetic events. Asserts `/api/` and non-GET are skipped (no `respondWith`, no fetch, no write), an authenticated navigation is returned but not stored, offline serves the offline page, the shell is served offline, and static assets are cached. |
| `app/vitest.pwa.config.ts` | added | Isolated Vitest config: `environment: 'node'`, only `tests/pwa/**`, no `globalSetup`, no server, no `:3001`. |
| `app/package.json` | modified | Adds `test:pwa` script (`vitest run --config vitest.pwa.config.ts`). |

Registration was **not** added or duplicated: the existing single inline `navigator.serviceWorker.register('/sw.js')` in `app/index.html` (the Vite client entry, loaded with `/src/main.tsx`) is the only registration. Verified in the build: `dist/index.html` contains exactly one `serviceWorker.register` call.

## Manifest keys

```json
{
  "name": "LeadJin — Saudi Sales Copilot",
  "short_name": "LeadJin",
  "description": "Jin finds real Saudi companies, checks every contact against its source, and drafts Arabic and English outreach that follows PDPL.",
  "start_url": "/",
  "scope": "/",
  "display": "standalone",
  "orientation": "portrait",
  "background_color": "#12141A",
  "theme_color": "#4B9BFF",
  "lang": "en",
  "dir": "ltr",
  "categories": ["business", "productivity"],
  "icons": [
    { "src": "/icon.svg",        "sizes": "any",      "type": "image/svg+xml", "purpose": "any" },
    { "src": "/icon-192.png",    "sizes": "192x192",  "type": "image/png",     "purpose": "any" },
    { "src": "/icon-512.png",    "sizes": "512x512",  "type": "image/png",     "purpose": "any" },
    { "src": "/icon-512.png",    "sizes": "512x512",  "type": "image/png",     "purpose": "maskable" }
  ]
}
```

Colour mapping (the test reads these from the source of truth, `app/src/index.css`, dark block):

- `background_color` `#12141A` = `--surface-base: #12141A` (dark surface token).
- `theme_color` `#4B9BFF` = `--accent-default: #4B9BFF` (dark accent token).

The old manifest used `#0a0a0a` (not a token) and `#3182ce` (the light accent); both are gone. The light-theme values (`#FBFBFD` / `#3182ce`) are not expressible per-theme in a manifest, so the dark-first app tokens are used; `index.html` keeps its pre-paint `theme-color` meta (`#12141A` dark / `#FBFBFD` light) for the browser tab.

Icons reuse existing assets — **no new binaries were generated**. `public/icon.svg`, `public/icon-192.png` and `public/icon-512.png` already exist. The 512 PNG is used for both `any` and `maskable`: its `#0a0a0a` background is opaque to the edges (only the four corners are transparent, which a mask crops anyway) and the mark is centred inside the 80% safe zone. The old manifest wrongly labelled the 192 icon `"any maskable"`; that is split into a proper `any` 192 and a `maskable` 512.

## Service-worker cache policy

| Request | Worker behaviour | Cached? |
|---|---|---|
| Non-GET (POST/PUT/PATCH/DELETE) | Not intercepted — browser handles it | Never |
| Cross-origin | Not intercepted — browser handles it | Never |
| Same-origin `/api/*` GET | Not intercepted — browser handles it | **Never** (no API cache exists) |
| Navigation (`mode: 'navigate'`) | Network-first; response returned directly and **not stored**. Offline: cached shell for the exact request URL, else `/offline.html` | Navigation response never; only the precached public shell/offline page |
| Static asset (`.js .mjs .css .woff2? .ttf .otf .png .svg .webp .ico`) | Cache-first; on a miss, fetch and store if `ok`, not `text/html`, and no `set-cookie` | Assets only |
| Any other same-origin request | Network only | Never |

Precache (install): `/`, `/index.html`, `/offline.html`, `/manifest.json`, `/icon.svg`, `/icon-192.png`, `/icon-512.png`. The offline page is added first so a failed shell precache cannot break install. Activate deletes previous `leadjin-*` caches except the current `leadjin-shell-l8.5`, then `skipWaiting()` + `clients.claim()`.

Invariants enforced in code and tests:

1. There is no API cache and no `cache.put` for `/api/` — the handler returns before `respondWith`.
2. The only write path is `putIfCacheable`, which refuses non-OK, `text/html`, and `set-cookie` responses; navigations never reach it.
3. The only HTML in the cache is the public shell (`/`, `/index.html`) and `offline.html`. Any authenticated navigation (e.g. `/dashboard`) is network-only and is never stored, so it cannot be served after the session ends.
4. `VERSION` is `l8.5`; bump it on every shell change to invalidate the precache.

Residual risk, stated plainly: `/` and `/index.html` are cached as the public shell. If `/` ever begins rendering authenticated content, remove it from `SHELL_URLS` and rely on `/offline.html` — the test suite pins the current policy, so that change would be a deliberate, tested edit.

## Tests and checks

Commands (worktree `app/`):

```
npm run test:pwa           # vitest run --config vitest.pwa.config.ts
npx tsc --noEmit -p tsconfig.json
npm run build
npm run lint
```

| Check | Exit | Result |
|---|---|---|
| `npm run test:pwa` | 0 | `Test Files 2 passed (2)`, `Tests 13 passed (13)` — 5 manifest, 8 service worker |
| `npx tsc --noEmit -p tsconfig.json` | 0 | no output |
| `npm run build` | 0 | Vite build succeeded; pre-existing chunk-size warnings only (>500 kB chunks) |
| `npm run lint` (`tsc --noEmit`) | 0 | no output |

Test output (tail):

```
 Test Files  2 passed (2)
      Tests  13 passed (13)
   Duration  117ms
```

Additional verification:

- `node --check public/sw.js` → syntax OK; `JSON.parse` of the manifest succeeds.
- Build copies verified byte-identical: `dist/manifest.json`, `dist/sw.js`, `dist/offline.html` match `public/`; `dist/` contains `icon.svg`, `icon-192.png`, `icon-512.png`; exactly one SW registration in `dist/index.html`.
- The default `npm test` (API suite) was **not** run: it targets the live runtime on `:3001`, which this lane must not test. The PWA suite has no global setup and makes no network calls.
- Environment note: the fresh worktree had no `node_modules`; `npm ci` was run there (gitignored, not committed).

## Commit

- Branch: `transform/L8.5` (tracked to `origin/transform/main`)
- Implementation commit: `1a34477f698208e7ada79f36e5c6570c875bd84b` — 7 files, +596 / −87
- No push was performed (the parent pushes every branch).

## iPhone acceptance (human — the lane cannot self-verify)

**Preconditions:** an HTTPS URL (install and offline require a secure context; `http://` on a LAN IP will not install or work offline), current iOS/Safari, and a real iPhone or iPad. Use Safari, not an in-app browser (Gmail/Messages/social web views often block the install entry).

### A. First install and sign-in

1. Open **Safari** and go to the app URL (e.g. `https://app.example.com/`).
2. Wait for the landing/login shell to load.
3. Tap the **Share** button (square with an up-arrow) in the toolbar.
4. In the share sheet, scroll and tap **Add to Home Screen**.
5. Edit the name to `LeadJin` if you want a shorter label, then tap **Add** (top right).
6. Wait a few seconds and confirm the icon on the home screen.
7. Tap the icon. It should open without Safari's address bar or toolbar (standalone), with the dark splash.
8. **Sign in:** enter the account email and password (or use the app's Google/SSO option if that is the configured method), complete MFA/onboarding if prompted.
9. **Verify authenticated data:** open a lead list or workspace page and confirm real records render — not a spinner, blank screen or error. This proves `/api/` authentication works in standalone mode.
10. **Offline check:** turn on Airplane Mode (or disable Wi-Fi/cellular data), then tap the icon. Expect the LeadJin "You're offline" page (or the shell if you land on `/`), not a blank tab or browser error. Reconnect and relaunch; the session should restore or prompt sign-in.

### B. Re-install after a manifest/icon change

1. Long-press the existing home-screen icon → **Remove App** → **Delete Book**.
2. In Safari, reopen the app URL and repeat steps 3–7 above.
3. Note: iOS updates the service worker when the page is loaded/reloaded; a full quit-and-reopen (or reinstall) may be needed before the new shell/icon is used.

### C. If "Add to Home Screen" is missing or the icon is wrong

- Confirm you are in Safari, not an in-app browser.
- Confirm the URL is HTTPS (secure context).
- Open `https://<host>/manifest.json` directly in Safari: it should return JSON with `"display": "standalone"`, `"start_url": "/"` and the icon entries, with HTTP 200.
- Load `/icon-192.png`, `/icon-512.png` and `/icon.svg` directly to confirm they are served.
- Delete the old home-screen icon and add it again; iOS may keep the old icon until then.

### D. Sign-in specifics in standalone mode

- Cookie/session storage is shared with Safari for the same origin, so an existing Safari session may carry into the standalone app; if the app uses token storage in the standalone context, you may need to sign in again.
- If sign-in uses OAuth/Google, the redirect returns to the same origin; if it drops you into Safari instead of the standalone app, sign in once in Safari and return to the home-screen icon.
- If sign-in fails only in standalone while Safari works, treat it as a deployment/OAuth-redirect issue, not a PWA caching issue — escalate rather than adding cache rules.

### E. Acceptance criteria

- Icon installs via Safari Share → Add to Home Screen.
- Launches standalone with no browser chrome; splash/colours match `#12141A` / `#4B9BFF`.
- Sign-in succeeds and authenticated data loads.
- With the network off, the offline page (or shell on `/`) appears and the app recovers on reconnect.
- After a deploy, the new shell/icon is picked up after reopen or reinstall.

## Not verified / limits

- No iPhone, iPad or Mac in this lane: install and sign-in are human acceptance only, as planned (the lane cannot self-verify).
- No HTTPS production domain or deployment was exercised; the service worker requires a secure context.
- No device-level network-off test; the offline path is covered by unit tests with a fake Cache/fetch, not a real offline device.
- No push or background sync (the old worker's `sync-leads` handler was removed; a grep confirmed no app code used it).
- The maskable entry reuses the existing 512 PNG with transparent corners; masks crop corners, but a dedicated full-bleed maskable export would be the cleaner long-term asset.