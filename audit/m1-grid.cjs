// M1 evidence gate — full grid, distinct-file check, drawer only <768, verified open.
const { chromium } = require('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/node_modules/playwright');
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { execFileSync } = require('child_process');

const BASE = 'http://127.0.0.1:3463';
const REPO = '/home/euphoria/euphoria-v2/work/leadjin/main-ci';
const OUT = path.join(REPO, 'audit/shots');
const DB = '/tmp/ljaudit/audit.db';
const WIDTHS = [375, 390, 768, 820, 980, 1024, 1280, 1920];
const VIEWS = ['autopilot', 'advanced', 'harvest', 'pipeline', 'analytics', 'settings'];
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const q = (s) => execFileSync('sqlite3', [DB, s]).toString();
const L = {
  pipeline: ['Pipeline', 'مسار المبيعات'], analytics: ['Analytics', 'التحليلات'],
  settings: ['Application Settings', 'إعدادات التطبيق'], campaign: ['Open campaign board', 'فتح لوحة الحملات'],
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const api = await browser.newContext();
  const reg = await api.request.post(BASE + '/api/auth/register', { data: { email: `m1_${Date.now()}@example.invalid`, password: process.env.AUDIT_PASS || `Audit${Date.now()}aA1!` } });
  const j = await reg.json();
  const token = j.token, uid = j.user && j.user.id;
  if (!token) { console.error('REGISTER FAIL'); process.exit(1); }
  q(`DELETE FROM leads WHERE user_id=${uid};`);
  const rows = [
    ['m1a', 'Noura Al-Otaibi', 'Najm Logistics', 'Logistics', 'NEW', 82, 'noura@najm.example', '2026-11-29'],
    ['m1b', 'Faisal Al-Harbi', 'Riyadh Industrial Group', 'Manufacturing', 'CONTACTED', 74, 'faisal@rig.example', '2026-11-27'],
    ['m1c', 'نورة العتيبي', 'شركة النخبة للتقنية', 'IT Services', 'REPLIED', 88, '', '2026-11-25'],
    ['m1d', 'Abdulrahman Mohammed Al-Sulaiman Al-Dossary', 'Saudi Advanced Industrial Technologies and Integrated Logistics Holding', 'Professional Services', 'MEETING', 91, 'a@saith.example', '2026-11-20'],
    ['m1e', 'Khalid Al-Zahrani', 'Dammam Port Services', 'Logistics', 'PROPOSAL', 96, 'k@dps.example', '2026-11-12'],
    ['m1f', 'Maha Al-Sudairy', 'Jeddah Facilities Co', 'Facilities Management', 'CLOSED', 99, 'm@jfc.example', '2026-11-02'],
    ['m1g', 'Sara Al-Ghamdi', 'Tamween Foods', 'Food & Beverage', 'NEW', 70, 's@t.example', '2026-11-28'],
    ['m1h', 'Sara Al-Ghamdi', 'Tamween Foods', 'Food & Beverage', 'NEW', 70, 's@t.example', '2026-11-28'],
  ];
  for (const [id, n, c, i, s, sc, mail, d] of rows) {
    q(`INSERT INTO leads (lead_id,name,company,industry,status,lead_score,email,user_id,created_at,stage_entered_at) VALUES ('${id}_${uid}','${n.replace(/'/g, "''")}','${c.replace(/'/g, "''")}','${i}','${s}',${sc},'${mail}',${uid},'${d}T09:00:00.000Z','${d} 09:00:00');`);
  }
  q(`INSERT INTO email_queue (lead_id,to_email,subject,body,status,user_id,created_at) VALUES ('m1a_${uid}','noura@najm.example','Quick intro','Hello','PENDING',${uid},'2026-11-30 07:00:00');`);
  console.log('fixture uid', uid, 'leads', q(`SELECT count(*) FROM leads WHERE user_id=${uid};`).trim());

  const clickLabel = (page, names) => page.evaluate((names) => {
    const bs = Array.from(document.querySelectorAll('button'));
    for (const n of names) { const b = bs.find(x => (x.getAttribute('aria-label') || '') === n); if (b) { b.click(); return n; } }
    return null;
  }, names);
  const openNav = async (page) => {
    if (await page.evaluate(() => !!document.querySelector('nav'))) return;
    await page.evaluate(() => {
      const b = Array.from(document.querySelectorAll('button')).find(x => /lucide-menu|lucide-panel-left/.test(x.innerHTML || '') || /menu|sidebar|drawer/i.test(x.getAttribute('aria-label') || ''));
      if (b) b.click();
    });
    await page.waitForTimeout(800);
  };
  const textHash = (page) => page.evaluate(() => {
    const t = document.body.innerText.replace(/\s+/g, ' ').slice(0, 8000);
    let h = 0; for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0;
    return String(h);
  });

  const results = [];
  const probe = async (page, name) => {
    await openNav(page);
    if (name !== 'autopilot') {
      const used = await clickLabel(page, L[name] || []);
      await page.waitForTimeout(1300);
      if (!used) return { err: 'nav-not-found' };
    }
    return {};
  };
  const capture = async (page, name, theme, width, dir) => {
    const f = path.join(OUT, `${name}_${theme}_${width}_${dir}.png`);
    await page.screenshot({ path: f });
    const ov = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    return { page: name, theme, width, dir, vp: path.relative(REPO, f), vpSha: sha(f), overflow: ov };
  };

  for (const theme of ['light', 'dark']) for (const dir of ['ltr', 'rtl']) for (const width of WIDTHS) {
    const height = width >= 1280 ? 900 : width >= 768 ? 1024 : 812;
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, locale: dir === 'rtl' ? 'ar-SA' : 'en-US' });
    await ctx.addInitScript((c) => {
      localStorage.setItem('leadjin_token', c.token); localStorage.setItem('leadjin_onboarded', 'true');
      localStorage.setItem('leadjin_theme', c.theme); localStorage.setItem('leadjin_lang', c.lang);
    }, { token, theme, lang: dir === 'rtl' ? 'ar' : 'en' });
    const page = await ctx.newPage();
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(2600);
    if (await page.locator('text=Set Up Your Company').count()) {
      const ins = await page.locator('form input').all();
      const v = ['Audit Co', 'B2B', 'a@b.invalid', '966500000000', 'https://e.invalid', 'Riyadh'];
      for (let i = 0; i < Math.min(ins.length, 6); i++) await ins[i].fill(v[i]).catch(() => {});
      await page.locator('form button[type="submit"]').first().click().catch(() => {});
      await page.waitForTimeout(2400);
    }
    let prev = await textHash(page);
    results.push({ ...(await capture(page, 'autopilot', theme, width, dir)), nav: 'home' });

    for (const name of ['advanced', 'harvest', 'pipeline', 'analytics', 'settings']) {
      await openNav(page);
      const used = await clickLabel(page, name === 'advanced' ? ['Advanced', 'متقدم'] : name === 'harvest' ? ['Harvest', 'اكتشف العملاء'] : L[name]);
      await page.waitForTimeout(1300);
      if (!used) { results.push({ page: name, theme, width, dir, err: 'nav-not-found' }); continue; }
      const h = await textHash(page);
      if (h === prev) { results.push({ page: name, theme, width, dir, err: 'view-unchanged' }); continue; }
      prev = h;
      results.push({ ...(await capture(page, name, theme, width, dir)), nav: used });
    }

    // campaign board — every width
    await openNav(page);
    const cUsed = await clickLabel(page, L.campaign);
    if (cUsed) {
      await page.waitForTimeout(1500);
      const modal = await page.evaluate(() => {
        const el = document.querySelector('[role="dialog"]');
        if (!el) return null; const b = el.getBoundingClientRect(); const cs = getComputedStyle(el);
        return { x: Math.round(b.x), right: Math.round(b.right), w: Math.round(b.width), z: cs.zIndex, bg: cs.backgroundColor };
      });
      if (modal) results.push({ ...(await capture(page, 'campaign', theme, width, dir)), modalBox: modal, nav: cUsed });
      else results.push({ page: 'campaign', theme, width, dir, err: 'modal-not-open' });
      await page.keyboard.press('Escape').catch(() => {}); await page.waitForTimeout(500);
    } else results.push({ page: 'campaign', theme, width, dir, err: 'pill-not-found' });

    // drawer — below 768 only, and it must provably be open
    if (width < 768) {
      await openNav(page);
      await clickLabel(page, L.pipeline); await page.waitForTimeout(1200);
      const opened = await page.evaluate(() => {
        const t = Array.from(document.querySelectorAll('p,span,div')).find(e => (e.innerText || '').trim() === 'Noura Al-Otaibi');
        if (!t) return false;
        let n = t;
        for (let i = 0; i < 6 && n.parentElement; i++) { n = n.parentElement; if (/cursor-pointer|rounded-2xl|glass/.test(n.className || '')) { n.click(); break; } }
        return true;
      });
      await page.waitForTimeout(1400);
      const isOpen = await page.evaluate(() => !!document.querySelector('[role="dialog"]') || /hidden|overflow-hidden/.test(document.body.className));
      if (opened && isOpen) results.push({ ...(await capture(page, 'drawer', theme, width, dir)), nav: 'dialog' });
      else results.push({ page: 'drawer', theme, width, dir, err: opened ? 'drawer-not-open' : 'no-lead-card' });
    }
    await ctx.close();
    console.log('done', theme, dir, width);
  }

  // distinct-file check: one format only here, so any shared hash is a real collision
  const by = {};
  for (const r of results) if (r.vpSha) (by[r.vpSha] = by[r.vpSha] || []).push(`${r.page}/${r.theme}/${r.width}/${r.dir}`);
  const dupes = Object.entries(by).filter(([, v]) => v.length > 1);
  const out = { at: new Date().toISOString(), widths: WIDTHS, results, dupes };
  fs.writeFileSync(path.join(REPO, 'audit/m1-grid.json'), JSON.stringify(out, null, 1));
  const errs = results.filter(r => r.err).length;
  console.log(`CELLS ${results.length} IMAGES ${results.filter(r => r.vpSha).length} ERRORS ${errs} DUPES ${dupes.length}`);
  for (const [h, cells] of dupes) console.log('DUP', h.slice(0, 12), cells.join(' , '));
  if (dupes.length) process.exitCode = 1;
  await browser.close();
})();
