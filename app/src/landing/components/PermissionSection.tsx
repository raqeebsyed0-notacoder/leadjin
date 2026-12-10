import { Reveal, SectionShell, StatusBadge } from '../contentBits';
import { TiltCard } from '../animations/TiltCard';

export const PermissionSection: React.FC<{ t: any }> = ({ t }) => {
  return (
    <SectionShell
      eyebrow={t.permission.eyebrow}
      title={t.permission.title}
      subtitle={t.permission.body}
      status={t.permission.status}
      t={t}
    >
      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 mt-8">
        {t.permission.rules.map((rule: any, idx: number) => (
          <Reveal key={idx} delay={idx * 0.08}>
            <TiltCard className="p-6 rounded-3xl border border-app-border bg-app-surface backdrop-blur-xl h-full hover:border-app-text/25 transition-colors">
              <h3 className="text-sm font-semibold mb-2 text-app-text">{rule.title}</h3>
              <p className="text-xs leading-[1.65] opacity-60">{rule.body}</p>
            </TiltCard>
          </Reveal>
        ))}
      </div>

      <Reveal delay={0.2} className="mt-6">
        <div className="p-5 rounded-2xl border border-app-border bg-app-surface backdrop-blur-xl">
          <p className="text-sm leading-relaxed text-app-text">{t.permission.note}</p>
        </div>
      </Reveal>
    </SectionShell>
  );
};