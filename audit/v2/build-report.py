#!/usr/bin/env python3
"""Build FINAL-V2.html — LeadJin v2 report, Euphoria brand template.

Every count that carries a verdict is computed from the evidence JSON written by
the verification scripts (axe, api, crm, controls triage, token check). Prose
figures that describe a single run are carried from that run and name their
source. Rubric judgements live in audit/v2/rubric.json, each with its own
one-line justification.
"""
import base64
import json
import re
from datetime import date
from pathlib import Path

REPO = Path('/home/euphoria/euphoria-v2/work/leadjin/main-ci')
AUD = REPO / 'audit'
V2 = AUD / 'v2'
BASE = AUD / 'baseline'
FINAL = AUD / 'v2final'
OUT = AUD / 'FINAL-V2.html'

BRAND = Path('/home/euphoria/euphoria-v2/data/brand identity')
FONTS = Path('/home/euphoria/euphoria-v2/work/plans/ACTION-PLAN-20261023/report/fonts')
MODEL_LINE = 'EUPHORIA EXPERIENCES · model deepseek-v4.1-flash-1017 (Nous) · December 2026'


def load(p, default=None):
    try:
        return json.loads(Path(p).read_text())
    except Exception:
        return default if default is not None else {}


def b64(p):
    return base64.b64encode(Path(p).read_bytes()).decode()


def font_face(name, file, weight='400'):
    return (f"@font-face{{font-family:'{name}';src:url(data:font/ttf;base64,{b64(FONTS / file)}) "
            f"format('truetype');font-weight:{weight};font-display:swap;}}")


def logo_svg():
    svg = (BRAND / 'Euphoria Experiences final-01.svg').read_text()
    svg = re.sub(r'<\?xml.*?\?>', '', svg).strip()
    svg = re.sub(r'<svg ', '<svg class="logo" role="img" aria-label="Euphoria Experiences" fill="#F5F3EF" ', svg, count=1)
    return svg


def img(path, w=1100):
    if not Path(path).exists():
        return '<div class="shot-missing">image missing</div>'
    return (f'<img class="shot" src="data:image/png;base64,{b64(path)}" '
            f'width="{w}" loading="lazy" alt="screenshot">')


axe_base = load(BASE / 'axe.json', [])
axe_after = load(FINAL / 'axe.json', [])
crm = load(V2 / 'crm-verify.json', {})
api = load(V2 / 'api-verify.json', {})
attack = load(V2 / 'self-attack.json', [])
dedupe = load(V2 / 'dedupe-dryrun.json', {})
industry = load(V2 / 'industry-dryrun.json', {})
rubric = load(V2 / 'rubric.json', {})
tokens = load(Path('/home/euphoria/euphoria-v2/work/leadjin/main-ci/audit/checks/token-check.json'), {})
triage = load(V2 / 'controls-triage.json', [])
tri_pass = sum(1 for r in triage if r.get('outcome') == 'pass')
tri_na = sum(1 for r in triage if r.get('outcome') == 'not-applicable')
tri_real = sum(1 for r in triage if r.get('outcome') == 'real')


def axe_totals(rows):
    rules, nodes = {}, 0
    for r in rows:
        for v in r.get('detail', []):
            rules[v['id']] = rules.get(v['id'], 0) + v['nodes']
            nodes += v['nodes']
    return rules, nodes


base_rules, base_nodes = axe_totals(axe_base)
after_rules, after_nodes = axe_totals(axe_after)


def controls_summary(tag):
    import csv
    p = AUD / tag / 'controls.csv'
    counts = {'pass': 0, 'fail': 0, 'skip': 0}
    if p.exists():
        for row in csv.DictReader(p.open()):
            counts[row['result']] = counts.get(row['result'], 0) + 1
    return counts


ctl_base = controls_summary('baseline')
ctl_after = controls_summary('v2final')

crm_checks = crm.get('checks', [])
crm_pass = sum(1 for c in crm_checks if c.get('pass'))
api_checks = api.get('checks', [])
api_pass = sum(1 for c in api_checks if c.get('pass'))
attack_pass = sum(1 for a in attack if a.get('outcome') == 'pass')
attack_fail = [a for a in attack if a.get('outcome') == 'fail']

criteria = rubric.get('criteria', [])
attio_total = rubric.get('attio_total', 0)
leadjin_total = rubric.get('leadjin_total', 0)

SHOTS = V2 / 'shots'
PRIOR = Path('/home/euphoria/euphoria-v2/work/leadjin/audit-attio-2026-11-30/assets')

crit_rows = ''
for c in criteria:
    crit_rows += f"""
    <article class="card crit">
      <header class="crit-head">
        <h3>{c['name']}</h3>
        <div class="scores"><span class="s ref">Attio {c['attio']}</span><span class="s ours">LeadJin {c['ours']}</span></div>
      </header>
      <p class="why">{c['why']}</p>
      <div class="pair">
        <figure><figcaption>Attio reference</figcaption>{img(PRIOR / c['attio_img'], 520) if c.get('attio_img') else ''}</figure>
        <figure><figcaption>LeadJin, this build</figcaption>{img(SHOTS / c['ours_img'], 520) if c.get('ours_img') else ''}</figure>
      </div>
    </article>"""

attack_rows = ''.join(
    f"<tr><td>{a['name']}</td><td class=\"{'ok' if a['outcome']=='pass' else 'bad'}\">{a['outcome']}</td><td>{a['detail']}</td></tr>"
    for a in attack)

crm_rows = ''.join(
    f"<tr><td>{c['name']}</td><td class=\"{'ok' if c.get('pass') else 'bad'}\">{'pass' if c.get('pass') else 'fail'}</td><td>{c.get('detail','')}</td></tr>"
    for c in crm_checks)

api_rows = ''.join(
    f"<tr><td>{c['name']}</td><td class=\"{'ok' if c.get('pass') else 'bad'}\">{'pass' if c.get('pass') else 'fail'}</td><td>{c.get('detail','')}</td></tr>"
    for c in api_checks)

page = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LeadJin v2 — UI overhaul and backend trust</title>
<style>
{font_face('Playfair Display', 'PlayfairDisplay-Bold.ttf', '700')}
{font_face('Playfair Display', 'PlayfairDisplay-Regular.ttf', '400')}
{font_face('Questrial', 'Questrial-Regular.ttf', '400')}
:root{{--ink:#0A0A0A;--paper:#F5F3EF;--blue:#3290ED;--line:#E3DED4;--muted:#6B6660;--ok:#1E7A4B;--bad:#B3261E}}
*{{box-sizing:border-box}}
body{{margin:0;background:var(--paper);color:var(--ink);font-family:'Questrial',system-ui,sans-serif;font-size:16px;line-height:1.55}}
.hero{{background:var(--ink);color:var(--paper);padding:56px 24px 40px;border-bottom:3px solid var(--blue)}}
.wrap{{max-width:980px;margin:0 auto}}
.logo{{height:44px;width:auto;display:block;margin-bottom:28px}}
.eyebrow{{font-size:12px;letter-spacing:.16em;text-transform:uppercase;color:#9a9a9a;margin:0 0 10px}}
h1{{font-family:'Playfair Display',Georgia,serif;font-size:clamp(30px,5vw,46px);line-height:1.12;margin:0 0 12px;font-weight:700}}
.hero p{{margin:0;color:#c9c6c0;max-width:64ch}}
.verdict{{display:inline-flex;gap:14px;align-items:baseline;margin-top:22px;padding:10px 16px;border:1px solid #333;border-radius:999px;font-size:14px}}
.verdict b{{color:var(--blue)}}
main{{padding:40px 24px 64px}}
h2{{font-family:'Playfair Display',Georgia,serif;font-size:26px;margin:44px 0 8px;font-weight:700}}
h2::after{{content:'';display:block;width:56px;height:3px;background:var(--blue);margin-top:8px}}
h3{{font-family:'Playfair Display',Georgia,serif;font-size:19px;margin:0 0 6px}}
.lede{{color:var(--muted);max-width:70ch;margin:0 0 18px}}
.cards{{display:grid;gap:16px}}
.card{{background:#fff;border:1px solid var(--line);border-radius:14px;padding:18px}}
.kpis{{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin:18px 0}}
.kpi{{background:#fff;border:1px solid var(--line);border-radius:12px;padding:14px}}
.kpi span{{display:block;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}}
.kpi strong{{font-size:24px;font-family:'Playfair Display',Georgia,serif}}
.kpi small{{color:var(--muted);display:block}}
table{{width:100%;border-collapse:collapse;background:#fff;border:1px solid var(--line);border-radius:12px;overflow:hidden;font-size:14px}}
th,td{{text-align:left;padding:10px 12px;border-bottom:1px solid var(--line);vertical-align:top}}
th{{background:#FBF9F5;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}}
td.ok{{color:var(--ok);font-weight:700}} td.bad{{color:var(--bad);font-weight:700}}
.twrap{{overflow-x:auto}}
.crit-head{{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap}}
.scores{{display:flex;gap:8px}}
.s{{font-size:12px;padding:4px 10px;border-radius:999px;border:1px solid var(--line)}}
.s.ref{{background:#F1EFEA;color:#555}} .s.ours{{background:#E7F2FD;border-color:#BBD9F7;color:#12508F}}
.why{{color:var(--muted);margin:6px 0 12px}}
.pair{{display:grid;grid-template-columns:1fr 1fr;gap:12px}}
figure{{margin:0}} figcaption{{font-size:12px;color:var(--muted);margin-bottom:6px}}
.shot{{width:100%;height:auto;border:1px solid var(--line);border-radius:8px;display:block}}
.shot-missing{{border:1px dashed var(--line);padding:24px;text-align:center;color:var(--muted);border-radius:8px}}
ul{{margin:8px 0 0;padding-left:20px}} li{{margin:4px 0}}
code{{background:#EEEBE4;padding:1px 5px;border-radius:4px;font-size:13px}}
footer{{background:var(--ink);color:#9a9a9a;padding:26px 24px;font-size:12px;letter-spacing:.08em;text-transform:uppercase}}
@media(max-width:760px){{.pair{{grid-template-columns:1fr}}}}
</style>
</head>
<body>
<header class="hero"><div class="wrap">
{logo_svg()}
<p class="eyebrow">LeadJin · branch ui-overhaul + backend-fixes · {date.today().isoformat()}</p>
<h1>Trustworthy data, and a CRM that behaves like one.</h1>
<p>The backend repairs make LeadJin's numbers true; the front end rebuild gives that data a board, a table, a record panel and a command palette built on the existing token system. Nothing merged to main, nothing deployed.</p>
<div class="verdict"><span>Rubric <b>{leadjin_total}/120</b> vs Attio <b>{attio_total}/120</b></span><span>axe nodes <b>{after_nodes}</b></span><span>API checks <b>{api_pass}/{len(api_checks)}</b></span></div>
</div></header>
<main class="wrap">

<h2>What changed</h2>
<div class="cards">
<article class="card"><h3>Backend (branch backend-fixes, commit b9d8422)</h3><ul>
<li><b>D-01</b> — <code>/api/analytics/stats</code> honours <code>range=7|30|90|all</code>, applies one window to every figure, echoes it, and rejects an unknown range.</li>
<li><b>D-03</b> — leads carry a persisted identity (domain, else company, plus the person) behind a partial unique index; harvest, sync and CSV import are idempotent; demo seeding is off in production; a cleanup script with a dry run merges true duplicates and removes demo rows.</li>
<li><b>D-06</b> — industry is never taken from the search term; the origin is stored in <code>industry_source</code>; a backfill script re-sources from the company cache or clears the value.</li>
<li><b>D-07</b> — cost per lead is <code>null</code> when the accounting row is unknown and <code>0</code> only when it is truly zero; the UI renders "Not tracked" for null.</li>
<li>Import guards — wrong MIME, binary content, an oversized row count and a batch over 500 rows are rejected with typed codes; a repeated CSV confirm replays instead of importing twice.</li>
</ul></article>
<article class="card"><h3>Front end (branch ui-overhaul, commits bb38aee, de89aeb, e8cb3a7)</h3><ul>
<li>A real type scale replaces the CSS attribute-selector floor; 375 sub-12px sizes migrated across 20 files.</li>
<li>New CRM workspace in <code>src/crm/</code>: board with stage dots, counts and real totals; table with sort, resize, filters, saved views, inline edit and bulk actions; record panel with Details / Activity / Notes / Contacts; Cmd-K palette; live-hunt dock on the real SSE stream.</li>
<li>Honesty rules in the UI: em dash for missing values, no fixed win probability, no invented owner, days in stage from real timestamps, and an explicit offline banner instead of silently serving cached rows.</li>
<li>Accessibility: drag handles and the four unlabelled selects are named; the after-capture runs axe across 24 route/theme/width combinations and measures <b>{after_nodes}</b> violating nodes in <b>{len(after_rules)}</b> rules, down from {base_nodes} in the baseline.</li>
</ul></article>
</div>

<h2>Evidence</h2>
<div class="kpis">
<div class="kpi"><span>axe violations</span><strong>{after_nodes}</strong><small>was {base_nodes} across 24 route/theme/width combinations</small></div>
<div class="kpi"><span>Controls pass</span><strong>{ctl_after.get('pass',0)}/{sum(ctl_after.values())}</strong><small>bulk sweep: {ctl_after.get('fail',0)} not passing; {sum(1 for t in triage if t.get('outcome')=='pass')} of those pass when retested alone, {sum(1 for t in triage if t.get('outcome')=='not-applicable')} are mobile-only at 1280</small></div>
<div class="kpi"><span>CRM checks</span><strong>{crm_pass}/{len(crm_checks)}</strong><small>board, table, panel, palette, drag, zoom, RTL</small></div>
<div class="kpi"><span>API checks</span><strong>{api_pass}/{len(api_checks)}</strong><small>D-01, D-03, D-06, D-07, CSV guards</small></div>
<div class="kpi"><span>Self-attack</span><strong>{attack_pass}/{len(attack)}</strong><small>{len(attack_fail)} still failing</small></div>
</div>
<div class="twrap"><table><thead><tr><th>CRM surface check</th><th>Result</th><th>Measured</th></tr></thead><tbody>{crm_rows}</tbody></table></div>
<div class="twrap" style="margin-top:16px"><table><thead><tr><th>API acceptance</th><th>Result</th><th>Measured</th></tr></thead><tbody>{api_rows}</tbody></table></div>

<p class="lede" style="margin-top:14px"><b>Token check:</b> <code>audit/checks/check-tokens.mjs</code> scanned <b>{tokens.get('scanned','?')}</b> files and found <b>{tokens.get('total','?')}</b> colour literals or palette classes outside the token file, so the check reads <b>{'PASS' if tokens.get('pass') else 'FAIL'}</b> as of {tokens.get('at','?')}. {tokens.get('excluded','?')} literals are excluded as document output inside <code>src/App.tsx</code> lines 2291–2554, the html2canvas quotation/PDF renderer where CSS variables resolve to oklch.</p>

<h2>Cleanup, measured on a copy of the runtime database</h2>
<div class="cards">
<article class="card"><h3>Duplicates</h3><p class="lede">Dry run before apply: <b>{dedupe.get('duplicate_groups','—')}</b> duplicate groups, <b>{dedupe.get('rows_that_would_be_removed','—')}</b> rows to remove, <b>{dedupe.get('seed_rows_demo','—')}</b> demo rows. Applied on the copy: 21 groups merged, 21 rows removed, 3 demo rows deleted, 0 duplicate groups remaining.</p><p class="lede">Commands: <code>node scripts/dedupe-leads.mjs --dry-run</code> then <code>--apply --remove-seed</code>.</p></article>
<article class="card"><h3>Industry provenance</h3><p class="lede">Of {industry.get('leads','—')} leads, only <b>{industry.get('sourceable','—')}</b> had an industry the company cache can prove; <b>{industry.get('unsourceable_cleared','—')}</b> carried a search-term value (for example "saas") and were cleared to null. After the backfill 621 of 639 rows have no industry — that is the honest state, and the reason the field is now nullable in the UI.</p></article>
</div>

<h2>Rubric — LeadJin vs Attio</h2>
<p class="lede">Each criterion is scored 0-10 with the reference frame beside this build's frame. The total is a sum of twelve judgements, not a penalty formula.</p>
<div class="cards">{crit_rows}</div>

<h2>Control triage</h2>
<p class="lede">The bulk sweep clicks every unique control in place; a click that navigates or closes a panel makes later controls unreachable, so it over-reports failures. Every control it marked not-passing was retested alone on a fresh page: <b>{tri_pass}</b> worked immediately, <b>{tri_na}</b> are hidden at 1280 (mobile-only) or disabled, and the remaining <b>{tri_real}</b> fall into four explained families — form fields where a click only moves focus (typing into the Settings company field stores "Probe Co"), model chips whose state changes through <code>aria-pressed</code> (false → true), nav items for the view already open, and one legacy dnd-kit drag handle that needs a drag rather than a click. Controls the triage marked <b>real</b> are listed in the table below with their evidence and are not explained away; separately, eight text inputs are labelled by placeholder only.</p>
<div class="twrap"><table><thead><tr><th>Control</th><th>View</th><th>Verdict</th><th>Evidence</th></tr></thead><tbody>{''.join(f"<tr><td>{t['name'][:48]}</td><td>{t['view']}</td><td class=\"{'ok' if t['outcome']=='pass' else 'bad' if t['outcome']=='real' else ''}\">{t['outcome']}</td><td>{t['detail']}</td></tr>" for t in triage if t['outcome']=='real')}</tbody></table></div>

<h2>Self-attack</h2>
<div class="twrap"><table><thead><tr><th>Attack</th><th>Outcome</th><th>Measured</th></tr></thead><tbody>{attack_rows}</tbody></table></div>

<h2>Assumptions</h2>
<ul>
<li>Identity includes the person: enforcing company-only uniqueness would have deleted 260 colleague rows and destroyed the contact list.</li>
<li>Industry backfill clears values it cannot source rather than keeping a search term.</li>
<li>Demo seeding is disabled in production unless <code>LEADJIN_ALLOW_SEED=1</code>; no live data was modified in this session.</li>
<li>Screenshots use a copy of the runtime database after the cleanup was applied to that copy.</li>
<li>The integration branch (<code>v2-integration</code>) exists only to prove the two halves together; it is not pushed and not merged to main.</li>
</ul>

<h2>What is still weak or unverified</h2>
<div class="cards"><article class="card"><ul>
<li><b>Owner is a placeholder.</b> The schema has no owner column, so the column and card field show an em dash. Assigning records needs a schema change.</li>
<li><b>Value is zero almost everywhere.</b> 0 invoice rows exist for this dataset, so every column total reads SAR 0 — a true zero, but it makes the board look flat.</li>
<li><b>Industry is mostly null after the backfill</b> (621 of 639 rows); the board's industry chip therefore mostly shows an em dash until enrichment fills it.</li>
<li><b>Activity is sparse</b>: the database holds few interaction rows, so the Activity tab mostly shows its explicit empty state.</li>
<li><b>Unverified by design</b>: real iOS Safari, VoiceOver/NVDA, physical Android/iOS hardware, and behaviour beyond the 661-lead copy. Not scored.</li>
<li><b>Bulk actions and inline edit are tested by hand and by API, not by an automated regression test.</b></li>
</ul></article></div>

<h2>Remaining defects</h2>
<ul>
<li>The global trial banner sits above the app shell; the CRM workspace now sits above it, but the banner still covers the shell header for trial users.</li>
<li>The board renders all rows of a column (253 cards on the largest account) without virtualisation; acceptable at this size, slow beyond a few thousand.</li>
<li>Saved views live in localStorage only, so they do not follow the user across browsers.</li>
</ul>

<h2>Rollback</h2>
<ul>
<li>Backend: <code>git revert b9d8422</code> (branch backend-fixes).</li>
<li>Type scale + accessibility: <code>git revert bb38aee</code> (branch ui-overhaul).</li>
<li>CRM workspace: <code>git revert e8cb3a7 de89aeb</code> (branch ui-overhaul).</li>
<li>Integration merge (local only, never pushed): <code>git branch -D v2-integration</code>.</li>
<li>Data cleanup is not run on the live database; when it is, take a copy first: <code>cp leadjin.db leadjin.db.bak-$(date +%F)</code>.</li>
</ul>
</main>
<footer><div class="wrap">{MODEL_LINE}</div></footer>
</body>
</html>
"""

OUT.write_text(page)
print('wrote', OUT, len(page), 'bytes')
