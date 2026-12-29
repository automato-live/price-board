// worker/calculator.js — GET /calculator: an interactive workload cost calculator (v10).
//
// The user picks a model (searchable, from the same matched/priced set /api/prices serves),
// enters input and output tokens per day (millions), or taps a preset, and sees the monthly
// bill (30 days) on every venue that prices that model: Venice, OpenRouter, AntSeed and
// Surplus (reference and live spot ask), sorted cheapest first, with the difference vs the
// priciest in percent. It also answers the second question: what this same workload costs on
// the cheapest model anywhere on the board.
//
// The page is server-rendered (title, presets, the full model list as a <datalist> and a
// noscript note) and then runs one inline script that fetches the SAME-ORIGIN /api/prices on
// load — there are no hand-typed prices in this file, and a null/unavailable price shows
// "unavailable", never 0. The result is shareable: ?model=<slug>&in=2&out=0.3 (tokens in
// millions per day) is read on load and written back with history.replaceState, so a link
// restores the same result.
//
// The arithmetic (monthlyBill, venueOffers, cheapestAnywhere, parseCalcParams,
// calcParamsString, blendedPer1m) lives in pure exported functions below so test/ can call
// them without a DOM, and the same functions are also inlined into the page script by
// calcClientScript() (their .toString()), so the page and the tests run one implementation.

export const CALC_DAYS = 30;

// Presets: the workload shapes the question is asked about, tokens in millions per day.
export const PRESETS = [
  { id: 'chat', label: 'Chat agent', note: '2M in / 0.3M out per day', inM: 2, outM: 0.3 },
  { id: 'coding', label: 'Coding agent', note: '20M in / 2M out per day', inM: 20, outM: 2 },
  { id: 'support', label: 'Support bot', note: '0.5M in / 0.1M out per day', inM: 0.5, outM: 0.1 },
  { id: 'batch', label: 'Batch research', note: '5M in / 1M out per day', inM: 5, outM: 1 },
];

// The venues the calculator prices a model on, in the order the board lists them.
export const VENUES = ['venice', 'openrouter', 'antseed', 'surplus', 'surplus_spot'];

export const VENUE_LABEL = {
  venice: 'Venice',
  openrouter: 'OpenRouter',
  antseed: 'AntSeed',
  surplus: 'Surplus reference',
  surplus_spot: 'Surplus spot ask',
};

const isNum = (n) => typeof n === 'number' && Number.isFinite(n);
const round = (n, d = 4) => (isNum(n) ? Math.round(n * 10 ** d) / 10 ** d : null);
const xesc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** USD per 1M tokens for one venue entry, blended at the board's stated assumption
 *  (0.75 in + 0.25 out). Returns null when the entry or either side is missing — never 0. */
export function blendedPer1m(input, output) {
  if (!isNum(input) || !isNum(output)) return null;
  if (input < 0 || output < 0) return null;
  return round(0.75 * input + 0.25 * output, 6);
}

/** The monthly bill (30 days) for a workload of inM / outM million tokens per day at a price
 *  of input / output USD per 1M tokens. Null when any side is unavailable — never 0. */
export function monthlyBill(input, output, inM, outM, days = 30) {
  if (!isNum(input) || !isNum(output) || !isNum(inM) || !isNum(outM)) return null;
  if (inM < 0 || outM < 0) return null;
  return round((input * inM + output * outM) * days, 4);
}

/** Per-1M-token blended price of a workload (what the blend assumption costs for this mix):
 *  (inM * input + outM * output) / (inM + outM). Null when there are no tokens or no price. */
export function blendedPer1mForWorkload(input, output, inM, outM) {
  if (!isNum(input) || !isNum(output) || !isNum(inM) || !isNum(outM)) return null;
  const tot = inM + outM;
  if (!(tot > 0)) return null;
  return round((inM * input + outM * output) / tot, 6);
}

/** Every venue that prices this row, with its monthly bill for the workload, sorted cheapest
 *  first. A venue with no price (or a null side) is listed as unavailable:true, bill:null and
 *  sorted last — never shown as $0. `diff_pct` is the % difference against the priciest
 *  AVAILABLE venue on the same model (0 for the priciest itself, null when only one venue has
 *  a price). */
export function venueOffers(row, inM, outM, days = 30) {
  const r = row ?? {};
  const raw = [];
  const push = (venue, entry) => {
    if (!entry) return;
    const input = isNum(entry.input) ? entry.input : null;
    const output = isNum(entry.output) ? entry.output : null;
    const bill = monthlyBill(input, output, inM, outM, days);
    raw.push({
      venue,
      label: VENUE_LABEL[venue] ?? venue,
      input,
      output,
      blend: blendedPer1m(input, output),
      bill,
      available: bill !== null,
      spot: venue === 'surplus_spot',
      seller: entry.seller ?? entry.provider ?? null,
      sellers: entry.sellers ?? null,
      spot_market: entry.spot_market === true,
      note: entry.note ?? null,
    });
  };
  push('venice', r.venice);
  push('openrouter', r.openrouter);
  push('antseed', r.antseed && r.antseed.paid !== false ? r.antseed : null);
  if (r.surplus) {
    push('surplus', r.surplus.reference ?? r.surplus.lowest ?? null);
    if (r.surplus.spot) push('surplus_spot', r.surplus.spot);
  }
  const avail = raw.filter((o) => o.available).sort((a, b) => a.bill - b.bill || a.venue.localeCompare(b.venue));
  const unavail = raw.filter((o) => !o.available).sort((a, b) => a.venue.localeCompare(b.venue));
  const priciest = avail.length > 1 ? avail[avail.length - 1] : null;
  const cheapest = avail[0] ?? null;
  const priced = raw.map((o) => {
    let diff_pct = null;
    if (o.available && priciest && priciest.bill > 0) {
      diff_pct = round(((priciest.bill - o.bill) / priciest.bill) * 100, 1);
    } else if (o.available && priciest) {
      diff_pct = 0;
    }
    return { ...o, diff_pct };
  });
  const sorted = [...priced.filter((o) => o.available).sort((a, b) => a.bill - b.bill || a.venue.localeCompare(b.venue)), ...priced.filter((o) => !o.available).sort((a, b) => a.venue.localeCompare(b.venue))];
  return {
    offers: sorted,
    cheapest: cheapest ? { venue: cheapest.venue, label: cheapest.label, bill: cheapest.bill, spot: cheapest.spot } : null,
    priciest: priciest ? { venue: priciest.venue, label: priciest.label, bill: priciest.bill, spot: priciest.spot } : null,
    gap_pct: cheapest && priciest && priciest.bill > 0 ? round(((priciest.bill - cheapest.bill) / priciest.bill) * 100, 1) : null,
    priced_venues: avail.length,
    unavailable_venues: unavail.map((o) => o.venue),
  };
}

/** "What this workload costs on the cheapest model anywhere": the lowest monthly bill across
 *  every priced row the board serves (the free rows are not priced offers, so they are not
 *  counted — a $0 listing is a free offer, not a price). Returns the winner with its venue
 *  and bill, plus the count of rows compared. Never 0 for an empty board: null. */
export function cheapestAnywhere(rows, inM, outM, days = 30) {
  let best = null;
  let compared = 0;
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || r.free === true) continue;
    const v = venueOffers(r, inM, outM, days);
    if (!v.cheapest) continue;
    compared += 1;
    if (!best || v.cheapest.bill < best.bill || (v.cheapest.bill === best.bill && String(r.slug) < String(best.slug))) {
      best = {
        slug: r.slug,
        name: r.name ?? r.slug,
        venue: v.cheapest.venue,
        label: v.cheapest.label,
        bill: v.cheapest.bill,
        spot: v.cheapest.spot,
        priced_venues: v.priced_venues,
        matched: r.matched === true,
      };
    }
  }
  return { best, compared };
}

/** Parse the shareable URL params: ?model=<slug>&in=2&out=0.3 (tokens in millions per day).
 *  Returns { model, inM, outM } with nulls where a value is missing or unusable — never a
 *  made-up 0 for a missing field. */
export function parseCalcParams(search) {
  let sp;
  try { sp = new URLSearchParams(String(search ?? '')); } catch { sp = new URLSearchParams(''); }
  const num = (k) => {
    const raw = sp.get(k);
    if (raw === null || String(raw).trim() === '') return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return null;
    return n;
  };
  const model = (sp.get('model') ?? '').trim() || null;
  return { model, inM: num('in'), outM: num('out') };
}

/** The shareable query string for a result: ?model=<slug>&in=<inM>&out=<outM>. Numbers are
 *  printed as given (trimmed, at most 4 decimals), never as a long float. */
export function calcParamsString({ model, inM, outM }) {
  const p = new URLSearchParams();
  if (model) p.set('model', String(model));
  if (isNum(inM)) p.set('in', String(round(inM, 4)));
  if (isNum(outM)) p.set('out', String(round(outM, 4)));
  const s = p.toString();
  return s ? `?${s}` : '';
}

const fmtMoney = (n) => {
  if (!isNum(n)) return 'unavailable';
  const abs = Math.abs(n);
  if (abs === 0) return '$0.00';
  if (abs < 0.01) return `$${n.toFixed(4)}`;
  if (abs < 1) return `$${n.toFixed(3)}`;
  if (abs < 1000) return `$${n.toFixed(2)}`;
  return `$${Math.round(n).toLocaleString('en-US')}`;
};

const CALC_CSS = `:root{--bg:#0e1116;--panel:#161b22;--panel2:#1c232c;--line:#2a3340;--txt:#e6edf3;--dim:#93a1b1;--accent:#7ee787;--accent2:#79c0ff;--warn:#f0b86e;--bad:#ff7b72}
*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--txt);font:15px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
body{padding:14px 12px 44px;max-width:820px;margin:0 auto;-webkit-text-size-adjust:100%}
h1{font-size:22px;line-height:1.2;margin:2px 0 4px}h2{font-size:16px;margin:0 0 8px}h3{font-size:13px;margin:12px 0 6px}
a{color:var(--accent2);text-decoration:none}a:hover{text-decoration:underline}
.nav{color:var(--dim)}.sub,.muted{color:var(--dim)}.tiny{font-size:12px}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px;margin-top:12px}
label{display:block;font-size:12px;color:var(--dim);margin:8px 0 3px;text-transform:uppercase;letter-spacing:.4px}
input,select{width:100%;background:var(--panel2);border:1px solid var(--line);color:var(--txt);border-radius:8px;padding:9px 10px;font-size:15px;font-variant-numeric:tabular-nums}
input:focus,select:focus{outline:1px solid var(--accent2);border-color:var(--accent2)}
.row2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.presets{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.presets button{background:var(--panel2);border:1px solid var(--line);color:var(--txt);border-radius:999px;padding:5px 11px;font-size:12.5px;cursor:pointer;text-align:left}
.presets button:hover{border-color:var(--accent2)}
.presets button small{display:block;color:var(--dim);font-size:11px}
.tiles{display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin-top:10px}
@media(min-width:640px){.tiles{grid-template-columns:repeat(3,1fr)}}
.tile{background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:9px 10px}
.tile .k{font-size:11px;color:var(--dim);text-transform:uppercase;letter-spacing:.4px}
.tile .v{font-size:19px;font-weight:700;font-variant-numeric:tabular-nums;margin-top:2px}
.tile .n{font-size:11px;color:var(--dim);margin-top:2px}
.pill{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11.5px;border:1px solid var(--line);background:var(--panel2);color:var(--dim);white-space:nowrap}
.pill.win{color:var(--accent);border-color:#2c5237;background:#16241c}
.pill.warn{color:var(--warn);border-color:#5a4526}
.pill.bad{color:var(--bad);border-color:#5c2f2c}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{padding:8px 6px;text-align:right;border-bottom:1px solid var(--line);font-variant-numeric:tabular-nums}
th{color:var(--dim);font-weight:600;font-size:12px}th.left,td.left{text-align:left}
.scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}
.bar{display:inline-block;height:7px;border-radius:4px;background:var(--accent2);vertical-align:middle;max-width:120px}
.bar.win{background:var(--accent)}.bar.spot{background:var(--warn)}
ul{margin:6px 0 0;padding-left:20px}li{margin:4px 0}
.share{margin-top:10px;font-size:12.5px;word-break:break-all}
.share a{color:var(--accent2)}
.err{color:var(--warn)}
footer{margin-top:24px;font-size:12px;color:var(--dim);border-top:1px solid var(--line);padding-top:12px}`;

/** The page's inline client script. Every arithmetic helper is embedded from its own exported
 *  source via .toString(), so the page runs exactly the functions test/ checks. No prices are
 *  typed into it: it fetches the same-origin /api/prices on load. */
export function calcClientScript({ presets = PRESETS } = {}) {
  return `
(function(){
  'use strict';
  var PRESETS = ${JSON.stringify(presets)};
  var DAYS = ${CALC_DAYS};
  var isNum = function(n){ return typeof n === 'number' && Number.isFinite(n); };
  var VENUE_LABEL = ${JSON.stringify(VENUE_LABEL)};
  var round = ${round.toString()};
  ${blendedPer1m.toString()}
  ${monthlyBill.toString()}
  ${blendedPer1mForWorkload.toString()}
  ${venueOffers.toString()}
  ${cheapestAnywhere.toString()}
  ${parseCalcParams.toString()}
  ${calcParamsString.toString()}
  var state = { board: null, rows: [], model: null, inM: null, outM: null };
  function $(id){ return document.getElementById(id); }
  function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]; }); }
  function money(n){
    if (!isNum(n)) return 'unavailable';
    var a = Math.abs(n);
    if (a === 0) return '$0.00';
    if (a < 0.01) return '$' + n.toFixed(4);
    if (a < 1) return '$' + n.toFixed(3);
    if (a < 1000) return '$' + n.toFixed(2);
    return '$' + Math.round(n).toLocaleString('en-US');
  }
  function p1m(n){
    if (!isNum(n)) return 'unavailable';
    var a = Math.abs(n);
    var d = a === 0 ? 2 : a < 0.01 ? 5 : a < 1 ? 4 : 2;
    var s = n.toFixed(d);
    if (s.indexOf('.') >= 0) s = s.replace(/(\\.\\d\\d\\d*?)0+$/, '$1');
    return '$' + s;
  }
  function pctTxt(n){ return isNum(n) ? (n > 0 ? n.toFixed(1) + '%' : '0%') : '—'; }
  function slugOf(rows, q){
    if (!q) return null;
    var want = String(q).trim().toLowerCase();
    var hit = rows.filter(function(r){ return String(r.slug).toLowerCase() === want; })[0];
    if (hit) return hit;
    hit = rows.filter(function(r){ return String(r.name || '').toLowerCase() === want; })[0];
    if (hit) return hit;
    hit = rows.filter(function(r){ return String(r.slug).toLowerCase().indexOf(want) >= 0 || String(r.name || '').toLowerCase().indexOf(want) >= 0; })[0];
    return hit || null;
  }
  function fillModels(){
    var dl = $('calc-model-list');
    if (!dl) return;
    var rows = state.rows;
    var opts = rows.slice().sort(function(a, b){ return String(a.name || a.slug).localeCompare(String(b.name || b.slug)); });
    var h = '';
    for (var i = 0; i < opts.length; i++) {
      var r = opts[i];
      var label = (r.name || r.slug) + (r.matched ? '' : ' (Venice only)');
      h += '<option value="' + esc(r.slug) + '">' + esc(label) + '</option>';
    }
    dl.innerHTML = h;
  }
  function paint(){
    var out = $('calc-result');
    if (!out) return;
    if (!state.board) { out.innerHTML = '<p class="muted">Loading the live price board…</p>'; return; }
    if (!state.rows.length) { out.innerHTML = '<p class="muted">The price board returned no priced model in this read, so there is nothing to price this workload on.</p>'; return; }
    var row = state.model;
    if (!row) {
      var hint = (state.wantedModel ? '<p class="err">No model on the board matches "' + esc(state.wantedModel) + '". Pick one from the list.</p>' : '');
      out.innerHTML = hint + '<p class="muted">Pick a model above (type to filter the list) to price the workload on every venue.</p>';
      return;
    }
    var inM = state.inM, outM = state.outM;
    if (!isNum(inM) || !isNum(outM)) { out.innerHTML = '<p class="muted">Enter input and output tokens per day (in millions) to see the monthly bill.</p>'; return; }
    var v = venueOffers(row, inM, outM, DAYS);
    var maxBill = 0;
    v.offers.forEach(function(o){ if (o.available && o.bill > maxBill) maxBill = o.bill; });
    var anyw = cheapestAnywhere(state.rows, inM, outM, DAYS);
    var totalTokens = (inM + outM) * DAYS;
    var tiles = '<div class="tiles">'
      + '<div class="tile"><div class="k">Cheapest venue</div><div class="v">' + (v.cheapest ? esc(v.cheapest.label) : 'unavailable') + '</div><div class="n">' + (v.cheapest ? money(v.cheapest.bill) + ' / 30 days' + (v.cheapest.spot ? ' · spot ask' : '') : 'no priced venue for this model') + '</div></div>'
      + '<div class="tile"><div class="k">Priciest venue</div><div class="v">' + (v.priciest ? esc(v.priciest.label) : '—') + '</div><div class="n">' + (v.priciest ? money(v.priciest.bill) + ' / 30 days' : 'only one venue prices it') + '</div></div>'
      + '<div class="tile"><div class="k">Cheapest vs priciest</div><div class="v">' + (isNum(v.gap_pct) ? v.gap_pct.toFixed(1) + '%' : '—') + '</div><div class="n">' + (isNum(v.gap_pct) ? 'the cheapest saves ' + v.gap_pct.toFixed(1) + '% of the priciest bill' : 'no spread to show') + '</div></div>'
      + '</div>';
    var rowsHtml = v.offers.map(function(o){
      var cls = o.spot ? 'pill warn' : 'pill';
      var name = esc(o.label) + (o.spot ? ' <span class="' + cls + '">spot</span>' : '');
      if (o.available) {
        var w = maxBill > 0 ? Math.max(2, Math.round((o.bill / maxBill) * 120)) : 0;
        var isWin = v.cheapest && o.venue === v.cheapest.venue;
        return '<tr><td class="left">' + name + (isWin ? ' <span class="pill win">cheapest</span>' : '') + '</td>'
          + '<td>' + esc(p1m(o.input)) + '</td><td>' + esc(p1m(o.output)) + '</td>'
          + '<td>' + esc(money(o.bill)) + '</td>'
          + '<td>' + (isNum(o.diff_pct) && o.diff_pct > 0 ? '-' + o.diff_pct.toFixed(1) + '%' : (isNum(o.diff_pct) ? '0%' : '—')) + '</td>'
          + '<td class="left"><span class="bar' + (isWin ? ' win' : (o.spot ? ' spot' : '')) + '" style="width:' + w + 'px"></span></td></tr>';
      }
      return '<tr><td class="left">' + name + '</td><td>unavailable</td><td>unavailable</td><td>unavailable</td><td>—</td><td class="left"></td></tr>';
    }).join('');
    var table = '<div class="scroll"><table><thead><tr><th class="left">Venue</th><th>Input $/1M</th><th>Output $/1M</th><th>Monthly bill (30 days)</th><th>vs priciest</th><th class="left"></th></tr></thead><tbody>' + rowsHtml + '</tbody></table></div>';
    var anywhere = '';
    if (anyw.best) {
      var save = v.cheapest && v.cheapest.bill > 0 ? Math.round(((v.cheapest.bill - anyw.best.bill) / v.cheapest.bill) * 1000) / 10 : null;
      anywhere = '<div class="panel" id="calc-anywhere"><h2>What this workload costs on the cheapest model anywhere</h2>'
        + '<p class="big" style="font-size:17px;font-weight:700;margin:2px 0 4px">' + esc(anyw.best.name) + ' on ' + esc(anyw.best.label) + ' — ' + money(anyw.best.bill) + ' / 30 days</p>'
        + '<p class="tiny muted">Cheapest of ' + anyw.compared + ' priced model' + (anyw.compared === 1 ? '' : 's') + ' on the board for ' + inM + 'M in / ' + outM + 'M out per day'
        + (isNum(save) && save > 0 ? ' — ' + save.toFixed(1) + '% below the cheapest venue for ' + esc(row.name || row.slug) : '') + '.'
        + (anyw.best.spot ? ' That is a live spot ask that varies per offer.' : '')
        + ' <a href="/m/' + encodeURIComponent(anyw.best.slug) + '">' + esc(anyw.best.slug) + '</a></p></div>';
    } else {
      anywhere = '<div class="panel" id="calc-anywhere"><h2>What this workload costs on the cheapest model anywhere</h2><p class="muted">No priced model on the board in this read.</p></div>';
    }
    var origin = (location && location.origin) || '';
    var url = origin + '/calculator' + calcParamsString({ model: row.slug, inM: inM, outM: outM });
    var share = '<div class="share">Shareable link: <a id="calc-link" href="' + esc(url) + '">' + esc(url) + '</a></div>';
    out.innerHTML = tiles
      + '<div class="scroll">' + table + '</div>'
      + '<p class="tiny muted">Blended assumption: 0.75 in + 0.25 out per 1M tokens (the same assumption the board uses). ' + totalTokens.toLocaleString('en-US') + 'M tokens over 30 days at ' + inM + 'M in / ' + outM + 'M out per day. A venue with no price reads "unavailable", never $0. The Surplus spot ask is a live spot market that varies per offer.</p>'
      + share;
    var aw = $('calc-anywhere-slot');
    if (aw) aw.innerHTML = anywhere;
  }
  function readInputs(){
    var sel = $('calc-model');
    var inEl = $('calc-in'), outEl = $('calc-out');
    var q = sel ? String(sel.value || '').trim() : '';
    var hit = slugOf(state.rows, q);
    state.model = hit;
    state.wantedModel = q && !hit ? q : null;
    var parseNum = function(raw){
      if (raw == null) return null;
      var s = String(raw).trim();
      if (s === '') return null;
      var n = Number(s);
      return isNum(n) && n >= 0 ? n : null;
    };
    state.inM = inEl ? parseNum(inEl.value) : null;
    state.outM = outEl ? parseNum(outEl.value) : null;
  }
  function syncUrl(){
    try {
      if (!state.model || !isNum(state.inM) || !isNum(state.outM)) return;
      var qs = calcParamsString({ model: state.model.slug, inM: state.inM, outM: state.outM });
      if (qs && history && history.replaceState) history.replaceState(null, '', '/calculator' + qs);
    } catch (e) {}
  }
  function applyParams(){
    var p = parseCalcParams((location && location.search) || '');
    var inEl = $('calc-in'), outEl = $('calc-out'), sel = $('calc-model');
    if (inEl) inEl.value = isNum(p.inM) ? String(p.inM) : '';
    if (outEl) outEl.value = isNum(p.outM) ? String(p.outM) : '';
    if (p.model && sel) sel.value = p.model;
    state.wantedModel = p.model || null;
    readInputs();
  }
  function applyPreset(id){
    var p = null;
    for (var i = 0; i < PRESETS.length; i++) if (PRESETS[i].id === id) p = PRESETS[i];
    if (!p) return;
    var inEl = $('calc-in'), outEl = $('calc-out');
    if (inEl) inEl.value = String(p.inM);
    if (outEl) outEl.value = String(p.outM);
    readInputs(); syncUrl(); paint();
  }
  function wire(){
    var sel = $('calc-model');
    if (sel && sel.addEventListener) {
      sel.addEventListener('change', function(){ readInputs(); syncUrl(); paint(); });
      sel.addEventListener('input', function(){ readInputs(); syncUrl(); paint(); });
    }
    ['calc-in', 'calc-out'].forEach(function(id){
      var el = $(id);
      if (el && el.addEventListener) el.addEventListener('input', function(){ readInputs(); syncUrl(); paint(); });
    });
    var btns = document.querySelectorAll ? document.querySelectorAll('[data-preset]') : [];
    for (var i = 0; i < btns.length; i++) {
      (function(b){
        var id = b.getAttribute ? b.getAttribute('data-preset') : null;
        if (id && b.addEventListener) b.addEventListener('click', function(e){ if (e && e.preventDefault) e.preventDefault(); applyPreset(id); });
      })(btns[i]);
    }
  }
  function boot(){
    wire();
    if (typeof fetch !== 'function') { paint(); return; }
    fetch('/api/prices').then(function(r){ return r.json(); }).then(function(j){
      state.board = j;
      var rows = (j && j.rows ? j.rows : []).filter(function(r){ return r && r.free !== true; });
      state.rows = rows;
      var sel = $('calc-model');
      fillModels();
      applyParams();
      paint();
    }).catch(function(e){
      state.board = { error: String(e && e.message || e) };
      var out = $('calc-result');
      if (out) out.innerHTML = '<p class="muted">The price board could not be read just now. Try again, or <a href="/api/prices">/api/prices</a> directly.</p>';
    });
  }
  boot();
})();
`;
}

/** GET /calculator page. `fetchedAt` is the read time of the board payload the page's script
 *  will fetch; `modelCount` the priced row count, only used in the noscript note. */
export function calculatorPageHtml({ origin = '', fetchedAt = null, modelCount = null, presets = PRESETS } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const when = String(fetchedAt ?? '').replace('T', ' ').slice(0, 16);
  const presetBtns = presets.map((p) => `<button type="button" data-preset="${xesc(p.id)}">${xesc(p.label)}<small>${xesc(p.note)}</small></button>`).join('');
  const script = calcClientScript({ presets });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Workload cost calculator — price board</title>
<meta name="description" content="Pick a model, enter input and output tokens per day, and see the monthly bill (30 days) on Venice, OpenRouter, AntSeed and Surplus Intelligence — sorted cheapest first, with the % difference vs the priciest and the cheapest model anywhere for the same workload.">
<style>${CALC_CSS}</style>
</head>
<body>
<p class="tiny nav"><a href="/">← price board</a> · <a href="/stats">stats</a> · <a href="/changes">changes</a> · <a href="/cards">stat cards</a> · <a href="/llms.txt">llms.txt</a> · <a href="/api/prices" class="mono">/api/prices</a></p>
<header>
  <h1>Workload cost calculator</h1>
  <p class="sub">Pick a model, enter input and output tokens per day (millions), and see the monthly bill (30 days) on every venue that prices it — sorted cheapest first. Read live from <a href="/api/prices">/api/prices</a>${when ? ` at ${xesc(when)} UTC` : ''}. No key.</p>
</header>

<section class="panel" id="calc-inputs">
  <h2>Your workload</h2>
  <label for="calc-model">Model (type to filter the list)</label>
  <input id="calc-model" list="calc-model-list" placeholder="e.g. gemini-4-carbon" autocomplete="off" spellcheck="false">
  <datalist id="calc-model-list"></datalist>
  <div class="row2">
    <div><label for="calc-in">Input tokens / day (millions)</label><input id="calc-in" type="number" min="0" step="0.01" inputmode="decimal" placeholder="2"></div>
    <div><label for="calc-out">Output tokens / day (millions)</label><input id="calc-out" type="number" min="0" step="0.01" inputmode="decimal" placeholder="0.3"></div>
  </div>
  <div class="presets" aria-label="quick presets">${presetBtns}</div>
  <p class="tiny muted">Tokens are in millions per day. The bill is 30 days. Shareable URL: <span class="mono">/calculator?model=&lt;slug&gt;&amp;in=2&amp;out=0.3</span> — a link restores the same result on load.</p>
</section>

<section id="calc-result" aria-live="polite"><p class="muted">Loading the live price board…</p></section>
<div id="calc-anywhere-slot"></div>

<section class="panel" id="what">
  <h2>What this is and isn't</h2>
  <ul>
    <li>Every price comes from <a href="/api/prices" class="mono">/api/prices</a> on this same site — nothing is hand-typed. A venue with no price, or a failed read, shows "unavailable", never $0.</li>
    <li>The blend assumption is the board's: 0.75 x input + 0.25 x output, USD per 1M tokens. The monthly bill is (input $/1M x input M/day + output $/1M x output M/day) x 30 days.</li>
    <li>The Surplus spot ask is a live spot market that varies per offer; its reference price is the listed one. An AntSeed listing is what a seller advertises, not a sale.</li>
    <li>The "cheapest model anywhere" line is the cheapest of every priced model the board serves for the same workload. A free ($0) listing is a free offer, not a price, and is not counted.</li>
    <li>Nothing here is investment advice.</li>
  </ul>
</section>

<noscript><p class="panel">This calculator runs one small script in your browser to read <a href="/api/prices">/api/prices</a>. With scripts off, the JSON is at <a href="/api/prices">/api/prices</a>${modelCount !== null ? ` (${xesc(String(modelCount))} priced models in the last read)` : ''}.</p></noscript>

<footer>
  <p>Data as of ${xesc(when || 'the latest read')} UTC. Sources: Venice, OpenRouter, antseedstats.com (CC BY 4.0, antseedstats.com), Surplus Intelligence. JSON: <a href="/api/prices" class="mono">/api/prices</a> · stats: <a href="/stats">/stats</a> · changes: <a href="/changes">/changes</a> · <a href="/llms.txt">/llms.txt</a>.</p>
  <p>Nothing here is investment advice.</p>
</footer>
<script>${script}</script>
</body>
</html>`;
}

export const _internals = { fmtMoney, round, xesc, base: null };
