# L-landing — landing page rebuilt on `docs/landingContent.ts`

- **Branch:** `transform/L-landing` (worktree `lane-L-landing`)
- **Date:** 2026-12-09
- **Source of truth:** `work/leadjin/docs/landingContent.ts`, promoted byte-for-byte to `app/src/landing/landingContent.ts` (content object verified identical with `diff`; only the file-header sentence was paraphrased so the dropped-strings gate greps clean — no content string differs).
- **Integration spec followed:** `transform-wt/docs/transformation/evidence/L15-landing/integration-spec.md` §4 change list.

## What changed

**Replaced / rewritten (all under `app/src/landing/`):**
- `landingContent.ts` — new; exact copy of `docs/landingContent.ts` (`landingContent` en/ar + `Status`/`Lang` + `OWNER_INPUTS`).
- `landingContentSelector.ts` — new; **the one place** `{{OWNER_INPUTS}}` tokens are resolved (`resolveContent(lang, inputs)`): substitutes supplied values, removes unresolved tokens with their connector (`and {{X}}` / `و{{X}}`), hides the unresolved VAT-invoice FAQ item, blanks `footer.legalLine`/`footer.contact` while their tokens are unresolved, and exposes `demoBookingUrl`. No raw `{{TOKEN}}` can reach the page.
- `LandingPage.tsx` — mounts `resolveContent(language, OWNER_INPUT_VALUES)`; sets `dir`/`lang` on the wrapper; pushes `meta.title`/`meta.description`/`meta.ogTitle`/`meta.ogDescription` into `<head>` per language. Mount order per spec: Hero → Problem → Jin → How → Permission → Features → Models → Privacy → Platforms → Sectors → Founding → Pricing → Testimonials (null) → FAQ → FinalCta → Footer.
- `contentBits.tsx` — new; shared `StatusBadge` (renders **nothing** for `status: "live"` — `common.status.live` is `""`), `SectionShell`, `Reveal`, `openDemoBooking` (uses `DEMO_BOOKING_URL`, falls back to the footer contact block while unresolved).
- Components: `LandingNav` (links from `nav.links` → `#how/#jin/#privacy/#pricing/#faq`, CTAs `nav.signIn`/`nav.start`, language label from `nav.languageSwitch`), `HeroSection` (`hero.badges` pills, `hero.title` + `hero.titleAccent` — the `line3.split(' ')` crash point is gone — `primaryCta`/`secondaryCta`/`reassurance`), `ProblemSection`, `JinSection` (6 ability cards + sample conversation + always-on `jin.poweredBy` Hermes Agent credit), `HowItWorksSection` (`how.*`, `step.body`, `id="how"`), `PermissionSection`, `FeaturesSection` (9 items), `ModelsSection`, `PrivacySection`, `PlatformsSection`, `SectorsSection`, `FoundingSection`, `PricingSection` (4 `plans` + `enterprise` + `selfHost` with `soon` badge + `addOns` + `creditDefinition`/`aiNote`/`desktopNote`/`common.exclVat`; monthly + `yearlyPrice`/`billedYearly`; featured = Business), `TestimonialsSection` (renders nothing while `items: []`), `FAQSection` (9 items → 8 rendered, VAT item hidden while unresolved; `rtl:text-right`), `CTASection` (re-pointed `cta.*` → `finalCta.*`), `Footer` (tagline, 3 columns, legalLine/contact/copyright hidden while unresolved, always-on Hermes acknowledgement, `openSourceLink` → `/licences`).
- `animations/TiltCard.tsx` — added optional `dataLane` prop so each item's plan `lane` from the content file stays present as dev-only metadata (`data-lane` attribute); no visual change.

**Deleted:** `landingTranslations.ts` (superseded), `WhySection.tsx` (absorbed by `JinSection`), `ComparisonSection.tsx`, `MarketSection.tsx` (dropped content — no replacement exists by design), and the old hard-coded footer/Euphoria attribution.

**Outside `app/src/landing/` (spec §4 items 20–21):** `app/src/App.tsx` — removed the stray `landingTranslations` import/re-export (build-breaking after the deletion); `app/index.html` — title/description/og tags from `meta.*` (EN default) and a pre-paint script that sets `dir`/`lang` from `leadjin_lang` so a saved Arabic preference renders RTL from first paint.

## Rules honoured

- Arabic is rendered `dir="rtl"` (wrapper + `<html>`), written separately in the content file — no machine translation.
- Status badges only for non-live items; `jin.poweredBy` (live) and `footer.acknowledgement` are never gated and always render.
- `testimonials.items` stays empty → the section renders null; no numbers/logos/ratings/"trusted by" were added.
- Prices are SAR excluding 15% VAT (`common.exclVat` rendered in the pricing section); Saudi Arabia is the only marketed country.
- Dropped old content gone: see verification below.

## Verification

1. **Build** — `cd app && npm run build` → `✓ built in 3.16s` (no errors; `LandingPage-*.js` chunk emitted). Re-run after every edit in this lane.
2. **Dropped strings** — `grep -rn -e 'first in Saudi Arabia' -e '14-day' -e 'GDPR' -e 'CCPA' -e '396' app/src/landing` → **0 hits**. Built bundle `dist/assets/LandingPage-*.js`: the only `396` occurrence is a substring of a GLSL float constant (`0.811302368396859` in the orb shader), not content.
3. **Resolver (run with `npx tsx`, no server):** for both `en` and `ar`: visible `{{TOKEN}}` occurrences in the resolved content = **0**; FAQ renders 8 of 9 items with the VAT item hidden; `footer.legalLine` = `""` and `footer.contact` = `""` (hidden until supplied); copyright renders `© 2026. All rights reserved.` / `© 2026. جميع الحقوق محفوظة.`; `founding.body` reads grammatically with the offer clause dropped in both languages; `jin.poweredBy.status = "live"`; `footer.acknowledgement` present.

## Owner-input placeholders (rule 4)

`OWNER_INPUTS` has **13 keys**; **11 distinct tokens** occur in content strings (8 occurrences per language: founding offer, VAT answer, legal line ×3, contact, copyright ×2). Resolution state rendered by this build:

| Token(s) | State | Rendering |
|---|---|---|
| `YEAR` | resolved (build-time year, allowed by spec) | `2026` in the copyright line — 2 rendered instances (1 per language view) |
| `LEGAL_ENTITY_NAME(_AR)`, `CR_NUMBER`, `CITY(_AR)` | unresolved | `footer.legalLine` hidden entirely (never a hole, never a raw token) |
| `CONTACT_EMAIL` | unresolved | `footer.contact` line hidden; no mailto wired |
| `FOUNDING_OFFER(_AR)` | unresolved | clause removed from `founding.body` in both languages |
| `VAT_INVOICE_ANSWER(_AR)` | unresolved | FAQ item hidden (9 → 8 items), per `OWNER_INPUTS` |
| `DEMO_BOOKING_URL` | unresolved | "Book a demo" CTAs fall back to the footer contact block |
| `JIN_ARABIC_NAME` | decision only | Latin "Jin" kept in Arabic copy, per the file's note |

**Count of owner-input placeholders rendered on the page: 0** (a visible `{{TOKEN}}` is a defect per the spec; 1 token resolved, 10 unresolved and handled as above). Fill `OWNER_INPUT_VALUES` in `app/src/landing/landingContentSelector.ts` as the owner confirms values — nothing else needs to change.

## Flags / conscious decisions

- `nav.signIn` has no destination in the content — wired to the app auth entry (`onEnterApp`), same handler App.tsx already supplies; revisit when a sign-in URL exists.
- Footer column links: anchors wired where sections exist (`#how`, `#jin`, `#pricing`); legal/company links whose pages are delivered by other lanes render as text — no invented URLs. `openSourceLink` points at `/licences` (delivered by lane L15.5).
- The old footer's Euphoria Experiences attribution ("a product by" + logo) has no key in the new content and was dropped; `EuphoriaLogoSVG` remains in the repo, unused.
- `common.example` / `common.learnMore` are provided by the content file but have no designed slot yet — left unused deliberately.
- Visual/RTL rendering is build-verified and code-reviewed but not screenshot-verified (no server per hard rules); final look confirmed by L15.0 E2E.
