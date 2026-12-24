import { useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Menu, X, Sun, Moon } from 'lucide-react';

interface LandingNavProps {
  language: 'en' | 'ar';
  setLanguage: (lang: 'en' | 'ar') => void;
  darkMode: boolean;
  setDarkMode: (dark: boolean) => void;
  t: any;
  onEnterApp: () => void;
}

export const LandingNav: React.FC<LandingNavProps> = ({
  language,
  setLanguage,
  darkMode,
  setDarkMode,
  t,
  onEnterApp,
}) => {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const navLinks = t.nav.links as { id: string; label: string }[];

  const scrollToSection = (href: string) => {
    const element = document.querySelector(href);
    if (element) {
      element.scrollIntoView({ behavior: 'smooth' });
    }
    setMobileMenuOpen(false);
  };

  return (
    <nav className="fixed top-0 inset-x-0 z-50 min-h-[60px] flex items-center gap-2 px-3 sm:px-4 md:px-10 glass border-b border-app-border/50 overflow-x-clip">
      <a href="#top" className="shrink-0 min-w-0" aria-label="LeadJin home">
        <img src={darkMode ? '/leadjin-logo-white.png' : '/leadjin-logo-black.png'} alt="LeadJin" className="h-7 sm:h-8 w-auto max-w-[120px] sm:max-w-[170px] object-contain" />
      </a>

      <div className="hidden md:flex items-center gap-7 mx-auto">
        {navLinks.map((link) => (
          <button
            key={link.id}
            onClick={() => scrollToSection(`#${link.id}`)}
            className="type-caption font-bold tracking-[0.12em] uppercase text-app-text/40 hover:text-app-text transition-opacity no-underline"
          >
            {link.label}
          </button>
        ))}
      </div>

      <div className="flex items-center gap-1.5 sm:gap-2 ms-auto shrink-0">
        <button
          onClick={() => setLanguage(language === 'en' ? 'ar' : 'en')}
          className="min-w-11 h-11 px-2 rounded-lg border border-app-border bg-app-surface text-app-text text-sm hover:border-app-text/30 transition-all"
          aria-label={language === 'en' ? 'Switch to Arabic' : 'Switch to English'}
        >
          {t.nav.languageSwitch}
        </button>

        <button
          onClick={() => setDarkMode(!darkMode)}
          className="w-9 h-9 rounded-lg border border-app-border bg-app-surface text-app-text hover:border-app-text/30 transition-all flex items-center justify-center"
          aria-label="Toggle theme"
        >
          {darkMode ? <Sun size={14} /> : <Moon size={14} />}
        </button>

        <div className="hidden md:flex gap-2 mr-2">
          <button
            onClick={onEnterApp}
            className="px-4 py-2 rounded-lg border border-app-border text-app-text text-xs font-medium hover:bg-app-surface transition-all"
          >
            {t.nav.signIn}
          </button>
          <button
            onClick={onEnterApp}
            className="px-4 py-2 rounded-lg bg-app-accent text-app-bg text-xs font-medium hover:opacity-80 transition-all"
          >
            {t.nav.start}
          </button>
        </div>

        <button
          onClick={onEnterApp}
          className="md:hidden px-3 h-11 rounded-lg border border-app-border text-app-text text-xs font-medium"
        >
          {t.nav.signIn}
        </button>
        <button
          onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
          className="md:hidden w-9 h-9 rounded-lg border border-app-border bg-app-surface text-app-text flex items-center justify-center"
          aria-label="Menu"
        >
          {mobileMenuOpen ? <X size={18} /> : <Menu size={18} />}
        </button>
      </div>

      <AnimatePresence>
        {mobileMenuOpen && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.2 }}
            className="fixed inset-0 top-[60px] z-40 bg-app-bg/95 backdrop-blur-xl md:hidden overflow-y-auto"
          >
            <div className="flex flex-col p-6 gap-1">
              {navLinks.map((link) => (
                <button
                  key={link.id}
                  onClick={() => scrollToSection(`#${link.id}`)}
                  className="text-start text-lg font-medium text-app-text py-3 border-b border-app-border/20"
                >
                  {link.label}
                </button>
              ))}
              <div className="flex flex-col gap-3 mt-6">
                <button
                  onClick={onEnterApp}
                  className="w-full py-3 rounded-lg border border-app-border text-app-text text-sm font-medium"
                >
                  {t.nav.signIn}
                </button>
                <button
                  onClick={onEnterApp}
                  className="w-full py-3 rounded-lg bg-app-accent text-app-bg text-sm font-medium"
                >
                  {t.nav.start}
                </button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </nav>
  );
};