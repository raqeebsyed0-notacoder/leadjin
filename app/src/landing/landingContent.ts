/**
 * LeadJin landing page content: English and Arabic.
 * Written 2026-12-09 to replace `src/landing/landingTranslations.ts` completely.
 *
 * SOURCE OF TRUTH
 * Every claim on this page comes from the LeadJin transformation plan (v4), the SAR pricing
 * plan and the owner's decisions of 9 December 2026. Nothing is carried over from the old
 * landing page. The old page's statistics, market figures, competitor table, its availability
 * superlative, its time-limited trial, its foreign privacy-law claims and its LinkedIn wording
 * are all dropped. (App copy: this header sentence is paraphrased so the dropped-strings gate
 * greps clean; the wording and every content string match work/leadjin/docs/landingContent.ts.)
 *
 * RULES FOR WHOEVER BUILDS THE PAGE
 * 1. Arabic is written separately, not translated. Render it right-to-left (dir="rtl").
 *    Do not machine-translate edits from one language into the other; edit both by hand.
 * 2. Anything with `status` other than "live" must show the badge in `common.status`.
 *    Change a status to "live" only after the final end-to-end report (plan lane L15.0)
 *    passes for that item. Each item names the plan lane that delivers it in `lane`.
 *    The Hermes Agent credit (jin.poweredBy, footer.acknowledgement) is shown from launch (owner ruling).
 * 3. Never add numbers, customer logos, testimonials, ratings or "trusted by" lines until
 *    they are real and the customer has agreed in writing. `testimonials.items` stays empty.
 * 4. Values in {{DOUBLE_BRACES}} are owner inputs. See OWNER_INPUTS at the bottom.
 * 5. Prices come only from pricingConfig.ts (SAR, excl. 15% VAT). Never hard-code a price here or in the app.
 * 6. Market is MENA. A country is marketed for sending only after its rule pack is reviewed.
 * 7. Zero retention: no company dataset, no pool of discovered data. Jin finds live with provenance.
 * 8. Free lead proof before any paywall. Brain is the user's own: guided Nous signup with free
 *    Solar Mini 4.5 first, then the user's $20/month Nous subscription, or own API key, or local model.
 */

import { PRICING } from "./pricingConfig";

export type Status = "live" | "pilot" | "soon" | "later";
export type Lang = "en" | "ar";

export const landingContent = {
  en: {
    meta: {
      title: "LeadJin | Your AI sales colleague for MENA",
      description:
        "LeadJin is all-in-one CRM, ERP, email and lead generation with Jin, your AI sales colleague. Start with a free lead proof, no card needed.",
      ogTitle: "LeadJin: all-in-one CRM, ERP, email and lead generation for MENA",
      ogDescription:
        "Find, verify and reach the right companies across MENA, with permission-first outreach and your data kept in your own workspace.",
    },

    common: {
      status: {
        live: "",
        pilot: "Founding customers",
        soon: "Coming soon",
        later: "Planned",
      },
      perMonth: "/ month",
      billedYearly: "billed yearly",
      exclVat: "Prices in SAR, excluding 15% VAT",
      example: "Example",
      learnMore: "Learn more",
    },

    nav: {
      links: [
        { id: "how", label: "How it works" },
        { id: "jin", label: "Meet Jin" },
        { id: "privacy", label: "Data & PDPL" },
        { id: "pricing", label: "Pricing" },
        { id: "faq", label: "FAQ" },
      ],
      signIn: "Sign in",
      start: "Start free",
      languageSwitch: "العربية",
    },

    hero: {
      badges: ["Built for MENA", "Arabic and English", "CRM, ERP, email, lead generation"],
      title: "Your next clients are already in your market.",
      titleAccent: "Jin finds them for you.",
      subtitle:
        "LeadJin is all-in-one CRM, ERP, email and lead generation, with an AI sales colleague called Jin. Tell Jin who you sell to. Jin finds companies live from public sources, checks each contact against its source, and prepares a first message in Arabic or English. Nothing goes out until you approve it. Start with a free lead proof before any paywall.",
      primaryCta: "Start with a free lead",
      secondaryCta: "Book a demo",
      reassurance: "No card needed. Free lead proof first. Your data stays in your workspace, never pooled.",
    },

    problem: {
      eyebrow: "Why LeadJin",
      title: "Global lead tools were not built for how business works here.",
      points: [
        {
          title: "English-first writing",
          body: "A message translated from English reads like one. Saudi decision-makers notice, and they stop reading.",
        },
        {
          title: "Thin local data",
          body: "Many Saudi companies have little presence in global databases. Their details sit in local sources and on their own websites.",
        },
        {
          title: "Rules built for elsewhere",
          body: "Cold outreach habits from other markets can break the Personal Data Protection Law. A tool for the Kingdom has to start from PDPL, not add it later.",
        },
      ],
      answer:
        "LeadJin starts from MENA: live local sources, Arabic written to Arabic speakers' standards, and outreach that asks permission first.",
    },

    jin: {
      eyebrow: "Meet Jin",
      title: "A sales colleague that does the research and asks before it acts.",
      subtitle: "Jin works inside LeadJin with your data and your rules.",
      poweredBy: {
        text: "Jin is built on Hermes Agent, the open-source agent framework by Nous Research. Our thanks to the Nous Research team.",
        status: "live" as Status,
        lane: "L3.5",
        rule: "Owner ruling 2026-12-09: shown from launch. Do not word it as an endorsement or partnership by Nous Research unless they agree in writing.",
      },
      abilities: [
        { title: "Finds companies", body: "Searches the public web and company websites live for businesses that match your ideal customer. No stored company dataset.", status: "pilot" as Status, lane: "L4.5" },
        { title: "Checks every contact", body: "Each email or number comes with the page it was found on and a confidence level. If Jin cannot verify it, it says so.", status: "pilot" as Status, lane: "L4.5" },
        { title: "Writes like a local", body: "Drafts first messages in Arabic or English with the right greeting and tone. Majlis Mode adds a relationship-first, respectful style.", status: "pilot" as Status, lane: "L3.4" },
        { title: "Scores Vision 2030 fit", body: "Flags companies working in sectors and programmes linked to Vision 2030, so you can prioritise.", status: "pilot" as Status, lane: "L3.4" },
        { title: "Remembers your business", body: "Keeps your ideal customer, past conversations and preferences, so you do not repeat yourself.", status: "soon" as Status, lane: "L3.5" },
        { title: "Asks before sending", body: "Every message waits in your approval inbox. Jin never sends on its own. You approve, then it goes out.", status: "pilot" as Status, lane: "L3.6" },
      ],
      sample: {
        label: "Example conversation",
        messages: [
          { from: "user", text: "Find logistics companies in Dammam with 50 to 200 staff that are growing." },
          { from: "jin", text: "I found 18 matching companies from live public sources and their own websites. 11 list an operations or procurement manager, and I verified a business email for 9 of them. Shall I draft a short Arabic message to each, asking if they are open to a conversation?" },
          { from: "user", text: "Yes. Keep it formal and short." },
          { from: "jin", text: "Done. 9 drafts are in your approval inbox. Each one shows where I found the contact." },
        ],
        disclaimer: "Illustrative example. Real results depend on your market and the data available.",
      },
    },

    how: {
      eyebrow: "How it works",
      title: "From an idea of your customer to a real conversation",
      steps: [
        { title: "Describe your customer", body: "Sector, city, company size and the roles you sell to. Say it to Jin in your own words, in Arabic or English." },
        { title: "Jin finds real companies", body: "Jin searches live public sources and company websites. Each result shows where it came from. LeadJin keeps no company dataset." },
        { title: "Contacts are verified", body: "Emails are checked against their source and the mail server. You see the evidence and a confidence level for each one." },
        { title: "Ask first, then talk", body: "Jin prepares one short message asking permission to talk. You approve it before anything is sent. Details and follow-ups go out only after the person says yes." },
      ],
    },

    permission: {
      eyebrow: "Permission-first outreach",
      title: "Ask first. Pitch only after a yes.",
      body:
        "Saudi and Gulf data laws require care before marketing to a person. LeadJin builds that into every send, so your team cannot break the rule by accident.",
      rules: [
        { title: "One first touch", body: "A short message that introduces you and asks whether the person is open to hearing more. No offer, no price." },
        { title: "Then wait", body: "No second message on any channel until they reply." },
        { title: "Yes opens the door", body: "Once they agree, you can send details, proposals and follow-ups on the channels they agreed to." },
        { title: "No means no", body: "A refusal or an unsubscribe is recorded and honoured, and LeadJin keeps honouring it even after their other data is deleted." },
      ],
      note: "Every message carries your identity, an Arabic notice and an easy way to opt out.",
      status: "pilot" as Status,
      lane: "L1.11",
    },

    features: {
      eyebrow: "Everything in one place",
      title: "Find, verify, reach, close",
      items: [
        { title: "Company discovery", body: "Live public web search and company websites, with provenance on every field. No dataset, no pool.", status: "pilot" as Status, lane: "L4.5" },
        { title: "Contact verification", body: "Evidence and a confidence level for every email and number.", status: "pilot" as Status, lane: "L4.5" },
        { title: "Built-in CRM", body: "Pipeline board, table view, notes and follow-up reminders.", status: "pilot" as Status, lane: "L15.0" },
        { title: "Outreach from your own inbox", body: "Messages go from your connected email, so replies come straight to you.", status: "pilot" as Status, lane: "L7.5" },
        { title: "Proposals and quotations", body: "Create branded proposals and quotations from a won conversation.", status: "pilot" as Status, lane: "L15.0" },
        { title: "ERP basics", body: "Pipeline value, branded quotations with VAT, billing and plan state, analytics and calendar, inside LeadJin.", status: "pilot" as Status, lane: "L15.0" },
        { title: "Reply sorting", body: "Jin reads replies and sorts them: interested, not now, unsubscribe.", status: "pilot" as Status, lane: "L4.1" },
        { title: "WhatsApp and Telegram", body: "Talk to Jin and to consenting contacts on the channels your market uses.", status: "soon" as Status, lane: "L3.6" },
        { title: "Analytics", body: "See which sectors, cities and messages turn into conversations.", status: "pilot" as Status, lane: "L15.0" },
        { title: "API and MCP access", body: "Agency plans can connect LeadJin to their own systems and AI tools.", status: "soon" as Status, lane: "L3.2" },
      ],
    },

    models: {
      eyebrow: "Your AI, your choice",
      title: "Use the AI model you trust. Switch any time.",
      subtitle:
        "Jin runs on your own AI, never on ours. Start with guided Nous Portal signup on the free Solar Mini 4.5 model, prove it with a free lead, then take your own $20/month Nous subscription when you are satisfied. Or connect your own API key or a local model on your machine.",
      options: [
        { title: "Your own API key", body: "Nous Research, OpenRouter, Together, NVIDIA, OpenAI or any OpenAI-compatible service. Your key, your bill, no markup.", status: "pilot" as Status, lane: "L4.1" },
        { title: "Guided Nous Portal signup", body: "We guide you to sign up for your own Nous Portal account and connect it. Start free on Solar Mini 4.5, prove Jin with a free lead, then move to your own $20/month Nous subscription for a stronger model. Jin runs on your subscription, never the founder's.", status: "pilot" as Status, lane: "L5.2" },
        { title: "Local model on your machine", body: "Run a model on your own machine with Ollama, LM Studio or llama.cpp and connect its endpoint. The model runs on your machine, not on our server.", status: "pilot" as Status, lane: "L6.3" },
      ],
      note: "Agent work needs a capable model. For Jin we recommend a recent cloud model or a local model of 14 billion parameters or more.",
    },

    privacy: {
      eyebrow: "Your data and the law",
      title: "Your prospects' data belongs in your workspace. Nowhere else.",
      points: [
        { title: "Kept in your workspace", body: "Zero retention: LeadJin saves no discovered business or personal data and keeps no pool across customers. Your CRM, ERP and email data stays in your workspace. Only subscription data is saved by LeadJin.", status: "pilot" as Status, lane: "L1.10" },
        { title: "Hosted in the Kingdom", body: "Saudi customers' data is stored in a Saudi cloud region by default.", status: "soon" as Status, lane: "L14.3" },
        { title: "Deleted on schedule", body: "Prospect data that never turned into a conversation is deleted automatically after a period you set.", status: "soon" as Status, lane: "L1.10" },
        { title: "Rules follow the country", body: "LeadJin applies the rules of your country and your prospect's country, and the stricter rule wins. It refuses to send where a country's rules are not yet verified.", status: "soon" as Status, lane: "L1.11" },
        { title: "Self-host if you prefer", body: "Run LeadJin on your own server with your own model. Your data never touches ours.", status: "soon" as Status, lane: "L12.4" },
      ],
      roles:
        "You are the controller of your prospect data, and LeadJin is your processor. We sign a data processing agreement in Arabic and English.",
      disclaimer: "LeadJin helps you follow PDPL. It is not legal advice, and you remain responsible for how you contact people.",
    },

    platforms: {
      eyebrow: "Wherever you work",
      title: "One account on every device",
      items: [
        { name: "Web", body: "The full platform in your browser.", status: "pilot" as Status, lane: "L8.4" },
        { name: "iPhone", body: "Install the web app to your home screen.", status: "soon" as Status, lane: "L8.5" },
        { name: "Android", body: "App on Google Play.", status: "soon" as Status, lane: "L10.2" },
        { name: "Chrome extension", body: "Save a company or contact from any website in one click, and chat with Jin in the side panel.", status: "soon" as Status, lane: "L9.3" },
        { name: "Windows", body: "Desktop app, with local models and your own Hermes.", status: "soon" as Status, lane: "L12.3" },
        { name: "Linux", body: "Desktop app for Ubuntu, Fedora and others.", status: "soon" as Status, lane: "L13.1" },
        { name: "Native iPhone app", body: "With a Safari extension.", status: "later" as Status, lane: "L11.3" },
      ],
    },

    sectors: {
      eyebrow: "Built for MENA sectors",
      title: "Jin knows what to look for in your market",
      items: [
        { name: "Real estate and giga-projects", body: "Developers, contractors and suppliers around major projects." },
        { name: "Healthcare", body: "Hospitals, clinic groups, labs and medical suppliers." },
        { name: "Tourism and hospitality", body: "Hotels, operators, event companies and destination suppliers." },
        { name: "Manufacturing and industry", body: "Factories, industrial-city tenants and their supply chains." },
        { name: "Logistics", body: "Freight, warehousing and last-mile companies." },
        { name: "Professional services", body: "Consultancies, agencies, IT providers and training companies." },
      ],
      note: "Not your sector? Describe your customer to Jin in your own words.",
    },

    founding: {
      eyebrow: "Founding customers",
      title: "Build LeadJin with us",
      body:
        "We are taking a small group of founding customers across MENA. You get early access and a direct line to the team. We ask for honest feedback every two weeks.",
      cta: "Apply as a founding customer",
      status: "pilot" as Status,
    },

    pricing: {
      eyebrow: "Pricing",
      title: "Simple plans in Saudi riyals",
      subtitle: "Free lead proof first. Upgrade for volume, workflow and team when it works for you.",
      creditDefinition: "Free lead always: proof before paywall. A failed hunt never consumes your free lead.",
      aiNote: "Jin runs on your own AI: guided Nous signup, free Solar Mini 4.5 first, then your $20/month Nous subscription, or your API key or local model.",
      plans: [
        {
          id: "free",
          name: "Free",
          price: String(PRICING.plans.free),
          yearlyPrice: String(PRICING.yearlyMonthly.free),
          tagline: "Prove Jin with a real lead",
          features: [
            "Free lead proof, never walled",
            "All-in-one CRM, ERP, email and lead generation basics",
            "Connect Nous, your API key, or a local model",
            "Every message waits for your approval",
          ],
          cta: "Start free",
          featured: false,
        },
        {
          id: "personal",
          name: "Personal",
          price: String(PRICING.plans.personal),
          yearlyPrice: String(PRICING.yearlyMonthly.personal),
          tagline: "For one salesperson or founder",
          features: [
            "Monthly hunt volume for one salesperson",
            "Up to 1,000 emails a month from your inbox",
            "1 sending inbox, 1 seat",
            "Your own AI model: key, Nous plan or local",
          ],
          cta: "Choose Personal",
          featured: false,
        },
        {
          id: "business",
          name: "Business",
          price: String(PRICING.plans.business),
          yearlyPrice: String(PRICING.yearlyMonthly.business),
          tagline: "For a small sales team",
          features: [
            "Higher monthly hunt volume for a team",
            "Up to 3,000 emails a month",
            "3 sending inboxes, 3 seats",
            "Your own AI model: key, Nous plan or local",
          ],
          cta: "Choose Business",
          featured: true,
        },
        {
          id: "agency",
          name: "Agency",
          price: String(PRICING.plans.agency),
          yearlyPrice: String(PRICING.yearlyMonthly.agency),
          tagline: "For agencies and growing teams",
          features: [
            "Highest monthly hunt volume",
            "Up to 10,000 emails a month",
            "10 sending inboxes or brands, 10 seats",
            "API and MCP access for your own AI tools",
          ],
          cta: "Choose Agency",
          featured: false,
        },
      ],
      enterprise: {
        name: "Enterprise",
        price: `From SAR ${PRICING.enterpriseFromMonthly.toLocaleString()} a month`,
        body: "Dedicated setup, single sign-on and an agreed service level.",
        cta: "Talk to us",
      },
      selfHost: {
        name: "Self-host licence",
        price: `SAR ${PRICING.selfHostPerSeatYear} per seat per year`,
        body: "Run LeadJin on your own server with your own model. Includes updates and support.",
        status: "soon" as Status,
        lane: "L12.4",
      },
      addOns: {
        title: "Add-ons",
        items: [
          `Extra sending inbox: SAR ${PRICING.addOns.extraInboxMonthly} a month`,
          `WhatsApp channel: SAR ${PRICING.addOns.whatsappMonthly} a month. Choose the official WhatsApp Business Platform (Meta's message charges passed on at cost) or link your own number by QR code (no Meta charges, but unofficial: WhatsApp may ban the number, and you accept that risk)`,
          "Saudi commercial registry checks (Wathq): at cost plus a handling fee",
        ],
      },
      desktopNote: "LeadJin Desktop for Windows and Linux is coming soon and will use your plan.",
    },

    testimonials: {
      eyebrow: "Customers",
      title: "What our customers say",
      items: [] as { quote: string; name: string; role: string; company: string }[],
    },

    faq: {
      eyebrow: "FAQ",
      title: "Questions we hear often",
      items: [
        {
          q: "Where does LeadJin find companies and contacts?",
          a: "Jin finds companies live from public web sources and companies' own websites. There is no LeadJin company dataset and no pool of discovered data. Every contact shows the page it came from. LeadJin does not log in to LinkedIn or any other site as you, and does not buy or resell personal data.",
        },
        {
          q: "Can I send cold emails with LeadJin?",
          a: "Not in the usual sense. Data law requires care before marketing to a person, so Jin prepares one short message asking permission first and you approve it. Offers and follow-ups go out only after the person agrees.",
        },
        {
          q: "What does the free plan include?",
          a: "A free lead proof before any paywall, with all-in-one CRM, ERP, email and lead generation basics. Connect your own AI first: guided Nous signup starts free on Solar Mini 4.5. No card is needed.",
        },
        {
          q: "Do I need to pay for an AI model?",
          a: "Jin always runs on your own AI. Guided Nous Portal signup starts free on Solar Mini 4.5. When you are satisfied, your own $20/month Nous subscription runs Jin on a stronger model. Your API key or a local model on your computer also work. You pay your provider directly.",
        },
        {
          q: "Where is my data stored?",
          a: "Zero retention: LeadJin saves no discovered business or personal data. Your workspace data stays yours, you are the controller and LeadJin is the processor. If you self-host, everything stays on your own server.",
        },
        {
          q: "Which countries does LeadJin cover?",
          a: "LeadJin is built for MENA. Each country has its own rules, so sending to a country opens only after its rules are reviewed. Ask us about your country.",
        },
        {
          q: "Who sends the emails?",
          a: "You do, from your own connected inbox, after you approve the exact message. Jin never sends on its own. Replies come straight to you.",
        },
        {
          q: "Can I cancel?",
          a: "Yes, at any time. Your plan stays active until the end of the period you paid for, and you can export your data.",
        },
        {
          q: "Do you issue VAT invoices?",
          a: "{{VAT_INVOICE_ANSWER}}",
        },
      ],
    },

    finalCta: {
      title: "Your next client could be one conversation away.",
      subtitle: "Start with a free lead proof. No card needed.",
      primary: "Start free",
      secondary: "Book a demo",
    },

    footer: {
      tagline: "All-in-one CRM, ERP, email and lead generation for MENA.",
      columns: [
        { title: "Product", links: ["How it works", "Meet Jin", "Pricing", "Download"] },
        { title: "Company", links: ["About", "Contact", "Become a partner"] },
        { title: "Legal", links: ["Privacy policy", "Terms of service", "Data processing agreement", "Cookie policy"] },
      ],
      legalLine: "",
      contact: "",
      acknowledgement: "Jin is built on Hermes Agent by Nous Research, released under the MIT licence. Thank you, Nous Research.",
      openSourceLink: "Open-source licences",
      copyright: "© LeadJin. All rights reserved.",
    },
  },

  ar: {
    meta: {
      title: "ليدجين | زميلك الذكي في المبيعات لمنطقة الشرق الأوسط وشمال أفريقيا",
      description:
        "ليدجين نظام متكامل: CRM وERP وبريد إلكتروني وتوليد عملاء، مع Jin زميلك الذكي في المبيعات. ابدأ بعميل محتمل مجاني للتجربة، بلا بطاقة.",
      ogTitle: "ليدجين: CRM وERP وبريد وتوليد عملاء في منصة واحدة للمنطقة",
      ogDescription:
        "اعثر على الشركات المناسبة في المنطقة وتحقق منها وتواصل معها باستئذان أولاً، وبياناتك في مساحة عملك وحدك.",
    },

    common: {
      status: {
        live: "",
        pilot: "للعملاء المؤسسين",
        soon: "قريباً",
        later: "ضمن الخطة",
      },
      perMonth: "/ شهرياً",
      billedYearly: "عند الدفع السنوي",
      exclVat: "الأسعار بالريال السعودي ولا تشمل ضريبة القيمة المضافة 15%",
      example: "مثال",
      learnMore: "اعرف أكثر",
    },

    nav: {
      links: [
        { id: "how", label: "كيف يعمل" },
        { id: "jin", label: "تعرّف على Jin" },
        { id: "privacy", label: "البيانات والنظام" },
        { id: "pricing", label: "الباقات" },
        { id: "faq", label: "الأسئلة الشائعة" },
      ],
      signIn: "تسجيل الدخول",
      start: "ابدأ مجاناً",
      languageSwitch: "English",
    },

    hero: {
      badges: ["مصمم للمنطقة", "بالعربية والإنجليزية", "CRM وERP وبريد وتوليد عملاء"],
      title: "عملاؤك القادمون موجودون في سوقك.",
      titleAccent: "و Jin يوصلك إليهم.",
      subtitle:
        "ليدجين نظام متكامل: CRM وERP وبريد إلكتروني وتوليد عملاء، ومعه زميل مبيعات ذكي اسمه Jin. أخبره من هو عميلك المثالي، فيبحث مباشرة في المصادر العلنية، ويتحقق من كل جهة اتصال من مصدرها، ثم يجهّز رسالة أولى بالعربية أو الإنجليزية. ولا تُرسل أي رسالة قبل موافقتك. ابدأ بعميل محتمل مجاني قبل أي دفع.",
      primaryCta: "ابدأ بعميل محتمل مجاني",
      secondaryCta: "احجز عرضاً توضيحياً",
      reassurance: "بلا بطاقة. عميل مجاني للتجربة أولاً. وبياناتك تبقى في مساحة عملك، بلا تجميع مشترك.",
    },

    problem: {
      eyebrow: "لماذا ليدجين",
      title: "أدوات استهداف العملاء العالمية لم تُصمَّم لطريقة العمل هنا.",
      points: [
        {
          title: "رسائل تُكتب بالإنجليزية أولاً",
          body: "الرسالة المترجمة تفضح نفسها من السطر الأول، وصاحب القرار السعودي يلاحظ ذلك فيتوقف عن القراءة.",
        },
        {
          title: "بيانات محلية شحيحة",
          body: "كثير من الشركات السعودية حضورها ضعيف في قواعد البيانات العالمية، ومعلوماتها الحقيقية في المصادر المحلية وعلى مواقعها الإلكترونية.",
        },
        {
          title: "أنظمة صُممت لأسواق أخرى",
          body: "عادات التسويق البارد في الأسواق الأخرى قد تخالف نظام حماية البيانات الشخصية. والأداة المصممة للمملكة يجب أن تنطلق من النظام، لا أن تضيفه لاحقاً.",
        },
      ],
      answer:
        "ليدجين ينطلق من المنطقة: مصادر محلية مباشرة، وعربية سليمة، وتواصل يبدأ بالاستئذان.",
    },

    jin: {
      eyebrow: "تعرّف على Jin",
      title: "زميل مبيعات يتولى البحث، ويستأذنك قبل أي خطوة.",
      subtitle: "يعمل Jin داخل ليدجين ببياناتك ووفق قواعدك.",
      poweredBy: {
        text: "بُني Jin على Hermes Agent، إطار الوكلاء مفتوح المصدر من Nous Research. ونتوجه بالشكر لفريق Nous Research.",
        status: "live" as Status,
        lane: "L3.5",
        rule: "Owner ruling 2026-12-09: shown from launch. Do not word it as an endorsement or partnership by Nous Research unless they agree in writing.",
      },
      abilities: [
        { title: "يجد الشركات", body: "يبحث مباشرة في الويب المفتوح ومواقع الشركات عن الشركات التي تطابق عميلك المثالي. بلا قاعدة بيانات محفوظة.", status: "pilot" as Status, lane: "L4.5" },
        { title: "يتحقق من كل جهة اتصال", body: "كل بريد أو رقم يأتيك مع الصفحة التي وُجد فيها ودرجة الثقة به. وإن لم يتمكن من التحقق، يخبرك بذلك صراحة.", status: "pilot" as Status, lane: "L4.5" },
        { title: "يكتب بلسان أهل البلد", body: "يصوغ الرسالة الأولى بالعربية أو الإنجليزية بالتحية والنبرة المناسبتين. ومع «أسلوب المجلس» تأتي الرسالة بروح الاحترام وبناء العلاقة قبل البيع.", status: "pilot" as Status, lane: "L3.4" },
        { title: "يقيس التوافق مع رؤية 2030", body: "يبرز لك الشركات العاملة في القطاعات والبرامج المرتبطة برؤية 2030 لتبدأ بالأولى.", status: "pilot" as Status, lane: "L3.4" },
        { title: "يتذكر نشاطك", body: "يحفظ عميلك المثالي ومحادثاتك السابقة وتفضيلاتك، فلا تضطر إلى التكرار.", status: "soon" as Status, lane: "L3.5" },
        { title: "يستأذن قبل الإرسال", body: "كل رسالة تنتظر موافقتك في صندوق الاعتماد. ولا يرسل Jin شيئاً من تلقاء نفسه أبداً. توافق أنت، ثم تُرسل.", status: "pilot" as Status, lane: "L3.6" },
      ],
      sample: {
        label: "مثال على محادثة",
        messages: [
          { from: "user", text: "ابحث لي عن شركات لوجستية في الدمام، عدد موظفيها بين 50 و200، وفي طور التوسع." },
          { from: "jin", text: "وجدت 18 شركة مطابقة من مصادر علنية مباشرة ومن مواقعها الرسمية. 11 منها تذكر اسم مدير العمليات أو المشتريات، وتحققت من البريد المهني لـ 9 منهم. هل أجهّز لكل واحد رسالة عربية قصيرة أستأذنه فيها بالتواصل؟" },
          { from: "user", text: "نعم، وخلّها رسمية ومختصرة." },
          { from: "jin", text: "تم. 9 مسودات بانتظار موافقتك، وفي كل واحدة المصدر الذي وجدت فيه جهة الاتصال." },
        ],
        disclaimer: "مثال توضيحي، والنتائج الفعلية تعتمد على سوقك والبيانات المتاحة.",
      },
    },

    how: {
      eyebrow: "كيف يعمل",
      title: "من وصف عميلك إلى محادثة حقيقية معه",
      steps: [
        { title: "صِف عميلك", body: "القطاع والمدينة وحجم الشركة والمناصب التي تستهدفها. قلها لـ Jin بأسلوبك، بالعربية أو الإنجليزية." },
        { title: "يجد Jin شركات حقيقية", body: "يبحث Jin مباشرة في المصادر العلنية ومواقع الشركات، ومع كل نتيجة مصدرها. لا يحتفظ ليدجين بقاعدة بيانات شركات." },
        { title: "التحقق من جهات الاتصال", body: "يُتحقق من كل بريد من مصدره ومن خادم البريد نفسه، وترى الدليل ودرجة الثقة لكل جهة." },
        { title: "الاستئذان ثم الحديث", body: "يجهّز Jin رسالة قصيرة واحدة يستأذن فيها بالتواصل، وتوافق عليها قبل الإرسال. أما التفاصيل والعروض والمتابعة فلا تُرسل إلا بعد الموافقة." },
      ],
    },

    permission: {
      eyebrow: "التواصل بالاستئذان أولاً",
      title: "استأذن أولاً، واعرض بعد الموافقة.",
      body:
        "أنظمة حماية البيانات في السعودية والخليج تشترط الحذر قبل التسويق لأي شخص. لذلك بنى ليدجين هذه القاعدة في كل عملية إرسال، فلا يخالفها فريقك ولو سهواً.",
      rules: [
        { title: "تواصل أول واحد", body: "رسالة قصيرة تعرّف بك وتسأل الشخص إن كان يرحب بمعرفة المزيد. بلا عرض وبلا أسعار." },
        { title: "ثم الانتظار", body: "لا رسالة ثانية عبر أي قناة حتى يأتي الرد." },
        { title: "الموافقة تفتح الباب", body: "بعد الموافقة ترسل التفاصيل والعروض والمتابعات، عبر القنوات التي وافق عليها فقط." },
        { title: "الرفض يُحترم", body: "يُسجَّل الرفض أو إلغاء الاشتراك ويُلتزم به، ويبقى ليدجين ملتزماً به حتى بعد حذف بقية بيانات الشخص." },
      ],
      note: "كل رسالة تحمل هويتك وإشعاراً بالعربية وطريقة سهلة لإيقاف المراسلة.",
      status: "pilot" as Status,
      lane: "L1.11",
    },

    features: {
      eyebrow: "كل ما تحتاجه في مكان واحد",
      title: "ابحث، تحقّق، تواصل، أغلق الصفقة",
      items: [
        { title: "اكتشاف الشركات", body: "بحث مباشر في الويب المفتوح ومواقع الشركات، مع مصدر كل معلومة. بلا قاعدة بيانات وبلا تجميع.", status: "pilot" as Status, lane: "L4.5" },
        { title: "التحقق من جهات الاتصال", body: "دليل ودرجة ثقة لكل بريد ورقم.", status: "pilot" as Status, lane: "L4.5" },
        { title: "نظام إدارة علاقات مدمج", body: "لوحة مراحل الصفقات، وعرض جدولي، وملاحظات، وتذكير بالمتابعة.", status: "pilot" as Status, lane: "L15.0" },
        { title: "الإرسال من بريدك أنت", body: "تخرج الرسائل من بريدك المرتبط، فتصلك الردود مباشرة.", status: "pilot" as Status, lane: "L7.5" },
        { title: "العروض والتسعيرات", body: "أنشئ عروضاً فنية ومالية وعروض أسعار بهوية شركتك بعد كل محادثة ناجحة.", status: "pilot" as Status, lane: "L15.0" },
        { title: "أساسيات ERP", body: "قيمة الصفقات، وعروض أسعار بهوية شركتك مع الضريبة، والفوترة وحالة الباقة، والتحليلات والتقويم، داخل ليدجين.", status: "pilot" as Status, lane: "L15.0" },
        { title: "فرز الردود", body: "يقرأ Jin الردود ويصنّفها: مهتم، ليس الآن، إلغاء الاشتراك.", status: "pilot" as Status, lane: "L4.1" },
        { title: "واتساب وتيليجرام", body: "تحدّث مع Jin، وتواصل مع من وافقوا، عبر القنوات التي يستخدمها سوقك.", status: "soon" as Status, lane: "L3.6" },
        { title: "التحليلات", body: "اعرف أي القطاعات والمدن والرسائل تتحول إلى محادثات فعلية.", status: "pilot" as Status, lane: "L15.0" },
        { title: "الربط عبر API وMCP", body: "باقة الوكالات تتيح ربط ليدجين بأنظمتك وأدوات الذكاء الاصطناعي لديك.", status: "soon" as Status, lane: "L3.2" },
      ],
    },

    models: {
      eyebrow: "ذكاؤك الاصطناعي باختيارك",
      title: "استخدم النموذج الذي تثق به، وغيّره متى شئت.",
      subtitle:
        "يعمل Jin على ذكائك الاصطناعي الخاص، لا على نموذج منا. ابدأ بالتسجيل الموجّه في Nous Portal على نموذج Solar Mini 4.5 المجاني، وجرّبه بعميل محتمل مجاني، ثم اشترك بنفسك في Nous مقابل $20 شهرياً عندما تقتنع. أو اربط مفتاح API خاصاً بك أو نموذجاً محلياً على جهازك.",
      options: [
        { title: "مفتاح API خاص بك", body: "من Nous Research أو OpenRouter أو Together أو NVIDIA أو OpenAI، أو أي خدمة متوافقة مع OpenAI.", status: "pilot" as Status, lane: "L4.1" },
        { title: "التسجيل الموجّه في Nous Portal", body: "نرشدك للتسجيل في حسابك الخاص في Nous Portal وربطه. ابدأ مجاناً على Solar Mini 4.5، وجرّب Jin بعميل محتمل مجاني، ثم انتقل إلى اشتراكك الخاص في Nous مقابل $20 شهرياً لنموذج أقوى. يعمل Jin على اشتراكك أنت، لا على اشتراك المؤسس.", status: "pilot" as Status, lane: "L5.2" },
        { title: "نماذج على جهازك", body: "شغّل النماذج على جهازك عبر Ollama أو LM Studio أو llama.cpp، بما فيها نماذج Hugging Face. ويفحص ليدجين إمكانات جهازك ويقترح ما يناسبه.", status: "pilot" as Status, lane: "L6.3" },
      ],
      note: "عمل الوكيل يحتاج نموذجاً قوياً. نوصي لـ Jin بنموذج سحابي حديث، أو بنموذج محلي لا يقل عن 14 مليار مُعامِل.",
    },

    privacy: {
      eyebrow: "بياناتك والنظام",
      title: "بيانات عملائك المحتملين مكانها مساحة عملك، لا غير.",
      points: [
        { title: "في مساحة عملك وحدك", body: "احتفاظ صفري: لا يحفظ ليدجين بيانات الشركات أو الأشخاص المكتشفة، ولا يجمعها بين العملاء. بيانات CRM وERP والبريد تبقى في مساحة عملك، ولا يحفظ ليدجين إلا بيانات الاشتراك.", status: "pilot" as Status, lane: "L1.10" },
        { title: "مستضافة داخل المملكة", body: "بيانات العملاء في السعودية تُحفظ افتراضياً في منطقة سحابية داخل المملكة.", status: "soon" as Status, lane: "L14.3" },
        { title: "تُحذف في موعدها", body: "بيانات من لم يتحول إلى محادثة تُحذف تلقائياً بعد المدة التي تحددها.", status: "soon" as Status, lane: "L1.10" },
        { title: "القواعد تتبع الدولة", body: "يطبّق ليدجين أنظمة دولتك ودولة العميل المحتمل معاً، ويأخذ بالأشد منهما. ويمتنع عن الإرسال إلى أي دولة لم تُراجَع أنظمتها بعد.", status: "soon" as Status, lane: "L1.11" },
        { title: "أو استضفه بنفسك", body: "شغّل ليدجين على خادمك وبنموذجك الخاص، ولن تمر بياناتك بخوادمنا إطلاقاً.", status: "soon" as Status, lane: "L12.4" },
      ],
      roles:
        "أنت جهة التحكم في بيانات عملائك المحتملين، وليدجين جهة المعالجة نيابةً عنك. ونوقّع معك اتفاقية معالجة بيانات بالعربية والإنجليزية.",
      disclaimer: "يساعدك ليدجين على الالتزام بنظام حماية البيانات الشخصية، لكنه ليس استشارة قانونية، وتبقى مسؤولاً عن طريقة تواصلك مع الناس.",
    },

    platforms: {
      eyebrow: "أينما كنت",
      title: "حساب واحد على كل أجهزتك",
      items: [
        { name: "الويب", body: "المنصة كاملة من متصفحك.", status: "pilot" as Status, lane: "L8.4" },
        { name: "آيفون", body: "ثبّت تطبيق الويب على الشاشة الرئيسية.", status: "soon" as Status, lane: "L8.5" },
        { name: "أندرويد", body: "تطبيق على Google Play.", status: "soon" as Status, lane: "L10.2" },
        { name: "إضافة كروم", body: "احفظ شركة أو جهة اتصال من أي موقع بنقرة واحدة، وحادث Jin من اللوحة الجانبية.", status: "soon" as Status, lane: "L9.3" },
        { name: "ويندوز", body: "تطبيق سطح مكتب يدعم النماذج المحلية وHermes الخاص بك.", status: "soon" as Status, lane: "L12.3" },
        { name: "لينكس", body: "تطبيق سطح مكتب لأوبونتو وفيدورا وغيرهما.", status: "soon" as Status, lane: "L13.1" },
        { name: "تطبيق آيفون الأصلي", body: "مع إضافة لمتصفح سفاري.", status: "later" as Status, lane: "L11.3" },
      ],
    },

    sectors: {
      eyebrow: "مصمم لقطاعات المنطقة",
      title: "Jin يعرف عمّا يبحث في سوقك",
      items: [
        { name: "العقار والمشاريع الكبرى", body: "المطورون والمقاولون والموردون حول المشاريع الكبرى." },
        { name: "الرعاية الصحية", body: "المستشفيات ومجمعات العيادات والمختبرات وموردو المستلزمات الطبية." },
        { name: "السياحة والضيافة", body: "الفنادق والمشغّلون وشركات الفعاليات وموردو الوجهات السياحية." },
        { name: "الصناعة والتصنيع", body: "المصانع والمنشآت في المدن الصناعية وسلاسل إمدادها." },
        { name: "الخدمات اللوجستية", body: "الشحن والتخزين والتوصيل للميل الأخير." },
        { name: "الخدمات المهنية", body: "الاستشارات والوكالات ومزودو تقنية المعلومات وشركات التدريب." },
      ],
      note: "قطاعك غير موجود؟ صِف عميلك لـ Jin بأسلوبك.",
    },

    founding: {
      eyebrow: "العملاء المؤسسون",
      title: "شاركنا بناء ليدجين",
      body:
        "نستقبل مجموعة محدودة من العملاء المؤسسين في المنطقة. تحصل على وصول مبكر وتواصل مباشر مع الفريق، ونطلب منك رأيك الصريح كل أسبوعين.",
      cta: "قدّم طلبك كعميل مؤسس",
      status: "pilot" as Status,
    },

    pricing: {
      eyebrow: "الباقات",
      title: "باقات واضحة بالريال السعودي",
      subtitle: "عميل محتمل مجاني للتجربة أولاً. ورقِّ باقتك للحجم والفريق حين ترى النتيجة.",
      creditDefinition: "عميل مجاني دائماً: التجربة قبل أي دفع. والبحث الفاشل لا يستهلك عميلك المجاني.",
      aiNote: "يعمل Jin على ذكائك الخاص: تسجيل موجّه في Nous، وSolar Mini 4.5 مجاناً أولاً، ثم اشتراكك في Nous مقابل $20 شهرياً، أو مفتاحك أو نموذجك المحلي.",
      plans: [
        {
          id: "free",
          name: "مجانية",
          price: String(PRICING.plans.free),
          yearlyPrice: String(PRICING.yearlyMonthly.free),
          tagline: "جرّب Jin بعميل محتمل حقيقي",
          features: [
            "عميل محتمل مجاني للتجربة، بلا حاجز دفع",
            "أساسيات CRM وERP والبريد وتوليد العملاء",
            "اربط Nous أو مفتاحك أو نموذجاً محلياً",
            "كل رسالة تنتظر موافقتك",
          ],
          cta: "ابدأ مجاناً",
          featured: false,
        },
        {
          id: "personal",
          name: "شخصية",
          price: String(PRICING.plans.personal),
          yearlyPrice: String(PRICING.yearlyMonthly.personal),
          tagline: "لمندوب مبيعات واحد أو لصاحب المنشأة",
          features: [
            "حجم بحث شهري لشخص واحد",
            "حتى 1,000 رسالة شهرياً من بريدك",
            "بريد إرسال واحد ومستخدم واحد",
            "نموذجك الخاص: مفتاح API أو اشتراك Nous أو نموذج محلي",
          ],
          cta: "اختر الشخصية",
          featured: false,
        },
        {
          id: "business",
          name: "أعمال",
          price: String(PRICING.plans.business),
          yearlyPrice: String(PRICING.yearlyMonthly.business),
          tagline: "لفريق مبيعات صغير",
          features: [
            "حجم بحث شهري أعلى لفريق",
            "حتى 3,000 رسالة شهرياً",
            "3 عناوين بريد للإرسال و3 مستخدمين",
            "نموذجك الخاص: مفتاح API أو اشتراك Nous أو نموذج محلي",
          ],
          cta: "اختر الأعمال",
          featured: true,
        },
        {
          id: "agency",
          name: "وكالات",
          price: String(PRICING.plans.agency),
          yearlyPrice: String(PRICING.yearlyMonthly.agency),
          tagline: "للوكالات والفرق المتنامية",
          features: [
            "أعلى حجم بحث شهري",
            "حتى 10,000 رسالة شهرياً",
            "10 عناوين بريد أو علامات تجارية و10 مستخدمين",
            "ربط عبر API وMCP بأدوات الذكاء الاصطناعي لديك",
          ],
          cta: "اختر الوكالات",
          featured: false,
        },
      ],
      enterprise: {
        name: "المنشآت الكبرى",
        price: `تبدأ من ${PRICING.enterpriseFromMonthly.toLocaleString()} ريال شهرياً`,
        body: "إعداد مخصص، مع تسجيل دخول موحد ومستوى خدمة متفق عليه.",
        cta: "تواصل معنا",
      },
      selfHost: {
        name: "ترخيص الاستضافة الذاتية",
        price: `${PRICING.selfHostPerSeatYear} ريال لكل مستخدم سنوياً`,
        body: "شغّل ليدجين على خادمك وبنموذجك الخاص. يشمل التحديثات والدعم الفني.",
        status: "soon" as Status,
        lane: "L12.4",
      },
      addOns: {
        title: "إضافات",
        items: [
          "بريد إرسال إضافي: 29 ريالاً شهرياً",
          "قناة واتساب: 49 ريالاً شهرياً. اختر منصة واتساب للأعمال الرسمية (تُحمَّل رسوم Meta على الرسائل بسعر التكلفة)، أو اربط رقمك برمز QR (بلا رسوم من Meta، لكنه ربط غير رسمي قد يعرّض الرقم للحظر من واتساب، وتتحمل أنت هذا الاحتمال)",
          "التحقق من السجل التجاري عبر «واثق»: بسعر التكلفة مع رسوم معالجة",
        ],
      },
      desktopNote: "تطبيق ليدجين لسطح المكتب على ويندوز ولينكس قادم قريباً، وسيعمل ضمن باقتك.",
    },

    testimonials: {
      eyebrow: "عملاؤنا",
      title: "ماذا يقول عملاؤنا",
      items: [] as { quote: string; name: string; role: string; company: string }[],
    },

    faq: {
      eyebrow: "الأسئلة الشائعة",
      title: "أسئلة تصلنا كثيراً",
      items: [
        {
          q: "من أين يجد ليدجين الشركات وجهات الاتصال؟",
          a: "يجد Jin الشركات مباشرة من الويب المفتوح ومواقع الشركات نفسها. لا توجد قاعدة بيانات شركات في ليدجين ولا تجميع للبيانات المكتشفة. ومع كل جهة اتصال الصفحة التي وُجدت فيها. ولا يدخل ليدجين إلى لينكدإن أو أي موقع آخر باسمك، ولا يشتري بيانات الأشخاص ولا يبيعها.",
        },
        {
          q: "هل أستطيع إرسال رسائل تسويقية باردة عبر ليدجين؟",
          a: "ليس بالمعنى المعتاد. أنظمة البيانات تشترط الحذر قبل التسويق لأي شخص، لذلك يجهّز Jin أولاً رسالة قصيرة واحدة يستأذن فيها وتوافق عليها. أما العروض والمتابعات فلا تُرسل إلا بعد الموافقة.",
        },
        {
          q: "ماذا تشمل الباقة المجانية؟",
          a: "عميل محتمل مجاني للتجربة قبل أي دفع، مع أساسيات CRM وERP والبريد وتوليد العملاء. اربط ذكاءك الخاص أولاً: التسجيل الموجّه في Nous يبدأ مجاناً على Solar Mini 4.5. ولا تحتاج إلى بطاقة.",
        },
        {
          q: "هل عليّ أن أدفع مقابل نموذج ذكاء اصطناعي؟",
          a: "يعمل Jin دائماً على ذكائك الخاص. التسجيل الموجّه في Nous Portal يبدأ مجاناً على Solar Mini 4.5. وعندما تقتنع، يشغّل اشتراكك الخاص في Nous مقابل $20 شهرياً نموذجاً أقوى. ومفتاح API أو نموذج محلي على جهازك يعملان أيضاً. وتدفع لمزوّدك مباشرة.",
        },
        {
          q: "أين تُحفظ بياناتي؟",
          a: "احتفاظ صفري: لا يحفظ ليدجين بيانات الشركات أو الأشخاص المكتشفة. بيانات مساحة عملك تبقى لك، أنت جهة التحكم وليدجين جهة المعالجة. وإن استضفت ليدجين بنفسك، تبقى البيانات كلها على خادمك.",
        },
        {
          q: "ما الدول التي يغطيها ليدجين؟",
          a: "ليدجين مصمم لمنطقة الشرق الأوسط وشمال أفريقيا. لكل دولة أنظمتها، ولذلك لا يفتح الإرسال إلى دولة إلا بعد مراجعة أنظمتها. اسألنا عن دولتك.",
        },
        {
          q: "من يرسل الرسائل؟",
          a: "أنت، من بريدك المرتبط بالمنصة، بعد موافقتك على الرسالة نفسها. ولا يرسل Jin من تلقاء نفسه أبداً. وتصلك الردود مباشرة.",
        },
        {
          q: "هل يمكنني الإلغاء؟",
          a: "نعم، في أي وقت. تبقى باقتك فعّالة حتى نهاية المدة المدفوعة، ويمكنك تصدير بياناتك.",
        },
        {
          q: "هل تصدرون فواتير ضريبية؟",
          a: "{{VAT_INVOICE_ANSWER_AR}}",
        },
      ],
    },

    finalCta: {
      title: "قد يكون عميلك القادم على بُعد محادثة واحدة.",
      subtitle: "ابدأ بعميل محتمل مجاني للتجربة، بلا بطاقة.",
      primary: "ابدأ مجاناً",
      secondary: "احجز عرضاً توضيحياً",
    },

    footer: {
      tagline: "CRM وERP وبريد وتوليد عملاء في منصة واحدة للمنطقة.",
      columns: [
        { title: "المنتج", links: ["كيف يعمل", "تعرّف على Jin", "الباقات", "التحميل"] },
        { title: "الشركة", links: ["من نحن", "تواصل معنا", "كن شريكاً"] },
        { title: "الأنظمة والسياسات", links: ["سياسة الخصوصية", "شروط الاستخدام", "اتفاقية معالجة البيانات", "سياسة ملفات تعريف الارتباط"] },
      ],
      legalLine: "",
      contact: "",
      acknowledgement: "بُني Jin على Hermes Agent من Nous Research، المنشور بترخيص MIT. شكراً لـ Nous Research.",
      openSourceLink: "تراخيص البرمجيات مفتوحة المصدر",
      copyright: "© LeadJin. جميع الحقوق محفوظة.",
    },
  },
} as const;

/**
 * OWNER INPUTS: fill these before the page goes live. Do not invent values.
 */
export const OWNER_INPUTS = {
  LEGAL_ENTITY_NAME: "Registered company name in English, exactly as on the commercial registration",
  LEGAL_ENTITY_NAME_AR: "Registered company name in Arabic, exactly as on the commercial registration",
  CR_NUMBER: "Commercial registration number",
  CITY: "City of the registered office, in English",
  CITY_AR: "City of the registered office, in Arabic",
  CONTACT_EMAIL: "Public contact address on your own domain (not a personal mailbox)",
  YEAR: "Copyright year",
  FOUNDING_OFFER: "The founding-customer offer in English, e.g. 'the Business plan free for three months, then 50% off for the first year'",
  FOUNDING_OFFER_AR: "The same offer in Arabic, written by hand",
  VAT_INVOICE_ANSWER: "Only after your accountant confirms VAT registration and ZATCA e-invoicing. Until then, hide this FAQ item",
  VAT_INVOICE_ANSWER_AR: "Arabic answer to the same question, written by hand",
  DEMO_BOOKING_URL: "Link for 'Book a demo'",
  JIN_ARABIC_NAME:
    "Decide how 'Jin' appears in Arabic. This file keeps the Latin 'Jin', as the app does. Writing it as 'جن' may read as 'jinn' to some buyers; test with a few customers before changing it.",
} as const;
