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
 * 5. Prices are in SAR and exclude 15% VAT. Keep them in sync with the pricing plan.
 * 6. Countries: Saudi Arabia is the only verified rule pack. Do not market sending to or
 *    from any other country as available until counsel signs off its pack (lane L14.7).
 */

export type Status = "live" | "pilot" | "soon" | "later";
export type Lang = "en" | "ar";

export const landingContent = {
  en: {
    meta: {
      title: "LeadJin | Your AI sales colleague for the Saudi market",
      description:
        "Jin finds real Saudi companies, checks every contact against its source, and drafts Arabic and English outreach that follows PDPL. Start free with 30 credits.",
      ogTitle: "LeadJin: B2B prospecting built for Saudi Arabia",
      ogDescription:
        "Find, verify and reach the right companies in the Kingdom, with permission-first outreach and your data kept in your own workspace.",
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
      badges: ["Made in Saudi Arabia", "Arabic and English", "Built around PDPL"],
      title: "Your next clients are already in the Kingdom.",
      titleAccent: "Jin finds them for you.",
      subtitle:
        "LeadJin is a prospecting platform with an AI sales colleague called Jin. Tell Jin who you sell to. It finds real Saudi companies, checks each contact against a public source, and prepares a first message in Arabic or English. Nothing goes out until you approve it and the rules allow it.",
      primaryCta: "Start free with 30 credits",
      secondaryCta: "Book a demo",
      reassurance: "No card needed. Your prospect data stays in your workspace.",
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
        "LeadJin starts from the Saudi market: local company data, Arabic written by Arabic speakers' standards, and outreach that asks permission first.",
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
        { title: "Finds companies", body: "Searches the Saudi company dataset and the public web for businesses that match your ideal customer.", status: "pilot" as Status, lane: "L4.5" },
        { title: "Checks every contact", body: "Each email or number comes with the page it was found on and a confidence level. If Jin cannot verify it, it says so.", status: "pilot" as Status, lane: "L4.5" },
        { title: "Writes like a local", body: "Drafts first messages in Arabic or English with the right greeting and tone. Majlis Mode adds a relationship-first, respectful style.", status: "pilot" as Status, lane: "L3.4" },
        { title: "Scores Vision 2030 fit", body: "Flags companies working in sectors and programmes linked to Vision 2030, so you can prioritise.", status: "pilot" as Status, lane: "L3.4" },
        { title: "Remembers your business", body: "Keeps your ideal customer, past conversations and preferences, so you do not repeat yourself.", status: "soon" as Status, lane: "L3.5" },
        { title: "Asks before sending", body: "Every message waits in your approval inbox. Jin never sends on its own unless you set up autopilot, and even then the rules gate every send.", status: "pilot" as Status, lane: "L3.6" },
      ],
      sample: {
        label: "Example conversation",
        messages: [
          { from: "user", text: "Find logistics companies in Dammam with 50 to 200 staff that are growing." },
          { from: "jin", text: "I found 18 matching companies from the Saudi dataset and their own websites. 11 list an operations or procurement manager, and I verified a business email for 9 of them. Shall I draft a short Arabic message to each, asking if they are open to a conversation?" },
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
        { title: "Jin finds real companies", body: "From a dataset of more than 6,700 Saudi companies and public web sources. Each result shows where it came from." },
        { title: "Contacts are verified", body: "Emails are checked against their source and the mail server. You see the evidence and a confidence level for each one." },
        { title: "Ask first, then talk", body: "Jin sends one short message asking permission to talk. Details, offers and follow-ups go out only after the person says yes." },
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
        { title: "Company discovery", body: "Saudi company dataset and public web search, with no paid data subscription needed.", status: "pilot" as Status, lane: "L4.5" },
        { title: "Contact verification", body: "Evidence and a confidence level for every email and number.", status: "pilot" as Status, lane: "L4.5" },
        { title: "Built-in CRM", body: "Pipeline board, table view, notes and follow-up reminders.", status: "pilot" as Status, lane: "L15.0" },
        { title: "Outreach from your own inbox", body: "Messages go from your connected email, so replies come straight to you.", status: "pilot" as Status, lane: "L7.5" },
        { title: "Proposals and quotations", body: "Create branded proposals and quotations from a won conversation.", status: "pilot" as Status, lane: "L15.0" },
        { title: "Reply sorting", body: "Jin reads replies and sorts them: interested, not now, unsubscribe.", status: "soon" as Status, lane: "L4.1" },
        { title: "WhatsApp and Telegram", body: "Talk to Jin and to consenting contacts on the channels your market uses.", status: "soon" as Status, lane: "L3.6" },
        { title: "Analytics", body: "See which sectors, cities and messages turn into conversations.", status: "pilot" as Status, lane: "L15.0" },
        { title: "API and MCP access", body: "Agency plans can connect LeadJin to their own systems and AI tools.", status: "soon" as Status, lane: "L3.2" },
      ],
    },

    models: {
      eyebrow: "Your AI, your choice",
      title: "Use the AI model you trust. Switch any time.",
      subtitle:
        "Your free trial runs on a model we provide. After that, connect the model you prefer. You pay your provider directly, and we never mark it up.",
      options: [
        { title: "Your own API key", body: "OpenAI, Anthropic, Google, OpenRouter, Nous Research or any OpenAI-compatible service.", status: "soon" as Status, lane: "L4.1" },
        { title: "Your Nous Portal plan", body: "Sign in to your own Hermes Agent with your Nous account, on the free or paid plan. LeadJin never sees your Nous login.", status: "soon" as Status, lane: "L5.2" },
        { title: "Local models", body: "Run models on your own machine with Ollama, LM Studio or llama.cpp, including models from Hugging Face. LeadJin checks your hardware and suggests what fits.", status: "soon" as Status, lane: "L6.3" },
      ],
      note: "Agent work needs a capable model. For Jin we recommend a recent cloud model or a local model of 14 billion parameters or more.",
    },

    privacy: {
      eyebrow: "Your data and the law",
      title: "Your prospects' data belongs in your workspace. Nowhere else.",
      points: [
        { title: "Kept in your workspace", body: "Names, emails and numbers you find live only in your own workspace. LeadJin does not pool people's data across customers.", status: "soon" as Status, lane: "L1.10" },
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
      eyebrow: "Built for Saudi sectors",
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
        "We are taking a small group of founding customers in Saudi Arabia. You get early access, a direct line to the team and {{FOUNDING_OFFER}}. We ask for honest feedback every two weeks.",
      cta: "Apply as a founding customer",
      status: "pilot" as Status,
    },

    pricing: {
      eyebrow: "Pricing",
      title: "Simple plans in Saudi riyals",
      subtitle: "Start free. Upgrade when it works for you. Pay yearly and get two months free.",
      creditDefinition: "One credit = one new contact found, verified and given a first permission-asking message.",
      aiNote: "Paid plans use your own AI model, so you pay your provider directly and we add nothing on top.",
      plans: [
        {
          id: "free",
          name: "Free",
          price: "0",
          yearlyPrice: "0",
          tagline: "Try one real campaign",
          features: [
            "30 credits, once",
            "1 sending inbox, 1 seat",
            "AI model included for the trial",
            "Emails carry a short \"Sent with LeadJin\" line",
          ],
          cta: "Start free",
          featured: false,
        },
        {
          id: "personal",
          name: "Personal",
          price: "99",
          yearlyPrice: "82",
          tagline: "For one salesperson or founder",
          features: [
            "300 credits a month",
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
          price: "249",
          yearlyPrice: "207",
          tagline: "For a small sales team",
          features: [
            "900 credits a month",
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
          price: "599",
          yearlyPrice: "499",
          tagline: "For agencies and growing teams",
          features: [
            "2,500 credits a month",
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
        price: "From 2,500 a month",
        body: "A dedicated server and Jin inside the Kingdom, single sign-on and an agreed service level.",
        cta: "Talk to us",
      },
      selfHost: {
        name: "Self-host licence",
        price: "799 per seat per year",
        body: "Run LeadJin on your own server with your own model. Includes updates, dataset refreshes and support.",
        status: "soon" as Status,
        lane: "L12.4",
      },
      addOns: {
        title: "Add-ons",
        items: [
          "Extra credits: 100 for SAR 39, or 500 for SAR 169",
          "Extra sending inbox: SAR 29 a month",
          "WhatsApp channel: SAR 49 a month. Choose the official WhatsApp Business Platform (Meta's message charges passed on at cost) or link your own number by QR code (no Meta charges, but unofficial: WhatsApp may ban the number, and you accept that risk)",
          "Saudi commercial registry checks (Wathq): at cost plus a handling fee",
        ],
      },
      desktopNote: "LeadJin Desktop for Windows and Linux is free to install and uses your plan.",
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
          a: "From a dataset of more than 6,700 Saudi companies, public web search and companies' own websites. Every contact shows the page it came from. LeadJin does not log in to LinkedIn or any other site as you, and does not buy or resell personal data.",
        },
        {
          q: "Can I send cold emails with LeadJin?",
          a: "Not in the usual sense. Saudi law requires care before marketing to a person, so LeadJin sends one short message asking permission first. Offers and follow-ups go out only after the person agrees.",
        },
        {
          q: "What does the free plan include?",
          a: "30 credits, once, enough for one real campaign. The trial includes an AI model at our cost. No card is needed.",
        },
        {
          q: "Do I need to pay for an AI model?",
          a: "Not during the trial. After that, connect your own: an API key, your Nous Portal plan, or a free local model on your own computer. You pay your provider directly.",
        },
        {
          q: "Where is my data stored?",
          a: "Saudi customers' data is stored in a Saudi cloud region by default. If you self-host, everything stays on your own server.",
        },
        {
          q: "Can I use LeadJin outside Saudi Arabia, for example in Qatar?",
          a: "Saudi Arabia is supported first. Each country has its own rules, so we add a country only after its rules are reviewed by a lawyer. Until then LeadJin will not send messages to or from that country. Ask us about Qatar and the rest of the GCC.",
        },
        {
          q: "Who sends the emails?",
          a: "You do, from your own connected inbox. Replies come straight to you.",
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
      subtitle: "Start free with 30 credits. No card needed.",
      primary: "Start free",
      secondary: "Book a demo",
    },

    footer: {
      tagline: "B2B prospecting built for Saudi Arabia.",
      columns: [
        { title: "Product", links: ["How it works", "Meet Jin", "Pricing", "Download"] },
        { title: "Company", links: ["About", "Contact", "Become a partner"] },
        { title: "Legal", links: ["Privacy policy", "Terms of service", "Data processing agreement", "Cookie policy"] },
      ],
      legalLine: "{{LEGAL_ENTITY_NAME}} · Commercial Registration {{CR_NUMBER}} · {{CITY}}, Saudi Arabia",
      contact: "{{CONTACT_EMAIL}}",
      acknowledgement: "Jin is built on Hermes Agent by Nous Research, released under the MIT licence. Thank you, Nous Research.",
      openSourceLink: "Open-source licences",
      copyright: "© {{YEAR}} {{LEGAL_ENTITY_NAME}}. All rights reserved.",
    },
  },

  ar: {
    meta: {
      title: "ليدجين | زميلك الذكي في المبيعات للسوق السعودي",
      description:
        "يبحث Jin عن شركات سعودية حقيقية، ويتحقق من كل جهة اتصال من مصدرها، ويكتب رسائل تواصل بالعربية والإنجليزية تراعي نظام حماية البيانات الشخصية. ابدأ مجاناً بـ 30 رصيداً.",
      ogTitle: "ليدجين: منصة الوصول إلى العملاء من الشركات، مصممة للسعودية",
      ogDescription:
        "اعثر على الشركات المناسبة في المملكة وتحقق منها وتواصل معها باستئذان أولاً، وبياناتك محفوظة في مساحة عملك وحدك.",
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
      badges: ["صُنع في السعودية", "بالعربية والإنجليزية", "مبني على نظام حماية البيانات الشخصية"],
      title: "عملاؤك القادمون موجودون في المملكة.",
      titleAccent: "و Jin يوصلك إليهم.",
      subtitle:
        "ليدجين منصة للوصول إلى العملاء من الشركات، ومعها زميل مبيعات ذكي اسمه Jin. أخبره من هو عميلك المثالي، فيبحث لك عن شركات سعودية حقيقية، ويتحقق من كل جهة اتصال من مصدر علني، ثم يجهّز لك رسالة أولى بالعربية أو الإنجليزية. ولا تُرسل أي رسالة قبل موافقتك، وبما يسمح به النظام.",
      primaryCta: "ابدأ مجاناً بـ 30 رصيداً",
      secondaryCta: "احجز عرضاً توضيحياً",
      reassurance: "بلا بطاقة ائتمانية. وبيانات عملائك المحتملين تبقى في مساحة عملك.",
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
        "ليدجين ينطلق من السوق السعودي: بيانات شركات محلية، وعربية سليمة يكتبها من يتقنها، وتواصل يبدأ بالاستئذان.",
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
        { title: "يجد الشركات", body: "يبحث في قاعدة بيانات الشركات السعودية وفي الويب المفتوح عن الشركات التي تطابق عميلك المثالي.", status: "pilot" as Status, lane: "L4.5" },
        { title: "يتحقق من كل جهة اتصال", body: "كل بريد أو رقم يأتيك مع الصفحة التي وُجد فيها ودرجة الثقة به. وإن لم يتمكن من التحقق، يخبرك بذلك صراحة.", status: "pilot" as Status, lane: "L4.5" },
        { title: "يكتب بلسان أهل البلد", body: "يصوغ الرسالة الأولى بالعربية أو الإنجليزية بالتحية والنبرة المناسبتين. ومع «أسلوب المجلس» تأتي الرسالة بروح الاحترام وبناء العلاقة قبل البيع.", status: "pilot" as Status, lane: "L3.4" },
        { title: "يقيس التوافق مع رؤية 2030", body: "يبرز لك الشركات العاملة في القطاعات والبرامج المرتبطة برؤية 2030 لتبدأ بالأولى.", status: "pilot" as Status, lane: "L3.4" },
        { title: "يتذكر نشاطك", body: "يحفظ عميلك المثالي ومحادثاتك السابقة وتفضيلاتك، فلا تضطر إلى التكرار.", status: "soon" as Status, lane: "L3.5" },
        { title: "يستأذن قبل الإرسال", body: "كل رسالة تنتظر موافقتك في صندوق الاعتماد. ولا يرسل Jin شيئاً من تلقاء نفسه إلا إذا فعّلت الوضع التلقائي، وحتى حينها تمر كل رسالة على القواعد أولاً.", status: "pilot" as Status, lane: "L3.6" },
      ],
      sample: {
        label: "مثال على محادثة",
        messages: [
          { from: "user", text: "ابحث لي عن شركات لوجستية في الدمام، عدد موظفيها بين 50 و200، وفي طور التوسع." },
          { from: "jin", text: "وجدت 18 شركة مطابقة من قاعدة البيانات السعودية ومن مواقعها الرسمية. 11 منها تذكر اسم مدير العمليات أو المشتريات، وتحققت من البريد المهني لـ 9 منهم. هل أجهّز لكل واحد رسالة عربية قصيرة أستأذنه فيها بالتواصل؟" },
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
        { title: "يجد Jin شركات حقيقية", body: "من قاعدة بيانات تضم أكثر من 6,700 شركة سعودية ومن مصادر الويب العلنية، ومع كل نتيجة مصدرها." },
        { title: "التحقق من جهات الاتصال", body: "يُتحقق من كل بريد من مصدره ومن خادم البريد نفسه، وترى الدليل ودرجة الثقة لكل جهة." },
        { title: "الاستئذان ثم الحديث", body: "يرسل Jin رسالة قصيرة واحدة يستأذن فيها بالتواصل. أما التفاصيل والعروض والمتابعة فلا تُرسل إلا بعد الموافقة." },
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
        { title: "اكتشاف الشركات", body: "قاعدة بيانات الشركات السعودية والبحث في الويب المفتوح، دون الحاجة إلى اشتراك مدفوع في مزوّد بيانات.", status: "pilot" as Status, lane: "L4.5" },
        { title: "التحقق من جهات الاتصال", body: "دليل ودرجة ثقة لكل بريد ورقم.", status: "pilot" as Status, lane: "L4.5" },
        { title: "نظام إدارة علاقات مدمج", body: "لوحة مراحل الصفقات، وعرض جدولي، وملاحظات، وتذكير بالمتابعة.", status: "pilot" as Status, lane: "L15.0" },
        { title: "الإرسال من بريدك أنت", body: "تخرج الرسائل من بريدك المرتبط، فتصلك الردود مباشرة.", status: "pilot" as Status, lane: "L7.5" },
        { title: "العروض والتسعيرات", body: "أنشئ عروضاً فنية ومالية وعروض أسعار بهوية شركتك بعد كل محادثة ناجحة.", status: "pilot" as Status, lane: "L15.0" },
        { title: "فرز الردود", body: "يقرأ Jin الردود ويصنّفها: مهتم، ليس الآن، إلغاء الاشتراك.", status: "soon" as Status, lane: "L4.1" },
        { title: "واتساب وتيليجرام", body: "تحدّث مع Jin، وتواصل مع من وافقوا، عبر القنوات التي يستخدمها سوقك.", status: "soon" as Status, lane: "L3.6" },
        { title: "التحليلات", body: "اعرف أي القطاعات والمدن والرسائل تتحول إلى محادثات فعلية.", status: "pilot" as Status, lane: "L15.0" },
        { title: "الربط عبر API وMCP", body: "باقة الوكالات تتيح ربط ليدجين بأنظمتك وأدوات الذكاء الاصطناعي لديك.", status: "soon" as Status, lane: "L3.2" },
      ],
    },

    models: {
      eyebrow: "ذكاؤك الاصطناعي باختيارك",
      title: "استخدم النموذج الذي تثق به، وغيّره متى شئت.",
      subtitle:
        "تجربتك المجانية تعمل على نموذج نوفره نحن. بعدها اربط النموذج الذي تفضّله، وتدفع لمزوّده مباشرة دون أي هامش منا.",
      options: [
        { title: "مفتاح API خاص بك", body: "من OpenAI أو Anthropic أو Google أو OpenRouter أو Nous Research، أو أي خدمة متوافقة مع OpenAI.", status: "soon" as Status, lane: "L4.1" },
        { title: "اشتراكك في Nous Portal", body: "سجّل الدخول إلى Hermes Agent الخاص بك بحسابك في Nous، على الباقة المجانية أو المدفوعة. ولا يطّلع ليدجين على بيانات دخولك.", status: "soon" as Status, lane: "L5.2" },
        { title: "نماذج على جهازك", body: "شغّل النماذج على جهازك عبر Ollama أو LM Studio أو llama.cpp، بما فيها نماذج Hugging Face. ويفحص ليدجين إمكانات جهازك ويقترح ما يناسبه.", status: "soon" as Status, lane: "L6.3" },
      ],
      note: "عمل الوكيل يحتاج نموذجاً قوياً. نوصي لـ Jin بنموذج سحابي حديث، أو بنموذج محلي لا يقل عن 14 مليار مُعامِل.",
    },

    privacy: {
      eyebrow: "بياناتك والنظام",
      title: "بيانات عملائك المحتملين مكانها مساحة عملك، لا غير.",
      points: [
        { title: "في مساحة عملك وحدك", body: "الأسماء والعناوين والأرقام التي تجدها تبقى في مساحة عملك فقط، ولا يجمع ليدجين بيانات الأشخاص في قاعدة مشتركة بين العملاء.", status: "soon" as Status, lane: "L1.10" },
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
      eyebrow: "مصمم للقطاعات السعودية",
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
        "نستقبل مجموعة محدودة من العملاء المؤسسين في السعودية. تحصل على وصول مبكر وتواصل مباشر مع الفريق و{{FOUNDING_OFFER_AR}}، ونطلب منك رأيك الصريح كل أسبوعين.",
      cta: "قدّم طلبك كعميل مؤسس",
      status: "pilot" as Status,
    },

    pricing: {
      eyebrow: "الباقات",
      title: "باقات واضحة بالريال السعودي",
      subtitle: "ابدأ مجاناً، ورقِّ باقتك حين ترى النتيجة. وفي الاشتراك السنوي شهران مجاناً.",
      creditDefinition: "الرصيد الواحد = جهة اتصال جديدة يُعثر عليها ويُتحقق منها وتُرسل لها رسالة الاستئذان الأولى.",
      aiNote: "الباقات المدفوعة تعمل على نموذج الذكاء الاصطناعي الخاص بك، فتدفع لمزوّدك مباشرة ولا نضيف شيئاً.",
      plans: [
        {
          id: "free",
          name: "مجانية",
          price: "0",
          yearlyPrice: "0",
          tagline: "جرّب حملة حقيقية واحدة",
          features: [
            "30 رصيداً لمرة واحدة",
            "بريد إرسال واحد ومستخدم واحد",
            "نموذج ذكاء اصطناعي مشمول خلال التجربة",
            "تحمل الرسائل سطراً قصيراً: «أُرسلت عبر ليدجين»",
          ],
          cta: "ابدأ مجاناً",
          featured: false,
        },
        {
          id: "personal",
          name: "شخصية",
          price: "99",
          yearlyPrice: "82",
          tagline: "لمندوب مبيعات واحد أو لصاحب المنشأة",
          features: [
            "300 رصيد شهرياً",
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
          price: "249",
          yearlyPrice: "207",
          tagline: "لفريق مبيعات صغير",
          features: [
            "900 رصيد شهرياً",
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
          price: "599",
          yearlyPrice: "499",
          tagline: "للوكالات والفرق المتنامية",
          features: [
            "2,500 رصيد شهرياً",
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
        price: "تبدأ من 2,500 شهرياً",
        body: "خادم مخصص وJin داخل المملكة، مع تسجيل دخول موحد ومستوى خدمة متفق عليه.",
        cta: "تواصل معنا",
      },
      selfHost: {
        name: "ترخيص الاستضافة الذاتية",
        price: "799 لكل مستخدم سنوياً",
        body: "شغّل ليدجين على خادمك وبنموذجك الخاص. يشمل التحديثات وتحديث قاعدة بيانات الشركات والدعم الفني.",
        status: "soon" as Status,
        lane: "L12.4",
      },
      addOns: {
        title: "إضافات",
        items: [
          "رصيد إضافي: 100 رصيد بـ 39 ريالاً، أو 500 رصيد بـ 169 ريالاً",
          "بريد إرسال إضافي: 29 ريالاً شهرياً",
          "قناة واتساب: 49 ريالاً شهرياً. اختر منصة واتساب للأعمال الرسمية (تُحمَّل رسوم Meta على الرسائل بسعر التكلفة)، أو اربط رقمك برمز QR (بلا رسوم من Meta، لكنه ربط غير رسمي قد يعرّض الرقم للحظر من واتساب، وتتحمل أنت هذا الاحتمال)",
          "التحقق من السجل التجاري عبر «واثق»: بسعر التكلفة مع رسوم معالجة",
        ],
      },
      desktopNote: "تطبيق ليدجين لسطح المكتب على ويندوز ولينكس مجاني التثبيت، ويعمل ضمن باقتك.",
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
          a: "من قاعدة بيانات تضم أكثر من 6,700 شركة سعودية، ومن البحث في الويب المفتوح، ومن مواقع الشركات نفسها. ومع كل جهة اتصال الصفحة التي وُجدت فيها. ولا يدخل ليدجين إلى لينكدإن أو أي موقع آخر باسمك، ولا يشتري بيانات الأشخاص ولا يبيعها.",
        },
        {
          q: "هل أستطيع إرسال رسائل تسويقية باردة عبر ليدجين؟",
          a: "ليس بالمعنى المعتاد. النظام في السعودية يشترط الحذر قبل التسويق لأي شخص، لذلك يرسل ليدجين أولاً رسالة قصيرة واحدة يستأذن فيها. أما العروض والمتابعات فلا تُرسل إلا بعد الموافقة.",
        },
        {
          q: "ماذا تشمل الباقة المجانية؟",
          a: "30 رصيداً لمرة واحدة، تكفي لحملة حقيقية واحدة، ومعها نموذج ذكاء اصطناعي على حسابنا. ولا تحتاج إلى بطاقة ائتمانية.",
        },
        {
          q: "هل عليّ أن أدفع مقابل نموذج ذكاء اصطناعي؟",
          a: "ليس خلال التجربة. بعدها تربط نموذجك الخاص: مفتاح API، أو اشتراكك في Nous Portal، أو نموذجاً مجانياً يعمل على جهازك. وتدفع لمزوّدك مباشرة.",
        },
        {
          q: "أين تُحفظ بياناتي؟",
          a: "بيانات العملاء في السعودية تُحفظ افتراضياً في منطقة سحابية داخل المملكة. وإن استضفت ليدجين بنفسك، تبقى البيانات كلها على خادمك.",
        },
        {
          q: "هل يمكنني استخدام ليدجين خارج السعودية، في قطر مثلاً؟",
          a: "السعودية أولاً. لكل دولة أنظمتها، ولذلك لا نضيف أي دولة إلا بعد مراجعة محامٍ لأنظمتها، وإلى ذلك الحين لا يرسل ليدجين رسائل إليها أو منها. اسألنا عن قطر وبقية دول الخليج.",
        },
        {
          q: "من يرسل الرسائل؟",
          a: "أنت، من بريدك المرتبط بالمنصة، فتصلك الردود مباشرة.",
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
      subtitle: "ابدأ مجاناً بـ 30 رصيداً، بلا بطاقة ائتمانية.",
      primary: "ابدأ مجاناً",
      secondary: "احجز عرضاً توضيحياً",
    },

    footer: {
      tagline: "منصة الوصول إلى العملاء من الشركات، مصممة للسعودية.",
      columns: [
        { title: "المنتج", links: ["كيف يعمل", "تعرّف على Jin", "الباقات", "التحميل"] },
        { title: "الشركة", links: ["من نحن", "تواصل معنا", "كن شريكاً"] },
        { title: "الأنظمة والسياسات", links: ["سياسة الخصوصية", "شروط الاستخدام", "اتفاقية معالجة البيانات", "سياسة ملفات تعريف الارتباط"] },
      ],
      legalLine: "{{LEGAL_ENTITY_NAME_AR}} · سجل تجاري رقم {{CR_NUMBER}} · {{CITY_AR}}، المملكة العربية السعودية",
      contact: "{{CONTACT_EMAIL}}",
      acknowledgement: "بُني Jin على Hermes Agent من Nous Research، المنشور بترخيص MIT. شكراً لـ Nous Research.",
      openSourceLink: "تراخيص البرمجيات مفتوحة المصدر",
      copyright: "© {{YEAR}} {{LEGAL_ENTITY_NAME_AR}}. جميع الحقوق محفوظة.",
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
