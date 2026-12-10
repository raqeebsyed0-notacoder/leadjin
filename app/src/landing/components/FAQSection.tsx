import { useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ChevronDown } from 'lucide-react';
import { Reveal, SectionShell, isPlaceholder } from '../contentBits';

export const FAQSection: React.FC<{ t: any }> = ({ t }) => {
  const [openIndex, setOpenIndex] = useState<number | null>(0);

  // Owner-ruled: an FAQ answer that is still an owner input ({{...}}) stays hidden
  // until the owner fills it in (e.g. the VAT invoice answer).
  const items = (t.faq.items as { q: string; a: string }[]).filter((item) => !isPlaceholder(item.a));

  return (
    <SectionShell id="faq" eyebrow={t.faq.eyebrow} title={t.faq.title} t={t}>
      <div className="space-y-3 mt-10 max-w-[820px] mx-auto">
        {items.map((item, idx) => (
          <Reveal key={idx} delay={idx * 0.05}>
            <div className="rounded-2xl border border-app-border bg-app-surface backdrop-blur-xl overflow-hidden">
              <button
                onClick={() => setOpenIndex(openIndex === idx ? null : idx)}
                className="w-full flex items-center justify-between gap-4 p-5 text-start rtl:text-right"
              >
                <span className="text-sm font-medium text-app-text">{item.q}</span>
                <motion.div animate={{ rotate: openIndex === idx ? 180 : 0 }} transition={{ duration: 0.2 }}>
                  <ChevronDown size={18} className="opacity-50 shrink-0" />
                </motion.div>
              </button>

              <AnimatePresence initial={false}>
                {openIndex === idx && (
                  <motion.div
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={{ duration: 0.2 }}
                  >
                    <div className="px-5 pb-5 text-sm opacity-70 leading-relaxed">{item.a}</div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </Reveal>
        ))}
      </div>
    </SectionShell>
  );
};