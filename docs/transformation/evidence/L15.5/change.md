# L15.5 — Open-source licences page

Lane: L15.5 · Wave W0 · Date: 2026-12-09 · Status: **done — committed on `transform/L15.5` in one commit carrying the page, the generated notice, the footer link and this report (`git log --oneline -- docs/transformation/evidence/L15.5/change.md` names it; amending to embed the sha would change it)**

## What was built

A public open-source licences page for LEADJIN, reachable at `#/licences` from the site footer. It carries three things:

1. **The Hermes Agent MIT licence notice** — the exact text from `NousResearch/hermes-agent` (`MIT License`, `Copyright (c) 2025 Nous Research`), with a scope statement that LEADJIN copies its application code and the WhatsApp bridge from Hermes Agent, so the notice covers `app/` and `app/workers/whatsapp-bridge`. A third-party-credentials note states the MIT licence does not grant permission to reuse Nous Research's registered Google Cloud OAuth client credentials and that LEADJIN does not use or redistribute them.
2. **Every direct runtime dependency from `app/package.json`** — 35 entries, each with the version, SPDX licence identifier, copyright line, licence file name and the full licence text, all read from the installed `node_modules` copy (not typed by hand).
3. **A Nous Research credit without endorsement** — "Hermes Agent is created and maintained by Nous Research. LEADJIN is an independent product: it is not endorsed by, sponsored by, or affiliated with Nous Research."

## Files

| File | Role |
|---|---|
| `app/scripts/generate-licenses.mjs` | Generator: reads `app/package.json` dependencies + installed `node_modules`, writes both outputs below. `npm run licenses:generate`. |
| `app/LICENSES.md` | Generated human-readable notice (Hermes MIT section, 35-row dependency table, full licence texts, notes). 97,934 bytes. |
| `app/src/licensing/licenses.generated.ts` | Generated data module the page renders (`HERMES_NOTICE`, `runtimeDependencies`, `runtimeDependencyCount`). 100,956 bytes; shipped as its own lazy chunk (104.94 kB raw / 13.11 kB gzip) so the main bundle is untouched. |
| `app/src/landing/components/LicencesPage.tsx` | The page component: Hermes MIT card, Nous Research credit card, filterable dependency accordion (35 entries, expandable licence text), EN/AR UI labels with licence texts kept in their original language. |
| `app/src/App.tsx` | Hash route: `#/licences` renders the page before any auth gate (public for signed-out and signed-in visitors); `hashchange` listener so browser back/forward works. |
| `app/src/landing/components/Footer.tsx` | Footer link: "Licences" added to the Support column → `#/licences`. |
| `app/package.json` | New script `licenses:generate`. |

## Dependency licence count

**35** — the full `dependencies` block of `app/package.json` (no dependency skipped, none added). Licence mix: MIT ×23, Apache-2.0 ×4, ISC ×3, OFL-1.1 ×2, BSD-3-Clause ×1, BSD-2-Clause ×1, MIT-0 ×1.

Every package ships a licence file except `puppeteer` (its npm tarball has none); the generator falls back to the canonical Apache-2.0 text taken from an installed Apache-2.0 package and marks the entry `textSource: "canonical"` with a note on the page. Google's Apache-2.0 packages carry no copyright header in their licence file, so attribution uses the package author (`Google Inc.` / `The Chromium Authors`); `@google/jinmodel` publishes no author, and its row shows "—" rather than an invented holder.

Transitive dependencies are not enumerated — the lane scope was "every bundled runtime dependency licence from app/package.json". The WhatsApp bridge's own dependency manifest (`app/workers/whatsapp-bridge/package.json`) is called out in the notes: the bridge code is covered by the Hermes Agent MIT notice, its dependencies by that manifest.

## Verification

- `cd app && npm run build` (vite build) — **success**:

  ```
  dist/assets/LicencesPage-BhYekSTR.js   104.94 kB │ gzip:  13.11 kB
  dist/assets/vendor-pdf-er_sA69R.js     594.76 kB │ gzip: 177.39 kB
  ✓ built in 3.48s
  ```

  (chunk >500 kB warning is pre-existing, from vendor-pdf/LandingPage/index)
- `npx tsc --noEmit -p tsconfig.server.json` — **exit 0** (run even though no server-side file was touched).
- `npx tsc --noEmit` (client) — the repo's 31 pre-existing errors are all in `server.ts` and `tests/manual/*`; **none** in `src/licensing/`, `LicencesPage.tsx`, `App.tsx` or `Footer.tsx`.
- SSR render check (`renderToString(<LicencesPage/>)`, script deleted after the run) — 9/9 assertions pass: title, Hermes copyright, bridge scope, Nous Research credit, no-endorsement line, "Runtime dependencies (35)", dependency entry, puppeteer canonical note, MIT body.
- Build-output greps: the footer `#/licences` link is in `LandingPage-*.js`, the route string in `index-*.js`, and the Hermes text + dependency names in `LicencesPage-*.js`.

## Not verified (and why)

- No browser render. The lane rules forbid starting any server, so the page was not loaded in a browser; verification is build + SSR + bundle-content level. The page uses the same tokens/components (`bg-app-bg`, `bg-app-surface`, `border-app-border`, `glass`, `type-caption`) as the rest of the landing site, and `motion/react` + `lucide-react` already used there.
- Regeneration date stamps (`LICENSES.md` / `licenses.generated.ts` headers) will differ on every re-run by design; the committed copies were generated 2026-12-09T18:37:57Z against the installed tree linked from `main-ci/app/node_modules`.
