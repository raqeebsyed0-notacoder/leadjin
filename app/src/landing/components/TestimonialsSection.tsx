/**
 * Testimonials render nothing while `testimonials.items` is empty
 * (landingContent.ts rule 3: no testimonials until they are real and the
 * customer has agreed in writing — and never placeholder cards).
 */
export const TestimonialsSection: React.FC<{ t: any }> = ({ t }) => {
  const items = t.testimonials?.items ?? [];
  if (items.length === 0) return null;

  return (
    <section className="py-20 md:py-24 px-4 md:px-10">
      <div className="max-w-[1120px] mx-auto">
        <div className="type-caption font-bold tracking-[0.15em] uppercase opacity-40 mb-3 text-app-text">
          {t.testimonials.eyebrow}
        </div>
        <h2 className="text-[clamp(22px,2.8vw,38px)] font-light leading-[1.2] tracking-[-0.02em] text-app-text">
          {t.testimonials.title}
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 mt-10">
          {items.map((item: any, idx: number) => (
            <figure key={idx} className="p-6 rounded-3xl border border-app-border bg-app-surface">
              <blockquote className="text-sm leading-relaxed">{item.quote}</blockquote>
              <figcaption className="mt-3 type-caption opacity-60">
                {item.name}, {item.role}, {item.company}
              </figcaption>
            </figure>
          ))}
        </div>
      </div>
    </section>
  );
};