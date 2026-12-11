import { Reveal, SectionShell } from '../contentBits';
import { TiltCard } from '../animations/TiltCard';

export const HowItWorksSection: React.FC<{ t: any }> = ({ t }) => {
  return (
    <SectionShell id="how" eyebrow={t.how.eyebrow} title={t.how.title} t={t}>
      <div className="grid grid-cols-1 md:grid-cols-4 gap-2.5 mt-10">
        {t.how.steps.map((step: any, idx: number) => (
          <Reveal key={idx} delay={idx * 0.08}>
            <TiltCard className="p-6 rounded-3xl border border-app-border bg-app-surface backdrop-blur-xl h-full hover:border-app-text/25 transition-colors">
              <div className="type-caption font-medium opacity-30 mb-3.5">
                {String(idx + 1).padStart(2, '0')}
              </div>
              <h3 className="text-sm font-semibold mb-2 text-app-text">{step.title}</h3>
              <p className="text-xs leading-[1.65] opacity-60">{step.body}</p>
            </TiltCard>
          </Reveal>
        ))}
      </div>
    </SectionShell>
  );
};