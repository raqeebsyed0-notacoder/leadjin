/**
 * Footer, rendered from the reshaped `footer.*` keys (integration spec
 * L15-landing §4.18): tagline, three link columns, legal line, contact,
 * the always-on Hermes Agent acknowledgement, the open-source licences link
 * and the copyright line.
 *
 * Link targets: the content file ships labels only. Anchors are wired to the
 * sections that exist; the licences link points at the L15.5 licences page;
 * legal/company links whose pages are delivered by other lanes render as text
 * until those lanes land — no invented URLs.
 */
export const Footer: React.FC<{ t: any }> = ({ t }) => {
  const contactEmail: string = t.footer.contact || '';

  // Positional targets for footer.columns[].links (column index → per-link href).
  const linkTargets: (string | null)[][] = [
    ['#how', '#jin', '#pricing', null], // Product
    [null, contactEmail ? `mailto:${contactEmail}` : null, null], // Company
    [null, null, null, null], // Legal (pages delivered by other lanes)
  ];

  return (
    <footer id="contact" className="relative">
      <div
        className="h-px w-full"
        style={{
          background: 'linear-gradient(90deg, transparent 0%, var(--app-accent) 50%, transparent 100%)',
        }}
      />

      <div className="max-w-[1120px] mx-auto px-4 md:px-10 py-14">
        <div className="grid grid-cols-1 md:grid-cols-4 gap-10">
          {/* Brand + Hermes credit */}
          <div>
            <div className="leadjin-logo text-sm text-app-text mb-4">LEADJIN</div>
            <p className="type-caption opacity-50 leading-relaxed text-app-text">{t.footer.tagline}</p>
            <p className="type-caption leading-relaxed opacity-60 mt-6 text-app-text">
              {t.footer.acknowledgement}
            </p>
            <a
              href="#/licences"
              className="type-caption mt-4 inline-block text-app-accent hover:underline"
            >
              {t.footer.openSourceLink}
            </a>
          </div>

          {/* Link columns */}
          {t.footer.columns.map((column: any, idx: number) => (
            <div key={idx}>
              <p className="type-caption font-semibold tracking-[0.22em] uppercase opacity-40 mb-5 text-app-text">
                {column.title}
              </p>
              {column.links.map((link: string, lidx: number) => {
                const href: string | null = linkTargets[idx]?.[lidx] ?? null;
                return href ? (
                  <a
                    key={lidx}
                    href={href}
                    className="block type-caption opacity-50 hover:opacity-80 transition-opacity mb-[10px] text-app-text"
                  >
                    {link}
                  </a>
                ) : (
                  <p key={lidx} className="type-caption opacity-50 mb-[10px] text-app-text">
                    {link}
                  </p>
                );
              })}
            </div>
          ))}
        </div>

        {(t.footer.legalLine || contactEmail || t.footer.copyright) && (
          <div className="mt-12 pt-8 border-t border-app-border/40 space-y-2">
            {t.footer.legalLine && (
              <p className="type-caption opacity-60 text-app-text">{t.footer.legalLine}</p>
            )}
            {contactEmail && (
              <p className="type-caption opacity-60 text-app-text">{contactEmail}</p>
            )}
            {t.footer.copyright && (
              <p className="type-caption opacity-40 text-app-text">{t.footer.copyright}</p>
            )}
          </div>
        )}
      </div>
    </footer>
  );
};