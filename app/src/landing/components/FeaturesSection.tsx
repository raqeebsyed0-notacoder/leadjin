import { Reveal, SectionShell, StatusBadge } from '../contentBits';
import { TiltCard } from '../animations/TiltCard';

export const FeaturesSection: React.FC<{ t: any }> = ({ t }) => {
  return (
    <SectionShell id="features" eyebrow={t.features.eyebrow} title={t.features.title} t={t}>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5 mt-10">
        {t.features.items.map((item: any, idx: number) => (
          <Reveal key={idx} delay={idx * 0.06}>
            <TiltCard dataLane={item.lane} className="p-6 rounded-3xl border border-app-border bg-app-surface backdrop-blur-xl h-full hover:border-app-text/25 transition-colors">
              <div className="flex items-start justify-between gap-3 mb-2">
                <h3 className="text-sm font-semibold text-app-text">{item.title}</h3>
                <StatusBadge t={t} status={item.status} />
              </div>
              <p className="text-xs leading-[1.65] opacity-60">{item.body}</p>
            </TiltCard>
          </Reveal>
        ))}
      </div>
    </SectionShell>
  );
};