import { motion } from 'motion/react';

/**
 * Shared bits for the LeadJin landing page.
 *
 * The page renders `landingContent` (app/src/landing/landingContent.ts) directly.
 * Rules enforced here:
 *  - an item whose status is not "live" shows the badge from common.status;
 *  - "live" items show no badge at all;
 *  - FAQ answers that are still owner placeholders are not published.
 */

export function StatusBadge({ t, status }: { t: any; status?: string }) {
  if (!status || status === 'live') return null;
  const label = t?.common?.status?.[status];
  if (!label) return null;
  return (
    <span className="inline-flex items-center rounded-full border border-app-border bg-app-surface px-2.5 py-1 type-caption font-medium text-app-text/80">
      {label}
    </span>
  );
}

export function Reveal({
  children,
  delay = 0,
  className = '',
}: {
  children: React.ReactNode;
  delay?: number;
  className?: string;
}) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 24 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: '-80px' }}
      transition={{ duration: 0.5, delay }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

export function SectionShell({
  id,
  eyebrow,
  title,
  subtitle,
  status,
  t,
  children,
  className = '',
}: {
  id?: string;
  eyebrow: string;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  status?: string;
  t?: any;
  children?: React.ReactNode;
  className?: string;
}) {
  return (
    <section id={id} className={`py-20 md:py-24 px-4 md:px-10 ${className}`}>
      <div className="max-w-[1120px] mx-auto">
        <Reveal>
          <div className="type-caption font-bold tracking-[0.15em] uppercase opacity-40 mb-3 text-app-text">
            {eyebrow}
          </div>
          <h2 className="text-[clamp(22px,2.8vw,38px)] font-light leading-[1.2] tracking-[-0.02em] text-app-text">
            {title}
          </h2>
          {subtitle ? (
            <p className="mt-3 text-sm leading-[1.7] opacity-60 max-w-[620px]">{subtitle}</p>
          ) : null}
          {status ? (
            <div className="mt-4">
              <StatusBadge t={t} status={status} />
            </div>
          ) : null}
        </Reveal>
        {children}
      </div>
    </section>
  );
}

/** An FAQ answer that is still an owner placeholder must not be published. */
export function isPlaceholder(value: string): boolean {
  return value.trim().startsWith('{{');
}

/**
 * "Book a demo" wiring: uses the DEMO_BOOKING_URL owner input when it is
 * resolved; while it is unresolved it falls back to the footer contact block
 * ({{CONTACT_EMAIL}} renders there once supplied).
 */
export function openDemoBooking(t: any) {
  const url: string = t?.demoBookingUrl || '';
  if (url) {
    window.open(url, '_blank', 'noopener');
    return;
  }
  const el = document.querySelector('#contact');
  if (el) el.scrollIntoView({ behavior: 'smooth' });
}