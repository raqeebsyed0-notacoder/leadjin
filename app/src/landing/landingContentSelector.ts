/**
 * resolveContent — the ONE place where {{OWNER_INPUTS}} tokens are resolved.
 *
 * Rules (landingContent.ts header rule 4 + integration spec L15-landing §3.5):
 *  - A visible {{TOKEN}} on the page is a defect. Tokens are substituted here or
 *    removed; components never see raw {{...}} strings.
 *  - Values are never invented. A token counts as resolved only when a real value
 *    is supplied in the inputs passed to resolveContent. The instructional strings
 *    shipped in OWNER_INPUTS are notes to the builder, not page copy.
 *  - The VAT-invoice FAQ item stays hidden while its owner input is unresolved
 *    (OWNER_INPUTS: "Until then, hide this FAQ item").
 *  - The copyright year uses the build-time year, which the spec allows.
 */
import { landingContent, OWNER_INPUTS } from './landingContent';

export type OwnerInputKey = keyof typeof OWNER_INPUTS;
export type OwnerInputValues = Partial<Record<OwnerInputKey, string>>;
export type LandingContent = typeof landingContent[keyof typeof landingContent];

const TOKEN_RE = /\{\{([A-Z0-9_]+)\}\}/g;

/**
 * Owner values confirmed so far. Fill these in as the owner confirms them
 * (see OWNER_INPUTS in landingContent.ts); everything left out stays unresolved.
 */
export const OWNER_INPUT_VALUES: OwnerInputValues = {
  YEAR: String(new Date().getFullYear()),
};

function tokensIn(s: string): string[] {
  return [...s.matchAll(TOKEN_RE)].map((m) => m[1]);
}

function isResolved(token: string, values: OwnerInputValues): boolean {
  return Boolean(values[token as OwnerInputKey]);
}

/** Tidy the leftovers a removed token can leave behind. */
function cleanUp(s: string): string {
  return s
    .replace(/[ \t]+/g, ' ')
    .replace(/ +([.,،؛!؟?·])/g, '$1')
    .replace(/·\s*·(?:\s*·)*/g, ' · ')
    .replace(/^[^\p{L}\p{N}©]+/u, '')
    .trim();
}

function resolveString(raw: string, values: OwnerInputValues, missing: Set<string>): string {
  const tokens = tokensIn(raw);
  if (tokens.length === 0) return raw;

  // A string that is nothing but one token (e.g. footer.contact) resolves to ''
  // while that token is unresolved.
  if (tokens.length === 1 && raw.trim() === `{{${tokens[0]}}}`) {
    if (!isResolved(tokens[0], values)) {
      missing.add(tokens[0]);
      return '';
    }
    return values[tokens[0] as OwnerInputKey] as string;
  }

  // Substitute resolved tokens; drop unresolved ones together with a dangling
  // connector ("and {{X}}" / "و{{X}}") so the sentence stays grammatical.
  return cleanUp(
    raw.replace(/(and\s+|و)?\{\{([A-Z0-9_]+)\}\}/g, (_m, _connector, token: string) => {
      const v = values[token as OwnerInputKey];
      if (v) return v;
      missing.add(token);
      return '';
    })
  );
}

function resolveDeep(node: any, values: OwnerInputValues, missing: Set<string>): any {
  if (typeof node === 'string') return resolveString(node, values, missing);
  if (Array.isArray(node)) return node.map((n) => resolveDeep(n, values, missing));
  if (node && typeof node === 'object') {
    const out: any = {};
    for (const [k, v] of Object.entries(node)) out[k] = resolveDeep(v, values, missing);
    return out;
  }
  return node;
}

export function resolveContent(lang: 'en' | 'ar', values: OwnerInputValues = OWNER_INPUT_VALUES) {
  const src = landingContent[lang] as any;
  const missing = new Set<string>();

  // VAT-invoice FAQ item: hidden while its owner input is unresolved.
  const faqItems = (src.faq.items as any[]).filter((item) => {
    const m = String(item.a).trim().match(/^\{\{([A-Z0-9_]+)\}\}$/);
    return !(m && !isResolved(m[1], values));
  });

  const resolved = resolveDeep({ ...src, faq: { ...src.faq, items: faqItems } }, values, missing);

  // A legal identity line with a hole must not render at all.
  if (tokensIn(src.footer.legalLine as string).some((t) => !isResolved(t, values))) {
    resolved.footer.legalLine = '';
  }
  if (tokensIn(src.footer.contact as string).some((t) => !isResolved(t, values))) {
    resolved.footer.contact = '';
  }

  // Wiring input for the "Book a demo" CTAs (no string in the content carries it).
  resolved.demoBookingUrl = values.DEMO_BOOKING_URL || '';

  return resolved as LandingContent & { demoBookingUrl: string };
}