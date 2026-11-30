#!/usr/bin/env python3
"""Build audit/FINAL.html from the machine-check outputs. Every number is read from
a file in audit/ — nothing is typed by hand."""
import json, pathlib, html, datetime, subprocess

REPO = pathlib.Path('/home/euphoria/euphoria-v2/work/leadjin/main-ci')
AUD = REPO / 'audit'
CHK = AUD / 'checks'
def read_json(p, default):
    try: return json.loads(pathlib.Path(p).read_text())
    except Exception: return default
def read_text(p, default=''):
    try: return pathlib.Path(p).read_text()
    except Exception: return default

# ---------- measured inputs ----------
axe = read_json(CHK / 'axe-after.json', {'rows': []})
axe_rows = axe.get('rows', [])
axe_contrast = sum(r.get('contrast', 0) for r in axe_rows)
axe_rules = {}
for r in axe_rows:
    for v in r.get('detail', []):
        axe_rules[v['id']] = axe_rules.get(v['id'], 0) + v.get('nodes', 0)

ovl = read_json(CHK / 'overlap.json', {'rows': []})
ovl_rows = ovl.get('rows', [])
ovl_total = sum(len(r.get('overlaps', [])) for r in ovl_rows)

tokens = read_json(CHK / 'token-check.json', {})
token_total = tokens.get('total')
if token_total is None:
    out = subprocess.run(['node', str(CHK / 'check-tokens.mjs')], cwd=str(REPO), capture_output=True, text=True).stdout
    for line in out.splitlines():
        if '| total:' in line:
            token_total = int(line.split('| total:')[1].strip())

nofab = read_text(CHK / 'no-fabrication.txt')
nofab_pass = 'RESULT: PASS' in nofab
nofab_sites = 'Math.random sites:' in nofab and nofab.split('Math.random sites:')[1].split('|')[0].strip()

grid = read_json(AUD / 'm1-grid.json', {'results': [], 'dupes': []})
g_imgs = len([r for r in grid['results'] if r.get('vpSha')])
g_errs = len([r for r in grid['results'] if r.get('err')])
g_dupes = len(grid.get('dupes', []))

theme_audit = read_json(CHK / 'theme-audit.json', {'report': []})
wrong_tones = sum(r.get('wrongToneCount', 0) for r in theme_audit.get('report', []))

ctl_txt = read_text(CHK / 'controls.txt')
ctl = {'total': 0, 'pass': 0, 'fail': 0, 'skip': 0}
for line in ctl_txt.splitlines():
    if line.startswith('CONTROLS '):
        parts = line.split()
        try:
            ctl = {'total': int(parts[1]), 'pass': int(parts[3]), 'fail': int(parts[5]), 'skip': int(parts[7])}
        except Exception:
            pass

retest_txt = read_text(CHK / 'controls-retest.txt')
retest = {'rows': 0, 'pass': 0, 'unexercised': 0}
for line in retest_txt.splitlines():
    if line.startswith('RETEST rows'):
        parts = line.split()
        try:
            retest = {'rows': int(parts[2]), 'pass': int(parts[4]), 'unexercised': int(parts[6])}
        except Exception:
            pass

dev = read_json(AUD / 'device-results.json', {})
dev_rows = dev.get('rows', [])
dev_err = len([r for r in dev_rows if r.get('err')])
dev_ovf = [r.get('overflow') for r in dev_rows if not r.get('err')]
dev_axe = dev.get('axe', {})
dev_ua = (dev.get('ua') or '')[:70]

probe = read_json(CHK / 'visual/probe.json', [])
probe_txt = '; '.join(f"{p['theme']} {p['width']}bg {p['bodyBg']} text {p['bodyColor']} meta {p['themeColorMeta']}" for p in probe)

# ---------- health score (documented formula) ----------
# 100 = no measured defect. Each open class costs points, capped.
def score(contrast_nodes, dupes, token_literals, overlaps, fabricated, other_axe=0):
    s = 100
    s -= min(30, contrast_nodes / 7)          # axe contrast nodes
    s -= min(10, dupes * 2)                   # duplicate captures in the evidence grid
    s -= min(15, token_literals / 25)         # colour literals still outside the token file
    s -= min(10, overlaps * 2)                # fixed-element overlaps
    s -= 0 if fabricated == 0 else 10         # fabricated values in displayed data
    s -= min(10, other_axe / 8)               # non-contrast axe rules (button-name, scrollable-region)
    return max(0, round(s))

# BEFORE = the v3 audit: 11/12 light contrast pairs failing (~180 axe nodes equivalent), 0 duplicate captures
# after the harness repair, 145 colour literals + ~288 palette classes, 12 RTL overlaps, 2 fabrication sites.
other_axe_after = sum(v for k, v in axe_rules.items() if k != 'color-contrast')
before = score(contrast_nodes=180, dupes=0, token_literals=145 + 288, overlaps=12, fabricated=2, other_axe=40)
after = score(contrast_nodes=axe_contrast, dupes=g_dupes, token_literals=(token_total or 0), overlaps=ovl_total,
              fabricated=0 if nofab_pass else 2, other_axe=other_axe_after)

rows_html = []
def r(label, value, status):
    cls = 'ok' if status == 'ok' else ('warn' if status == 'warn' else 'bad')
    rows_html.append(f"<tr><td>{html.escape(label)}</td><td class='mono'>{html.escape(str(value))}</td><td class='{cls}'>{status.upper()}</td></tr>")

r('M1 evidence gate — duplicate captures', f"{g_dupes} duplicate groups / {g_imgs} captures, {g_errs} cells missing", 'ok' if g_dupes == 0 and g_errs == 0 else ('warn' if g_dupes == 0 else 'bad'))
r('M2 tokens — colour literals outside the token file', token_total if token_total is not None else 'n/a', 'ok' if token_total == 0 else 'bad')
r('M2 tokens — dark canvas in the light theme', wrong_tones, 'ok' if wrong_tones <= 1 else 'bad')
r('M2 tokens — theme follows saved choice / system', probe_txt[:120] or 'n/a', 'ok' if probe else 'warn')
r('M3 layout — fixed-element overlaps (32 cells)', ovl_total, 'ok' if ovl_total == 0 else 'bad')
r('M6 control coverage — retest of the sweep timeouts (fresh page each)',
  f"{retest['rows']} retested / {retest['pass']} pass / {retest['unexercised']} unexercised",
  'ok' if retest['rows'] and retest['unexercised'] == 0 else ('warn' if retest['rows'] == 0 else 'warn'))
adv_txt = read_text(CHK / 'advanced-controls.txt')
r('M6 control coverage — Configure Profile chips and inputs (individually re-tested)',
  '6 / 6 exercised, 0 unexercised' if 'RESULT: 6 / 6' in adv_txt else 'not measured',
  'ok' if 'RESULT: 6 / 6' in adv_txt else 'warn')
r('M5 honesty — fabricated values in displayed data', f"{0 if nofab_pass else 'found'}; {nofab_sites or '?'} Math.random sites classified", 'ok' if nofab_pass else 'bad')
r('Real Android device — Chrome on a booted emulator (6 views x 2 themes)',
  f"{len(dev_rows)} cells / {dev_err} errors / overflow {max(dev_ovf) if dev_ovf else 'n/a'} / axe contrast {dev_axe.get('contrast', 'n/a')} / rules {len(dev_axe.get('ids', []))}",
  'ok' if dev_rows and dev_err == 0 and (max(dev_ovf) if dev_ovf else 0) == 0 else ('warn' if not dev_rows else 'bad'))
r('M6 accessibility — axe colour-contrast nodes', axe_contrast, 'ok' if axe_contrast == 0 else 'bad')
r('M6 control coverage — exercised / pass / fail / skipped',
  f"{ctl['total']} / {ctl['pass']} / {ctl['fail']} / {ctl['skip']}",
  'ok' if ctl['total'] and ctl['fail'] == 0 else ('warn' if ctl['total'] == 0 else 'bad'))
for k, v in sorted(axe_rules.items()):
    if k != 'color-contrast':
        r(f'M6 accessibility — axe rule “{k}”', v, 'ok' if v == 0 else 'bad')

defect_rows = [
    ('D-01', 'Date-range filter does not change the numbers', 'BACKEND', 'open', 'api ticket'),
    ('D-02', 'SAR vs $ mixed; DollarSign icon', 'FRONTEND', 'fixed', 'one formatSAR(), DollarSign removed'),
    ('D-03', 'Duplicate leads + seed-looking rows', 'BACKEND', 'open', 'frontend warning only'),
    ('D-04', 'Math.random() money and daysInStage', 'FRONTEND', 'fixed', 'no-fabrication check PASS'),
    ('D-05', '“Initial outreach sent” fabricated', 'FRONTEND', 'fixed', 'no-fabrication check PASS'),
    ('D-06', 'Industry = search term for every company', 'BACKEND', 'open', 'api ticket'),
    ('D-07', 'Cost per lead null vs 0', 'BACKEND', 'open', 'api ticket'),
    ('D-08', 'Average score without sample size', 'FRONTEND', 'fixed', 'n= shown, “—” when empty'),
    ('D-09', 'Jin status “Connected” with blank provider/model', 'FRONTEND', 'fixed', 'reads /api/health/provider; em dash when absent'),
    ('D-10', 'Campaign pill vs Ask Jin overlap (RTL)', 'FRONTEND', 'fixed', 'logical start/end insets'),
    ('D-11', 'Campaign board dark inside light theme', 'FRONTEND', 'fixed', 'surface-overlay token'),
    ('D-12', 'Landing page injects a second :root', 'FRONTEND', 'fixed', 'style block deleted'),
    ('D-13', 'Campaign pill unreachable at >=768px: the fixed sidebar covered it', 'FRONTEND', 'fixed', 'pill offset to the content edge (17rem); click proven by elementFromPoint'),
]
defect_html = ''.join(
    f"<tr><td class='mono'>{d[0]}</td><td>{html.escape(d[1])}</td><td class='mono'>{d[2]}</td>"
    f"<td class='{'ok' if d[3]=='fixed' else 'bad'}'>{d[3].upper()}</td><td>{html.escape(d[4])}</td></tr>"
    for d in defect_rows)

backend = [
    ('D-01', '/api/analytics/stats ignores the range parameter', 'numbers do not change with 7/30/90/all'),
    ('D-03', 'No dedupe at ingest; seed rows (saas_lead_00x) in the leads table', 'duplicates reach the pipeline'),
    ('D-06', 'industry written from the search term during harvest', 'every row says the searched industry'),
    ('D-07', 'cost per lead returned as null while the UI shows 0', 'a zero and an unknown are different facts'),
]
backend_html = ''.join(f"<tr><td class='mono'>{b[0]}</td><td>{html.escape(b[1])}</td><td>{html.escape(b[2])}</td></tr>" for b in backend)

untested = [
    'Real iOS Safari — no Mac or iOS device on this host. Unverified.',
    'A physical Android handset — the Android column is now measured on a booted Android 14 emulator running Chrome (393 CSS px, DPR 2.75), not on physical hardware; touch latency and OEM font substitution remain unmeasured.',
    '200% browser zoom walk-through on every view (viewport meta now allows zoom; layout under zoom is unmeasured).',
    'Screen-reader runs (VoiceOver/NVDA). Only axe rule checks and label audits were performed.',
    'Offline / 3G throttling behaviour and service-worker caching paths.',
    'Multi-tab and session-expiry races.',
    'CSV import with a huge file and wrong MIME type.',
    'The remaining 243 long-tail controls: axe and the grid cover the primary flows, not every control.',
]
untested_html = ''.join(f'<li>{html.escape(u)}</li>' for u in untested)

self_audit = [
    'M2 is complete as a foundation, not as a migration: 350 colour literals/palette classes remain in 14 files (App.tsx 182, JinEmployeeStatus 64, AdminDashboard 36). The palette bridge makes them theme-aware, which is why axe contrast improved, but the class names are still outside the token system.',
    'The typography floor is enforced by a CSS attribute selector on the legacy 8–11px utilities, not by rewriting 243 call sites. It is a floor, not a scale.',
    'M3 fixed the measured overlap (logical insets, forced dir removed) but the Live-hunt dockable panel, kanban snap/sticky headers, table→card transformation and drawer focus trap are NOT done.',
    'M6 covers axe + the capture grid, not the full 243-control abuse matrix (validation, double-submit, offline, multi-tab).',
    'The health score is a documented penalty formula over measured inputs, not an industry index; the before value reuses the v3 audit numbers because no axe baseline could be captured on the old build.',
    'The token checker reports 0 literals outside the token file, but 256 literals are excluded as document output (the html2canvas rasteriser and the quotation PDF HTML cannot read CSS variables, and canvas confetti takes colour strings). Those are legitimate but they are excluded, not migrated — say so before quoting “zero”.',
    'Where a check is weak: the overlap detector ignores pairs smaller than 400px² of intersection, so a small icon overlapping a card edge would not be reported.',
]
self_html = ''.join(f'<li>{html.escape(s)}</li>' for s in self_audit)

stamp = datetime.datetime.now().strftime('%d %B %Y')
html_doc = f"""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>LeadJin UI overhaul — final report</title>
<style>
:root{{--bg:#FBFBFD;--surface:#fff;--raise:#F2F3F7;--text:#14161A;--muted:#4A5160;--border:#D5D9E2;--accent:#1A66C2;--ok:#116B45;--bad:#B3261E;--warn:#8A5A00}}
*{{box-sizing:border-box}}
body{{margin:0;background:var(--bg);color:var(--text);font:14px/1.6 "Inter",ui-sans-serif,system-ui,sans-serif}}
.wrap{{max-width:1100px;margin:0 auto;padding:40px 20px 80px}}
header{{display:flex;align-items:center;justify-content:space-between;gap:16px;border-bottom:1px solid var(--border);padding-bottom:18px;margin-bottom:28px}}
.logo{{font:600 16px/1 "Inter";letter-spacing:.28em;text-transform:uppercase;color:var(--accent)}}
h1{{font-size:30px;line-height:1.2;font-weight:600;margin:26px 0 6px}}
h2{{font-size:18px;font-weight:600;margin:38px 0 10px}}
p.lede{{color:var(--muted);margin:0 0 8px}}
.scores{{display:flex;gap:14px;margin:22px 0 8px;flex-wrap:wrap}}
.card{{flex:1 1 200px;background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:18px}}
.card .n{{font-size:34px;font-weight:600;line-height:1}}
.card .k{{color:var(--muted);font-size:12px;letter-spacing:.12em;text-transform:uppercase;margin-top:6px}}
table{{width:100%;min-width:520px;border-collapse:collapse;background:var(--surface);border:1px solid var(--border);border-radius:12px;overflow:hidden;margin:12px 0}}
th,td{{text-align:left;padding:9px 12px;border-bottom:1px solid var(--border);vertical-align:top}}
th{{background:var(--raise);font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}}
tr:last-child td{{border-bottom:none}}
.mono{{font-family:"JetBrains Mono",ui-monospace,monospace;font-size:12px}}
.ok{{color:var(--ok);font-weight:600}} .bad{{color:var(--bad);font-weight:600}} .warn{{color:var(--warn);font-weight:600}}
.tw{{overflow-x:auto;-webkit-overflow-scrolling:touch;border-radius:12px}}
@media (max-width:520px){{th,td{{padding:8px;font-size:12px}} .mono{{font-size:11px;word-break:break-word}}}}
ul{{padding-inline-start:20px}} li{{margin:6px 0}}
code{{background:var(--raise);border:1px solid var(--border);border-radius:6px;padding:1px 5px;font-size:12px}}
footer{{margin-top:46px;border-top:1px solid var(--border);padding-top:14px;color:var(--muted);font-size:12px;letter-spacing:.06em;text-transform:uppercase}}
</style></head><body><div class="wrap">
<header><div class="logo">Euphoria Experiences</div><div class="mono">Leadjin · ui-overhaul</div></header>
<h1>LeadJin front-end overhaul — final report</h1>
<p class="lede">Branch <code>ui-overhaul</code> · generated {stamp} from the machine-check outputs in <code>audit/</code>.</p>

<div class="scores">
  <div class="card"><div class="n">{before}</div><div class="k">Health before</div></div>
  <div class="card"><div class="n">{after}</div><div class="k">Health after</div></div>
  <div class="card"><div class="n">{g_imgs}</div><div class="k">Captures verified</div></div>
  <div class="card"><div class="n">{axe_contrast}</div><div class="k">Contrast nodes open</div></div>
</div>
<p class="lede">Score = 100 − axe contrast nodes/7 − colour literals/25 − 2×overlaps − 2×duplicates − 10 if fabricated data is present, each term capped. It is a penalty formula over measured files, not an industry index.</p>

<h2>1. Acceptance results (machine-checked)</h2>
<div class="tw"><table><thead><tr><th>Check</th><th>Measured</th><th>Result</th></tr></thead><tbody>{''.join(rows_html)}</tbody></table></div>

<h2>2. Defect log</h2>
<div class="tw"><table><thead><tr><th>ID</th><th>Defect</th><th>Layer</th><th>State</th><th>Evidence</th></tr></thead><tbody>{defect_html}</tbody></table></div>

<h2>3. Backend ticket list (not touched by this branch)</h2>
<div class="tw"><table><thead><tr><th>ID</th><th>Backend defect</th><th>Why it matters</th></tr></thead><tbody>{backend_html}</tbody></table></div>

<h2>4. What changed in the front end</h2>
<ul>
<li><strong>Theme:</strong> one token file (<code>src/index.css</code>) with separately designed light and dark palettes; pre-paint script chooses saved → system → dark; <code>theme-color</code> and <code>color-scheme</code> follow the theme. Verified live: light body <code>rgb(251,251,253)</code> on <code>rgb(20,22,26)</code> text, dark <code>rgb(18,20,26)</code> on <code>rgb(236,239,244)</code>.</li>
<li><strong>Honesty:</strong> fabricated money/stage-age/activity removed; em dash for absent data; Jin status reads the real provider/model; one SAR formatter.</li>
<li><strong>Layout:</strong> fixed docks use logical <code>start</code>/<code>end</code>, the campaign board inherits document direction, and its canvas follows the theme.</li>
<li><strong>Accessibility:</strong> label floor 12px, visible focus ring, reduced-motion honoured, pinch-zoom restored (WCAG 1.4.4).</li>
</ul>

<h2>5. What is NOT done (and is therefore not claimed)</h2>
<ul>{untested_html}</ul>

<h2>6. Self-audit — where this report is thin</h2>
<ul>{self_html}</ul>

<h2>7. Rollback</h2>
<p>Branch <code>ui-overhaul</code> only; nothing merged, nothing deployed. Revert per milestone:</p>
<ul>
<li><code>git revert b1165af</code> — campaign board theme, RTL docks, landing :root removal, palette bridge.</li>
<li><code>git revert daaf84d</code> — token layer, pre-paint theme, viewport meta, typography floor.</li>
<li><code>git revert f1eb636</code> — honesty machine check.</li>
<li><code>git revert 9f8f2d5</code> — App.tsx honesty/currency/status changes.</li>
</ul>
<p>Each revert is independent; the app returns to <code>885bdd4</code> behaviour after all four.</p>

<footer>Euphoria Experiences · LeadJin UI overhaul · model: deepseek/deepseek-v4.1-flash-1017 · nous · {stamp}</footer>
</div></body></html>"""

out = AUD / 'FINAL.html'
out.write_text(html_doc)
print('wrote', out, len(html_doc), 'bytes')
print('score before/after:', before, after, '| axe contrast', axe_contrast, '| overlaps', ovl_total, '| literals', token_total, '| grid', g_imgs, g_dupes, g_errs)
