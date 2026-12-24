import { useState, useEffect } from 'react';
import { LandingNav } from './components/LandingNav';
import { HeroSection } from './components/HeroSection';
import { ProblemSection } from './components/ProblemSection';
import { JinSection } from './components/JinSection';
import { HowItWorksSection } from './components/HowItWorksSection';
import { PermissionSection } from './components/PermissionSection';
import { FeaturesSection } from './components/FeaturesSection';
import { ModelsSection } from './components/ModelsSection';
import { PrivacySection } from './components/PrivacySection';
import { PlatformsSection } from './components/PlatformsSection';
import { SectorsSection } from './components/SectorsSection';
import { FoundingSection } from './components/FoundingSection';
import { PricingSection } from './components/PricingSection';
import { FAQSection } from './components/FAQSection';
import { TestimonialsSection } from './components/TestimonialsSection';
import { CTASection } from './components/CTASection';
import { Footer } from './components/Footer';
import { FloatingOrbs } from './animations/FloatingOrbs';
import { ScrollProgressBar } from './animations/ScrollProgressBar';
import { GLSLHills } from './animations/GLSLHills';
import { resolveContent, OWNER_INPUT_VALUES } from './landingContentSelector';

interface LandingPageProps {
  onEnterApp: () => void;
}

export const LandingPage: React.FC<LandingPageProps> = ({ onEnterApp }) => {
  const [language, setLanguage] = useState<'en' | 'ar'>('en');
  const [darkMode, setDarkMode] = useState(true);
  const [isVisible, setIsVisible] = useState(false);

  useEffect(() => {
    try {
      const savedLang = localStorage.getItem('leadjin_lang');
      if (savedLang === 'ar' || savedLang === 'en') {
        setLanguage(savedLang);
      }
      const savedTheme = localStorage.getItem('leadjin_theme');
      if (savedTheme === 'light') {
        setDarkMode(false);
      } else {
        setDarkMode(true);
      }
    } catch (e) {
      // Ignore localStorage errors
    }
    setIsVisible(true);
  }, []);

  useEffect(() => {
    if (darkMode) {
      document.documentElement.classList.add('dark');
      document.documentElement.setAttribute('data-theme', 'dark');
    } else {
      document.documentElement.classList.remove('dark');
      document.documentElement.setAttribute('data-theme', 'light');
    }
    try {
      localStorage.setItem('leadjin_theme', darkMode ? 'dark' : 'light');
    } catch (e) {
      // Ignore localStorage errors
    }
  }, [darkMode]);

  useEffect(() => {
    document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
    document.documentElement.lang = language;
    try {
      localStorage.setItem('leadjin_lang', language);
    } catch (e) {
      // Ignore localStorage errors
    }
  }, [language]);

  const t = resolveContent(language, OWNER_INPUT_VALUES);

  // meta.* from the content file: document title + description/OG tags.
  useEffect(() => {
    document.title = t.meta.title;
    const setMeta = (selector: string, attr: string, value: string) => {
      let el = document.head.querySelector(selector) as HTMLMetaElement | null;
      if (!el) {
        el = document.createElement('meta');
        if (selector.includes('property=')) el.setAttribute('property', attr);
        else el.setAttribute('name', attr);
        document.head.appendChild(el);
      }
      el.setAttribute('content', value);
    };
    setMeta('meta[name="description"]', 'description', t.meta.description);
    setMeta('meta[property="og:title"]', 'og:title', t.meta.ogTitle);
    setMeta('meta[property="og:description"]', 'og:description', t.meta.ogDescription);
  }, [t.meta.title, t.meta.description, t.meta.ogTitle, t.meta.ogDescription]);

  if (!isVisible) return null;

  return (
    <div
      lang={language}
      dir={language === 'ar' ? 'rtl' : 'ltr'}
      className="min-h-screen bg-app-bg text-app-text transition-colors duration-700"
      style={{ overflowX: 'clip' }}
    >
      <ScrollProgressBar />
      <GLSLHills darkMode={darkMode} />
      <FloatingOrbs />

      <LandingNav
        language={language}
        setLanguage={setLanguage}
        darkMode={darkMode}
        setDarkMode={setDarkMode}
        t={t}
        onEnterApp={onEnterApp}
      />

      <main className="relative" style={{ zIndex: 2 }}>
        <HeroSection t={t} language={language} darkMode={darkMode} onCtaClick={onEnterApp} />
        <ProblemSection t={t} />
        <JinSection t={t} />
        <HowItWorksSection t={t} />
        <PermissionSection t={t} />
        <FeaturesSection t={t} />
        <ModelsSection t={t} />
        <PrivacySection t={t} />
        <PlatformsSection t={t} />
        <SectorsSection t={t} />
        <FoundingSection t={t} onCtaClick={onEnterApp} />
        <PricingSection t={t} onCtaClick={onEnterApp} />
        <TestimonialsSection t={t} />
        <FAQSection t={t} />
        <CTASection t={t} onCtaClick={onEnterApp} />
      </main>

      <Footer t={t} darkMode={darkMode} />
    </div>
  );
};