/**
 * discoverySources.ts — LeadJin discovery sources (lane lj-20f/u7).
 *
 * First discovery source built for LeadJin. Exports:
 *
 *   - OSM_ENDPOINT            keyless OpenStreetMap Overpass endpoint
 *   - buildOverpassQuery      ({ city, categories }) -> Overpass QL string
 *                                 (no key, no network)
 *   - PRESETS                 { yc, hiring, accelerator, recently-funded }
 *                                 each a filter object
 *   - quoteRun(sources)       per-source price + total, stated before the run
 *   - sourceStatus(name)      typed status: 'unconfigured' for a paid source
 *                                 with no key
 *
 * Pure module: nothing here fetches, so the manual check runs with zero
 * network access.
 */

/** Keyless OpenStreetMap Overpass endpoint (no API key required). */
export const OSM_ENDPOINT = "https://overpass-api.de/api/interpreter";

/* ============================================================
 * Overpass query building
 * ============================================================ */

export interface OverpassQueryInput {
  /** "lat,lon" centre, e.g. "24.7136,46.6753" (Riyadh). */
  city: string;
  /** OSM tag values OR-ed into one regex filter, e.g. ["restaurant", "cafe"]. */
  categories?: string[];
}

/** Escape a tag value for safe use inside an Overpass regex. */
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Build a keyless OpenStreetMap Overpass QL query string.
 *
 * No API key is embedded (public endpoint) and no network call is made
 * here, so this function is safe to call in tests.
 */
export function buildOverpassQuery(input: OverpassQueryInput): string {
  const { city, categories = [] } = input;
  const centre = city.trim();
  const tagFilter = categories.length > 0
    ? `["amenity"~"${categories.map(escapeRegex).join("|")}"]`
    : `["amenity"~"restaurant|cafe|bar|bakery"]`;
  return [
    "[out:json][timeout:25];",
    "(",
    `  node${tagFilter}(around:5000,${centre});`,
    ");",
    "out center;",
  ].join("\n");
}

/* ============================================================
 * Discovery source registry
 * ============================================================ */

/** A single discovery source definition. */
export interface DiscoverySource {
  name: string;
  label: string;
  kind: "preset" | "overpass";
  /** Filter object (present on every preset). */
  filter?: Record<string, string | number>;
  /** Keyless Overpass endpoint (present on osmap). */
  endpoint?: string;
  /** Price charged for this source before the run (credits). */
  creditsPerRun: number;
  /** Whether this source needs a paid key. */
  paid: boolean;
  /** Env var that supplies the paid key, when paid === true. */
  keyEnv?: string;
  /** True when no key is required. */
  keyless: boolean;
}

const osmap: DiscoverySource = {
  name: "osmap",
  label: "OpenStreetMap Overpass",
  kind: "overpass",
  endpoint: OSM_ENDPOINT,
  creditsPerRun: 0,
  paid: false,
  keyless: true,
};

const yc: DiscoverySource = {
  name: "yc",
  label: "Y Combinator",
  kind: "preset",
  filter: { query: "companies in computing" },
  creditsPerRun: 0,
  paid: false,
  keyless: true,
};

const hiring: DiscoverySource = {
  name: "hiring",
  label: "Hiring (Wellfound / AngelList)",
  kind: "preset",
  filter: { query: "engineering roles" },
  creditsPerRun: 249,
  paid: true,
  keyEnv: "HIRING_API_KEY",
  keyless: false,
};

const accelerator: DiscoverySource = {
  name: "accelerator",
  label: "Accelerator (Techstars / YC Startup School)",
  kind: "preset",
  filter: { query: "accelerator cohorts" },
  creditsPerRun: 0,
  paid: false,
  keyless: true,
};

const recentlyFunded: DiscoverySource = {
  name: "recently-funded",
  label: "Recently Funded",
  kind: "preset",
  filter: { query: "companies with recent funding" },
  creditsPerRun: 199,
  paid: true,
  keyEnv: "CRUNCHBASE_API_KEY",
  keyless: false,
};

/**
 * The live company-discovery source. Paid, key-gated, and the one source the
 * discovery waterfall actually calls. It belongs in the registry so "is this
 * source runnable?" has one answer instead of a raw env check at the call site.
 */
const googlePlaces: DiscoverySource = {
  name: "google_places",
  label: "Google Places (company discovery)",
  kind: "preset",
  filter: { provider: "google_places", tier: "essentials", region: "sa" },
  creditsPerRun: 0,
  paid: true,
  keyEnv: "GOOGLE_PLACES_API_KEY",
  keyless: false,
};

/** Full source registry: osmap plus the four search presets. */
export const SOURCES: DiscoverySource[] = [
  osmap,
  yc,
  hiring,
  accelerator,
  recentlyFunded,
  googlePlaces,
];

/** The four search presets. Each value is a filter object. */
export const PRESETS = {
  yc,
  hiring,
  accelerator,
  "recently-funded": recentlyFunded,
  google_places: googlePlaces,
};

/* ============================================================
 * Run quote (price before the run)
 * ============================================================ */

export interface SourcePrice {
  name: string;
  label: string;
  price: number;
  paid: boolean;
  keyless: boolean;
}

export interface QuoteRun {
  sources: SourcePrice[];
  total: number;
}

/**
 * Quote a run before it starts: each selected source's price, then a total.
 *
 * Pure: no network, no env reads.
 */
export function quoteRun(sources: string[]): QuoteRun {
  const entries: SourcePrice[] = [];
  let total = 0;
  for (const name of sources) {
    const source = SOURCES.find((s) => s.name === name);
    const price = source?.creditsPerRun ?? 0;
    total += price;
    entries.push({
      name,
      label: source?.label ?? name,
      price,
      paid: source?.paid ?? false,
      keyless: source?.keyless ?? false,
    });
  }
  return { sources: entries, total };
}

/* ============================================================
 * Source status (typed)
 * ============================================================ */

export type SourceStatus =
  | { status: "unconfigured"; name: string; paid: boolean }
  | { status: "ready"; name: string; keyless: boolean };

/**
 * Report the status of a discovery source by name.
 *
 * A paid source with no key is returned as 'unconfigured' so a run can
 * refuse to launch until the key is supplied. Keyless sources are 'ready'.
 */
export function sourceStatus(name: string): SourceStatus {
  const source = SOURCES.find((s) => s.name === name);
  if (!source) {
    // Unknown is not ready and not keyless: a typo must not look launchable.
    return { status: "unconfigured" as const, name, paid: false };
  }
  if (source.paid && !keyPresent(source.keyEnv)) {
    return { status: "unconfigured" as const, name, paid: true };
  }
  return { status: "ready" as const, name, keyless: source.keyless };
}

export interface RunPlanBlocked {
  name: string;
  reason: string;
}

export interface RunPlanCheck {
  ok: boolean;
  ready: string[];
  blocked: RunPlanBlocked[];
  unknown: string[];
  quote: QuoteRun;
}

/**
 * Pre-flight a planned run before anything is spent: every named source must
 * exist and every paid source must have its key. A run with a blocked or
 * unknown source is refused, not launched into a 429 wall.
 */
export function validateRunPlan(sources: string[]): RunPlanCheck {
  const ready: string[] = [];
  const blocked: RunPlanBlocked[] = [];
  const unknown: string[] = [];
  for (const name of sources) {
    const source = SOURCES.find((s) => s.name === name);
    if (!source) {
      unknown.push(name);
      continue;
    }
    if (source.paid && !keyPresent(source.keyEnv)) {
      blocked.push({ name, reason: `missing ${source.keyEnv}` });
      continue;
    }
    ready.push(name);
  }
  return {
    ok: blocked.length === 0 && unknown.length === 0,
    ready,
    blocked,
    unknown,
    quote: quoteRun(sources),
  };
}

function keyPresent(keyEnv?: string): boolean {
  return keyEnv === undefined ? true : Boolean(process.env[keyEnv]);
}
