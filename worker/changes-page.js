// worker/changes-page.js — GET /changes: one server-rendered, mobile-first page listing every
// price change per UTC day across the stored daily snapshots (Venice, OpenRouter, AntSeed, Surplus).
// No client script and no external assets. A day with no price change says "no changes"; a source
// that was not read on both days says "unavailable", never 0.

const xesc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const when = (iso) => String(iso ?? '').replace('T', ' ').slice(0, 16);
const pctTxt = (n) => (typeof n === 'number' && Number.isFinite(n) ? `${n > 0 ? '+' : ''}${Math.round(n * 10) / 10}%` : '—');

/** USD per 1M tokens, more decimals for a small price and never padded past 2. null -> '—'. */
const p1m = (n) => {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  const abs = Math.abs(v);
  const d = abs === 0 ? 2 : abs < 0.01 ? 5 : abs < 1 ? 4 : 2;
  let s = v.toFixed(d);
  if (s.includes('.')) s = s.replace(/(\.\d\d\d*?)0+$/, '$1');
  return `$${s}`;
};
const signedP1m = (n) => {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  return `${v > 0 ? '+' : v < 0 ? '-' : ''}${p1m(Math.abs(v))}`;
};

const SOURCE_LABEL = { venice: 'Venice', openrouter: 'OpenRouter', antseed: 'AntSeed', surplus: 'Surplus' };

const CHANGES_CSS = `:root{--bg:#0e1116;--panel:#161b22;--panel2:#1c232c;--line:#2a3340;--txt:#e6edf3;--dim:#93a1b1;--accent:#7ee787;--accent2:#79c0ff;--warn:#f0b86e;--bad:#ff7b72}
*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--txt);font:15px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
body{padding:14px 12px 44px;max-width:820px;margin:0 auto;-webkit-text-size-adjust:100%}
h1{font-size:22px;line-height:1.2;margin:2px 0 4px}h2{font-size:16px;margin:0 0 8px}h3{font-size:13px;margin:12px 0 6px}
a{color:var(--accent2);text-decoration:none}a:hover{text-decoration:underline}
.nav{color:var(--dim)}.sub,.muted{color:var(--dim)}.tiny{font-size:12px}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px;margin-top:12px}
.tiles{display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin-top:4px}
@media(min-width:640px){.tiles{grid-template-columns:repeat(4,1fr)}}
.tile{background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:9px 10px}
.tile .k{font-size:11px;color:var(--dim);text-transform:uppercase;letter-spacing:.4px}
.tile .v{font-size:19px;font-weight:700;font-variant-numeric:tabular-nums;margin-top:2px}
.tile .n{font-size:11px;color:var(--dim);margin-top:2px}
.pill{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11.5px;border:1px solid var(--line);background:var(--panel2);color:var(--dim);white-space:nowrap}
.pill.warn{color:var(--warn);border-color:#5a4526}.pill.a{color:var(--accent);border-color:#2c5237}.pill.bad{color:var(--bad);border-color:#5a2626}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{padding:7px 6px;text-align:right;border-bottom:1px solid var(--line);font-variant-numeric:tabular-nums}
th{color:var(--dim);font-weight:600;font-size:12px}th.left,td.left{text-align:left}
.scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}
.daybar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:8px}
.daybar a,.daybar span.cur{display:inline-block;padding:3px 9px;border-radius:999px;border:1px solid var(--line);background:var(--panel2);font-size:12.5px;white-space:nowrap}
.daybar span.cur{color:var(--txt);border-color:#2c5237;background:#16241c}
.delta{margin:10px 0 2px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--panel2);font-size:13.5px}
.delta.lowcov{border-color:#5a2626;background:#20161a}
ul{margin:6px 0 0;padding-left:20px}li{margin:4px 0}
footer{margin-top:24px;font-size:12px;color:var(--dim);border-top:1px solid var(--line);padding-top:12px}`;

const tile = (k, v, n = '') => `<div class="tile"><div class="k">${xesc(k)}</div><div class="v">${xesc(v)}</div>${n ? `<div class="n">${xesc(n)}</div>` : ''}</div>`;

/**
 * GET /changes page.
 *  day     the UTC day being shown (the snapshot day)
 *  days    every stored snapshot day, newest first
 *  view    the dayChanges() result for `day` (see stats.js)
 *  requested  the ?date= value as asked for (null when none), so an unknown day can be named
 */
export function changesPageHtml({ origin = '', fetchedAt = null, day = null, days = [], view = null, requested = null } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const v = view ?? {};
  const c = v.counts ?? { changes: 0, models: 0, rose: 0, cut: 0, added: 0, removed: 0 };
  const list = Array.isArray(v.changes) ? v.changes : [];
  const bySource = v.by_source ?? {};
  const dayList = Array.isArray(days) ? days : [];
  const idx = dayList.indexOf(day);
  const newer = idx > 0 ? dayList[idx - 1] : null;
  const older = idx >= 0 && idx + 1 < dayList.length ? dayList[idx + 1] : null;
  const readAt = fetchedAt ?? null;

  // the day selector: the stored days as links, the shown day marked
  const dayLinks = dayList.length
    ? `<div class="daybar" id="days">${dayList.slice(0, 30).map((d) => (d === day
      ? `<span class="cur">${xesc(d)}</span>`
      : `<a href="/changes?date=${encodeURIComponent(d)}">${xesc(d)}</a>`)).join('')}</div>`
    : '<p class="muted">No daily snapshot is stored yet, so there is no day to show.</p>';

  const navBits = [];
  if (older) navBits.push(`<a href="/changes?date=${encodeURIComponent(older)}">← ${xesc(older)}</a>`);
  if (newer) navBits.push(`<a href="/changes?date=${encodeURIComponent(newer)}">${xesc(newer)} →</a>`);

  // per-source counts: a source that was not read on both days says unavailable, never 0; on a
  // low-coverage day the count is an aggregate and says "not reported" (null, never 0)
  const sourceRows = Object.keys(SOURCE_LABEL).map((src) => {
    const s = bySource[src] ?? { changes: null, compared: false, unavailable: 'not compared' };
    const n = s.compared
      ? (s.changes === null || s.changes === undefined ? '<span class="pill warn">not reported</span>' : String(s.changes))
      : '<span class="pill warn">unavailable</span>';
    const note = s.compared
      ? (s.changes === null || s.changes === undefined ? xesc(s.unavailable ?? 'not reported: low coverage for this day pair') : (s.changes === 0 ? 'no changes' : ''))
      : xesc(s.unavailable ?? 'not compared');
    return `<tr><td class="left">${xesc(SOURCE_LABEL[src])}</td><td>${n}</td><td class="left tiny muted">${note}</td></tr>`;
  }).join('');

  const head = v.against_day
    ? `against ${xesc(v.against_day)}`
    : (v.compared ? 'against the previous stored day' : 'no earlier stored day');

  const rows = list.length
    ? `<div class="scroll"><table id="changes-table"><thead><tr><th>#</th><th class="left">Model</th><th class="left">Source</th><th class="left">Field</th><th>Old $/1M</th><th>New $/1M</th><th>Change</th><th>%</th><th class="left">Direction</th></tr></thead><tbody>${list.map((m, i) => `<tr><td>${i + 1}</td><td class="left"><a href="/m/${encodeURIComponent(m.slug)}">${xesc(m.name ?? m.slug)}</a></td><td class="left">${xesc(SOURCE_LABEL[m.source] ?? m.source ?? '—')}${m.spot ? ' <span class="pill warn">spot</span>' : ''}</td><td class="left">${xesc(m.field ?? '—')}</td><td>${xesc(p1m(m.from))}</td><td>${xesc(p1m(m.to))}</td><td>${xesc(signedP1m(m.delta_usd))}</td><td>${xesc(pctTxt(m.pct))}</td><td class="left"><span class="pill ${m.move === 'rose' ? 'warn' : 'a'}">${xesc(m.move)}</span></td></tr>`).join('')}</tbody></table></div>`
    : `<p class="muted" id="no-changes">${xesc(v.note ?? 'no changes')}</p>`;

  const added = (v.added ?? []).length
    ? `<h3>Listed for the first time (${v.added.length})</h3><ul class="tiny">${v.added.slice(0, 40).map((a) => `<li>${xesc(a)}</li>`).join('')}</ul>`
    : '';
  const removed = (v.removed ?? []).length
    ? `<h3>No longer listed (${v.removed.length})</h3><ul class="tiny">${v.removed.slice(0, 40).map((r) => `<li>${xesc(r)}</li>`).join('')}</ul>`
    : '';

  const missingDay = requested && dayList.length && !dayList.includes(day)
    ? `<p class="delta" id="missing-day"><span class="pill warn">no snapshot</span> <span class="tiny muted">No snapshot is stored for ${xesc(requested)}. Pick a stored day below.</span></p>`
    : '';

  // v16: the coverage alarm — how much of the two days was actually compared. The diff is computed
  // only from models matched on both days, so a partial fetch can silently shrink it. Two gates in
  // series (gohort's rule): every row in the table below is row-backed (its model is present in
  // both stored days) and stays listed, but below 90% of the smaller day the day's TOTAL and the
  // gap are not reported (null, never 0) and a banner says so.
  const cov = v.coverage ?? null;
  const lowCov = cov?.alarm === true;
  const covPct = cov && cov.coverage !== null && cov.coverage !== undefined ? Math.round(cov.coverage * 100) : null;
  const covTh = cov && cov.threshold ? Math.round(cov.threshold * 100) : 90;
  const covLine = covPct === null
    ? '<p class="tiny muted" id="coverage">Coverage: not measurable for this day pair (no day total and no gap is reported).</p>'
    : `<p class="tiny muted" id="coverage">Coverage: ${covPct}% (${xesc(cov.overlap)} of ${xesc(cov.smaller_day)} models matched, ${xesc(cov.dropped)} dropped)${cov.added ? `, ${xesc(cov.added)} added` : ''}. Every row listed below is a model present in both stored days. Gap is shown only when at least ${covTh}% of the smaller day's models are matched on both days, and the day total with it.</p>`;
  const covBanner = lowCov
    ? `<p class="delta lowcov" id="low-coverage"><span class="pill bad">low coverage</span> <span class="tiny muted">Coverage ${covPct}% (${xesc(cov.overlap)} of ${xesc(cov.smaller_day)} models matched, ${xesc(cov.dropped)} dropped) is below the ${covTh}% threshold, so the day total is not reported and neither is the gap (no gap: coverage ${covPct}% is below the ${covTh}% threshold). The ${xesc(list.length)} row${list.length === 1 ? '' : 's'} below are each a model present in both stored days, with its own old and new price.</span></p>`
    : '';
  const numOrDash = (n) => (n === null || n === undefined ? '—' : String(n));
  const totalNote = lowCov ? 'day total not reported (low coverage)' : (day ? `for ${day}` : '');
  const gapBlock = (() => {
    const g = v.gap ?? null;
    if (!g) return '';
    if (g.suppressed) {
      return `<p class="tiny muted" id="gap">${xesc(g.reason ?? 'no gap could be measured for this day')}.</p>`;
    }
    if (g.models_with_gap === null || g.models_with_gap === undefined) return '';
    return `<p class="tiny muted" id="gap">Gap: ${xesc(g.models_with_gap)} model${g.models_with_gap === 1 ? '' : 's'} with a gap${g.median_gap_pct !== null && g.median_gap_pct !== undefined ? `, median ${xesc(g.median_gap_pct)}%` : ''}.</p>`;
  })();

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Price changes${day ? ` — ${xesc(day)}` : ''} — price board</title>
<meta name="description" content="Every inference price change per UTC day across Venice, OpenRouter, AntSeed and Surplus Intelligence: model, source, old and new price per 1M tokens, % change and direction.">
<link rel="alternate" type="application/atom+xml" title="Price board changes" href="${xesc(base)}/feed.xml">
<style>${CHANGES_CSS}</style>
</head>
<body>
<p class="tiny nav"><a href="/">← price board</a> · <a href="/stats">stats</a> · <a href="/calculator">cost calculator</a> · <a href="/feed.xml">Atom feed</a> · <a href="/llms.txt">llms.txt</a> · <a href="/api/changes" class="mono">/api/changes</a></p>
<header>
  <h1>Price changes${day ? ` — ${xesc(day)}` : ''}</h1>
  <p class="sub">Every price change stored for the day across Venice, OpenRouter, AntSeed and Surplus Intelligence, USD per 1M tokens, input and output listed separately. Read at ${xesc(when(readAt))} UTC${day ? ` · ${head}` : ''}. No key, no client script.</p>
</header>

<section class="panel" id="day">
  <h2>The day</h2>
  ${missingDay}
  ${covBanner}
  <div class="tiles">
    ${tile('Price changes', numOrDash(c.changes), totalNote)}
    ${tile('Models changed', numOrDash(c.models), lowCov ? 'day total not reported' : 'distinct models')}
    ${tile('Rose', numOrDash(c.rose), lowCov ? 'day total not reported' : 'higher price')}
    ${tile('Cut', numOrDash(c.cut), lowCov ? 'day total not reported' : 'lower price')}
  </div>
  <p class="tiny muted">${v.note ? `${xesc(v.note)}. ` : ''}${v.against_day ? `Compared against ${xesc(v.against_day)}.` : 'Nothing earlier to compare against yet.'}</p>
  ${covLine}
  ${gapBlock}
  ${navBits.length ? `<div class="daybar">${navBits.join(' ')}</div>` : ''}
  <h3>Stored days</h3>
  ${dayLinks}
  <p class="tiny muted">A day is stored once per UTC day from the board's daily snapshot (a Cloudflare cron writes it at 00:05 UTC, and the first request of the day does too if the cron has not run). Pick a day above or use <span class="mono">/changes?date=YYYY-MM-DD</span>. Atom: <a href="/feed.xml">/feed.xml</a> · JSON: <a href="/api/changes" class="mono">/api/changes</a>.</p>
</section>

<section class="panel" id="by-source">
  <h2>Changes by source</h2>
  <div class="scroll"><table><thead><tr><th class="left">Source</th><th>Changes</th><th class="left">Note</th></tr></thead><tbody>${sourceRows}</tbody></table></div>
  <p class="tiny muted">A source is counted only when both days held prices from it. A source that was not read on both days is "unavailable", never 0 changes. A Surplus spot ask is a live spot market that varies per offer, so it is compared only when both days read it.</p>
</section>

<section class="panel" id="changes">
  <h2>Every price change${list.length && !lowCov ? ` (${list.length})` : ''}${lowCov ? ` <span class="pill warn">${list.length} row${list.length === 1 ? '' : 's'} on models in both days · day total not reported</span>` : ''}</h2>
  ${rows}
  ${added}
  ${removed}
  <p class="tiny muted">Old and new are USD per 1M tokens. Direction is "rose" or "cut". Each model name links to its page at <span class="mono">/m/&lt;slug&gt;</span>. A failed read is "—" or "unavailable", never 0.</p>
</section>

<section class="panel" id="what">
  <h2>What this is and isn't</h2>
  <ul>
    <li>A change is a stored daily snapshot compared with the previous stored day, the same diff <a href="/api/changes" class="mono">/api/changes</a> and <a href="/feed.xml">/feed.xml</a> serve.</li>
    <li>Input and output are separate rows: a model can have a rose input and a cut output on the same day.</li>
    <li>An AntSeed listing is what a seller advertises, not a sale. A Surplus spot ask is a live spot market that varies per offer.</li>
    <li>Nothing here is investment advice.</li>
  </ul>
</section>

<footer>
  <p>Data as of ${xesc(when(readAt))} UTC. Sources: Venice, OpenRouter, antseedstats.com (CC BY 4.0, antseedstats.com), Surplus Intelligence, DIEM via Base eth_call. Statistics: <a href="/stats">/stats</a> · JSON: <a href="/api/changes" class="mono">/api/changes</a> · Atom: <a href="/feed.xml">/feed.xml</a>.</p>
  <p>Nothing here is investment advice.</p>
</footer>
</body>
</html>`;
}
