# Decisions log — LeadJin UI overhaul

Autonomous run (Founder brief 2026-11-30). Each decision is binding for the branch until the Founder overrides it.

| # | Decision | Why | Consequence |
|---|---|---|---|
| D1 | `app/src/index.css` is the only place a colour literal may exist. A checker (`audit/checks/check-tokens.mjs`) fails on any hex/rgb/hsl or Tailwind palette class in `src/**` outside an allowlist (`index.css`, `utils/pdf.ts`, `services/proposalRenderer.ts` via `--doc-*`). | The brief requires one token source and a CI gate. | Migration is measurable: the checker's count is the acceptance number. |
| D2 | Light and dark are separately designed palettes per `audit/token-spec.md`; dark uses elevated surfaces (lighter = higher) and softened accent; neither uses pure `#000`/`#FFF`. | Brief M2 + the token spec already verified at 70 pairs / 0 WCAG failures. | `index.css` carries two `:root`-scoped blocks keyed by `[data-theme]`. |
| D3 | Theme is chosen by an inline pre-paint script: `localStorage.leadjin_theme` → else `prefers-color-scheme`; the toggle writes the same key. `color-scheme` and a `<meta name="theme-color">` follow the active theme. | No flash of wrong theme; browser UI follows. | No React-side theme bootstrap needed. |
| D4 | `index.html` viewport keeps `width=device-width, initial-scale=1.0` and drops `maximum-scale` / `user-scalable=no`. | WCAG 1.4.4 (resize text to 200%). | Pinch-zoom works; layout must be checked at 200% zoom. |
| D5 | One currency formatter `src/utils/currency.ts`: `formatSAR(value, lang)` using `Intl.NumberFormat` with `SAR`, locale `ar-SA` for Arabic (Arabic-Indic digits off in UI tables) and `en-SA` for English. Default currency SAR. | D-02: SAR vs `$` mix, `DollarSign` icon. | Every call site imports it; the `$` glyph is removed. |
| D6 | Absent data renders an em dash `—` through one helper; fabricated strings (`'Initial outreach sent'`) and `Math.random()` values for displayed fields are deleted, not replaced with another guess. | D-04/D-05 honesty fixes. | Some cards will look emptier — that is correct. |
| D7 | Navigation: drawer below 768px (with text labels), icon rail with tooltips and `aria-label` at 768–1023, full sidebar at ≥1024. Theme toggle and Settings stay reachable at every width. | M3 requirement + measured phone behaviour (393px gets the drawer, 980px "desktop site" gets the rail). | Breakpoints documented in `audit/checks/`. |
| D8 | The Campaign board renders through a React portal at `document.body` and uses logical insets. | Removes transform/overflow clipping risk and the measured RTL overlap cause. | Board keeps its own scroll container. |
| D9 | Real iOS Safari and a physical Android phone cannot be exercised on this host. They are reported **unverified**, never passing. | Evidence rule. | FINAL.html lists them under "not tested". |
| D10 | Backend defects (D-01 date filter, D-03 dedupe/seed rows, D-06 industry-from-search-term, D-07 cost-per-lead null) are **not** touched; they become the backend ticket list. | Brief: never touch backend code or data. | Frontend shows honest "—" and a duplicate warning where applicable. |
