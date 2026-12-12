/**
 * Open-source licences page (route #/licences, linked from the site footer).
 *
 * Renders the generated notice data from src/licensing/licenses.generated.ts:
 * the Hermes Agent MIT notice (covering app/ and app/workers/whatsapp-bridge)
 * and every direct runtime dependency from app/package.json.
 *
 * Licence texts stay in their original language (English). UI labels are
 * bilingual (EN/AR) like the rest of the landing site.
 */
import { useEffect, useMemo, useState } from 'react';
import { motion } from 'motion/react';
import { ArrowLeft, ChevronDown } from 'lucide-react';
import {
  HERMES_NOTICE,
  LICENSES_GENERATED_AT,
  runtimeDependencies,
  runtimeDependencyCount,
} from '../../licensing/licenses.generated';

type Lang = 'en' | 'ar';

const STRINGS: Record<Lang, {
  eyebrow: string;
  title: string;
  intro: string;
  hermesTitle: string;
  hermesScope: string;
  hermesLicence: string;
  hermesSource: string;
  credentialsTitle: string;
  creditTitle: string;
  creditBody: string;
  depsTitle: string;
  depsIntro: string;
  searchPlaceholder: string;
  licenceFile: string;
  licenceText: string;
  noResults: string;
  noText: string;
  generated: string;
  disclaimer: string;
  back: string;
  copyright: string;
}> = {
  en: {
    eyebrow: 'LEGAL',
    title: 'Open-source licences',
    intro:
      'LEADJIN is built on open-source software. This page lists the Hermes Agent MIT notice — which covers the application code and the WhatsApp bridge — and every direct runtime dependency bundled with the product, with the licence and copyright from its installed copy.',
    hermesTitle: 'Hermes Agent — MIT',
    hermesScope:
      'LEADJIN copies application code and the WhatsApp bridge from Hermes Agent, so this MIT notice covers app/ and app/workers/whatsapp-bridge.',
    hermesLicence: 'Licence',
    hermesSource: 'Source',
    credentialsTitle: 'Third-party credentials',
    creditTitle: 'About Nous Research',
    creditBody:
      'Hermes Agent is created and maintained by Nous Research. LEADJIN is an independent product: it is not endorsed by, sponsored by, or affiliated with Nous Research.',
    depsTitle: `Runtime dependencies (${runtimeDependencyCount})`,
    depsIntro:
      'Every direct runtime dependency declared in app/package.json. Licence text is shown from the installed package; expand an entry to read it.',
    searchPlaceholder: 'Filter dependencies…',
    licenceFile: 'Licence file',
    licenceText: 'Licence text',
    noResults: 'No dependency matches that filter.',
    noText: 'No licence text is available for this package.',
    generated: 'Generated from the installed node_modules tree.',
    disclaimer:
      'LEADJIN is an independent product. It is not endorsed by, sponsored by, or affiliated with any project listed on this page.',
    back: 'Back to site',
    copyright: '© 2026 Euphoria Experiences. All rights reserved.',
  },
  ar: {
    eyebrow: 'قانوني',
    title: 'تراخيص المصادر المفتوحة',
    intro:
      'يبني "ليدجين" على برمجيات مفتوحة المصدر. تعرض هذه الصفحة إشعار رخصة MIT الخاصة بـ Hermes Agent — التي تغطي كود التطبيق وجسر واتساب — وكل اعتمادية تشغيلية مُجمَّعة مع المنتج مع رخصتها وحقوق النشر من نسختها المثبتة.',
    hermesTitle: 'Hermes Agent — MIT',
    hermesScope:
      'ينسخ "ليدجين" كود التطبيق وجسر واتساب من Hermes Agent، لذا تغطي رخصة MIT هذه app/ و app/workers/whatsapp-bridge.',
    hermesLicence: 'الرخصة',
    hermesSource: 'المصدر',
    credentialsTitle: 'بيانات اعتماد الطرف الثالث',
    creditTitle: 'عن Nous Research',
    creditBody:
      'طوّر وصان Hermes Agent شركة Nous Research. "ليدجين" منتج مستقل: لا يعتمده أو برعاه أو يرتبط به Nous Research.',
    depsTitle: `الاعتماديات التشغيلية (${runtimeDependencyCount})`,
    depsIntro:
      'كل اعتمادية تشغيلية مباشرة معلنة في app/package.json. يُعرض نص الرخصة من الحزمة المثبتة؛ وسّع أي إدخال لقراءته.',
    searchPlaceholder: 'تصفية الاعتماديات…',
    licenceFile: 'ملف الرخصة',
    licenceText: 'نص الرخصة',
    noResults: 'لا توجد اعتمادية مطابقة لهذا التصفية.',
    noText: 'لا يتوفر نص رخصة لهذه الحزمة.',
    generated: 'مُولّدة من شجرة node_modules المثبتة.',
    disclaimer:
      '"ليدجين" منتج مستقل. لا يعتمده أو برعاه أو يرتبط بأي مشروع مذكور في هذه الصفحة.',
    back: 'العودة إلى الموقع',
    copyright: '© 2026 يوفوريا إكسبيرينسز. جميع الحقوق محفوظة.',
  },
};

function formatDate(iso: string, lang: Lang): string {
  try {
    return new Intl.DateTimeFormat(lang === 'ar' ? 'ar-SA' : 'en-GB', {
      dateStyle: 'long',
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
}

interface LicencesPageProps {
  onBack?: () => void;
}

export const LicencesPage: React.FC<LicencesPageProps> = ({ onBack }) => {
  const [lang] = useState<Lang>(() => {
    try {
      return localStorage.getItem('leadjin_lang') === 'ar' ? 'ar' : 'en';
    } catch {
      return 'en';
    }
  });
  const [filter, setFilter] = useState('');

  const t = STRINGS[lang];
  const dir = lang === 'ar' ? 'rtl' : 'ltr';

  // Keep the document language state consistent with the page (the landing page
  // re-applies its own choice when it mounts again).
  useEffect(() => {
    document.documentElement.dir = dir;
    document.documentElement.lang = lang;
  }, [dir, lang]);

  const deps = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return runtimeDependencies;
    return runtimeDependencies.filter(
      (d) => d.name.toLowerCase().includes(q) || d.license.toLowerCase().includes(q),
    );
  }, [filter]);

  return (
    <div dir={dir} className="min-h-screen bg-app-bg text-app-text">
      <div className="max-w-[860px] mx-auto px-4 md:px-10 py-16 md:py-24">
        {/* Header */}
        <motion.div
          initial={{ opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5 }}
        >
          <a
            href="#/"
            onClick={onBack}
            className="inline-flex items-center gap-2 type-caption uppercase tracking-[0.12em] opacity-40 hover:opacity-80 transition-opacity mb-10"
          >
            <ArrowLeft size={14} className="rtl:rotate-180" />
            {t.back}
          </a>
          <div className="type-caption font-bold tracking-[0.15em] uppercase opacity-40 mb-3">
            {t.eyebrow}
          </div>
          <h1 className="text-[clamp(24px,3vw,40px)] font-light leading-[1.2] tracking-[-0.02em]">
            <strong className="font-bold">{t.title}</strong>
          </h1>
          <p className="mt-5 text-sm leading-relaxed opacity-60 max-w-[640px]">{t.intro}</p>
          <p className="mt-2 type-caption opacity-35">
            {t.generated} {formatDate(LICENSES_GENERATED_AT, lang)}
          </p>
        </motion.div>

        {/* Hermes Agent — MIT */}
        <motion.section
          initial={{ opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5, delay: 0.08 }}
          className="mt-14 rounded-2xl border border-app-border bg-app-surface p-6 md:p-8"
        >
          <h2 className="text-xl font-bold tracking-tight">{t.hermesTitle}</h2>
          <div className="mt-2 text-sm opacity-60">
            {t.hermesLicence}: {HERMES_NOTICE.license} · {HERMES_NOTICE.copyright}
          </div>
          <p className="mt-4 text-sm leading-relaxed opacity-70">{t.hermesScope}</p>
          <p className="mt-2 text-sm leading-relaxed opacity-70">
            {t.hermesSource}:{' '}
            <a
              href={HERMES_NOTICE.url}
              target="_blank"
              rel="noopener noreferrer"
              className="underline decoration-app-accent/60 underline-offset-4 hover:opacity-80 transition-opacity"
            >
              {HERMES_NOTICE.url}
            </a>
          </p>

          <details className="mt-5 group">
            <summary className="cursor-pointer list-none inline-flex items-center gap-2 type-caption font-bold uppercase tracking-[0.12em] opacity-50 hover:opacity-90 transition-opacity select-none">
              <ChevronDown size={14} className="transition-transform group-open:rotate-180" />
              {t.licenceText}
            </summary>
            <pre className="mt-4 rounded-xl border border-app-border bg-app-bg/60 p-4 text-[12px] leading-relaxed overflow-x-auto whitespace-pre-wrap break-words">
              {HERMES_NOTICE.text}
            </pre>
          </details>

          <div className="mt-5 rounded-xl border border-app-border/60 p-4">
            <p className="type-caption font-bold uppercase tracking-[0.12em] opacity-40 mb-1">
              {t.credentialsTitle}
            </p>
            <p className="text-xs leading-relaxed opacity-60">{HERMES_NOTICE.credentialsNote}</p>
          </div>
        </motion.section>

        {/* Credit — Nous Research, no endorsement */}
        <motion.section
          initial={{ opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5, delay: 0.12 }}
          className="mt-6 rounded-2xl border border-app-border bg-app-surface p-6 md:p-8"
        >
          <h2 className="text-lg font-bold tracking-tight">{t.creditTitle}</h2>
          <p className="mt-3 text-sm leading-relaxed opacity-70">{t.creditBody}</p>
        </motion.section>

        {/* Runtime dependencies */}
        <motion.section
          initial={{ opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5, delay: 0.16 }}
          className="mt-14"
        >
          <h2 className="text-xl font-bold tracking-tight">{t.depsTitle}</h2>
          <p className="mt-3 text-sm leading-relaxed opacity-60 max-w-[640px]">{t.depsIntro}</p>

          <input
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t.searchPlaceholder}
            aria-label={t.searchPlaceholder}
            className="mt-5 w-full max-w-[380px] glass rounded-xl px-4 py-3 text-sm outline-none focus:border-app-accent transition-colors"
          />

          <div className="mt-5 space-y-2">
            {deps.map((d) => (
              <details key={d.name} className="group rounded-xl border border-app-border bg-app-surface">
                <summary className="cursor-pointer list-none px-4 py-3.5 flex flex-wrap items-center gap-x-3 gap-y-1 select-none">
                  <span className="font-mono text-[13px] font-medium">{d.name}</span>
                  <span className="text-xs opacity-40">{d.version}</span>
                  <span className="ms-auto text-xs px-2 py-0.5 rounded-full bg-app-accent/15 text-app-accent rtl:me-auto rtl:ms-0">
                    {d.license}
                  </span>
                  <ChevronDown
                    size={14}
                    className="opacity-40 transition-transform group-open:rotate-180"
                  />
                </summary>
                <div className="px-4 pb-4 pt-1 border-t border-app-border/50 mt-1">
                  {d.copyright && (
                    <p className="mt-2 text-xs leading-relaxed opacity-60 break-words">{d.copyright}</p>
                  )}
                  {d.licenseFile && (
                    <p className="mt-1 type-caption opacity-35">
                      {t.licenceFile}: {d.licenseFile}
                    </p>
                  )}
                  {d.note && <p className="mt-1 type-caption opacity-35">{d.note}</p>}
                  {d.text ? (
                    <pre className="mt-3 rounded-lg border border-app-border bg-app-bg/60 p-3 text-[11px] leading-relaxed overflow-x-auto whitespace-pre-wrap break-words">
                      {d.text}
                    </pre>
                  ) : (
                    <p className="mt-3 text-xs opacity-60">{d.note || t.noText}</p>
                  )}
                </div>
              </details>
            ))}
            {deps.length === 0 && (
              <p className="text-sm opacity-50 py-6 text-center">{t.noResults}</p>
            )}
          </div>
        </motion.section>

        {/* Footer */}
        <footer className="mt-16 pt-8 border-t border-app-border/50 text-center space-y-2">
          <p className="type-caption opacity-40 max-w-[560px] mx-auto leading-relaxed">{t.disclaimer}</p>
          <p className="type-caption opacity-25">{t.copyright}</p>
        </footer>
      </div>
    </div>
  );
};

export default LicencesPage;