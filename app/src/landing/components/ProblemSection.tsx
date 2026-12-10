import { Reveal, SectionShell } from '../contentBits';
import { TiltCard } from '../animations/TiltCard';

export const ProblemSection: React.FC<{ t: any }> = ({ t }) => {
  return (
    <SectionShell eyebrow={t.problem.eyebrow} title={t.problem.title} t={t}>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 mt-10">
        {t.problem.points.map((point: any, idx: number) => (
          <Reveal key={idx} delay={idx * 0.08}>
            <TiltCard className="p-6 rounded-3xl border border-app-border bg-app-surface backdrop-blur-xl h-full hover:border-app-text/25 transition-colors">
              <h3 className="text-sm font-semibold mb-2 text-app-text">{point.title}</h3>
              <p className="text-xs leading-[1.65] opacity-60">{point.body}</p>
            </TiltCard>
          </Reveal>
        ))}
      </div>

      <Reveal delay={0.2} className="mt-6">
        <div className="p-6 md:p-8 rounded-3xl border border-app-border bg-app-surface backdrop-blur-xl border-s-2 border-s-app-accent">
          <p className="text-sm leading-[1.75] text-app-text">{t.problem.answer}</p>
        </div>
      </Reveal>
    </SectionShell>
  );
};