// worker/stats-page.js — GET /stats: one server-rendered, mobile-first inference-statistics page.
// No client fetch and no external assets: every chart is inline SVG generated on the worker.
// Missing or failed reads say "unavailable", never 0.

import { fmtNum, fmtUsd } from './stats.js';
import {
  gapHistogramSvg, sourceWinsSvg, sellersBarSvg, diemLineSvg, indexHistorySvg,
  modelBadge, siteBadge, badgeSnippets,
} from './charts.js';

const xesc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (n) => (typeof n === 'number' && Number.isFinite(n) ? `${Math.round(n * 10) / 10}%` : '—');
const when = (iso) => String(iso ?? '').replace('T', ' ').slice(0, 16);
/** USD per 1M tokens, more decimals for a small price and never padded past 2:
 *  0.000125 -> $0.00013, 0.0005 -> $0.0005, 0.04 -> $0.04, 0.5 -> $0.50, 4.5 -> $4.50, null -> '—'. */
const p1m = (n) => {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  const abs = Math.abs(v);
  const d = abs === 0 ? 2 : abs < 0.01 ? 5 : abs < 1 ? 4 : 2;
  let s = v.toFixed(d);
  if (s.includes('.')) s = s.replace(/(\.\d\d\d*?)0+$/, '$1');
  return `$${s}`;
};
/** Signed number for a delta line; null when either side is missing (never "+0" for unknown). */
const signedNum = (n, d = 1, unit = '') => {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return null;
  const v = Number(n);
  return `${v > 0 ? '+' : ''}${v.toFixed(d)}${unit}`;
};
const signedUsd = (n) => {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return null;
  const v = Number(n);
  return `${v > 0 ? '+' : v < 0 ? '-' : ''}${p1m(Math.abs(v))}`;
};
const signedP1m = (n) => {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  return `${v > 0 ? '+' : v < 0 ? '-' : ''}${p1m(Math.abs(v))}`;
};

const STATS_CSS = `:root{--bg:#0e1116;--panel:#161b22;--panel2:#1c232c;--line:#2a3340;--txt:#e6edf3;--dim:#93a1b1;--accent:#7ee787;--accent2:#79c0ff;--warn:#f0b86e;--bad:#ff7b72}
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
.pill.warn{color:var(--warn);border-color:#5a4526}.pill.a{color:var(--accent);border-color:#2c5237}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{padding:7px 6px;text-align:right;border-bottom:1px solid var(--line);font-variant-numeric:tabular-nums}
th{color:var(--dim);font-weight:600;font-size:12px}th.left,td.left{text-align:left}
.chartwrap{margin-top:8px;overflow-x:auto}
.chartwrap svg{display:block;width:100%;max-width:100%;height:auto}
pre{background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:9px 10px;overflow-x:auto;margin:6px 0 10px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;color:#c9d1d9}
.badgerow{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:6px}
.badgerow img{display:block;height:20px;width:auto}
ul{margin:6px 0 0;padding-left:20px}li{margin:4px 0}
.delta{margin:10px 0 2px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--panel2);font-size:13.5px}
.scroll{overflow-x:auto}
footer{margin-top:24px;font-size:12px;color:var(--dim);border-top:1px solid var(--line);padding-top:12px}`;

const tile = (k, v, n = '') => `<div class="tile"><div class="k">${xesc(k)}</div><div class="v">${xesc(v)}</div>${n ? `<div class="n">${xesc(n)}</div>` : ''}</div>`;

/** GET /stats page from the inferenceStats object. `index` is the daily price index ({ today,
 *  yesterday, delta, history, days, from_day }), `movers` the biggest-movers-since-yesterday payload. */
export function statsPageHtml(stats, { origin = '', fetchedAt = null, index = null, movers = null, againstDay = null } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const st = stats ?? {};
  const pricing = st.pricing ?? {};
  const wins = pricing.source_wins ?? null;
  const hist = st.gap_histogram ?? null;
  const ant = st.antseed ?? {};
  const conc = ant.concentration ?? null;
  const diem = st.diem ?? {};
  const trend = diem.trend ?? { days: [] };
  const sp = st.surplus ?? {};
  const spot = sp.spot_stats ?? null;
  const readAt = fetchedAt ?? st.fetched_at ?? null;
  const matched = st.matched_rows;
  // v9: per-row freshness of every matched priced row (the same list /api/stats serves as matched_list)
  const matchedList = Array.isArray(st.matched_list) ? st.matched_list : [];
  const ageText = (secs) => {
    if (secs === null || secs === undefined || !Number.isFinite(Number(secs))) return '—';
    const n = Number(secs);
    if (n < 90) return `${Math.round(n)}s`;
    if (n < 5400) return `${Math.round(n / 60)}m`;
    if (n < 129600) return `${Math.round(n / 3600)}h`;
    return `${Math.round(n / 86400)}d`;
  };
  const freshRow = (r) => {
    const stale = Array.isArray(r.stale_sources) && r.stale_sources.length > 0;
    const pill = stale
      ? `<span class="pill warn">${xesc(r.freshness_label ?? 'stale')}</span>`
      : `<span class="pill a">fresh</span>`;
    const oldest = r.oldest_source
      ? `${xesc(r.oldest_source)} ${xesc(ageText(r.oldest_source_age_at_match))}`
      : '—';
    return `<tr><td class="left"><a href="/m/${encodeURIComponent(r.slug ?? '')}">${xesc(r.name ?? r.slug ?? '—')}</a></td>`
      + `<td class="left">${xesc(r.cheapest_source ?? '—')}</td>`
      + `<td>${xesc(p1m(r.cheapest_blend))}</td>`
      + `<td>${xesc(r.gap_pct === null || r.gap_pct === undefined ? '—' : pct(r.gap_pct))}</td>`
      + `<td class="left">${oldest}</td>`
      + `<td class="left">${pill}</td></tr>`;
  };
  const FRESH_SHOWN = 40;
  const freshRows = matchedList.slice(0, FRESH_SHOWN);
  const freshTable = freshRows.length
    ? `<div class="scroll"><table><thead><tr><th class="left">Model</th><th class="left">Cheapest</th><th>Blend</th><th>Gap</th><th class="left">Oldest source read</th><th class="left">Freshness</th></tr></thead><tbody>${freshRows.map(freshRow).join('')}</tbody></table></div>`
    : '<p class="muted">No matched priced model in this read, so there is no per-row freshness to show.</p>';
  const freshSection = `<section class="panel" id="freshness">
  <h2>Matched models: how fresh each source read is</h2>
  <p class="tiny muted">Each matched row uses its own sources' read times (Venice, OpenRouter, AntSeed, Surplus), not one shared date. "Oldest source read" is the oldest read used in that match and its age at match time. A row whose source came from a stale last-good read (a read kept from D1 after a failed fetch) is flagged with its age — it counts in matched_total and in matched_with_stale_flagged, never in matched_all_fresh. A row with no readable timestamp says "—", never 0.</p>
  ${freshTable}
  <p class="tiny muted">${freshRows.length ? `Showing ${xesc(fmtNum(freshRows.length))} of ${xesc(fmtNum(matchedList.length))} matched priced rows. ` : ''}JSON: <a href="/api/stats" class="mono">/api/stats</a> → <span class="mono">matched_list</span> · <a href="/api/prices" class="mono">/api/prices</a> → <span class="mono">rows[].matched_at_by_source</span>.</p>
</section>`;
  // v9: the headline matched count, split three ways (all fresh / with a stale-but-flagged source)
  const mTotal = st.matched_total ?? matched;
  const mFresh = st.matched_all_fresh;
  const mStale = st.matched_with_stale_flagged;

  // ── v6: the daily inference price index (one row per UTC day, stored in D1) ──
  const idx = index ?? null;
  const idxToday = idx?.today ?? null;
  const idxDelta = idx?.delta ?? null;
  const idxHist = Array.isArray(idx?.history) ? idx.history : [];
  const idxChart = idxHist.length ? indexHistorySvg(idxHist) : '';
  const dBits = [];
  if (idxDelta) {
    const add = (label, val, d, unit) => { const sv = signedNum(val, d, unit); if (sv !== null) dBits.push(`${label} ${sv}`); };
    add('median gap', idxDelta.median_gap_pct, 1, ' pts');
    add('avg gap', idxDelta.avg_gap_pct, 1, ' pts');
    add('matched', idxDelta.matched, 0, '');
    const mc = idxDelta.median_cheapest_usd ? signedUsd(idxDelta.median_cheapest_usd) : null;
    if (mc !== null) dBits.push(`median cheapest ${mc}`);
    const cb = idxDelta.cheapest_blend_usd ? signedUsd(idxDelta.cheapest_blend_usd) : null;
    if (cb !== null) dBits.push(`lowest ${cb}`);
    add('DIEM staked', idxDelta.diem_staked, 2, '');
    if (idxDelta.source_wins && typeof idxDelta.source_wins.total === 'number' && idxDelta.source_wins.total !== 0) {
      dBits.push(`cheapest-source wins total ${idxDelta.source_wins.total > 0 ? '+' : ''}${idxDelta.source_wins.total}`);
    }
  }
  const idxDeltaLine = idxDelta
    ? `<p class="delta" id="index-delta"><strong>Index vs ${xesc(idxDelta.against_day ?? 'yesterday')}:</strong> ${dBits.length ? xesc(dBits.join(' · ')) : 'nothing comparable changed'}</p>`
    : '<p class="delta" id="index-delta"><strong>Index vs yesterday:</strong> no earlier day is stored yet, so there is no delta to show.</p>';
  const idxRows = idxHist.slice(-10).reverse();
  const idxHistoryTable = idxRows.length
    ? `<h3>Index history (last ${idxRows.length} stored days)</h3>
<table><thead><tr><th class="left">Day</th><th>Median gap</th><th>Avg gap</th><th>Matched</th><th>Median cheapest</th><th>DIEM staked</th></tr></thead><tbody>${idxRows.map((r) => `<tr><td class="left">${xesc(r.day ?? '—')}</td><td>${xesc(r.median_gap_pct === null || r.median_gap_pct === undefined ? '—' : pct(r.median_gap_pct))}</td><td>${xesc(r.avg_gap_pct === null || r.avg_gap_pct === undefined ? '—' : pct(r.avg_gap_pct))}</td><td>${xesc(fmtNum(r.matched))}</td><td>${xesc(p1m(r.median_cheapest_usd))}</td><td>${xesc(r.diem_staked === null || r.diem_staked === undefined ? '—' : fmtNum(r.diem_staked, 2))}</td></tr>`).join('')}</tbody></table>`
    : '';
  const tm = idxToday?.total_models ?? null;
  const sw = idxToday?.source_wins ?? null;
  const indexSection = idxToday
    ? `<section class="panel" id="index">
  <h2>Daily price index</h2>
  <p class="tiny muted">One row per UTC day, written once on the first read of the day: the median gap between the cheapest and the priciest source across matched models, the matched count, which source was cheapest how often, the median cheapest blended price and the lowest blended price on the board (USD per 1M tokens).</p>
  <div class="tiles">
    ${tile('Index: median gap', idxToday.median_gap_pct === null || idxToday.median_gap_pct === undefined ? '—' : pct(idxToday.median_gap_pct), idxToday.day ? `for ${idxToday.day}` : '')}
    ${tile('Index: matched models', fmtNum(idxToday.matched), idxToday.free_rows === null || idxToday.free_rows === undefined ? '' : `${fmtNum(idxToday.free_rows)} free rows kept apart`)}
    ${tile('Median cheapest', p1m(idxToday.median_cheapest_usd), 'blended, USD per 1M tokens')}
    ${tile('Lowest on the board', p1m(idxToday.cheapest_blend_usd), 'one matched model, blended')}
    ${tile('Source wins', sw ? `${fmtNum(sw.antseed)} AntSeed · ${fmtNum(sw.surplus)} Surplus` : '—', sw ? `Venice ${fmtNum(sw.venice)} · OpenRouter ${fmtNum(sw.openrouter)} of ${fmtNum(sw.total)}` : '')}
    ${tile('DIEM staked', idxToday.diem_staked === null || idxToday.diem_staked === undefined ? '—' : fmtNum(idxToday.diem_staked, 2), 'counts only')}
    ${tile('Index days stored', fmtNum(idx?.days ?? idxHist.length), idx?.from_day ? `${xesc(String(idx.from_day))} to ${xesc(String(idxToday.day ?? ''))}` : '')}
    ${tile('Models priced per source', tm ? `${fmtNum(tm.venice)} Venice` : '—', tm ? `OpenRouter ${fmtNum(tm.openrouter)} · AntSeed ${fmtNum(tm.antseed)} · Surplus ${fmtNum(tm.surplus)}` : '')}
  </div>
  ${idxToday.spot_ok === false ? `<p class="delta"><span class="pill warn">partial</span> <span class="tiny muted">today's read did not have the Surplus live spot market: this row is the spot-less read (spot asks left out of gap and cheapest) and writes nothing; the first read today that has the spot market stores the day's row.${idxToday.gap_source === 'stored' ? ' The numbers above are the stored row.' : ''}</span></p>` : ''}
  ${idxDeltaLine}
  <div class="chartwrap">${idxChart || '<p class="muted">The index history starts the first UTC day stored; today is its first point.</p>'}</div>
  <p class="tiny muted">The chart draws the median gap (left axis, %) and the matched model count (right axis) by UTC day. A day with no stored value is a gap, never 0. JSON: <a href="/api/stats" class="mono">/api/stats</a> → <span class="mono">index</span>.</p>
  ${idxHistoryTable}
</section>`
    : '';

  // ── v6: biggest movers since yesterday (from the stored daily snapshots) ──
  const mv = movers ?? null;
  const mvList = Array.isArray(mv?.movers) ? mv.movers : [];
  const mvDay = mv?.against_day ?? againstDay ?? null;
  const moversBody = mvList.length
    ? `<div class="scroll"><table><thead><tr><th>#</th><th class="left">Model</th><th class="left">Source</th><th class="left">Field</th><th>From $/1M</th><th>To $/1M</th><th>Change</th><th>%</th><th class="left">Dir</th></tr></thead><tbody>${mvList.map((m) => `<tr><td>${xesc(fmtNum(m.rank))}</td><td class="left"><a href="/m/${encodeURIComponent(m.slug ?? '')}">${xesc(m.name ?? m.slug ?? '—')}</a></td><td class="left">${xesc(m.source ?? '—')}${m.spot ? ' <span class="pill warn">spot</span>' : ''}</td><td class="left">${xesc(m.field ?? '—')}</td><td>${xesc(p1m(m.from))}</td><td>${xesc(p1m(m.to))}</td><td>${xesc(signedP1m(m.delta_usd))}</td><td>${xesc(m.pct === null || m.pct === undefined ? '—' : `${m.pct > 0 ? '+' : ''}${fmtNum(m.pct, 1)}%`)}</td><td class="left"><span class="pill ${m.dir === 'up' ? 'warn' : 'a'}">${xesc(m.dir ?? '—')}</span></td></tr>`).join('')}</tbody></table></div>`
    : `<p class="muted">${xesc(mv?.note ?? 'No earlier day snapshot is stored yet, so there is nothing to compare against.')}</p>`;
  const moversSection = `<section class="panel" id="movers">
  <h2>Biggest movers since yesterday</h2>
  <p class="tiny muted">The largest price change per 1M tokens on any source, input and output listed separately, against the last stored UTC day snapshot${mvDay ? ` (${xesc(mvDay)})` : ''}. Ranked by the size of the change in USD per 1M tokens.${mv?.count ? ` Top ${xesc(fmtNum(mv.count))} of ${xesc(fmtNum(mv.total_changes ?? 0))} changes.` : ''}</p>
  ${moversBody}
  <p class="tiny muted">A Surplus spot ask is a live spot market that varies per offer. A failed read is "—", never 0. JSON: <a href="/api/movers" class="mono">/api/movers</a> · every change for the day: <a href="/changes">/changes</a>.</p>
</section>`;

  const histSvg = hist ? gapHistogramSvg(hist) : '';
  const winsSvg = wins ? sourceWinsSvg(wins) : '';
  const sellersSvg = ant.ok ? sellersBarSvg(ant.top_sellers ?? []) : '';
  const diemSvg = diemSvgFor(trend.days);

  const histTable = hist && Array.isArray(hist.buckets) && hist.total > 0
    ? `<table><thead><tr><th class="left">Gap bucket</th><th>Models</th><th>Share</th></tr></thead><tbody>${hist.buckets.map((b) => `<tr><td class="left">${xesc(b.label)}</td><td>${xesc(fmtNum(b.count))}</td><td>${xesc(pct(b.share_pct))}</td></tr>`).join('')}</tbody></table>`
    : '<p class="muted">No matched model has two priced sources yet, so there is no gap histogram.</p>';

  const winsTable = wins && wins.total > 0
    ? `<table><thead><tr><th class="left">Source</th><th>Cheapest on</th><th>Share</th></tr></thead><tbody>${[
      ['venice', 'Venice'], ['openrouter', 'OpenRouter'], ['antseed', 'AntSeed'], ['surplus', 'Surplus'],
    ].map(([k, label]) => `<tr><td class="left">${xesc(label)}</td><td>${xesc(fmtNum(wins[k] ?? 0))}</td><td>${xesc(pct(wins.share_pct?.[k]))}</td></tr>`).join('')}</tbody></table>`
    : '<p class="muted">No matched model has a priced source yet.</p>';

  const sellersTable = ant.ok && (ant.top_sellers ?? []).length
    ? `<div class="chartwrap">${sellersSvg}</div>
<table><thead><tr><th class="left">Seller</th><th>24h settled</th><th>Share of 24h</th><th>7d settled</th><th class="left">Flags</th></tr></thead><tbody>${ant.top_sellers.slice(0, 10).map((s) => `<tr><td class="left">${xesc(s.name)}</td><td>${xesc(fmtUsd(s.revenue_24h_usd))}</td><td>${xesc(pct(s.share_24h_pct))}</td><td>${xesc(fmtUsd(s.revenue_7d_usd))}</td><td class="left tiny muted">${s.organic === true ? 'organic' : 'not organic'}${s.tee === true ? ' · TEE' : ''}</td></tr>`).join('')}</tbody></table>`
    : `<p><span class="pill warn">unavailable</span> <span class="tiny muted">${xesc(ant.error ?? 'the AntSeed seller list did not answer')}: the seller chart is empty, not zero.</span></p>`;

  const antTiles = ant.ok
    ? `<div class="tiles">
${tile('AntSeed settled 24h', fmtUsd(ant.sales_summary?.settled_24h_usd ?? null), 'what buyers paid on-chain')}
${tile('AntSeed sellers', fmtNum(ant.sellers_total), 'network total')}
${tile('Top 1 share of 24h', conc ? pct(conc.top1_share_pct) : '—', conc && conc.top1_usd !== null ? fmtUsd(conc.top1_usd) : '')}
${tile('Top 3 share of 24h', conc ? pct(conc.top3_share_pct) : '—', conc && conc.top3_usd !== null ? fmtUsd(conc.top3_usd) : '')}
${tile('Top 10 share of 24h', conc ? pct(conc.top10_share_pct) : '—', conc && conc.top10_usd !== null ? fmtUsd(conc.top10_usd) : '')}
${tile('Organic sellers (read)', conc ? fmtNum(conc.organic_count) : '—', conc ? `of ${fmtNum(conc.sellers_listed)} listed` : '')}
${tile('TEE sellers (read)', conc ? fmtNum(conc.tee_count) : '—', conc ? `of ${fmtNum(conc.sellers_listed)} listed` : '')}
${tile('Sellers read', conc ? fmtNum(conc.sellers_read) : '—', 'top of the seller list')}
</div>`
    : `<p><span class="pill warn">unavailable</span> <span class="tiny muted">antseedstats.com did not answer (${xesc(ant.error ?? 'no answer')}): the AntSeed numbers are empty, not zero.</span></p>`;

  const diemOk = diem.unavailable !== true && diem.staked !== null && diem.staked !== undefined;
  const diemTiles = diemOk
    ? `<div class="tiles">
${tile('DIEM supply', fmtNum(diem.supply, 2), 'counts only')}
${tile('DIEM staked', fmtNum(diem.staked, 2), diem.stale ? `${diem.stale_label ?? 'stale'}, read ${when(diem.read_at)}` : 'counts only')}
${tile('Share staked', pct(diem.share_pct), `of ${fmtNum(diem.supply, 2)} supply`)}
${tile('Days tracked', fmtNum(trend.points), trend.from_day ? `${trend.from_day} to ${trend.to_day}` : '')}
</div>
<div class="chartwrap">${diemSvg || '<p class="muted">No stored DIEM snapshot yet: the line starts the first UTC day the board is requested.</p>'}</div>
<p class="tiny muted">DIEM is shown as counts only: supply, staked and their share, from Base eth_call. Never a price. One snapshot is stored per UTC day; the line adds today's live read.</p>`
    : `<p><span class="pill warn">unavailable</span> <span class="tiny muted">${xesc(diem.reason ?? 'all Base RPCs failed')}: DIEM counts are unavailable, never shown as 0.</span>`;

  // v7: the spot tiles need the live spot read, not just the reference matrix: a failed spot read
  // says unavailable and never shows 0 markets or 0 spot asks
  const spotOk = sp.ok === true && sp.markets_ok === true && spot;
  // v9: a stale spot read prints its age ("stale, 24h") and its read date, never a bare "stale"
  const spStaleNote = sp.markets_stale === true
    ? `<p class="tiny"><span class="pill warn">${xesc(sp.markets_stale_label ?? 'stale')}</span> <span class="muted">the live spot read did not answer; these are the last good read, taken ${xesc(when(sp.markets_read_at))} UTC${sp.markets_stale_age_hours !== null && sp.markets_stale_age_hours !== undefined ? ` (${xesc(fmtNum(sp.markets_stale_age_hours, 2))}h old)` : ''}.</span></p>`
    : '';
  const spotTiles = spotOk
    ? `${spStaleNote}<div class="tiles">
${tile('Surplus markets', fmtNum(spot.markets), spot.markets_with_ask !== null ? `${fmtNum(spot.markets_with_ask)} with a live ask` : '')}
${tile('Median live discount', spot.median_live_discount_pct === null || spot.median_live_discount_pct === undefined ? '—' : pct(spot.median_live_discount_pct), 'across matched models')}
${tile('Max live discount', spot.max_live_discount_pct === null || spot.max_live_discount_pct === undefined ? '—' : pct(spot.max_live_discount_pct), 'single best spot ask')}
${tile('Median sellers', fmtNum(spot.median_sellers), 'per spot market')}
${tile('Matched models', fmtNum(spot.matched_models), `of ${fmtNum(matched)} matched`)}
${tile('Spot asks (matched)', fmtNum(spot.spot_models), `${fmtNum(spot.models_with_discount)} with a numeric discount`)}
</div>
${(spot.top ?? []).length ? `<table><thead><tr><th class="left">Model</th><th>Live discount</th><th>Sellers</th><th>Spot ask / 1M</th></tr></thead><tbody>${spot.top.map((t) => `<tr><td class="left"><a href="/m/${encodeURIComponent(t.slug)}">${xesc(t.name)}</a></td><td>${xesc(pct(t.live_discount_pct))}</td><td>${xesc(fmtNum(t.sellers))}</td><td>${xesc(t.input === null ? '—' : `$${fmtNum(t.input, 3)} / $${fmtNum(t.output, 3)}`)}</td></tr>`).join('')}</tbody></table>` : ''}
<p class="tiny muted">The Surplus spot ask is a live spot market that varies per offer; the live discount is against its reference price. It is not a listed price.</p>`
    : `<p><span class="pill warn">unavailable</span> <span class="tiny muted">${xesc(sp.error ?? sp.markets_error ?? 'api.surplusintelligence.ai did not answer')}: the Surplus spot numbers are empty, not zero.</span></p>`;

  // model badge examples: biggest gaps first, then the cheapest matched models
  const seen = new Set();
  const examples = [];
  const pushEx = (slug, name, cheapest) => {
    if (!slug || seen.has(slug) || examples.length >= 4) return;
    if (!cheapest || cheapest.source === undefined || cheapest.input === null || cheapest.output === null) return;
    seen.add(slug);
    examples.push({ slug, name: name ?? slug, cheapest });
  };
  for (const g of pricing.biggest_gaps ?? []) pushEx(g.slug, g.name, g.cheapest);
  for (const c of pricing.cheapest ?? []) pushEx(c.slug, c.name, c);

  const siteSnip = badgeSnippets({ origin: base, imgPath: '/badge/site.svg', linkPath: '/', alt: 'inference prices: matched models and median gap' });
  const siteB = siteBadge(st);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Inference statistics — price board</title>
<meta name="description" content="Live inference statistics: Venice, OpenRouter, AntSeed and Surplus Intelligence prices for the same matched models, the median and average gap, a gap histogram, which source is cheapest, AntSeed seller concentration on-chain, DIEM staked over time and Surplus spot discounts.">
<style>${STATS_CSS}</style>
</head>
<body>
<p class="tiny nav"><a href="/">← price board</a> · <a href="/changes">changes by day</a> · <a href="/calculator">cost calculator</a> · <a href="/mcp">MCP for agents</a> · <a href="/cards">stat cards</a> · <a href="/cards#embed">embeddable charts</a> · <a href="/feed.xml">Atom feed</a> · <a href="/llms.txt">llms.txt</a> · <a href="/api/stats" class="mono">/api/stats</a></p>
<header>
  <h1>Inference statistics</h1>
  <p class="sub">The same model priced on Venice, OpenRouter, AntSeed and Surplus Intelligence, and what the on-chain numbers say. Server-rendered from a live read at ${xesc(when(readAt))} UTC${st.day ? ` · day ${xesc(st.day)}` : ''}. No key, no client script.</p>
</header>

<section class="panel" id="today">
  <h2>Today at a glance</h2>
  <div class="tiles">
    ${tile('Matched models', fmtNum(mTotal), 'matched_total: same model on 2+ sources')}
    ${tile('Matched all fresh', fmtNum(mFresh), 'matched_all_fresh: no stale-flagged source in the match')}
    ${tile('Stale-flagged matches', fmtNum(mStale), 'matched_with_stale_flagged: counted in matched_total, never in all fresh')}
    ${tile('Median gap', pricing.median_gap_pct === null || pricing.median_gap_pct === undefined ? '—' : pct(pricing.median_gap_pct), 'cheapest vs priciest source')}
    ${tile('Average gap', pricing.avg_gap_pct === null || pricing.avg_gap_pct === undefined ? '—' : pct(pricing.avg_gap_pct), `${fmtNum(pricing.gaps_compared ?? 0)} models with a gap`)}
    ${tile('Free rows', fmtNum(st.free_rows), 'kept apart from priced rows')}
  </div>
  <h3>Which source is cheapest</h3>
  <div class="chartwrap">${winsSvg}</div>
  ${winsTable}
  <p class="tiny muted">Blend: ${xesc(st.blend_basis ?? '0.75 x input + 0.25 x output, USD per 1M tokens')}. A missing price is "—", never 0.</p>
</section>

${indexSection}

${moversSection}

${freshSection}

<section class="panel" id="gaps">
  <h2>Gap histogram</h2>
  <p class="tiny muted">Counts of matched priced models by how far apart the cheapest and the priciest listed source are, USD per 1M tokens blended.</p>
  <div class="chartwrap">${histSvg}</div>
  ${histTable}
</section>

<section class="panel" id="antseed">
  <h2>AntSeed on-chain stats</h2>
  ${antTiles}
  <h3>Top sellers by 24h settled revenue</h3>
  ${sellersTable}
  <p class="tiny muted">Source: antseedstats.com (CC BY 4.0, antseedstats.com), read at ${xesc(when(ant.fetched_at ?? readAt))} UTC. A seller's revenue is what buyers settled to it on-chain, not a count of outside buyers; concentration is the sellers read as a share of the network's 24h settled volume.</p>
</section>

<section class="panel" id="diem">
  <h2>DIEM supply and staked</h2>
  ${diemTiles}
</section>

<section class="panel" id="surplus">
  <h2>Surplus Intelligence spot discounts</h2>
  ${spotTiles}
</section>

<section class="panel" id="what">
  <h2>What this is and isn't</h2>
  <ul>
    <li>Settled seller revenue is what buyers paid a seller on-chain. It is not a count of outside buyers, and it does not say who the buyer was.</li>
    <li>Surplus spot asks vary per offer: the live discount is a live spot market against a reference price, not a listed price.</li>
    <li>DIEM is counts only: supply, staked and their share read from Base. Never a price.</li>
    <li>A missing or failed read is "unavailable" or "—", never 0.</li>
    <li>An AntSeed listing is what a seller advertises, not a sale. Nothing here is investment advice.</li>
  </ul>
</section>

<section class="panel" id="badges">
  <h2>Add a badge to your README or site</h2>
  <p class="tiny muted">Every badge is a live SVG from this board and links back to it.</p>
  <h3>Site badge</h3>
  <div class="badgerow"><a href="/"><img src="/badge/site.svg" alt="inference prices badge" height="20"></a> <span class="tiny muted">${xesc(siteB.label)}: ${xesc(siteB.value)}</span></div>
  <p class="tiny muted" style="margin:8px 0 2px">Markdown</p>
  <pre>${xesc(siteSnip.markdown)}</pre>
  <p class="tiny muted" style="margin:8px 0 2px">HTML</p>
  <pre>${xesc(siteSnip.html)}</pre>
  <h3>Model badges</h3>
  ${examples.length ? examples.map((ex) => {
    const b = modelBadge({ slug: ex.slug, cheapest: ex.cheapest });
    return `<p class="tiny" style="margin:10px 0 2px"><strong>${xesc(ex.name)}</strong></p>
<div class="badgerow"><a href="/m/${encodeURIComponent(ex.slug)}"><img src="/badge/${encodeURIComponent(ex.slug)}.svg" alt="${xesc(ex.slug)} inference price badge" height="20"></a></div>
<p class="tiny muted" style="margin:8px 0 2px">Markdown</p>
<pre>${xesc(badgeSnippets({ origin: base, imgPath: `/badge/${encodeURIComponent(ex.slug)}.svg`, linkPath: `/m/${encodeURIComponent(ex.slug)}`, alt: `${ex.slug} inference price: ${b.value}` }).markdown)}</pre>
<p class="tiny muted" style="margin:8px 0 2px">HTML</p>
<pre>${xesc(badgeSnippets({ origin: base, imgPath: `/badge/${encodeURIComponent(ex.slug)}.svg`, linkPath: `/m/${encodeURIComponent(ex.slug)}`, alt: `${ex.slug} inference price: ${b.value}` }).html)}</pre>`;
  }).join('') : '<p class="muted">No matched model with a price yet, so no model badge examples.</p>'}
  <p class="tiny muted">Any slug works: <span class="mono">/badge/&lt;slug&gt;.svg</span> — the slug is the same one <a href="/api/prices">/api/prices</a> lists.</p>
</section>

<footer>
  <p>Data as of ${xesc(when(readAt))} UTC. Sources: Venice, OpenRouter, antseedstats.com (CC BY 4.0, antseedstats.com), Surplus Intelligence, DIEM via Base eth_call. JSON for everything on this page: <a href="/api/stats" class="mono">/api/stats</a> · stat cards for posting: <a href="/cards">/cards</a>.</p>
  <p>Nothing here is investment advice.</p>
</footer>
</body>
</html>`;
}

// small alias so a missing trend never throws
function diemSvgFor(days) {
  try { return diemLineSvg(days ?? []); } catch { return ''; }
}
