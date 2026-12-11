import { Reveal, SectionShell, StatusBadge } from '../contentBits';
import { TiltCard } from '../animations/TiltCard';

export const JinSection: React.FC<{ t: any }> = ({ t }) => {
  return (
    <SectionShell
      id="jin"
      eyebrow={t.jin.eyebrow}
      title={t.jin.title}
      subtitle={t.jin.subtitle}
      t={t}
    >
      {/* Hermes Agent credit — shown from launch (owner ruling) */}
      <Reveal className="mt-6">
        <div data-lane={t.jin.poweredBy.lane} className="p-4 md:p-5 rounded-2xl border border-app-border bg-app-surface backdrop-blur-xl">
          <p className="type-caption leading-relaxed opacity-70 text-app-text">
            {t.jin.poweredBy.text}
          </p>
        </div>
      </Reveal>

      {/* Abilities */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5 mt-8">
        {t.jin.abilities.map((ability: any, idx: number) => (
          <Reveal key={idx} delay={idx * 0.06}>
            <TiltCard dataLane={ability.lane} className="p-6 rounded-3xl border border-app-border bg-app-surface backdrop-blur-xl h-full hover:border-app-text/25 transition-colors">
              <div className="flex items-start justify-between gap-3 mb-2">
                <h3 className="text-sm font-semibold text-app-text">{ability.title}</h3>
                <StatusBadge t={t} status={ability.status} />
              </div>
              <p className="text-xs leading-[1.65] opacity-60">{ability.body}</p>
            </TiltCard>
          </Reveal>
        ))}
      </div>

      {/* Example conversation */}
      <Reveal delay={0.15} className="mt-8">
        <div className="p-6 md:p-8 rounded-3xl border border-app-border bg-app-surface backdrop-blur-xl">
          <div className="type-caption font-bold tracking-[0.15em] uppercase opacity-40 mb-5">
            {t.jin.sample.label}
          </div>
          <div className="flex flex-col gap-3">
            {t.jin.sample.messages.map((msg: any, idx: number) => (
              <div key={idx} className={`flex ${msg.from === 'jin' ? 'justify-start' : 'justify-end'}`}>
                <div
                  className={`max-w-[85%] px-4 py-3 rounded-2xl text-sm leading-relaxed ${
                    msg.from === 'jin'
                      ? 'bg-app-surface border border-app-border text-app-text'
                      : 'bg-app-accent text-app-bg'
                  }`}
                >
                  {msg.text}
                </div>
              </div>
            ))}
          </div>
          <p className="mt-5 type-caption opacity-50 text-app-text">{t.jin.sample.disclaimer}</p>
        </div>
      </Reveal>
    </SectionShell>
  );
};