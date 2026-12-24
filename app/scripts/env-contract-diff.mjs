#!/usr/bin/env node
/**
 * env-contract-diff.mjs — P6-01 env contract check, NAMES ONLY.
 *
 * Scans server.ts + src/** for process.env.NAME / process.env['NAME']
 * reads and diffs the name set against assignments documented in
 * .env.example. Values are never read into output, printed or compared:
 * the example file is parsed for left-hand names only.
 *
 * Usage:
 *   node scripts/env-contract-diff.mjs [--root <appDir>] [--example <path>] [--json]
 * Exit 1 when any used name is undocumented (missing), else 0.
 * Unused documented names are reported but do not fail the check.
 * Read-only, Node stdlib only. CI wiring: add as a step before tests;
 * documenting the missing names in .env.example (required/optional +
 * owner per name) is the fix this script gates, not done by the script.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const appRoot = path.resolve(opt('--root', path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')));
const examplePath = path.resolve(opt('--example', path.join(appRoot, '.env.example')));
const asJson = args.includes('--json');

function collectFiles(dir, out) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') collectFiles(full, out);
    } else if (/\.(ts|tsx|js|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(full);
  }
  return out;
}

const files = [
  ...(fs.existsSync(path.join(appRoot, 'server.ts')) ? [path.join(appRoot, 'server.ts')] : []),
  ...collectFiles(path.join(appRoot, 'src'), []),
];

const used = new Set();
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  for (const m of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) used.add(m[1]);
  for (const m of text.matchAll(/process\.env\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\]/g)) used.add(m[1]);
}

const documented = new Set();
if (fs.existsSync(examplePath)) {
  for (const line of fs.readFileSync(examplePath, 'utf8').split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/);
    if (m) documented.add(m[1]); // name only; value deliberately never captured
  }
}

const usedSorted = [...used].sort();
const documentedSorted = [...documented].sort();
const missing = usedSorted.filter((n) => !documented.has(n));
const unused = documentedSorted.filter((n) => !used.has(n));
const report = {
  used: usedSorted,
  documented: documentedSorted,
  missing,
  unused,
  counts: { used: usedSorted.length, documented: documentedSorted.length, missing: missing.length, unused: unused.length },
};

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`env-contract: used=${report.counts.used} documented=${report.counts.documented} missing=${missing.length} unused=${unused.length}`);
  for (const n of missing) console.log(`MISSING ${n}`);
  for (const n of unused) console.log(`UNUSED ${n}`);
}
process.exit(missing.length > 0 ? 1 : 0);
