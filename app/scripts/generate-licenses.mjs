#!/usr/bin/env node
/**
 * generate-licenses.mjs — build the open-source notice for LEADJIN.
 *
 * Reads app/package.json "dependencies" (the runtime dependency manifest) and
 * the installed copies under node_modules, then writes:
 *   - LICENSES.md                        human-readable notice (Hermes MIT + per-dependency texts)
 *   - src/licensing/licenses.generated.ts data module the LicencesPage renders
 *
 * Run from app/:  node scripts/generate-licenses.mjs
 * Never edit the outputs by hand — regenerate after any dependency change.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '..');
const PKG_PATH = path.join(APP_DIR, 'package.json');
const NODE_MODULES = path.join(APP_DIR, 'node_modules');
const MD_OUT = path.join(APP_DIR, 'LICENSES.md');
const TS_OUT = path.join(APP_DIR, 'src/licensing/licenses.generated.ts');

const LICENSE_FILES = [
  'LICENSE',
  'LICENSE.md',
  'LICENSE.txt',
  'LICENSE-MIT',
  'LICENSE-APACHE',
  'LICENSE-MIT.txt',
  'license',
  'copying',
];

// Puppeteer ships no LICENSE file in its npm tarball. Every other dependency does.
// The fallback is the real Apache-2.0 text taken from an installed Apache-2.0
// package, not a reconstruction.
function canonicalApacheText() {
  for (const rel of ['node_modules/@google/genai/LICENSE', 'node_modules/googleapis/LICENSE']) {
    const fp = path.join(APP_DIR, rel);
    try {
      if (fs.statSync(fp).isFile()) return fs.readFileSync(fp, 'utf8').trim();
    } catch {
      /* try the next candidate */
    }
  }
  return '';
}

const CANONICAL_APACHE = canonicalApacheText();

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function findLicenseFile(dir) {
  for (const name of LICENSE_FILES) {
    const p = path.join(dir, name);
    try {
      if (fs.statSync(p).isFile()) return { name, text: fs.readFileSync(p, 'utf8') };
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function authorLabel(author) {
  if (!author) return '';
  if (typeof author === 'string') return author;
  if (typeof author === 'object') {
    const name = author.name || author.email || '';
    const url = author.url || author.website || '';
    return url ? `${name} (${url})` : name;
  }
  return String(author);
}

// The copyright block: from the first "Copyright" line to the first blank line,
// with continuation "(c)" lines folded in (jspdf lists two holders on separate lines).
function copyrightBlock(text) {
  const out = [];
  let started = false;
  for (const line of text.split(/\r?\n/)) {
    if (!started) {
      if (/^\s*copyright/i.test(line)) {
        started = true;
        out.push(line.trim());
      }
      continue;
    }
    if (!line.trim()) break;
    out.push(line.trim());
    if (out.join(' ').length > 600) break;
  }
  return out.join(' ');
}

function normalizeLicense(spdx) {
  return String(spdx || '').trim() || 'UNKNOWN';
}

function collectDependency(name) {
  const dir = path.join(NODE_MODULES, name);
  let pj;
  try {
    pj = readJson(path.join(dir, 'package.json'));
  } catch {
    return {
      name,
      version: 'not installed',
      license: 'UNKNOWN',
      licenseFile: null,
      copyright: '',
      text: '',
      textSource: 'missing',
      note: 'No installed package metadata found for this dependency.',
    };
  }

  const lic = findLicenseFile(dir);
  const license = normalizeLicense(pj.license);
  const author = authorLabel(pj.author) || authorLabel(pj.contributors?.[0]) || '';
  // Prefer a real copyright block from the licence file. Apache-2.0 texts carry no
  // per-package copyright header — the "copyright" lines inside them are licence
  // boilerplate — so those attribute via the package author instead.
  const block = lic ? copyrightBlock(lic.text) : '';
  const blockUsable =
    Boolean(block) &&
    license !== 'Apache-2.0' &&
    !/copyright owner or entity|copyright notice that is included/i.test(block);
  const copyright = blockUsable ? block : author;
  const text = lic ? lic.text.trim() : license === 'Apache-2.0' ? CANONICAL_APACHE : '';

  return {
    name,
    version: pj.version || 'unknown',
    license,
    licenseFile: lic ? lic.name : null,
    copyright,
    text,
    textSource: lic ? 'license-file' : text ? 'canonical' : 'missing',
    note: lic
      ? ''
      : text
        ? 'The package ships no LICENSE file; the canonical Apache-2.0 text is used.'
        : 'The package ships no LICENSE file and no canonical text is available.',
  };
}

const pkg = readJson(PKG_PATH);
const declared = Object.keys(pkg.dependencies || {});
const dependencies = declared.map(collectDependency);
const generatedAt = new Date().toISOString();

// ───────────────────────────── Hermes Agent notice ─────────────────────────────
const HERMES_TEXT = `MIT License
Copyright (c) 2025 Nous Research

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const HERMES = {
  name: 'Hermes Agent',
  license: 'MIT',
  copyright: 'Copyright (c) 2025 Nous Research',
  url: 'https://github.com/NousResearch/hermes-agent',
  text: HERMES_TEXT,
  coveredPaths: ['app/', 'app/workers/whatsapp-bridge'],
  note: 'LEADJIN copies application code and the WhatsApp bridge from Hermes Agent. The Hermes Agent MIT licence therefore covers both app/ and app/workers/whatsapp-bridge.',
  credentialsNote:
    "Third-party credentials: the MIT licence applies to Hermes Agent source code. It does not grant permission to reuse Nous Research's registered Google Cloud OAuth client credentials. LEADJIN does not use or redistribute those credentials.",
};

// ───────────────────────────────── LICENSES.md ─────────────────────────────────
const md = [];
md.push('# LEADJIN — Open-source licences', '');
md.push(`Generated ${generatedAt} by \`app/scripts/generate-licenses.mjs\` from \`app/package.json\` and the installed \`node_modules\` tree.`, '');
md.push('This file is generated. Do not edit it by hand: change a dependency, then run `npm run licenses:generate`.', '');
md.push('');
md.push('---', '');
md.push('## Hermes Agent — MIT', '');
md.push(`**${HERMES.name}** · ${HERMES.license} · ${HERMES.copyright}`, '');
md.push(`Source: ${HERMES.url}`, '');
md.push('');
md.push(HERMES.note, '');
md.push('**Licence text:**', '');
md.push('```', HERMES.text, '```', '');
md.push(`> ${HERMES.credentialsNote}`, '');
md.push('');
md.push('---', '');
md.push(`## Runtime dependencies — ${dependencies.length}`, '');
md.push('Every direct runtime dependency declared in `app/package.json`, with the licence and copyright from its installed `node_modules` copy.', '');
md.push('');
md.push('| # | Package | Version | Licence | Copyright | Licence file |');
md.push('|---|---|---|---|---|---|');
dependencies.forEach((d, i) => {
  const cell = (v) => String(v || '—').replace(/\|/g, '\\|');
  let copyrightCell = cell(d.copyright);
  if (copyrightCell.length > 150) copyrightCell = copyrightCell.slice(0, 147) + '…';
  md.push(`| ${i + 1} | ${cell(d.name)} | ${cell(d.version)} | ${cell(d.license)} | ${copyrightCell} | ${cell(d.licenseFile)} |`);
});
md.push('');
md.push('## Licence texts', '');
md.push('');
for (const d of dependencies) {
  md.push(`### ${d.name}@${d.version} — ${d.license}`, '');
  if (d.copyright) md.push(`Copyright: ${d.copyright}`, '');
  if (d.note) md.push(`> ${d.note}`, '');
  md.push('```', d.text || '(no licence text available)', '```', '');
}
md.push('---', '');
md.push('## Notes', '');
md.push('- Counts are direct runtime dependencies from `app/package.json`. Transitive dependencies are not enumerated here.', '');
md.push('- Packages without a bundled LICENSE file use the canonical Apache-2.0 text (see their note).', '');
md.push('- The Hermes Agent notice covers `app/` and `app/workers/whatsapp-bridge`. The bridge also declares its own dependencies in `app/workers/whatsapp-bridge/package.json`; they are governed by that manifest, and the bridge code is covered by the Hermes Agent MIT notice.', '');
md.push('- LEADJIN is an independent product. It is not endorsed by, sponsored by, or affiliated with any project listed above.', '');
md.push('');

fs.mkdirSync(path.dirname(TS_OUT), { recursive: true });
fs.writeFileSync(MD_OUT, md.join('\n'));

// ─────────────────────────── licenses.generated.ts ───────────────────────────
const ts = [];
ts.push('/**');
ts.push(' * GENERATED FILE — DO NOT EDIT BY HAND.');
ts.push(' *');
ts.push(' * Generated by app/scripts/generate-licenses.mjs from app/package.json and the');
ts.push(' * installed node_modules tree. Regenerate with: npm run licenses:generate');
ts.push(` * Generated at: ${generatedAt}`);
ts.push(' */');
ts.push('');
ts.push('export interface LicenseEntry {');
ts.push('  name: string;');
ts.push('  version: string;');
ts.push('  license: string;');
ts.push('  licenseFile: string | null;');
ts.push('  copyright: string;');
ts.push('  text: string;');
ts.push('  textSource: "license-file" | "canonical" | "missing";');
ts.push('  note: string;');
ts.push('}');
ts.push('');
ts.push('export interface HermesNotice {');
ts.push('  name: string;');
ts.push('  license: string;');
ts.push('  copyright: string;');
ts.push('  url: string;');
ts.push('  text: string;');
ts.push('  coveredPaths: string[];');
ts.push('  note: string;');
ts.push('  credentialsNote: string;');
ts.push('}');
ts.push('');
ts.push('export const HERMES_NOTICE: HermesNotice = ' + JSON.stringify(HERMES, null, 2) + ';');
ts.push('');
ts.push(`export const runtimeDependencyCount = ${dependencies.length};`);
ts.push('');
ts.push('export const runtimeDependencies: LicenseEntry[] = ' + JSON.stringify(dependencies, null, 2) + ';');
ts.push('');
ts.push(`export const LICENSES_GENERATED_AT = ${JSON.stringify(generatedAt)};`);
ts.push('');

fs.writeFileSync(TS_OUT, ts.join('\n'));

console.log(`Licences: ${dependencies.length} runtime dependencies`);
console.log(`  ${MD_OUT} (${fs.statSync(MD_OUT).size} bytes)`);
console.log(`  ${TS_OUT} (${fs.statSync(TS_OUT).size} bytes)`);
const missing = dependencies.filter((d) => d.textSource === 'missing');
if (missing.length) {
  console.log(`WARNING: no licence text for: ${missing.map((m) => m.name).join(', ')}`);
  process.exitCode = 1;
}