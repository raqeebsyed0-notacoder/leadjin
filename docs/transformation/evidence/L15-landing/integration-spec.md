# L15-landing — Integration spec: new landing content → LeadJin landing page

**Inputs (read-only):**
- New content: `work/leadjin/docs/landingContent.ts` (exports `landingContent` with `en`/`ar` + `OWNER_INPUTS`; header says it "replaces `src/landing/landingTranslations.ts` completely")
- Current page: `work/leadjin/transform-wt/app/src/landing/LandingPage.tsx`, `app/src/landing/landingTranslations.ts`, `app/src/landing/components/*` (13 files), `app/src/landing/animations/*` (8 files)
- Method: static analysis only. Per hard rules no dev server, no `npm test`, no `git push`, and no file outside this spec was modified. Visual regression therefore **not yet verified** — it is deferred to the build lane and the L15.0 final E2E report.

**Headline risk:** a naive swap (`landingTranslations` → `landingContent`) white-screens the page. `HeroSection` calls `t.hero.line3.split(' ')` (line 75) and `t.hero.line3` no longer exists → TypeError on first render, before anything else mounts. Six more components call `.map()` on arrays that no longer exist (see §2). Every component must be re-pointed before the content object is swapped.

---

## 1. Top-level key structure: `landingTranslations.ts` vs `landingContent.ts`

Old (`landingTranslations.ts`, 12 keys per language): `nav, hero, why, features, howItWorks, comparison, pricing, market, testimonials, faq, cta, footer`

New (`landingContent.ts`, 19 keys per language): `meta, common, nav, hero, problem, jin, how, permission, features, models, privacy, platforms, sectors, founding, pricing, testimonials, faq, finalCta, footer` — plus a second export, `OWNER_INPUTS` (13 keys), which the old file has no equivalent of.

| New key | Old key | Verdict | Shape delta |
|---|---|---|---|
| `meta` | — | **new** | `title`, `description`, `ogTitle`, `ogDescription` (document `<head>` strings; the page currently has none of these) |
| `common` | — | **new** | `status` map (`live:""`, `pilot`, `soon`, `later`), `perMonth`, `billedYearly`, `exclVat`, `example`, `learnMore` — the shared badge/price vocabulary |
| `nav` | `nav` | carried, **reshaped** | `links[] {id,label}` (5: how, jin, privacy, pricing, faq) replaces `why/features/pricing/market`; `signIn`, `start`, `languageSwitch` replace `bookCall`, `freeTrial` |
| `hero` | `hero` | carried, **reshaped** | `badges[3]` replaces `nowLive/majlisMode/v2030Engine`; `title`+`titleAccent` replace `line1/line2/line3`; `primaryCta/secondaryCta` replace `ctaPrimary/ctaSecondary`; new `reassurance`; `subtitle` keeps its name and meaning |
| `problem` | — | **new** | `eyebrow`, `title`, `points[3]{title,body}`, `answer` |
| `jin` | — | **new** (absorbs the intent of old `why`) | `eyebrow`, `title`, `subtitle`, `poweredBy{text,status:"live",lane,rule}`, `abilities[6]{title,body,status,lane}`, `sample{label,messages[4]{from,text},disclaimer}` |
| `how` | `howItWorks` | **renamed** | `eyebrow`/`title` unchanged; steps `{title,desc}` → `{title,body}`; 4 steps either side |
| `permission` | — | **new** | `eyebrow`, `title`, `body`, `rules[4]{title,body}`, `note`, `status:"pilot"`, `lane:"L1.11"` |
| `features` | `features` | carried, **reshaped** | `title1`+`title2` → single `title`; `list[6]{num,title,desc}` → `items[9]{title,body,status,lane}` (`num` and `desc` gone) |
| `models` | — | **new** | `eyebrow`, `title`, `subtitle`, `options[3]{title,body,status,lane}`, `note` |
| `privacy` | — | **new** | `eyebrow`, `title`, `points[5]{title,body,status,lane}`, `roles`, `disclaimer` |
| `platforms` | — | **new** | `eyebrow`, `title`, `items[7]{name,body,status,lane}` |
| `sectors` | — | **new** | `eyebrow`, `title`, `items[6]{name,body}`, `note` |
| `founding` | — | **new** | `eyebrow`, `title`, `body` (carries `{{FOUNDING_OFFER}}`/`_AR`), `cta`, `status:"pilot"` (no `lane`) |
| `pricing` | `pricing` | carried, **reshaped** | `title1`+`title2` → `title`; new `creditDefinition`, `aiNote`, `desktopNote`, `enterprise`, `selfHost{name,price,body,status:"soon",lane}`, `addOns{title,items[4]}`; `tiers[3]{name,tier,price,leads,features[{text,included}],cta,featured}` → `plans[4]{id,name,price,yearlyPrice,tagline,features[string[]],cta,featured}` (`tier` and `leads` gone; features are plain strings, no `included` flag) |
| `testimonials` | `testimonials` | carried, same shape | `eyebrow`, `title`, `items: []` — intentionally still empty |
| `faq` | `faq` | carried, same shape | 5 → 9 items; item 9's `a` is `{{VAT_INVOICE_ANSWER}}` / `{{VAT_INVOICE_ANSWER_AR}}` |
| `finalCta` | `cta` | **renamed** | `title1`+`title2` → `title`; `subtitle`, `primary`, `secondary` keep their names |
| `footer` | `footer` | carried, **reshaped** | `company`+`copyright` → `tagline`, `columns[3]{title,links[]}`, `legalLine`, `contact`, `acknowledgement`, `openSourceLink`, `copyright` |

**Dropped with no replacement (3):** `why` (its content intent is absorbed into `jin`), `comparison` (the Apollo table is gone by authoring decision — old claims about competitors are explicitly dropped), `market` (the SAR 30K–160K rate cards are gone; the new file forbids inventing figures).

**Counts (top-level keys, per language):** 10 new · 2 renamed (`howItWorks→how`, `cta→finalCta`) · 7 carried · 3 dropped. If the two renames are counted as new+dropped instead, the numbers are 12 new / 5 dropped; this spec counts them as renames because the content role is continuous.

The `en` and `ar` blocks are structurally identical (same 19 keys, same array lengths, statuses and lanes), so one component set serves both languages; only strings differ.

---

## 2. Every translation-key read in the current page, and what the new shape needs

`LandingPage.tsx` is the single accessor: `const t = landingTranslations[language]` (line 71), passed as a prop to 12 components. `app/src/App.tsx` imports and re-exports `landingTranslations` (lines 8, 5688–5689) but reads no keys from it. All component props are typed `t: any`, so TypeScript will **not** catch the breakage below — it is all runtime.

| Component (file) | Keys read today | In new file? | What it must render instead |
|---|---|---|---|
| **LandingPage.tsx** | `landingTranslations[language]` | no | `landingContent[language]`; drop the import; also mount the new sections (§4) |
| **LandingNav.tsx** | `nav.why`, `nav.features`, `nav.pricing`, `nav.market`; `nav.bookCall`, `nav.freeTrial`; hard-coded `ع`/`EN` toggle | none of them | drive links from `nav.links` (`{id,label}` → `#id`); CTAs become `nav.signIn` + `nav.start`; toggle label from `nav.languageSwitch` ("العربية"/"English" — full word won't fit the current 36px square; shorten visually or widen). New anchors required: `#how`, `#jin`, `#privacy`, `#pricing`, `#faq` — the old `#why`/`#market` targets disappear |
| **HeroSection.tsx** | `hero.nowLive`, `hero.majlisMode`, `hero.v2030Engine`; `hero.line1`, `hero.line2`, `hero.line3` (+ the `line3.split(' ').slice(0,-1)` hack); `hero.subtitle`; `hero.ctaPrimary`, `hero.ctaSecondary` | `subtitle` only | pills ← `hero.badges[3]`; h1 ← `hero.title` + accent `hero.titleAccent` (delete the split hack; decide whether `MorphingText` lives on `titleAccent` or is dropped — the new title has no morphable slot by construction); subtitle unchanged; CTAs ← `hero.primaryCta`/`hero.secondaryCta`; optionally add `hero.reassurance` under the CTAs. Note: the first pill currently carries a green "live" dot (`u-bg-success`) — the new badges are claims, not a live indicator; keep or drop the dot deliberately |
| **WhySection.tsx** | `why.eyebrow/title1/title2/subtitle`; `why.majlisMode.{eyebrow,title,description}`; `why.v2030.*`; `why.geoSemantic.*` | **none** — `why` dropped | component is replaced by a new **JinSection**: `jin.eyebrow/title/subtitle`, 6 `jin.abilities` cards (title/body + status badge + lane), `jin.sample` dialogue card (label, 4 `messages` with `from:"user"/"jin"`, disclaimer), and the always-on `jin.poweredBy` credit. The old 2×2 grid (Majlis spanning 2 + V2030 + Geo) does not fit 6 abilities + sample; new layout required |
| **FeaturesSection.tsx** | `features.eyebrow`, `features.title1`, `features.title2`, `features.list[].{num,title,desc}` | `eyebrow` only | header ← `features.title` (one string; old bolded second half — pick an emphasis treatment); cards ← `features.items` (9, not 6): render `title` + `body`, **drop `num`/`desc`**, and show a status badge for non-live items (§3). Grid stays 3-col → rows change 2→3 |
| **HowItWorksSection.tsx** | `howItWorks.eyebrow`, `howItWorks.title`, `howItWorks.steps[].{title,desc}` | none by name | re-point to `how.*`; `step.desc` → `step.body`; numbered circles (`idx+1`) still work (4 steps). Section `id` must change `how-it-works` → `how` to match `nav.links` |
| **ComparisonSection.tsx** | `comparison.eyebrow/title1/title2`, `comparison.headers[0..2]`, `comparison.rows[][]` | **none** — `comparison` dropped | delete the component, its import and its `<ComparisonSection t={t} />` line. No replacement content exists and none may be invented |
| **TestimonialsSection.tsx** | `testimonials.eyebrow`, `testimonials.title`, `testimonials.items[].{quote,name,role,company}` | **all present** (items `[]`) | no code change needed; the `if (testimonials.length === 0) return null` guard keeps the section absent, exactly as today. Keep the guard; never feed it placeholder items (§3) |
| **PricingSection.tsx** | `pricing.eyebrow`, `pricing.title1/title2`, `pricing.subtitle`, `pricing.tiers[].{name,tier,price,leads,features[].{text,included},cta,featured}` | `eyebrow`, `subtitle` only | re-point to `pricing.plans` (4 cards, not 3): `name`, `price`, `yearlyPrice`, `tagline`, `features` (plain strings — the old `included` check/cross marks have no data; either render all as included or redesign the list), `cta`, `featured` (Business is featured). Drop `tier` and `leads` reads. Add: monthly/yearly presentation using `yearlyPrice` + `common.perMonth`/`common.billedYearly`; `pricing.creditDefinition`, `pricing.aiNote`; `pricing.enterprise` card (no status → no badge); `pricing.selfHost` card **with badge** (`common.status.soon`); `pricing.addOns` list; `pricing.desktopNote`; and `common.exclVat` ("Prices in SAR, excluding 15% VAT") near the prices — the current page never shows it |
| **MarketSection.tsx** | `market.eyebrow/title1/title2/subtitle`, `market.cards[].{rate,industry,desc}` | **none** — `market` dropped | delete the component, its import and its `<MarketSection t={t} />` line. The SAR rate figures are intentionally gone |
| **FAQSection.tsx** | `faq.eyebrow`, `faq.title`, `faq.items[].{q,a}` | **all present** | key names unchanged; 9 items now. Two required behaviours: substitute owner placeholders (§3) and **hide the VAT item while `{{VAT_INVOICE_ANSWER(_AR)}}` is unresolved** (OWNER_INPUTS says "Until then, hide this FAQ item"). Minor RTL nit: the question button is `text-left` — add `rtl:text-right` for Arabic |
| **CTASection.tsx** | `cta.title1`, `cta.title2`, `cta.subtitle`, `cta.primary`, `cta.secondary` | `subtitle` only (under `finalCta`) | re-point to `finalCta.{title,subtitle,primary,secondary}` (title is one string now). Keep `id="cta"` or rename to match a nav target — `nav.links` does not reference the final CTA |
| **Footer.tsx** | `footer.copyright` only; the rest is hard-coded: tagline "AI-native B2B lead intelligence…", columns "Platform"/"Support" with fixed links/mailtos, "a product by" + Euphoria logo | `copyright` only | rewrite to `footer.tagline`, `footer.columns[3]` (titles + link labels), `footer.legalLine` (CR placeholders), `footer.contact` (`{{CONTACT_EMAIL}}`), `footer.acknowledgement` (Hermes credit), `footer.openSourceLink`, `footer.copyright`. Columns give labels only — link targets must be wired (see §5). The Euphoria logo strip has **no key** in the new content: keep/drop is an owner decision, flagged in §5 |

Animations (`FloatingOrbs`, `GLSLHills`, `ScrollProgressBar`, `IntelligenceOrb`, `MagneticButton`, `MorphingText`, `TiltCard`, `WaveBackground`) and `EuphoriaLogoSVG` read no translation keys and are untouched by the swap, except that `MorphingText`'s placement depends on the hero title decision above.

---

## 3. Requirements the new file states, and what each one demands of the build

1. **RTL for Arabic (rule 1).** Arabic is written separately, not machine-translated; render with `dir="rtl"`. `LandingPage.tsx` already sets `document.documentElement.dir/lang` on language change (lines 62–69) — keep it. Gap for first paint: `app/index.html` is hard-coded `<html lang="en">` with no `dir`, so a saved Arabic preference renders LTR until React's effect runs; mirror the existing pre-paint theme script with a pre-paint `leadjin_lang` read that sets `dir`/`lang` before mount. Existing `rtl:` Tailwind variants (nav margins, mobile-menu slide, testimonial chevrons, hero card borders) stay; add the FAQ `rtl:text-right` nit from §2.
2. **Status badge for every non-live item (rule 2).** Anything with `status` other than `"live"` shows the badge text from `common.status` (`pilot` → "Founding customers", `soon` → "Coming soon", `later` → "Planned"; `common.status.live` is the empty string, so the badge must be **conditionally hidden** for live items, not rendered empty). Statuses appear in: `jin.abilities` (5×pilot, 1×soon), `jin.poweredBy` (live), `permission` (pilot), `features.items` (7×pilot, 2×soon), `models.options` (3×soon), `privacy.points` (5×soon), `platforms.items` (1×pilot, 5×soon, 1×later), `pricing.selfHost` (soon), `founding` (pilot). A status may flip to `"live"` only after the L15.0 final end-to-end report passes for that item; each item names its delivering lane in `lane` (render or keep as dev-only metadata — the file requires it to be present, not necessarily user-visible).
3. **Empty testimonials (rule 3).** `testimonials.items` stays `[]`; no numbers, customer logos, testimonials, ratings or "trusted by" lines until real and agreed in writing. Keep `TestimonialsSection`'s empty-guard so the section renders nothing; do not add skeleton/placeholder cards.
4. **Hermes Agent credit from launch (rule 2 + owner ruling 2026-12-09).** `jin.poweredBy` (status `live`, lane `L3.5`) and `footer.acknowledgement` are shown from launch — they must not be gated behind any status check that hides non-live items, and must not be worded as an endorsement or partnership by Nous Research. Plan row (LeadJin-plan-v4 line 544) confirms: "Jin is built on Hermes Agent; LeadJin says so and thanks Nous Research from launch … landing `jin.poweredBy`"; the licences page is lane L15.5 and must stay reachable from the footer (`openSourceLink`).
5. **OWNER_INPUTS placeholders (rule 4).** Thirteen tokens; never invent values.
   | Token | Where it lands | Handling |
   |---|---|---|
   | `LEGAL_ENTITY_NAME` / `_AR` | `footer.legalLine`, `footer.copyright` (en/ar) | substitute before launch |
   | `CR_NUMBER` | `footer.legalLine` (en+ar) | substitute |
   | `CITY` / `CITY_AR` | `footer.legalLine` (en/ar) | substitute |
   | `CONTACT_EMAIL` | `footer.contact` (en+ar) | substitute; also becomes the contact `mailto:` |
   | `YEAR` | `footer.copyright` (en+ar) | substitute (build-time year is acceptable) |
   | `FOUNDING_OFFER` / `_AR` | `founding.body` (en/ar) | substitute |
   | `VAT_INVOICE_ANSWER` / `_AR` | `faq.items[8].a` (en/ar) | substitute **or hide the FAQ item** until the accountant confirms VAT/ZATCA (per OWNER_INPUTS) |
   | `DEMO_BOOKING_URL` | no string carries it | wiring input for the "Book a demo" CTAs (`hero.secondaryCta`, `finalCta.secondary`) |
   | `JIN_ARABIC_NAME` | no string carries it | decision note: keep Latin "Jin" in Arabic copy for now |
   A visible `{{TOKEN}}` on the launched page is a defect: resolve them in one place (a `resolveContent(lang, inputs)` selector that substitutes and drops the unresolved VAT FAQ item) rather than scattering checks through components.

Also binding from the header: prices are SAR **excluding 15% VAT** (`common.exclVat` must appear in the pricing section) and must stay in sync with the pricing plan; Saudi Arabia is the only verified rule pack — no other-country availability claims until counsel signs off (lane L14.7). The old GDPR/CCPA, 14-day-trial, "first in Saudi Arabia", market-rate and competitor claims are dropped and must not resurface.

---

## 4. Concrete change list (file → what changes)

| # | File | Change |
|---|---|---|
| 1 | `app/src/landing/landingContent.ts` (new) | Promote `work/leadjin/docs/landingContent.ts` into the app source (the app cannot cleanly import from `../../docs`; tsconfig alias `@/*` maps to `app/*`). Keep `as const`, `Status`/`Lang` types and `OWNER_INPUTS` exports. Add a small `resolveContent(lang, inputs)` helper (same file or `landingContentSelector.ts`) that substitutes `{{TOKENS}}` from `OWNER_INPUTS` and hides the unresolved VAT FAQ item. |
| 2 | `app/src/landing/LandingPage.tsx` | Import `landingContent` (+ resolver) instead of `landingTranslations`; `const t = resolveContent(language, OWNER_INPUTS)`. Keep the `language`/`darkMode`/`dir`/`lang` effects and localStorage keys. Mount order (follows the content object's own order): Hero → Problem → Jin → How → Permission → Features → Models → Privacy → Platforms → Sectors → Founding → Pricing → Testimonials (renders null) → FAQ → FinalCta → Footer. Remove `ComparisonSection` and `MarketSection` imports and usages. |
| 3 | `app/src/landing/components/LandingNav.tsx` | Links from `nav.links` (`#how`, `#jin`, `#privacy`, `#pricing`, `#faq`); CTAs from `nav.signIn`/`nav.start` (wire `start` to the app CTA / `#pricing`, `signIn` per §5); language toggle label from `nav.languageSwitch` (visual sizing decision). Keep theme toggle and mobile menu (slide direction already flips). |
| 4 | `app/src/landing/components/HeroSection.tsx` | `hero.badges` pills (revisit the green "live" dot), `hero.title` + `hero.titleAccent` (remove the `line3.split` hack — this is the crash point), `hero.subtitle`, `hero.primaryCta`/`hero.secondaryCta` (secondary gets `DEMO_BOOKING_URL`), optional `hero.reassurance`. Decide `MorphingText` fate. |
| 5 | `app/src/landing/components/WhySection.tsx` → **JinSection.tsx** (replace) | Render `jin.eyebrow/title/subtitle`, 6 ability cards with `common.status` badges + lane, `jin.sample` conversation card (user/jin bubbles, label, disclaimer), and the always-visible `jin.poweredBy` credit block. |
| 6 | `app/src/landing/components/ProblemSection.tsx` (new) | `problem.eyebrow/title/points/answer` — 3 point cards + the answer paragraph. |
| 7 | `app/src/landing/components/FeaturesSection.tsx` | `features.title` (single string), `features.items` (9 cards: title, body, status badge; drop `num`/`desc`). |
| 8 | `app/src/landing/components/HowItWorksSection.tsx` | Re-point to `how.*`, `step.body`; `id="how"`; keep 4-step timeline. |
| 9 | `app/src/landing/components/PermissionSection.tsx` (new) | `permission.eyebrow/title/body/rules[4]/note` + `common.status.pilot` badge (lane `L1.11` as metadata). |
| 10 | `app/src/landing/components/ModelsSection.tsx` (new) | `models.eyebrow/title/subtitle/options[3]` (badges: all `soon`) + `note`. |
| 11 | `app/src/landing/components/PrivacySection.tsx` (new) | `privacy.eyebrow/title/points[5]` (badges: all `soon`) + `roles` + `disclaimer`. |
| 12 | `app/src/landing/components/PlatformsSection.tsx` (new) | `platforms.eyebrow/title/items[7]` with `pilot/soon/later` badges. |
| 13 | `app/src/landing/components/SectorsSection.tsx` (new) | `sectors.eyebrow/title/items[6]/note` (no statuses). |
| 14 | `app/src/landing/components/FoundingSection.tsx` (new) | `founding.eyebrow/title/body` (with resolved `{{FOUNDING_OFFER}}`)/`cta` + `pilot` badge. |
| 15 | `app/src/landing/components/PricingSection.tsx` | Rewrite to 4 `plans` + `enterprise` + `selfHost` (badged `soon`) + `addOns` + `desktopNote` + `creditDefinition` + `aiNote` + `common.exclVat`; monthly/yearly via `price`/`yearlyPrice` + `common.perMonth`/`common.billedYearly`; drop `tier`/`leads`/`included` reads; keep `featured` treatment for Business; keep `id="pricing"`. |
| 16 | `app/src/landing/components/FAQSection.tsx` | No key change; 9 items; VAT item conditional; `rtl:text-right` on the question row. |
| 17 | `app/src/landing/components/CTASection.tsx` | Re-point to `finalCta.{title,subtitle,primary,secondary}`; primary → app CTA, secondary → `DEMO_BOOKING_URL`. |
| 18 | `app/src/landing/components/Footer.tsx` | `footer.tagline/columns[3]/legalLine/contact/acknowledgement/openSourceLink/copyright`; replace all hard-coded headers, links and mailtos; wire column link targets (§5); keep the Euphoria strip only if the owner approves (§5); keep `openSourceLink` pointing at the L15.5 licences page. |
| 19 | `app/src/landing/components/ComparisonSection.tsx`, `MarketSection.tsx` | **Delete** (with their imports in LandingPage). No replacement content exists by design. |
| 20 | `app/index.html` | Pre-paint script (or SSR/static default) that reads `leadjin_lang` and sets `dir`/`lang` before React mounts; update `<title>`/meta description to `meta.title`/`meta.description` (og tags from `meta.ogTitle`/`ogDescription`). |
| 21 | `app/src/App.tsx` | Update the stray import/re-export of `landingTranslations` (lines 8, 5688–5689) or delete the re-export — nothing else in App reads its keys. |
| 22 | `app/src/landing/landingTranslations.ts` | Delete once nothing imports it (the new file states it replaces it completely). |

**No-visual-regression constraints:** reuse the existing section shells (`max-w-[1080px] mx-auto`, `py-24`, TiltCard/MagneticButton/pill/type-caption classes), the dark/light CSS variables and the `rtl:` variants already in place; the changes are content- and structure-level (card counts: features 6→9, pricing 3→4+extras; new sections have no old layout to regress). Anything genuinely new (JinSection layout, sample conversation, pricing extras) is new surface, not a regression.

---

## 5. Gaps — keys the current page renders that the new file does not provide

Every one of these renders `undefined` (blank text) or throws on a naive swap:

- **Hard crash (TypeError) points:** `hero.line3.split` (HeroSection:75); `features.list.map`; `howItWorks.steps.map`; `comparison.rows.map`; `pricing.tiers.map`; `market.cards.map`; `why.majlisMode.eyebrow` (property access on undefined). HeroSection is the first section, so the page white-screens immediately.
- **Renders blank (no crash):** `hero.nowLive/majlisMode/v2030Engine/line1/line2/ctaPrimary/ctaSecondary`; `nav.why/features/pricing/market/bookCall/freeTrial`; `why.*` (all); `features.title1/title2`, `feature.num/desc`; `howItWorks.*`, `step.desc`; `comparison.*`; `pricing.title1/title2`, `tier.tier`, `tier.leads`, `feature.text/included`; `market.*`; `cta.title1/title2/primary/secondary`; `footer.company`.
- **Structural gaps to resolve during the build (not key reads, but blocking):**
  - `nav.signIn` has a label but no destination in the content — needs a URL/handler decision.
  - `DEMO_BOOKING_URL` exists only as an OWNER_INPUT; no string in the content carries it — the "Book a demo" buttons (`hero.secondaryCta`, `finalCta.secondary`) need it wired.
  - `footer.columns[].links` are labels without hrefs; targets must be chosen (anchors to new sections, `/download`, DPA, cookie policy, partner form).
  - The old footer's Euphoria Experiences attribution ("a product by" + logo) and the hard-coded `support@euphoriaexperiences.com` have no key in the new content; keeping them is an owner decision, not a content requirement.
  - `founding` carries a `status` but no `lane`; `pricing.enterprise` carries neither — badge logic must tolerate both shapes.
  - `hero.reassurance`, `common.example`, `common.learnMore`, `meta.ogTitle/ogDescription` are provided by the new file but read by no current component — the build must either consume them or consciously leave them unused (meta tags belong in `index.html`).

**Verification status:** static analysis only, per the task's hard rules (no server, no tests, no push, no file outside this spec touched). The change list is unexecuted; visual parity for both languages and the status-badge behaviour are to be confirmed in the build lane and re-verified by the L15.0 final end-to-end report.
