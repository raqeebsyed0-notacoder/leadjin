import { MagneticButton } from '../animations/MagneticButton';
import { Reveal, StatusBadge } from '../contentBits';

export const FoundingSection: React.FC<{ t: any; onCtaClick?: () => void }> = ({
  t,
  onCtaClick,
}) => {
  return (
    <section className="py-20 md:py-24 px-4 md:px-10">
      <div className="max-w-[1120px] mx-auto">
        <Reveal>
          <div className="relative p-8 md:p-12 rounded-[32px] border border-app-border bg-app-surface backdrop-blur-xl overflow-hidden">
            <div className="flex flex-wrap items-center gap-3 mb-4">
              <div className="type-caption font-bold tracking-[0.15em] uppercase opacity-40 text-app-text">
                {t.founding.eyebrow}
              </div>
              <StatusBadge t={t} status={t.founding.status} />
            </div>
            <h2 className="text-[clamp(22px,2.8vw,38px)] font-light leading-[1.2] tracking-[-0.02em] text-app-text">
              {t.founding.title}
            </h2>
            <p className="mt-4 text-sm leading-[1.8] opacity-70 max-w-[640px]">{t.founding.body}</p>
            <MagneticButton
              onClick={onCtaClick}
              className="mt-8 px-8 py-3.5 rounded-lg bg-app-accent text-app-bg text-sm font-medium hover:opacity-80 transition-all"
            >
              {t.founding.cta}
            </MagneticButton>
          </div>
        </Reveal>
      </div>
    </section>
  );
};