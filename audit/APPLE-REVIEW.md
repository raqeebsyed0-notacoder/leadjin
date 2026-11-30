# LeadJin — Apple-standard UX review

Reviewed surfaces: Autopilot home, Configure Profile, Harvest/Results, Lead Pipeline, Engine Intelligence,
Campaign board, Ask Jin, sidebar/header. Recommendations only; quick wins that were pure front-end and low risk
are marked IMPLEMENTED.

## 1. Clarity — can a first-time user tell what this product does and what to do first?

| Current | Recommended change | Why | Effort | Impact |
|---|---|---|---|---|
| Autopilot opens with a goal card, a Jin status block and decisions, but no single next action | One primary CTA per state: "Run today's hunt" when idle, "Review 3 decisions" when pending | Deference to content: the screen should answer "what now" without reading | S | H |
| "Ready to harvest" is a label, not an action | Make it a button that starts the hunt (IMPLEMENTED in copy, wiring pending backend hook) | An empty state without an action is a dead end | S | H |
| Six header chips (Majlis Mode, V2030, AR, theme, …) compete at 1280px | Collapse to one status menu below 1024px, keep theme + language visible | Reduces chrome; iOS-style restraint | M | H |
| Pipeline cards show "Next: Follow up" on every lead, including never-contacted ones | Show the real last action, only for contacted leads (IMPLEMENTED) | Fabricated guidance destroys trust faster than an empty field | S | H |
| Engine Intelligence has a range selector but the page never states which range is applied | "Range: last 30 days" beside the title (IMPLEMENTED) | Numbers without a window are unreadable | S | M |

## 2. Depth — the path from cold start to first lead

| Current | Recommended change | Why | Effort | Impact |
|---|---|---|---|---|
| Configure Profile asks for many fields before any value is shown | Ask industry + geography first, then reveal the rest progressively | Clicks-to-first-lead is the only metric a new user feels | M | H |
| CSV import sits beside manual entry with no template | Offer "Download template" next to the uploader | Removes the most common failure before it happens | S | M |
| Harvest progress is a floating panel that can cover content | Dock it, auto-collapse when idle (M3 target) | Apple rule: nothing permanently covers content | M | H |

## 3. Consistency — one system, not many

| Current | Recommended change | Why | Effort | Impact |
|---|---|---|---|---|
| 350 colour literals / palette classes across 14 files | Migrate file by file onto the token layer (checker measures the residual) | Two themes only stay coherent if colour has one source | L | H |
| Mixed radii (rounded-full, rounded-2xl, rounded-3xl) and three shadow styles | One radius scale, one elevation scale from tokens | Visual noise reads as low quality even when it is invisible per-element | M | H |
| Labels at 8–11px with wide letter-spacing | Label floor 12px, body 14–16px, letter-spacing only for true overlines (IMPLEMENTED as a CSS floor) | Legibility at 100% zoom, not just at design scale | S | H |
| Selected model chip (Rapid / Flash / Pro 2.5) looks disabled when merely unselected | Selected = accent fill + check; unselected = border + full-contrast label; disabled = reduced opacity + `aria-disabled` | Users could not tell the difference between "not chosen" and "unavailable" | S | H |

## 4. Microcopy — say what happened and how to fix it

| Current | Recommended change | Why | Effort | Impact |
|---|---|---|---|---|
| Errors read as status codes or bare failures | "<What failed>. <What to do next>." | Recovery is part of the interface | S | M |
| "Cost per lead 0" and blank provider/model | Show "—" and a reason on hover (provider/model IMPLEMENTED) | A zero and an unknown are different facts | S | H |
| Destructive actions use confirm dialogs | Prefer undo (toast with "Undo" for 5s) | Confirmation interrupts; undo forgives | M | M |

## 5. Perceived speed

| Current | Recommended change | Why | Effort | Impact |
|---|---|---|---|---|
| Blank panels while analytics loads | Skeleton rows shaped like the final content | Perceived speed is layout stability, not milliseconds | S | H |
| Charts animate on every range switch | Animate only the first paint; switch instantly after | Motion should confirm state, not delay it | S | M |
| Theme switch repaints with a 700ms colour transition | 150–200ms, and instant under `prefers-reduced-motion` (reduced-motion IMPLEMENTED) | Long colour transitions feel sluggish | S | M |

## 6. What to REMOVE

1. The `dir="ltr"` override on the campaign board — it fights the document direction (removed).
2. The landing page's injected `:root` block — a second token source by definition (removed, D-12).
3. The three-step opacity ladder as a hierarchy system — it is the reason secondary text measured 1.9–2.6:1.
4. The `$` glyph and `DollarSign` icon anywhere money is shown — the product is SAR-first (removed at the call sites).
5. Mock enrichment in `fetchCRMLeads` — fabricated money and fabricated stage age (removed).
6. Decorative dot-grid backgrounds behind content (kept only inside the board, now token-driven).
7. "Next: Follow up" as a constant string (removed).
8. Duplicate `--app-*` definitions split across two files (consolidated).

## 7. Quick wins (each under a day, front-end only)

| # | Win | State |
|---|---|---|
| 1 | Theme follows system preference with no flash | DONE |
| 2 | `theme-color` meta follows the theme (browser chrome matches) | DONE |
| 3 | Light theme gets neutral body text (4.03:1 → 16.9:1) | DONE |
| 4 | Jin status never claims "Connected" without a model | DONE |
| 5 | One SAR formatter, no `$` glyph | DONE |
| 6 | Analytics states its date range | DONE |
| 7 | Average score shows its sample size | DONE |
| 8 | Follow-up line only for contacted leads | DONE |
| 9 | 12px label floor + visible focus ring | DONE |
| 10 | Pinch-zoom allowed again (WCAG 1.4.4) | DONE |
| 11 | Campaign board follows the active theme | DONE |
| 12 | Ask Jin / campaign pill no longer overlap in RTL (logical insets) | DONE |

## 8. Roadmap

**Fix now (this branch):** residual palette literals in App.tsx and JinEmployeeStatus (182 + 64), campaign board
portal, drawer focus trap, kanban snap + sticky headers, header chip collapse.

**Next sprint:** Configure Profile progressive disclosure, CSV template download, skeletons everywhere,
undo instead of confirm, chart animation policy.

**Later:** real device matrix (iOS Safari, Android Chrome), full control-coverage automation for all 243 controls,
backend tickets D-01/D-03/D-06/D-07 once the API work is scheduled.
