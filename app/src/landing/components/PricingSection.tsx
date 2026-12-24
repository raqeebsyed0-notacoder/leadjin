import { MagneticButton } from '../animations/MagneticButton';
import { Reveal, SectionShell, StatusBadge } from '../contentBits';
import { TiltCard } from '../animations/TiltCard';

export const PricingSection: React.FC<{ t: any; onCtaClick?: () => void }> = ({
  t,
  onCtaClick,
}) => {
  return (
    <SectionShell id="pricing" eyebrow={t.pricing.eyebrow} title={t.pricing.title} subtitle={t.pricing.subtitle} t={t}>
      {/* Credit definition + AI note */}
      <Reveal className="mt-6">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
          <div className="p-5 rounded-2xl border border-app-border bg-app-surface backdrop-blur-xl">
            <p className="type-caption leading-relaxed opacity-70 text-app-text">{t.pricing.creditDefinition}</p>
          </div>
          <div className="p-5 rounded-2xl border border-app-border bg-app-surface backdrop-blur-xl">
            <p className="type-caption leading-relaxed opacity-70 text-app-text">{t.pricing.aiNote}</p>
          </div>
        </div>
      </Reveal>

      {/* Plans */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-2.5 items-start mt-8">
        {t.pricing.plans.map((plan: any, idx: number) => (
          <Reveal key={plan.id} delay={idx * 0.08}>
            <TiltCard
              className={`p-7 rounded-3xl border bg-app-surface backdrop-blur-xl h-full ${
                plan.featured ? 'border-app-accent' : 'border-app-border hover:border-app-text/25'
              } transition-colors`}
            >
              <div className="text-base font-semibold mb-1 text-app-text">{plan.name}</div>
              <div className="type-caption opacity-50 mb-4 text-app-text">{plan.tagline}</div>

              <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1 min-w-0">
                <span className="type-caption font-medium opacity-60">SAR</span>
                <span className="text-[34px] font-light leading-none text-app-text">{plan.price}</span>
                <span className="type-caption opacity-60">{t.common.perMonth}</span>
              </div>
              {plan.price !== '0' && plan.yearlyPrice !== plan.price && (
                <div className="type-caption opacity-50 mt-1.5 text-app-text break-words">
                  {plan.yearlyPrice} {t.common.perMonth} · {t.common.billedYearly}
                </div>
              )}

              <div className="h-px bg-app-border my-5" />

              <ul className="space-y-2">
                {plan.features.map((feature: string, fidx: number) => (
                  <li key={fidx} className="flex items-start gap-2 text-xs leading-relaxed">
                    <span className="mt-[6px] w-1 h-1 rounded-full bg-app-accent shrink-0" />
                    <span className="opacity-70">{feature}</span>
                  </li>
                ))}
              </ul>

              <MagneticButton
                onClick={onCtaClick}
                className={`w-full mt-6 py-3 rounded-lg text-xs font-medium transition-all ${
                  plan.featured
                    ? 'bg-app-accent text-app-bg hover:opacity-80'
                    : 'border border-app-border text-app-text hover:bg-app-surface'
                }`}
              >
                {plan.cta}
              </MagneticButton>
            </TiltCard>
          </Reveal>
        ))}
      </div>

      {/* Enterprise + Self-host */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 mt-2.5">
        <Reveal delay={0.1}>
          <TiltCard className="p-7 rounded-3xl border border-app-border bg-app-surface backdrop-blur-xl h-full">
            <div className="flex items-start justify-between gap-3 mb-1">
              <div className="text-base font-semibold text-app-text">{t.pricing.enterprise.name}</div>
            </div>
            <div className="text-sm font-medium text-app-accent mb-3">{t.pricing.enterprise.price}</div>
            <p className="text-xs leading-[1.65] opacity-60 mb-5">{t.pricing.enterprise.body}</p>
            <MagneticButton
              onClick={() => {
                const el = document.querySelector('#contact');
                if (el) el.scrollIntoView({ behavior: 'smooth' });
              }}
              className="px-6 py-3 rounded-lg border border-app-border text-app-text text-xs font-medium hover:bg-app-surface transition-all"
            >
              {t.pricing.enterprise.cta}
            </MagneticButton>
          </TiltCard>
        </Reveal>

        <Reveal delay={0.16}>
          <TiltCard dataLane={t.pricing.selfHost.lane} className="p-7 rounded-3xl border border-app-border bg-app-surface backdrop-blur-xl h-full">
            <div className="flex items-start justify-between gap-3 mb-1">
              <div className="text-base font-semibold text-app-text">{t.pricing.selfHost.name}</div>
              <StatusBadge t={t} status={t.pricing.selfHost.status} />
            </div>
            <div className="text-sm font-medium text-app-accent mb-3">{t.pricing.selfHost.price}</div>
            <p className="text-xs leading-[1.65] opacity-60">{t.pricing.selfHost.body}</p>
          </TiltCard>
        </Reveal>
      </div>

      {/* Add-ons */}
      <Reveal delay={0.1} className="mt-2.5">
        <div className="p-6 md:p-7 rounded-3xl border border-app-border bg-app-surface backdrop-blur-xl">
          <div className="type-caption font-bold tracking-[0.15em] uppercase opacity-40 mb-4">
            {t.pricing.addOns.title}
          </div>
          <ul className="space-y-2.5">
            {t.pricing.addOns.items.map((item: string, idx: number) => (
              <li key={idx} className="flex items-start gap-2 text-xs leading-relaxed">
                <span className="mt-[6px] w-1 h-1 rounded-full bg-app-accent shrink-0" />
                <span className="opacity-70">{item}</span>
              </li>
            ))}
          </ul>
        </div>
      </Reveal>

      {/* VAT + desktop note */}
      <Reveal delay={0.15} className="mt-6">
        <div className="flex flex-col md:flex-row gap-3 md:gap-8">
          <p className="type-caption opacity-60 text-app-text">{t.common.exclVat}</p>
          <p className="type-caption opacity-60 text-app-text">{t.pricing.desktopNote}</p>
        </div>
      </Reveal>
    </SectionShell>
  );
};