import { Reveal, SectionShell, StatusBadge } from '../contentBits';
import { TiltCard } from '../animations/TiltCard';

export const ModelsSection: React.FC<{ t: any }> = ({ t }) => {
  return (
    <SectionShell
      eyebrow={t.models.eyebrow}
      title={t.models.title}
      subtitle={t.models.subtitle}
      t={t}
    >
      <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 mt-10">
        {t.models.options.map((option: any, idx: number) => (
          <Reveal key={idx} delay={idx * 0.08}>
            <TiltCard dataLane={option.lane} className="p-6 rounded-3xl border border-app-border bg-app-surface backdrop-blur-xl h-full hover:border-app-text/25 transition-colors">
              <div className="flex items-start justify-between gap-3 mb-2">
                <h3 className="text-sm font-semibold text-app-text">{option.title}</h3>
                <StatusBadge t={t} status={option.status} />
              </div>
              <p className="text-xs leading-[1.65] opacity-60">{option.body}</p>
            </TiltCard>
          </Reveal>
        ))}
      </div>

      <Reveal delay={0.2} className="mt-6">
        <div className="p-5 rounded-2xl border border-app-border bg-app-surface backdrop-blur-xl">
          <p className="type-caption leading-relaxed opacity-70 text-app-text">{t.models.note}</p>
        </div>
      </Reveal>
    </SectionShell>
  );
};