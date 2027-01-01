// worker/pages.js — v17: the dedicated research pages of the price board site:
//   GET /prices   searchable, sortable model table by venue: cheapest place, gap, per-venue prices
//   GET /venues   one section per venue: Venice, OpenRouter, AntSeed, DeepInfra, Surplus Intelligence
//   GET /diem     DIEM supply, staked and history (counts only, never a price)
// Every page is server-rendered inside the shared shell (worker/site.js): sticky nav with the
// active page marked, breadcrumbs, footer, dark mode. No external asset, no hand-typed price:
// every number comes from the board read / /api/stats payload passed in, and a failed read says
// "unavailable", never 0.

import { pageShell, esc } from './site.js';
import { fmtNum, fmtUsd } from './stats.js';
// v46: the cleared-volume sentence (what buyers settled on AntSeed, next to the asks) — from the
// same board read, never hardcoded; an unavailable read says so, never $0
import { clearedPayload, clearedSentence } from './cleared.js';
// v46: per-seller cleared USDC (antseedstats.com, chain-indexed) beside each seller's cheapest ask
import { antseedClearedSentence, onchainCrosscheckSentence } from './antseed-cleared.js';
import { diemLineSvg } from './charts.js';

/** USD per 1M tokens, more decimals for a small price and never padded past 2. null -> '—'. */
export const p1m = (n) => {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  const abs = Math.abs(v);
  const d = abs === 0 ? 2 : abs < 0.01 ? 5 : abs < 1 ? 4 : 2;
  let s = v.toFixed(d);
  if (s.includes('.')) s = s.replace(/(\.\d\d\d*?)0+$/, '$1');
  return `$${s}`;
};
export const pct1 = (n) => (n === null || n === undefined || !Number.isFinite(Number(n)) ? '—' : `${Math.round(Number(n) * 10) / 10}%`);
const when = (iso) => String(iso ?? '').replace('T', ' ').slice(0, 16);
const num = (n) => (n === null || n === undefined || !Number.isFinite(Number(n)) ? null : Number(n));
const srcCls = (s) => (s === 'venice' ? 'v' : s === 'openrouter' ? 'o' : s === 'antseed' ? 'a' : s === 'deepinfra' ? 'd' : 's');
const pill = (s, spot = false) => `<span class="pill ${srcCls(s)}">${esc(s)}${spot ? ' spot' : ''}</span>`;
const SOURCE_LABEL = { venice: 'Venice', openrouter: 'OpenRouter', antseed: 'AntSeed', deepinfra: 'DeepInfra', surplus: 'Surplus' };
const tile = (k, v, n = '') => `<div class="tile"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div>${n ? `<div class="n">${esc(n)}</div>` : ''}</div>`;

/** One board read -> the row's per-venue tags for the filter select on /prices. */
function rowTags(r) {
  const t = [];
  if (r.matched) t.push('matched');
  if (r.gap_pct !== null && r.gap_pct !== undefined) t.push('gap');
  if (r.cheapest && r.cheapest.source === 'venice') t.push('cheaper-venice');
  if (r.cheapest && r.cheapest.source === 'openrouter') t.push('cheaper-openrouter');
  if (r.cheapest && r.cheapest.source === 'antseed') t.push('cheaper-antseed');
  if (r.cheapest && r.cheapest.source === 'deepinfra') t.push('cheaper-deepinfra');
  if (r.cheapest && r.cheapest.source === 'surplus') t.push('cheaper-surplus');
  if (r.venice && r.openrouter && r.venice.blend < r.openrouter.blend) t.push('cheaper-venice');
  if (r.venice && r.openrouter && r.openrouter.blend < r.venice.blend) t.push('cheaper-openrouter');
  return [...new Set(t)].join(' ');
}

/** GET /prices — the full model table: every priced row across the five venues, with the
 *  cheapest place, its blended price and the % gap; free listings kept apart. Server-rendered,
 *  then one small inline script adds live search, the filter and column sorting (no JS: the
 *  table is still complete and ?q= filters on the server). */
export function pricesPageHtml({ board = {}, stats = null, fetchedAt = null, q = '', origin = '' } = {}) {
  const rows = Array.isArray(board.rows) ? board.rows : [];
  const free = Array.isArray(board.free_rows) ? board.free_rows : [];
  const errs = board.errors ?? {};
  const counts = board.counts ?? {};
  const readAt = fetchedAt ?? board.fetched_at ?? null;
  // v46: the cleared-volume line (what buyers actually settled on AntSeed, last 24h)
  const clearedTxt = clearedSentence(clearedPayload(board, { fetchedAt: readAt, n: 1 }));
  const qq = String(q ?? '').trim().toLowerCase();
  const priced = rows.filter((r) => r && r.free !== true);
  // server-side ?q= filter (works without JS); the inline script filters the same way as you type
  const matchQ = (r) => !qq || String(r.name ?? '').toLowerCase().includes(qq) || String(r.slug ?? '').toLowerCase().includes(qq);
  const shown = priced.filter(matchQ);
  const defaultSort = (a, b) => {
    const ga = num(a.gap_pct);
    const gb = num(b.gap_pct);
    if (ga === null && gb === null) return String(a.slug).localeCompare(String(b.slug));
    if (ga === null) return 1;
    if (gb === null) return -1;
    return gb - ga || String(a.slug).localeCompare(String(b.slug));
  };
  const sorted = [...shown].sort(defaultSort);
  const cell = (v, sortKey, extra = '') => (v === null || v === undefined || v === ''
    ? `<td class="muted"${extra}>—</td>`
    : `<td data-v="${esc(String(v))}"${extra}>${esc(String(v))}</td>`);
  const inOut = (side, sortKeyIn, sortKeyOut) => (side && side.input !== null && side.input !== undefined
    ? `<td data-v="${esc(String(side.input))}">${esc(p1m(side.input))}</td><td data-v="${esc(String(side.output))}">${esc(p1m(side.output))}</td>`
    : '<td class="muted">—</td><td class="muted">—</td>');

  const body = sorted.map((r) => {
    const v = r.venice ?? null;
    const o = r.openrouter ?? null;
    const a = r.antseed && r.antseed.paid !== false ? r.antseed : null;
    const d = r.deepinfra ?? null;
    const s = r.surplus ?? null;
    const ref = s && s.reference ? s.reference : null;
    const spot = s && s.spot ? s.spot : null;
    const ch = r.cheapest ?? null;
    const gap = num(r.gap_pct);
    const search = `${String(r.name ?? '').toLowerCase()} ${String(r.slug ?? '').toLowerCase()}`;
    const srcTxt = [v ? 'venice' : '', o ? 'openrouter' : '', a ? 'antseed' : '', d ? 'deepinfra' : '', ref || spot ? 'surplus' : ''].filter(Boolean).join(' ');
    return `<tr data-search="${esc(search)}" data-src="${esc(srcTxt)}" data-tags="${esc(rowTags(r))}">`
      + `<td class="left"><a href="/m/${encodeURIComponent(r.slug)}">${esc(r.name ?? r.slug)}</a><br><span class="tiny mono muted">${esc(r.slug)}</span></td>`
      + `<td class="left">${ch ? pill(ch.source, ch.spot === true) : '<span class="muted">—</span>'}</td>`
      + (ch && num(ch.blend) !== null ? `<td data-v="${esc(String(ch.blend))}"><b>${esc(p1m(ch.blend))}</b></td>` : '<td class="muted">—</td>')
      + (ch && num(ch.input) !== null ? `<td data-v="${esc(String(ch.input))}">${esc(p1m(ch.input))}</td><td data-v="${esc(String(ch.output))}">${esc(p1m(ch.output))}</td>` : '<td class="muted">—</td><td class="muted">—</td>')
      + inOut(v) + inOut(o)
      + (a ? inOut(a) : '<td class="muted">—</td><td class="muted">—</td>')
      + (d ? inOut(d) : '<td class="muted">—</td><td class="muted">—</td>')
      + (ref ? `<td data-v="${esc(String(ref.input))}">${esc(p1m(ref.input))}</td><td data-v="${esc(String(ref.output))}">${esc(p1m(ref.output))}</td>` : '<td class="muted">—</td><td class="muted">—</td>')
      + (spot ? `<td data-v="${esc(String(spot.input))}">${esc(p1m(spot.input))}</td><td data-v="${esc(String(spot.output))}">${esc(p1m(spot.output))}</td>` : '<td class="muted">—</td><td class="muted">—</td>')
      + (spot && spot.sellers_this_model !== null && spot.sellers_this_model !== undefined ? `<td data-v="${esc(String(spot.sellers_this_model))}">${esc(fmtNum(spot.sellers_this_model))}</td>` : '<td class="muted">—</td>')
      + (gap !== null ? `<td data-v="${esc(String(gap))}">${esc(pct1(gap))}</td>` : '<td class="muted">—</td>')
      + '</tr>';
  }).join('\n');

  const freeRows = free.map((r) => {
    const a = r.antseed ?? null;
    const s = r.surplus ?? null;
    const spot = s && s.spot ? s.spot : null;
    const bits = [];
    if (a && a.free_seller) bits.push(`AntSeed free seller: ${esc(a.free_seller)}`);
    if (a && a.free_listings) bits.push(`${esc(fmtNum(a.free_listings))} free listing${a.free_listings === 1 ? '' : 's'}`);
    if (spot) bits.push(`Surplus spot ${esc(p1m(spot.input))} / ${esc(p1m(spot.output))}`);
    return `<tr><td class="left"><a href="/m/${encodeURIComponent(r.slug)}">${esc(r.name ?? r.slug)}</a></td><td class="left">${bits.join(' · ') || 'free listing'}</td></tr>`;
  }).join('');

  const errBanner = Object.keys(errs).length
    ? `<div class="banner" id="errors"><b>Some sources did not answer on this read:</b> ${Object.entries(errs).map(([k, v]) => `<span class="mono">${esc(k)}</span> ${esc(String(v).slice(0, 80))}`).join(' · ')}. Those columns are empty, not zero.</div>`
    : '';

  const tableHtml = sorted.length
    ? `<div class="scroll"><table id="ptbl">
<thead><tr>
<th class="left" data-sort="text">Model<span class="arrow">↕</span></th>
<th class="left" data-sort="text">Cheapest<span class="arrow">↕</span></th>
<th data-sort="num">Blend<span class="arrow">↕</span></th>
<th data-sort="num">Cheapest in<span class="arrow">↕</span></th>
<th data-sort="num">Cheapest out<span class="arrow">↕</span></th>
<th data-sort="num">Venice in<span class="arrow">↕</span></th><th data-sort="num">Venice out<span class="arrow">↕</span></th>
<th data-sort="num">OpenRouter in<span class="arrow">↕</span></th><th data-sort="num">OpenRouter out<span class="arrow">↕</span></th>
<th data-sort="num">AntSeed in<span class="arrow">↕</span></th><th data-sort="num">AntSeed out<span class="arrow">↕</span></th>
<th data-sort="num">DeepInfra in<span class="arrow">↕</span></th><th data-sort="num">DeepInfra out<span class="arrow">↕</span></th>
<th data-sort="num">Surplus ref in<span class="arrow">↕</span></th><th data-sort="num">Surplus ref out<span class="arrow">↕</span></th>
<th data-sort="num">Spot in<span class="arrow">↕</span></th><th data-sort="num">Spot out<span class="arrow">↕</span></th>
<th data-sort="num">Spot sellers (this model)<span class="arrow">↕</span></th>
<th data-sort="num">Gap<span class="arrow">↕</span></th>
</tr></thead>
<tbody id="ptbody">${body}</tbody>
</table></div>
<p class="tiny muted" id="pcount">${shown.length} of ${priced.length} priced rows shown${qq ? ` (filtered on “${esc(q)}”)` : ''} · sorted by gap, widest first</p>`
    : `<p class="empty" id="pcount">No priced model matches${qq ? ` “${esc(q)}”` : ''}. ${priced.length} priced rows in this read.</p>`;

  const pageBody = `<main class="wrap">
<header class="pagehead">
  <h1>Prices <em>per model, per venue.</em></h1>
  <p class="sub">Every priced model the board matched across Venice, OpenRouter, AntSeed, DeepInfra and Surplus Intelligence, USD per 1M tokens: the cheapest place, its blended price, the gap, and what each venue charges. Read live at ${esc(when(readAt))} UTC · ${esc(fmtNum(counts.matched_total ?? counts.matched_any ?? 0))} matched models · ${esc(fmtNum(counts.free_rows ?? 0))} free listings kept apart.</p>
</header>
${errBanner}
<div class="controls">
  <input type="search" id="siteq" name="q" value="${esc(q ?? '')}" placeholder="Search a model, e.g. gemini, qwen, claude" autocomplete="off" aria-label="Search models" data-live="1">
  <select id="pfilter" aria-label="Filter rows">
    <option value="all">All rows</option>
    <option value="matched">Matched (2+ venues)</option>
    <option value="gap">Has a gap (2 priced venues)</option>
    <option value="cheaper-venice">Cheapest on Venice</option>
    <option value="cheaper-openrouter">Cheapest on OpenRouter</option>
    <option value="cheaper-antseed">Cheapest on AntSeed</option>
    <option value="cheaper-deepinfra">Cheapest on DeepInfra</option>
    <option value="cheaper-surplus">Cheapest on Surplus</option>
  </select>
</div>
<div class="panel flush" style="padding:10px 12px">
${tableHtml}
<p class="tiny muted" style="margin:8px 0 0">Blended price = 0.75 × input + 0.25 × output, USD per 1M tokens. Click a column heading to sort. A missing price is “—”, never 0; a source that failed to answer shows in the banner above and leaves its column empty. A Surplus spot ask is a live spot market that varies per offer; its reference price is the listed one. “Spot sellers (this model)” is upstream num_sellers (distinct sellers on that model); Surplus also publishes a healthy_seller_count counted per provider, which can be higher and is not a subset of it. AntSeed is the cheapest trusted seller's listed price, not a sale; DeepInfra is its public list price per 1M tokens (cents per token x 10000).</p>
<p class="tiny" id="cleared-note"><b>AntSeed cleared.</b> ${esc(clearedTxt)} <a href="/api/cleared" class="mono">/api/cleared</a></p>
</div>
${free.length ? `<section class="panel" id="free">
<h2 style="margin-top:0">Free listings ($0)</h2>
<p class="tiny muted">Every listed price for these models is $0 (free AntSeed sellers, OpenRouter <span class="mono">:free</span> listings). They are kept out of cheapest and gap: a free offer is not a price to compare.</p>
<div class="scroll"><table><thead><tr><th class="left">Model</th><th class="left">Free offer</th></tr></thead><tbody>${freeRows}</tbody></table></div>
</section>` : ''}
<section class="panel" id="next">
<h3>Next</h3>
<p class="tiny muted">One model on its own page: <span class="mono">/model/&lt;slug&gt;</span> (every source, history chart, badge). Per venue: <a href="/venues">/venues</a>. Which venue is cheapest most often: <a href="/leaderboard">/leaderboard</a>. What changed today: <a href="/changes">/changes</a>. A bill for your workload: <a href="/calculator">/calculator</a>. JSON: <a href="/api/prices" class="mono">/api/prices</a> · <a href="/api/leaderboard" class="mono">/api/leaderboard</a> · CSV: <a href="/api/prices.csv" class="mono">/api/prices.csv</a>.</p>
</section>
</main>`;

  const script = `<script>
(function(){
  var q=document.getElementById('siteq'), f=document.getElementById('pfilter');
  var tbl=document.getElementById('ptbl'); if(!tbl) return;
  var tbody=tbl.querySelector('tbody');
  var count=document.getElementById('pcount');
  var all=Array.prototype.slice.call(tbody.querySelectorAll('tr'));
  var state={sort:null,dir:-1};
  function cellVal(tr,idx,kind){
    var td=tr.children[idx]; if(!td) return '';
    var raw=td.getAttribute('data-v');
    if(kind==='num'){ if(raw===null||raw==='') return null; var n=parseFloat(raw); return isFinite(n)?n:null; }
    return (raw!==null&&raw!=='')?raw:(td.textContent||'').trim();
  }
  function apply(){
    var term=(q&&q.value||'').toLowerCase().trim(), mode=(f&&f.value)||'all';
    var shown=0;
    all.forEach(function(tr){
      var hay=tr.getAttribute('data-search')||'';
      var ok=(!term||hay.indexOf(term)>=0);
      if(ok&&mode!=='all') ok=(tr.getAttribute('data-tags')||'').split(' ').indexOf(mode)>=0;
      tr.style.display=ok?'':'none'; if(ok) shown++;
    });
    if(count) count.textContent=shown+' of '+all.length+' priced rows shown';
  }
  function sortBy(th){
    var idx=Array.prototype.indexOf.call(th.parentNode.children,th);
    var kind=th.getAttribute('data-sort')||'text';
    var key=idx;
    if(state.sort===key) state.dir=-state.dir; else { state.sort=key; state.dir=(kind==='num')?-1:1; }
    all.sort(function(a,b){
      var va=cellVal(a,idx,kind), vb=cellVal(b,idx,kind);
      if(va===null&&vb===null) return 0; if(va===null) return 1; if(vb===null) return -1;
      if(kind==='num') return (va-vb)*state.dir;
      return String(va).localeCompare(String(vb))*state.dir;
    });
    all.forEach(function(tr){ tbody.appendChild(tr); });
    Array.prototype.forEach.call(th.parentNode.children,function(h){ h.classList.remove('sorted'); });
    th.classList.add('sorted');
  }
  Array.prototype.forEach.call(tbl.querySelectorAll('th[data-sort]'),function(th){
    th.addEventListener('click',function(){ sortBy(th); });
  });
  if(q){ q.addEventListener('input',apply); }
  if(f){ f.addEventListener('change',apply); }
  var form=document.getElementById('sitesearch');
  if(form){ form.setAttribute('action','/prices'); form.addEventListener('submit',function(e){ e.preventDefault(); apply(); }); }
  apply();
})();
</script>`;

  return pageShell({
    title: 'Prices — every model, every venue — inference price board',
    description: 'Searchable, sortable table of what each AI model costs per 1M tokens on Venice, OpenRouter, AntSeed, DeepInfra and Surplus Intelligence: cheapest place, blended price and % gap.',
    active: 'prices',
    trail: [{ label: 'Prices' }],
    fetchedAt: readAt,
    body: pageBody,
    script,
    noSearchScript: true,
  });
}

/** GET /venues — one section per venue: what it listed, which models it is cheapest on, its read
 *  time and a failed-read state. Every number from the board read and the /api/stats payload. */
export function venuesPageHtml({ board = {}, stats = null, fetchedAt = null, origin = '', clearedOnchain = null, boardError = null } = {}) {
  const readAt = fetchedAt ?? board.fetched_at ?? null;
  // v46.4: when the board read itself failed the route still renders this page (200 HTML) with
  // the cleared table from the antseedstats read and an explicit unavailable line here — the
  // venue tables below say unavailable, never 0.
  const boardUnavailableLine = boardError
    ? `<p id="board-unavailable"><span class="pill bad">unavailable</span> <span class="tiny muted">The board read failed right now (${esc(String(boardError).slice(0, 140))}); the venue tables below are empty, not zero. The AntSeed seller cleared table is read separately and is shown below when it answered. <a href="/venues">Try again</a>.</span></p>`
    : '';
  const st = stats ?? {};
  const counts = board.counts ?? {};
  const errs = board.errors ?? {};
  const pricing = st.pricing ?? {};
  const wins = pricing.source_wins ?? null;
  const rows = Array.isArray(board.rows) ? board.rows : [];
  const paid = rows.filter((r) => r && r.free !== true);
  const readAtBy = board.read_at_by_source ?? {};
  const staleBy = board.stale_by_source ?? {};

  const winLine = (src) => {
    if (!wins || wins.total === undefined || wins.total === null) return 'cheapest source counts not in this read';
    const n = wins[src] ?? 0;
    const share = wins.share_pct && wins.share_pct[src] !== null && wins.share_pct[src] !== undefined ? ` (${wins.share_pct[src]}%)` : '';
    return `cheapest on ${fmtNum(n)} of ${fmtNum(wins.total)} matched models${share}`;
  };
  const cheapestOn = (src) => paid
    .filter((r) => r.matched && r.cheapest && r.cheapest.source === src)
    .sort((a, b) => (num(a.cheapest.blend) ?? 1e9) - (num(b.cheapest.blend) ?? 1e9))
    .slice(0, 8);
  const winTable = (src) => {
    const list = cheapestOn(src);
    if (!list.length) return `<p class="empty">No matched model is cheapest on ${esc(SOURCE_LABEL[src] ?? src)} in this read.</p>`;
    return `<div class="scroll"><table><thead><tr><th class="left">Model</th><th>${esc(SOURCE_LABEL[src] ?? src)} in</th><th>out</th><th>Blended</th><th>Gap</th></tr></thead><tbody>${list.map((r) => `<tr><td class="left"><a href="/m/${encodeURIComponent(r.slug)}">${esc(r.name ?? r.slug)}</a></td><td>${esc(p1m(r.cheapest.input))}</td><td>${esc(p1m(r.cheapest.output))}</td><td>${esc(p1m(r.cheapest.blend))}</td><td>${r.gap_pct !== null && r.gap_pct !== undefined ? esc(pct1(r.gap_pct)) : '—'}</td></tr>`).join('')}</tbody></table></div>`;
  };
  const srcState = (src, key, errKey) => {
    if (errs[errKey]) return `<p><span class="pill bad">unavailable</span> <span class="tiny muted">${esc(String(errs[errKey]).slice(0, 140))} — this venue's column is empty, not zero.</span></p>`;
    const ra = readAtBy[key];
    const stale = staleBy[key] === true;
    return `<p class="tiny muted">Read at ${esc(when(ra))} UTC${stale ? ' · <span class="pill warn">stale</span> served from the last good read' : ''}.</p>`;
  };

  const veniceCount = counts.venice_text_priced;
  const orCount = counts.openrouter_priced;
  const as = board.antseed ?? {};
  // v46: what buyers actually settled on AntSeed, next to the asks (unavailable, never $0)
  const clearedTxt = clearedSentence(clearedPayload(board, { fetchedAt, n: 1 }));
  const sp = board.surplus ?? {};
  const spStats = (st.surplus && st.surplus.spot_stats) ?? null;
  const asStats = st.antseed ?? {};
  const asSum = asStats.sales_summary ?? as.summary ?? null;
  const topSellers = Array.isArray(asStats.top_sellers) ? asStats.top_sellers : [];
  // v46.3: the per-seller cleared USDC read (antseedstats.com/api/v1/sellers, chain-indexed) with
  // each seller's cheapest paid ask beside it. Every cell comes from that payload; an unavailable
  // read says so, never $0.
  const onchainTxt = antseedClearedSentence(clearedOnchain);
  const clearedSellers = Array.isArray(clearedOnchain?.sellers) ? clearedOnchain.sellers : [];
  const clearedSellersOk = clearedOnchain?.ok === true && clearedSellers.length > 0;
  // v46.4: the optional AntseedChannels cross-check (?onchain=1): ChannelSettled logs per seller
  // wallet over the last 432,000 Base blocks (24h at 200ms per block), gross (delta) and net
  // (delta - platformFee). Shown only when that block was read; a failed block says unavailable.
  const cc = clearedOnchain && typeof clearedOnchain === 'object' ? (clearedOnchain.crosscheck ?? null) : null;
  const ccOk = cc?.ok === true;
  const ccTxt = onchainCrosscheckSentence(cc);
  const ccRowFor = (s) => {
    if (!ccOk) return null;
    const key = String(s?.name ?? '').trim().toLowerCase();
    const addr = String(s?.address ?? '').trim().toLowerCase();
    return (Array.isArray(cc.sellers) ? cc.sellers : []).find((r) => (addr && String(r.address ?? '').toLowerCase() === addr) || (key && String(r.name ?? '').trim().toLowerCase() === key)) ?? null;
  };
  const sellerAskTxt = (s) => (s && s.ask ? `${p1m(s.ask.input_usd_per_m)} / ${p1m(s.ask.output_usd_per_m)}` : 'not listed');
  const sellerUsdCell = (v) => (v === null || v === undefined ? 'unavailable' : fmtUsd(v));
  const sellerIntCell = (v) => (v === null || v === undefined ? 'unavailable' : fmtNum(v));
  const clearedSellerRow = (s) => {
    const rep = s.reputation === null || s.reputation === undefined ? 'unavailable' : String(s.reputation);
    const org = s.organic === true ? 'yes' : (s.organic === false ? 'no' : 'unavailable');
    const ccCells = ccOk
      ? (() => {
        const r = ccRowFor(s);
        if (!r) return '<td>not read</td><td>not read</td><td>not read</td>';
        return `<td>${esc(sellerUsdCell(r.gross_usdc))}</td><td>${esc(sellerUsdCell(r.net_usdc))}</td><td>${esc(sellerIntCell(r.channel_settles))}</td>`;
      })()
      : '';
    return `<tr><td class="left">${esc(s.name ?? s.address ?? '—')}</td><td>${esc(sellerAskTxt(s))}</td><td>${esc(sellerUsdCell(s.cleared_usdc_24h))}</td><td>${esc(sellerUsdCell(s.cleared_usdc_7d))}</td><td>${esc(sellerUsdCell(s.cleared_usdc_all_time))}</td><td>${esc(sellerIntCell(s.settles))}</td><td>${esc(sellerIntCell(s.requests))}</td><td>${esc(rep)}</td><td>${esc(org)}</td>${ccCells}</tr>`;
  };
  const clearedSellerHead = `<tr><th class="left">Seller</th><th>Cheapest ask · in / out</th><th>Cleared · 24h</th><th>7d</th><th>All time</th><th>Settles</th><th>Requests</th><th>Reputation</th><th>Organic</th>${ccOk ? '<th>Cross-check · gross</th><th>Cross-check · net</th><th>ChannelSettled logs</th>' : ''}</tr>`;
  const ccLine = cc ? `<p class="tiny" id="cleared-crosscheck"><b>Cross-check.</b> ${esc(ccTxt)} <a href="/api/antseed-cleared?onchain=1" class="mono">/api/antseed-cleared?onchain=1</a></p>` : '';

  const veniceSec = `<section class="panel" id="venice">
<h2 style="margin-top:0">${pill('venice')} Venice</h2>
<p class="sub">Venice's own public model list, <span class="mono">api.venice.ai/api/v1/models</span>: <span class="mono">model_spec.pricing.{input,output}.usd</span>, already USD per 1M tokens.</p>
${srcState('venice', 'venice', 'venice')}
<div class="tiles cols-3">
${tile('Priced rows', errs.venice ? 'unavailable' : fmtNum(veniceCount), 'text models with a price')}
${tile('Cheapest on', wins && wins.total ? fmtNum(wins.venice ?? 0) : '—', winLine('venice'))}
${tile('Median gap where priced', pricing.median_gap_pct !== null && pricing.median_gap_pct !== undefined ? pct1(pricing.median_gap_pct) : '—', 'across all matched models')}
</div>
<h3>Cheapest on Venice</h3>
${winTable('venice')}
<p class="tiny muted">All Venice rows: <a href="/api/prices">/api/prices</a> (filter <span class="mono">venice != null</span>) · models: <a href="/prices">/prices</a>.</p>
</section>`;

  const orSec = `<section class="panel" id="openrouter">
<h2 style="margin-top:0">${pill('openrouter')} OpenRouter</h2>
<p class="sub">OpenRouter's public model list, <span class="mono">openrouter.ai/api/v1/models</span>: <span class="mono">pricing.{prompt,completion}</span> per token × 1e6, and <span class="mono">input_cache_read</span> for the cached input price. <span class="mono">:free</span> listings are free rows, kept apart.</p>
${srcState('openrouter', 'openrouter', 'openrouter')}
<div class="tiles cols-3">
${tile('Priced models', errs.openrouter ? 'unavailable' : fmtNum(orCount), 'in the public list')}
${tile('Matched to Venice', errs.openrouter ? 'unavailable' : fmtNum(counts.matched_openrouter), 'same model on both')}
${tile('Cheapest on', wins && wins.total ? fmtNum(wins.openrouter ?? 0) : '—', winLine('openrouter'))}
</div>
<h3>Cheapest on OpenRouter</h3>
${winTable('openrouter')}
<p class="tiny muted">OpenRouter is the benchmark column: <span class="mono">vs_openrouter</span> on every row of <a href="/api/prices">/api/prices</a> says which of Venice and OpenRouter is cheaper and by how much.</p>
</section>`;

  // v23: DeepInfra — its public model list, prices in cents per token (USD per 1M = cents x 10000)
  const di = board.deepinfra ?? {};
  const diSec = `<section class="panel" id="deepinfra">
<h2 style="margin-top:0">${pill('deepinfra')} DeepInfra</h2>
<p class="sub">DeepInfra's public model list, <span class="mono">api.deepinfra.com/models/list</span>: <span class="mono">pricing.cents_per_input_token</span> and <span class="mono">cents_per_output_token</span> are in cents per token, so USD per 1M tokens = cents × 10000 (7e-6 → $0.07/M in). <span class="mono">rate_per_input_token_cached</span> is a RATE MULTIPLIER on the input price (0.2 = 20% of input), so the cached-input price in USD per 1M is cents × 10000 × rate (null when the rate is null, 0 or above 1, never 0; a cached price is never above the input price). Kept only: <span class="mono">type: "text-generation"</span>, <span class="mono">pricing.type: "tokens"</span>, <span class="mono">private: 0</span>, and a finite input price with an output price above 0. Private models, embeddings and non-token prices are skipped, never 0.</p>
${di.ok === false || errs.deepinfra ? `<p><span class="pill bad">unavailable</span> <span class="tiny muted">${esc(String(errs.deepinfra ?? di.error ?? 'api.deepinfra.com did not answer').slice(0, 140))} — the DeepInfra column is empty, not zero.</span></p>` : `<p class="tiny muted">Model list read at ${esc(when(di.fetched_at))} UTC.</p>`}
<div class="tiles cols-3">
${tile('Priced models', di.ok === false || errs.deepinfra ? 'unavailable' : fmtNum(counts.deepinfra_priced), 'text-generation, public, priced per token')}
${tile('Matched to Venice', di.ok === false || errs.deepinfra ? 'unavailable' : fmtNum(counts.matched_deepinfra), 'same model on both')}
${tile('Cheapest on', wins && wins.total ? fmtNum(wins.deepinfra ?? 0) : '—', winLine('deepinfra'))}
</div>
<h3>Cheapest on DeepInfra</h3>
${winTable('deepinfra')}
<p class="tiny muted">DeepInfra rows carry a <span class="mono">deepinfra</span> block on every row of <a href="/api/prices">/api/prices</a> (<span class="mono">deepinfra != null</span>) and its <span class="mono">cache</span> price when <span class="mono">rate_per_input_token_cached</span> is listed above 0: the rate is a multiplier on the input price (0.2 = 20% of input), so the cached price is input × rate, never above the input price, and null (never 0) when the rate is null, 0 or above 1.</p>
</section>`;

  const asSec = `<section class="panel" id="antseed">
<h2 style="margin-top:0">${pill('antseed')} AntSeed</h2>
<p class="sub">A peer-to-peer market where sellers advertise models by the token. The board reads the trusted, live listings from <span class="mono">antseedstats.com/api/v1/prices?trusted=true</span> (CC BY 4.0, antseedstats.com) and keeps the cheapest paid listing per model. An AntSeed listing is what a seller advertises, not a sale.</p>
${as.ok === false ? `<p><span class="pill bad">unavailable</span> <span class="tiny muted">${esc(String(as.error ?? 'antseedstats did not answer').slice(0, 140))} — the AntSeed column is empty, not zero.</span></p>` : `<p class="tiny muted">Listings read at ${esc(when(as.fetched_at))} UTC${as.partial ? ' · <span class="pill warn">partial</span> the listing list was read in pages and is partial' : ''}.</p>`}
<div class="tiles cols-3">
${tile('Sellers', as.ok ? fmtNum(asSum?.sellers ?? as.sellers) : 'unavailable', 'active sellers')}
${tile('Buyers · 24h', as.ok ? fmtNum(asSum?.buyers_24h ?? as.buyers_24h) : 'unavailable', 'wallets that bought')}
${tile('Settled · 24h', as.ok ? fmtUsd(asSum?.settled_24h_usd ?? as.settled_24h_usd) : 'unavailable', 'paid on-chain to sellers')}
${tile('Listings read', as.ok ? fmtNum(as.listings_read) : 'unavailable', as.listings_total !== null && as.listings_total !== undefined ? `of ${fmtNum(as.listings_total)} total` : 'trusted, live')}
${tile('Models matched', as.ok ? fmtNum(counts.matched_antseed) : 'unavailable', 'to a Venice model')}
${tile('Cheapest on', wins && wins.total ? fmtNum(wins.antseed ?? 0) : '—', winLine('antseed'))}
</div>
<p class="tiny" id="cleared"><b>Cleared.</b> ${esc(clearedTxt)} <a href="/api/cleared" class="mono">/api/cleared</a></p>
<h3>Cheapest on AntSeed</h3>
${winTable('antseed')}
<h3>Top AntSeed sellers · cheapest ask beside cleared 24h USDC</h3>
${clearedSellersOk ? `<div class="scroll"><table><thead>${clearedSellerHead}</thead><tbody>${clearedSellers.slice(0, 10).map(clearedSellerRow).join('')}</tbody></table></div>` : `<p class="empty"><span class="pill bad">unavailable</span> ${esc(onchainTxt)} — no seller figure is shown, never zero.</p>`}
${ccLine}
<p class="tiny" id="cleared-onchain"><b>Cleared per seller.</b> ${esc(onchainTxt)} <a href="/api/antseed-cleared" class="mono">/api/antseed-cleared</a></p>
<p class="tiny muted">Cleared USDC is antseedstats.com's chain-indexed settled USDC for that seller wallet (it includes any USDC settled to that wallet through AntSeed); the cheapest ask beside it is the board's AntSeed prices read (a seller's trusted, live paid listing). Neither is a count of outside buyers. <a href="/api/antseed-cleared?onchain=1" class="mono">/api/antseed-cleared?onchain=1</a> adds an independent cross-check: the AntseedChannels contract's ChannelSettled logs on Base for each seller wallet over the last 432,000 Base blocks (24h = 432,000 blocks at 200ms per block), gross (delta) and net (delta - platformFee) in USDC. JSON: <a href="/api/antseed" class="mono">/api/antseed</a> · <a href="/api/sellers" class="mono">/api/sellers</a> · <a href="/api/antseed-cleared" class="mono">/api/antseed-cleared</a>.</p>
</section>`;

  const spOk = sp.ok === true;
  const spotOk = sp.markets_ok === true && spStats;
  const spSec = `<section class="panel" id="surplus">
<h2 style="margin-top:0">${pill('surplus')} Surplus Intelligence</h2>
<p class="sub">Two reads from <span class="mono">api.surplusintelligence.ai</span>: <span class="mono">/v1/prices</span> is the reference matrix in USD per 1M (the <span class="mono">venice</span> provider is the reference price; <span class="mono">lowest</span> is the cheapest provider listed), and <span class="mono">/api/markets</span> is a live spot best ask in micro-dollars per 1M. A spot ask varies per offer; the reference price is the listed one.</p>
${spOk ? `<p class="tiny muted">Reference matrix read at ${esc(when(sp.fetched_at))} UTC${sp.markets_stale ? ' · <span class="pill warn">spot read stale</span> served from the last good read' : ''}.</p>` : `<p><span class="pill bad">unavailable</span> <span class="tiny muted">${esc(String(sp.error ?? 'api.surplusintelligence.ai did not answer').slice(0, 140))} — the Surplus column is empty, not zero.</span></p>`}
<div class="tiles cols-3">
${tile('Reference models', spOk ? fmtNum(sp.reference_models) : 'unavailable', 'in /v1/prices')}
${tile('Live spot markets', spOk ? (sp.markets_ok ? fmtNum(sp.markets) : 'unavailable') : 'unavailable', 'in /api/markets')}
${tile('Matched to Venice', spOk ? fmtNum(sp.models_matched) : 'unavailable', 'same model, either read')}
${tile('Spot asks matched', spOk ? (sp.markets_ok ? fmtNum(sp.spot_matched) : 'unavailable') : 'unavailable', 'a matched model with a live ask')}
${tile('Median live discount', spotOk && spStats.median_live_discount_pct !== null && spStats.median_live_discount_pct !== undefined ? pct1(spStats.median_live_discount_pct) : '—', 'spot ask vs reference price')}
${tile('Cheapest on', wins && wins.total ? fmtNum(wins.surplus ?? 0) : '—', winLine('surplus'))}
</div>
<h3>Cheapest on Surplus</h3>
${winTable('surplus')}
${spotOk && Array.isArray(spStats.top) && spStats.top.length ? `<h3>Biggest live spot discounts</h3>
<div class="scroll"><table><thead><tr><th class="left">Model</th><th>Live discount</th><th>Sellers (this model)</th><th>Spot ask / 1M</th></tr></thead><tbody>${spStats.top.slice(0, 8).map((t) => `<tr><td class="left"><a href="/m/${encodeURIComponent(t.slug)}">${esc(t.name ?? t.slug)}</a></td><td>${esc(pct1(t.live_discount_pct))}</td><td>${esc(fmtNum(t.sellers_this_model))}</td><td>${t.input === null || t.input === undefined ? '—' : `${esc(p1m(t.input))} / ${esc(p1m(t.output))}`}</td></tr>`).join('')}</tbody></table></div>` : ''}
<p class="tiny muted">JSON: <a href="/api/surplus" class="mono">/api/surplus</a>. The spot ask is left out of cheapest and gap when the live market was not read.</p>
</section>`;

  const body = `<main class="wrap">
<header class="pagehead">
  <h1>The five <em>venues.</em></h1>
  <p class="sub">What each venue lists, what it is cheapest on, and how fresh the read is — from the same board read as <a href="/prices">/prices</a>, at ${esc(when(readAt))} UTC. A venue that failed to answer says unavailable, never 0.</p>
</header>
${boardUnavailableLine}
${veniceSec}
${orSec}
${asSec}
${diSec}
${spSec}
<section class="panel" id="method">
<h3>How the venues are compared</h3>
<ul class="tiny">
<li>Blended price = 0.75 × input + 0.25 × output, USD per 1M tokens. Input and output are listed separately on <a href="/prices">/prices</a>; the blend is one stated assumption, so a different mix can move the winner.</li>
<li>A model is matched across venues by its normalized id (vendor prefix stripped, case and punctuation ignored); an <span class="mono">e2ee-</span> model never matches its plain twin.</li>
<li>Ranked across the whole model list: <a href="/leaderboard">/leaderboard</a> — which venue is cheapest most often, per venue and per price basis (input, output), from the same day snapshot.</li>
<li>Methods and sources in full: <a href="/about">/about</a>. Every raw number: <a href="/api/prices" class="mono">/api/prices</a> · <a href="/api/leaderboard" class="mono">/api/leaderboard</a>.</li>
</ul>
</section>
</main>`;

  return pageShell({
    title: 'Venues — Venice, OpenRouter, AntSeed, DeepInfra, Surplus — inference price board',
    description: 'What each venue lists and what it is cheapest on: Venice, OpenRouter, AntSeed, DeepInfra and Surplus Intelligence, from the same live board read.',
    active: 'venues',
    trail: [{ label: 'Venues' }],
    fetchedAt: readAt,
    body,
    noSearchScript: true,
  });
}

/** GET /diem — DIEM supply, staked and their share, counts only (never a price), with the daily
 *  history line and table from the stored snapshots. */
export function diemPageHtml({ stats = null, index = null, fetchedAt = null, origin = '' } = {}) {
  const st = stats ?? {};
  const diem = st.diem ?? {};
  const trend = diem.trend ?? { days: [] };
  const days = Array.isArray(trend.days) ? trend.days : [];
  const readAt = fetchedAt ?? st.fetched_at ?? null;
  const unavailable = diem.unavailable === true;
  const stale = diem.stale === true;
  let line = '';
  try { line = diemLineSvg(days); } catch { line = ''; }

  const tiles = unavailable
    ? `<p><span class="pill bad">unavailable</span> <span class="tiny muted">${esc(diem.reason ?? 'all Base RPCs failed')} — DIEM counts are unavailable, never shown as 0.</span></p>`
    : `${stale ? `<p><span class="pill warn">${esc(diem.stale_label ?? 'stale')}</span> <span class="tiny muted">the Base read failed; these are the last good counts, taken ${esc(when(diem.read_at))} UTC.</span></p>` : ''}
<div class="tiles">
${tile('DIEM supply', fmtNum(diem.supply, 2), 'totalSupply() on Base')}
${tile('DIEM staked', fmtNum(diem.staked, 2), 'totalStaked() on Base')}
${tile('Share staked', pct1(diem.share_pct), `of ${fmtNum(diem.supply, 2)} supply`)}
${tile('Days tracked', fmtNum(trend.points), trend.from_day ? `${trend.from_day} to ${trend.to_day}` : 'no earlier snapshot yet')}
</div>
<p class="tiny muted">Read at ${esc(when(diem.read_at ?? diem.fetched_at ?? readAt))} UTC${diem.rpc ? ` · via ${esc(diem.rpc)}` : ''}${trend.staked_delta !== null && trend.staked_delta !== undefined ? ` · staked ${trend.staked_delta >= 0 ? '+' : ''}${esc(fmtNum(trend.staked_delta, 2))} since ${esc(trend.from_day)}` : ''}${trend.share_delta_pct !== null && trend.share_delta_pct !== undefined ? ` · share ${trend.share_delta_pct >= 0 ? '+' : ''}${esc(fmtNum(trend.share_delta_pct, 2))} pts` : ''}.</p>`;

  const histTable = days.length
    ? `<div class="scroll"><table id="diem-history"><thead><tr><th class="left">Day (UTC)</th><th>Supply</th><th>Staked</th><th>Share staked</th></tr></thead><tbody>${[...days].reverse().map((d) => `<tr><td class="left mono">${esc(d.day)}</td><td>${d.supply === null || d.supply === undefined ? '—' : esc(fmtNum(d.supply, 2))}</td><td>${d.staked === null || d.staked === undefined ? '—' : esc(fmtNum(d.staked, 2))}</td><td>${d.share_pct === null || d.share_pct === undefined ? '—' : esc(pct1(d.share_pct))}</td></tr>`).join('')}</tbody></table></div>
<p class="tiny muted">One snapshot per UTC day, stored by the daily job at 00:05 UTC (or the first request of the day), plus today's live read. “—” is a day with no stored read, never 0.</p>`
    : `<p class="empty">No stored DIEM snapshot yet: the history starts the first UTC day the board is requested.</p>`;

  const body = `<main class="wrap">
<header class="pagehead">
  <h1>DIEM, <em>supply and staked.</em></h1>
  <p class="sub">Counts only, read straight from Base: <span class="mono">totalSupply()</span> and <span class="mono">totalStaked()</span> on the DIEM contract, over five public RPCs, last good read kept in D1. Never a price.</p>
</header>
<section class="panel" id="today">
<h2 style="margin-top:0">Today</h2>
${tiles}
<div class="chartwrap">${line || '<p class="empty">No DIEM history to draw yet: the line starts the first stored UTC day.</p>'}</div>
</section>
<section class="panel" id="history">
<h2 style="margin-top:0">Daily history</h2>
${histTable}
</section>
<section class="panel" id="method">
<h3>What this is and isn't</h3>
<ul class="tiny">
<li>DIEM supply and staked are ERC-20 read calls on Base: counts only. This page never shows a token price and is not investment advice.</li>
<li>A failed read is “unavailable”, never 0. A stale read is the last good read from D1, marked with its time.</li>
<li>JSON: <a href="/api/diem" class="mono">/api/diem</a> · the same trend inside <a href="/api/stats" class="mono">/api/stats</a> (<span class="mono">diem.trend</span>) · the daily price index that carries staked DIEM: <a href="/stats#index">/stats</a>.</li>
</ul>
</section>
</main>`;

  return pageShell({
    title: 'DIEM supply and staked — inference price board',
    description: 'DIEM supply, staked and share staked, counts only, read from Base eth_call, with the daily history. Never a price.',
    active: 'diem',
    trail: [{ label: 'DIEM' }],
    fetchedAt: readAt,
    body,
    noSearchScript: true,
  });
}
