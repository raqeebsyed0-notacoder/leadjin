#!/usr/bin/env node
/**
 * check-test-wiring.mjs — fail if any test file is not run by any suite.
 *
 * The default vitest config carries an explicit `include` list, so a new
 * test file that nobody adds to a list is silently never run (that is how
 * tests/pdpl-basis-purpose.test.ts went missing). This check closes the
 * trap: it enumerates every tests/**\/*.test.ts(x) file and verifies each
 * one is named in — or matched by a glob in — the include list of the
 * default config or of the config referenced by any npm script matching
 * `test:*`. Any file left over is reported as ORPHAN and the process
 * exits 1, so `npm run test:isolated` (which runs this first) breaks
 * instead of hiding the gap.
 *
 * Usage: node scripts/check-test-wiring.mjs [defaultConfigPath]
 * The optional argument overrides the default config path (used to prove
 * the check can fail against a copy with one entry removed).
 * Read-only, Node stdlib only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaultConfig = process.argv[2]
  ? path.resolve(appRoot, process.argv[2])
  : path.join(appRoot, 'vitest.config.ts');

function includePatterns(configPath) {
  if (!fs.existsSync(configPath)) {
    console.error(`WARN missing config ${path.relative(appRoot, configPath)}`);
    return [];
  }
  const text = fs.readFileSync(configPath, 'utf8');
  if (configPath.endsWith('.json')) {
    try {
      const data = JSON.parse(text);
      const inc = data?.test?.include;
      return Array.isArray(inc) ? inc.filter((x) => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }
  const patterns = [];
  // Only the default export's include list counts: vitest.config.ts also
  // carries a second exported config (isolatedTestConfig) whose list must
  // not mask a removal from the default list.
  let scope = text;
  const defAt = text.indexOf('export default');
  if (defAt >= 0) {
    const after = text.slice(defAt);
    const nextExport = after.slice(1).search(/\n\s*export\s+(const|function|class)\s/);
    scope = nextExport >= 0 ? after.slice(0, nextExport + 1) : after;
  }
  const re = /include\s*:\s*\[([\s\S]*?)\]/g;
  let m;
  while ((m = re.exec(scope)) !== null) {
    const block = m[1]
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, ''))
      .join('\n');
    for (const q of block.matchAll(/['"]([^'"]+)['"]/g)) patterns.push(q[1]);
  }
  return patterns;
}

function globToRegExp(glob) {
  let out = '^';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') { out += '(?:.*/)?'; i += 2; }
        else { out += '.*'; i += 1; }
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(out + '$');
}

function collectTestFiles(dir, base, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectTestFiles(full, base, out);
    else if (/\.test\.tsx?$/.test(entry.name)) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

// Configs in scope: the default config plus every --config referenced by
// an npm script matching `test:*` (test:separate's members are test:*
// scripts themselves, so they are covered by the same scan).
const configs = new Set([defaultConfig]);
const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
  if (!name.startsWith('test:') || typeof cmd !== 'string') continue;
  for (const m of cmd.matchAll(/--config\s+(\S+)/g)) configs.add(path.resolve(appRoot, m[1]));
}

const patterns = [...new Set([...configs].flatMap(includePatterns))];
const matchers = patterns.map(globToRegExp);
const files = collectTestFiles(path.join(appRoot, 'tests'), appRoot, []).sort();
const orphans = files.filter((f) => !matchers.some((re) => re.test(f)));

if (orphans.length > 0) {
  for (const f of orphans) console.log(`ORPHAN ${f}`);
  console.log(`test-wiring: ${orphans.length} unwired test file(s) of ${files.length}`);
  process.exit(1);
}
console.log(`test-wiring: all ${files.length} test files wired (${configs.size} configs)`);
