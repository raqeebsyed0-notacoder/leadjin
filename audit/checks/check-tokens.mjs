// Token enforcement (D1): a colour literal or Tailwind palette class outside
// the token file fails this check. Run: node audit/checks/check-tokens.mjs [--json]
import fs from 'node:fs';
import path from 'node:path';

const APP = '/home/euphoria/euphoria-v2/work/leadjin/main-ci/app';
const SRC = path.join(APP, 'src');
const ALLOW_FILES = [
  'src/index.css',                       // the token source itself
  'src/utils/pdf.ts',                    // printed documents use --doc-* family
  'src/services/proposalRenderer.ts',
];
const ALLOW_PATH = [/\/landing\/animations\//];

const HEX = /#[0-9a-fA-F]{3,8}\b/g;
const RGB = /\brgba?\([^)]*\)/g;
const HSL = /\bhsla?\([^)]*\)/g;
const PALETTE = /\b(?:bg|text|border|ring|from|via|to|fill|stroke|decoration|shadow|outline|divide|placeholder|accent)-(?:slate|gray|grey|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/g;

const walk = (dir, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/node_modules|dist|\.git/.test(p)) walk(p, out); }
    else if (/\.(ts|tsx|css)$/.test(e.name) && !/\.test\.|\.spec\./.test(e.name)) out.push(p);
  }
  return out;
};

const files = walk(SRC);
const rows = [];
let total = 0;
for (const f of files) {
  const rel = path.relative(APP, f).split(path.sep).join('/');
  const allowed = ALLOW_FILES.includes(rel) || ALLOW_PATH.some(re => re.test(rel));
  if (allowed) continue;
  const lines = fs.readFileSync(f, 'utf8').split('\n');
  let n = 0;
  const hits = [];
  lines.forEach((line, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;          // comments are not styles
    for (const re of [HEX, RGB, HSL, PALETTE]) {
      const m = line.match(re);
      if (m) { n += m.length; hits.push(`${i + 1}: ${m.slice(0, 3).join(', ')}`); }
    }
  });
  if (n) { rows.push({ file: rel, count: n, sample: hits.slice(0, 3) }); total += n; }
}

rows.sort((a, b) => b.count - a.count);
console.log('token check — colour literals / palette classes outside the token file');
console.log('scanned:', files.length, 'files | offenders:', rows.length, '| total:', total);
for (const r of rows) console.log(`  ${String(r.count).padStart(4)}  ${r.file}   e.g. ${r.sample.join(' | ')}`);
const pass = total === 0;
console.log(pass ? 'RESULT: PASS' : 'RESULT: FAIL');
if (process.argv.includes('--json')) {
  const out = path.join(APP, '..', 'audit/checks/token-check.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), scanned: files.length, total, rows }, null, 1));
  console.log('wrote', out);
}
process.exitCode = pass ? 0 : 1;
