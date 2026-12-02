// M5 acceptance: no fabricated values in displayed data.
// Fails if the removed fabrications reappear, and classifies every remaining Math.random().
import fs from 'node:fs';
import path from 'node:path';

const SRC = '/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/src';
const FORBIDDEN = [
  { re: /Initial outreach sent/g, why: 'fabricated activity text (D-05)' },
  { re: /Math\.floor\(Math\.random\(\)\s*\*\s*5000\)/, why: 'fabricated lead value (D-04)' },
  { re: /Math\.floor\(Math\.random\(\)\s*\*\s*10\)/, why: 'fabricated daysInStage (D-04)' },
  { re: /daysInStage:\s*l\.daysInStage\s*\|\|/, why: 'invented fallback for daysInStage (D-04)' },
  { re: /value:\s*l\.value\s*\|\|/, why: 'invented fallback for value (D-04)' },
];
// A Math.random() is acceptable only when it generates an identifier, a delay, or animation jitter.
const ALLOW = [
  { re: /toString\(36\)|toString\(16\)|join\(''\)/, kind: 'identifier' },
  { re: /setTimeout|delay|jitter|sleep/i, kind: 'timing' },
  { re: /^\.\/landing\/animations\//, kind: 'animation' },
];

const walk = (dir, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/node_modules|dist/.test(p)) walk(p, out); }
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
};

const files = walk(SRC);
const failures = [];
const randoms = [];

for (const f of files) {
  const rel = '.' + f.slice(f.replace(/\\/g, '/').lastIndexOf('/src/') + 4);
  const lines = fs.readFileSync(f, 'utf8').split('\n');
  lines.forEach((line, i) => {
    for (const rule of FORBIDDEN) if (rule.re.test(line) && !/^\s*(\/\/|\*)/.test(line)) {
      failures.push({ file: rel, line: i + 1, why: rule.why, text: line.trim().slice(0, 90) });
    }
    if (/Math\.random\(\)/.test(line) && !/^\s*(\/\/|\*)/.test(line)) {
      const window = lines.slice(Math.max(0, i - 3), i + 3).join(' ');
      const allowed = ALLOW.find(a => a.re.test(window) || a.re.test(rel));
      randoms.push({ file: rel, line: i + 1, allowed: allowed ? allowed.kind : null, text: line.trim().slice(0, 80) });
    }
  });
}

const unexplained = randoms.filter(r => !r.allowed);
console.log('files scanned:', files.length);
console.log('forbidden patterns found:', failures.length);
for (const f of failures) console.log(`  FAIL ${f.file}:${f.line} ${f.why} :: ${f.text}`);
console.log('Math.random sites:', randoms.length, '| classified', randoms.filter(r => r.allowed).length, '| unexplained', unexplained.length);
for (const r of randoms) console.log(`  ${r.allowed ? 'ok  ' : 'FAIL'} ${r.file}:${r.line} [${r.allowed || 'unclassified'}] ${r.text}`);
const ok = failures.length === 0 && unexplained.length === 0;
console.log(ok ? 'RESULT: PASS' : 'RESULT: FAIL');
process.exitCode = ok ? 0 : 1;
