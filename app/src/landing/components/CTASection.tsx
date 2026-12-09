import { MagneticButton } from '../animations/MagneticButton';
import { Reveal, openDemoBooking } from '../contentBits';

/**
 * Re-pointed from the dropped `cta.*` keys to `finalCta.*` (integration spec
 * L15-landing §2/§4.17). The secondary CTA uses the DEMO_BOOKING_URL owner
 * input; while it is unresolved it falls back to the footer contact block.
 */
export const CTASection: React.FC<{ t: any; onCtaClick?: () => void }> = ({ t, onCtaClick }) => {
  return (
    <section id="cta" className="py-20 md:py-24 px-4 md:px-10">
      <div className="max-w-[1120px] mx-auto">
        <Reveal>
          <div className="relative rounded-[40px] border border-app-border bg-app-surface backdrop-blur-xl p-12 md:p-16 text-center overflow-hidden">
            <div
              className="absolute top-0 left-[20%] right-[20%] h-px opacity-40"
              style={{
                background: 'linear-gradient(to right, transparent, var(--app-accent), transparent)',
              }}
            />

            <h2 className="text-[clamp(22px,3.2vw,42px)] font-light tracking-[-0.02em] leading-[1.2] mb-3 text-app-text">
              {t.finalCta.title}
            </h2>

            <p className="text-sm opacity-60 mb-8 max-w-[420px] mx-auto">{t.finalCta.subtitle}</p>

            <div className="flex flex-wrap gap-3 justify-center">
              <MagneticButton
                onClick={onCtaClick}
                className="px-9 py-4 rounded-lg bg-app-accent text-app-bg text-sm font-medium hover:opacity-80 transition-all"
              >
                {t.finalCta.primary}
              </MagneticButton>
              <MagneticButton
                onClick={() => openDemoBooking(t)}
                className="px-9 py-4 rounded-lg border border-app-border text-app-text text-sm font-medium hover:bg-app-surface transition-all"
              >
                {t.finalCta.secondary}
              </MagneticButton>
            </div>
          </div>
        </Reveal>
      </div>
    </section>
  );
};