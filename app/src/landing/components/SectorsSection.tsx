import { Reveal, SectionShell } from '../contentBits';
import { TiltCard } from '../animations/TiltCard';

export const SectorsSection: React.FC<{ t: any }> = ({ t }) => {
  return (
    <SectionShell eyebrow={t.sectors.eyebrow} title={t.sectors.title} t={t}>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5 mt-10">
        {t.sectors.items.map((item: any, idx: number) => (
          <Reveal key={idx} delay={idx * 0.06}>
            <TiltCard className="p-6 rounded-3xl border border-app-border bg-app-surface backdrop-blur-xl h-full hover:border-app-text/25 transition-colors">
              <h3 className="text-sm font-semibold mb-2 text-app-text">{item.name}</h3>
              <p className="text-xs leading-[1.65] opacity-60">{item.body}</p>
            </TiltCard>
          </Reveal>
        ))}
      </div>

      <Reveal delay={0.2} className="mt-6">
        <p className="text-sm opacity-70 text-app-text">{t.sectors.note}</p>
      </Reveal>
    </SectionShell>
  );
};