import { Reveal, SectionShell, StatusBadge } from '../contentBits';
import { TiltCard } from '../animations/TiltCard';

export const PrivacySection: React.FC<{ t: any }> = ({ t }) => {
  return (
    <SectionShell id="privacy" eyebrow={t.privacy.eyebrow} title={t.privacy.title} t={t}>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5 mt-10">
        {t.privacy.points.map((point: any, idx: number) => (
          <Reveal key={idx} delay={idx * 0.06}>
            <TiltCard dataLane={point.lane} className="p-6 rounded-3xl border border-app-border bg-app-surface backdrop-blur-xl h-full hover:border-app-text/25 transition-colors">
              <div className="flex items-start justify-between gap-3 mb-2">
                <h3 className="text-sm font-semibold text-app-text">{point.title}</h3>
                <StatusBadge t={t} status={point.status} />
              </div>
              <p className="text-xs leading-[1.65] opacity-60">{point.body}</p>
            </TiltCard>
          </Reveal>
        ))}
      </div>

      <Reveal delay={0.2} className="mt-6">
        <div className="p-6 md:p-8 rounded-3xl border border-app-border bg-app-surface backdrop-blur-xl">
          <p className="text-sm leading-[1.75] text-app-text">{t.privacy.roles}</p>
          <p className="mt-3 type-caption leading-relaxed opacity-60 text-app-text">
            {t.privacy.disclaimer}
          </p>
        </div>
      </Reveal>
    </SectionShell>
  );
};