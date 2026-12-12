import { motion } from 'motion/react';
import { MagneticButton } from '../animations/MagneticButton';
import { IntelligenceOrb } from '../animations/IntelligenceOrb';
import { openDemoBooking } from '../contentBits';

interface HeroSectionProps {
  t: any;
  language: 'en' | 'ar';
  darkMode: boolean;
  onCtaClick?: () => void;
}

export const HeroSection: React.FC<HeroSectionProps> = ({
  t,
  language,
  darkMode,
  onCtaClick,
}) => {
  const scrollToSection = (href: string) => {
    const element = document.querySelector(href);
    if (element) {
      element.scrollIntoView({ behavior: 'smooth' });
    }
  };

  return (
    <section className="relative overflow-hidden pt-[120px] pb-16 md:pb-24 px-6 md:px-12 lg:px-20">
      <div
        className="absolute inset-0 pointer-events-none"
        style={{
          backgroundImage: `
            linear-gradient(rgba(var(--rgb-text), 0.03) 1px, transparent 1px),
            linear-gradient(90deg, rgba(var(--rgb-text), 0.03) 1px, transparent 1px)
          `,
          backgroundSize: '48px 48px',
        }}
      />

      <div className="max-w-[1200px] mx-auto grid grid-cols-1 lg:grid-cols-[52%_48%] gap-10 items-center relative z-10">
        <div className="text-left rtl:text-right">
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5 }}
            className="flex flex-wrap gap-2 mb-8"
          >
            {t.hero.badges.map((badge: string, idx: number) => (
              <div key={idx} className="pill">
                <span className="w-1.5 h-1.5 rounded-full u-bg-info" />
                <span className="type-caption font-bold tracking-[0.12em] uppercase">{badge}</span>
              </div>
            ))}
          </motion.div>

          <motion.h1
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.1 }}
            className="text-[clamp(28px,4vw,52px)] font-extralight tracking-[-0.02em] leading-[1.12] text-app-text mb-3"
          >
            <span className="block">{t.hero.title}</span>
            <span className="block font-bold text-[var(--accent-default)]">{t.hero.titleAccent}</span>
          </motion.h1>

          <motion.p
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.2 }}
            className="mt-5 text-sm font-normal leading-[1.8] opacity-70 max-w-[520px]"
          >
            {t.hero.subtitle}
          </motion.p>

          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.3 }}
            className="mt-8 flex gap-3 flex-wrap"
          >
            <MagneticButton
              onClick={onCtaClick}
              className="px-8 py-3.5 rounded-lg bg-[var(--accent-default)] text-[var(--text-on-accent)] text-sm font-medium hover:opacity-90 transition-all"
            >
              {t.hero.primaryCta}
            </MagneticButton>
            <MagneticButton
              onClick={() => openDemoBooking(t)}
              className="px-8 py-3.5 rounded-lg border border-app-border text-app-text text-sm font-medium hover:bg-app-surface transition-all"
            >
              {t.hero.secondaryCta}
            </MagneticButton>
          </motion.div>

          <motion.p
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.5, delay: 0.4 }}
            className="mt-4 type-caption opacity-60 text-app-text"
          >
            {t.hero.reassurance}
          </motion.p>
        </div>

        <motion.div
          initial={{ opacity: 0, scale: 0.8 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.8, delay: 0.3 }}
          className="hidden md:flex items-center justify-center h-[400px] lg:h-[520px]"
        >
          <IntelligenceOrb darkMode={darkMode} />
        </motion.div>
      </div>
    </section>
  );
};