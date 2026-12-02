/**
 * discovery-sources.check.ts — manual check for src/services/discoverySources.ts
 *
 * Pure online: no fetch(), no network, no API calls. It only asserts
 * (1) the exact built Overpass query string and (2) the quote arithmetic.
 *
 *   cd /home/euphoria/euphoria-v2/work/leadjin/main-ci/app
 *   npx tsx tests/manual/discovery-sources.check.ts
 */
import {
  OSM_ENDPOINT,
  buildOverpassQuery,
  PRESETS,
  quoteRun,
  sourceStatus,
} from "../../src/services/discoverySources";

let pass = 0;
let fail = 0;

function check(name: string, fn: () => boolean): void {
  try {
    if (fn()) {
      pass += 1;
      console.log(`PASS: ${name}`);
    } else {
      fail += 1;
      console.log(`FAIL: ${name}`);
    }
  } catch (error) {
    fail += 1;
    console.log(`FAIL: ${name} — ${String((error as Error).message)}`);
  }
}

// ---- 1. Keyless Overpass endpoint ----------------------------------------

check("OSM_ENDPOINT is the keyless OpenStreetMap Overpass endpoint", () => {
  return OSM_ENDPOINT === "https://overpass-api.de/api/interpreter";
});

// ---- 2. Overpass query builder: deterministic, keyless, no network ---------

check("buildOverpassQuery returns a deterministic keyless QL string", () => {
  const actual = buildOverpassQuery({
    city: "24.7136,46.6753",
    categories: ["restaurant", "cafe"],
  });
  const expected = [
    "[out:json][timeout:25];",
    "(",
    '  node["amenity"~"restaurant|cafe"](around:5000,24.7136,46.6753);',
    ");",
    "out center;",
  ].join("\n");
  return (
    actual === expected &&
    !actual.includes("key=") &&
    !actual.includes("api_key") &&
    actual.startsWith("[out:json]") &&
    actual.includes("out center;")
  );
});

// ---- 3. Four search presets ----------------------------------------------

check("PRESETS has the four search-preset filter objects", () => {
  const keys = Object.keys(PRESETS) as (keyof typeof PRESETS)[];
  return (
    keys.length === 4 &&
    keys.includes("yc") &&
    keys.includes("hiring") &&
    keys.includes("accelerator") &&
    keys.includes("recently-funded") &&
    PRESETS.yc.filter?.query !== undefined &&
    PRESETS.hiring.filter?.query !== undefined &&
    PRESETS.accelerator.filter?.query !== undefined &&
    PRESETS["recently-funded"].filter?.query !== undefined
  );
});

check("preset yc is keyless (no key required)", () => {
  return PRESETS.yc.keyless === true && PRESETS.yc.paid === false;
});

check("preset hiring requires a paid key", () => {
  return PRESETS.hiring.paid === true && PRESETS.hiring.keyless === false;
});

// ---- 4. Quote arithmetic ---------------------------------------------------

check("quoteRun returns per-source price and a total", () => {
  const run = quoteRun(["yc", "hiring", "accelerator", "recently-funded"]);
  return (
    run.total === 448 &&
    run.sources.length === 4 &&
    run.sources[0].price === 0 &&
    run.sources[1].price === 249 &&
    run.sources[2].price === 0 &&
    run.sources[3].price === 199
  );
});

check("quoteRun arithmetic is consistent with the source prices", () => {
  const run = quoteRun(["yc", "hiring", "accelerator", "recently-funded"]);
  const expectedTotal = run.sources.reduce((sum, s) => sum + s.price, 0);
  return run.total === expectedTotal;
});

check("quoteRun totals 0 for no sources", () => {
  return quoteRun([]).total === 0;
});

// ---- 5. Source status (typed) ----------------------------------------------

check("sourceStatus returns typed 'unconfigured' for a paid source with no key", () => {
  const status = sourceStatus("hiring");
  return status.status === "unconfigured" && status.paid === true;
});

check("sourceStatus returns typed 'ready' for a keyless source", () => {
  const status = sourceStatus("osmap");
  return status.status === "ready" && status.keyless === true;
});

check("sourceStatus returns typed 'ready' for a free preset", () => {
  const status = sourceStatus("yc");
  return status.status === "ready" && status.keyless === true;
});

check("sourceStatus returns typed 'unconfigured' for an unknown source", () => {
  const status = sourceStatus("nope");
  return status.status === "unconfigured" && status.paid === false;
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
