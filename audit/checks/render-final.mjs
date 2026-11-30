// Render-check the final report: no overflow, sections present, nothing broken.
import { createRequire } from 'node:module';
const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const { chromium } = require('playwright');
const F = 'file:///home/euphoria/euphoria-v2/work/leadjin/main-ci/audit/FINAL.html';
const b = await chromium.launch();
for (const vp of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  const p = await b.newPage({ viewport: vp });
  await p.goto(F, { waitUntil: 'load' });
  const r = await p.evaluate(() => ({
    title: document.title,
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    h1: document.querySelector('h1')?.textContent,
    sections: Array.from(document.querySelectorAll('h2')).map(h => h.textContent),
    rows: document.querySelectorAll('tbody tr').length,
    scores: Array.from(document.querySelectorAll('.card .n')).map(n => n.textContent),
  }));
  console.log(vp.width, JSON.stringify(r));
  await p.close();
}
await b.close();
