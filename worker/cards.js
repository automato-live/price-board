// worker/cards.js — the stat cards behind /card/<name>.svg and /card/<name>.png.
//
// Every card is laid out once, as a backend-neutral draw list (rects, text, lines, polylines; see
// worker/draw.js). That one list is serialized to SVG (drawListToSvg) and rasterized to PNG
// (pngFromDrawList) — so the PNG is the same card, not a second drawing of it, and needs no image model.
// Every number comes from the live board read in stats (worker/stats.js); a failed read is drawn as
// "unavailable", never as 0. Pure functions: no network, no env, no external assets.

import { round, ageSeconds, formatAge, staleAgeLabel, SPOT_NOTE, blend, surplusLowestAsk } from './lib.js';
import { fmtNum, fmtUsd } from './stats.js';
import {
  drawListToSvg, pngFromDrawList, fitText, wrapText, measureWidth, asciiText,
} from './draw.js';
import { embedGalleryHtml } from './chart.js';
import { FINDING_REASONS } from './finding.js';

export const CARD_NAMES = ['overview', 'index', 'brief', 'gaps', 'diem', 'cheapest', 'antseed', 'surplus', 'sources', 'cache', 'spread'];
export const CARD_TITLES = {
  overview: 'The board at a glance',
  index: 'The daily inference price index',
  brief: 'The daily brief',
  gaps: 'Biggest price gaps today',
  diem: 'DIEM staked',
  cheapest: 'Cheapest to run',
  antseed: 'AntSeed network, last 24h',
  surplus: 'Surplus Intelligence live market',
  sources: 'Where the same model is cheapest',
  cache: 'Prompt-cache savings',
  spread: 'One model, five sources',
};
const CARD_ALIASES = {
  'summary': 'overview', 'board': 'overview', 'top-gaps': 'gaps', 'price-gaps': 'gaps', 'gaps-spread': 'spread',
  'daily-index': 'index', 'price-index': 'index', 'inference-index': 'index', 'inference-price-index': 'index',
  'diem-staked': 'diem', 'cheapest-to-run': 'cheapest', 'sellers': 'antseed', 'where-cheapest': 'sources',
  'cache-savings': 'cache', 'caching': 'cache', 'prompt-cache': 'cache', 'model-spread': 'spread',
  'daily-brief': 'brief', 'brief-card': 'brief', 'daily-card': 'brief',
};

const W = 1200;
const H = 630;
const SOURCES_N = 5;
const C = { txt: '#e9eff7', dim: '#8b9db3', dim2: '#5b6b80', panel: '#111a27', line: '#1e2c3f', accent: '#7ee787', blue: '#79c0ff', amber: '#f0b86e', purple: '#c9a3ff', pink: '#ff9bcb', red: '#ff7b72' };
const BG = { id: 'bg', from: '#070b11', to: '#0f1a28', dir: 'diag' };
const SRC = { venice: C.purple, openrouter: C.blue, antseed: C.accent, deepinfra: C.pink, surplus: C.amber };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const money = (n) => (n === null || n === undefined || !Number.isFinite(Number(n)) ? '—' : `$${fmtNum(n, Math.abs(Number(n)) < 1 ? 4 : 2)}`);
const pct1 = (n) => (n === null || n === undefined || !Number.isFinite(Number(n)) ? '—' : `${round(Number(n), 1)}%`);
const sign = (n, d = 2) => (n === null || n === undefined || !Number.isFinite(Number(n)) ? '—' : `${n > 0 ? '+' : ''}${fmtNum(n, d)}`);
const price4 = (n) => (n === null || n === undefined || !Number.isFinite(Number(n)) ? '—' : `$${Number(Number(n).toFixed(4))}`);
/** Per-1M price for an in/out pair: 0.0025 -> $0.0025, 0.015 -> $0.015, 0.7 -> $0.70, 3.75 -> $3.75. */
const price = (n) => {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  const abs = Math.abs(v);
  const d = abs < 0.01 ? 4 : abs < 1 ? 3 : 2;
  let s = v.toFixed(d);
  if (s.includes('.')) {
    s = s.replace(/0+$/, '');
    const [i, f = ''] = s.split('.');
    s = `${i}.${f.padEnd(2, '0')}`;
  }
  return `$${s}`;
};
const pair = (side) => (side && side.input !== null && side.input !== undefined && side.output !== null && side.output !== undefined
  ? `${price(side.input)}/${price(side.output)}`
  : money(side?.blend));
const sideLabel = (side) => `${side?.source ?? '—'}${side?.spot ? ' spot' : ''}`;

/** v9: the headline matched count, split three ways (matched_total, matched_all_fresh,
 *  matched_with_stale_flagged). Reads the board counts first, then the stats top level, then an
 *  index row; a value that is not there prints as '—' (never a made-up 0). */
export function matchedSplit(stats, row = null, { preferRow = false } = {}) {
  const pick = (...vals) => {
    for (const v of vals) {
      if (v !== null && v !== undefined && Number.isFinite(Number(v))) return Number(v);
    }
    return null;
  };
  const c = stats?.counts && typeof stats.counts === 'object' ? stats.counts : null;
  const r = row ?? stats?.index?.today ?? null;
  // a read with no board counts, no index row and no matched rows at all (every source failed:
  // rows: [], counts: null) has no matched count to print — null, not a 0 that would read like
  // "0 matched models". A stats object that carries a non-zero matched_total (a hand-built read with
  // no counts block) is still printed; a zero one is not, because it cannot be told apart from a
  // read that never happened.
  const topTotal = pick(stats?.matched_total, stats?.matched_rows);
  if (!c && !r && (topTotal === null || topTotal === 0)) return { total: null, fresh: null, stale: null };
  const boardTotal = pick(c?.matched_total, stats?.matched_total, c?.matched_any, stats?.matched_rows);
  const boardFresh = pick(c?.matched_all_fresh, stats?.matched_all_fresh);
  const boardStale = pick(c?.matched_with_stale_flagged, stats?.matched_with_stale_flagged);
  const rowTotal = pick(r?.matched_total, r?.matched);
  const rowFresh = pick(r?.matched_all_fresh);
  const rowStale = pick(r?.matched_with_stale_flagged);
  const total = preferRow ? pick(rowTotal, boardTotal) : pick(boardTotal, rowTotal);
  // the board-level split is only a valid stand-in for a row's split when it counts the same total
  const boardSplitFits = total !== null && boardTotal !== null && total === boardTotal;
  const fresh = preferRow ? pick(rowFresh, boardSplitFits ? boardFresh : null) : pick(boardFresh, rowFresh);
  const stale = preferRow ? pick(rowStale, boardSplitFits ? boardStale : null) : pick(boardStale, rowStale);
  return { total, fresh, stale };
}

/** The three printed numbers as one line: "matched_total 141 - matched_all_fresh 141 - matched_with_stale_flagged 0". */
export function matchedSplitLine(stats, row = null) {
  const { total, fresh, stale } = matchedSplit(stats, row);
  const n = (v) => (v === null ? '—' : fmtNum(v, 0));
  return `matched_total ${n(total)} - matched_all_fresh ${n(fresh)} - matched_with_stale_flagged ${n(stale)}`;
}

/** v9: a stale read's label with its age ("stale, 24h") from its read time and the card's read time.
 *  Falls back to the label the stats object carries; never a bare "stale" and never 0. */
function staleLabelFor(readAtIso, atIso, given = null) {
  if (given) return given;
  const secs = ageSeconds(readAtIso, atIso);
  const age = formatAge(secs);
  return age ? `stale, ${age}` : 'stale, age unknown';
}

// ── draw-list item helpers ──

// Text never crosses these x positions: 1144 when a date sits at the bottom right, 1150 otherwise.
const RIGHT_EDGE = 1150;
const DATE_RIGHT = 1144;

const T = (x, y, text, size, { color = C.txt, weight = 400, anchor = 'start', maxW = null, spacing = 0, right = RIGHT_EDGE } = {}) => {
  let avail = anchor === 'end' ? x - 48 : anchor === 'middle' ? Math.min(x, W - x) * 2 - 80 : right - x;
  if (maxW != null) avail = Math.min(avail, maxW);
  return { t: 'text', x, y, text: fitText(text, size, avail, spacing, weight), size, weight, anchor, color, spacing };
};
const R = (x, y, w, h, fill, { r = 0, opacity = 1, stroke = null, strokeWidth = 1 } = {}) => ({ t: 'rect', x, y, w, h, r, fill, opacity, stroke, strokeWidth });
const PANEL = (x, y, w, h) => R(x, y, w, h, C.panel, { r: 22, stroke: C.line });

function frame({ title, subtitle = '', accent = C.accent, body = [], foot = '', at = null, over = null, split = null }) {
  const date = at ? `${String(at).replace('T', ' ').slice(0, 16)} UTC` : '';
  const txt = { title: over?.title ?? title, subtitle: over?.subtitle ?? subtitle, foot: over?.foot ?? foot };
  // the hard right limit for this card, and where the bottom-right date starts (footer text stops before it)
  const right = date ? DATE_RIGHT : RIGHT_EDGE;
  const dateLeft = date ? W - 56 - measureWidth(date, 17) - 24 : null;
  const items = [
    R(0, 0, W, H, BG),
    R(0, 0, W, 6, accent),
    R(57, 51, 14, 14, accent, { r: 7 }),
    T(84, 66, 'INFERENCE PRICE BOARD', 19, { color: C.dim, spacing: 1.6, maxW: 600, right }),
    T(W - 56, 66, 'automato', 18, { color: C.dim2, anchor: 'end' }),
    T(56, 122, txt.title, 42, { color: C.txt, weight: 700, right }),
  ];
  if (txt.subtitle) items.push(T(56, 158, txt.subtitle, 21, { color: C.dim, right }));
  // v9: the headline matched count, split three ways, printed on every card under the subtitle
  // (matched_total / matched_all_fresh / matched_with_stale_flagged). Nothing when the read has no
  // matched count at all (never a made-up 0).
  if (split && split.total !== null && split.total !== undefined) {
    const n = (v) => (v === null || v === undefined ? '—' : fmtNum(v, 0));
    items.push(T(56, 184, `matched_total ${n(split.total)} - matched_all_fresh ${n(split.fresh)} - matched_with_stale_flagged ${n(split.stale)}`, 15, { color: C.dim2, maxW: 1088, right }));
  }
  items.push(...body);
  if (txt.foot) {
    const avail = (dateLeft ? Math.min(dateLeft, right) : right) - 56;
    const lines = wrapText(txt.foot, 17, avail, 2);
    lines.forEach((ln, i) => {
      items.push(T(56, H - 24 - (lines.length - 1 - i) * 20, ln, 17, { color: C.dim2, right: 56 + avail }));
    });
  }
  if (date) items.push(T(W - 56, H - 24, date, 17, { color: C.dim2, anchor: 'end' }));
  // hard guarantee: re-fit any start-anchored line that would still cross its right edge, measured with
  // the wider of the SVG proportional font (what the .svg draws) and the PNG bitmap font (what the .png draws)
  for (const it of items) {
    if (it.t !== 'text' || it.anchor !== 'start') continue;
    const cap = it.y > H - 70 && dateLeft ? Math.min(right, dateLeft) : right;
    const w = measureWidth(it.text, it.size, { weight: it.weight, spacing: it.spacing ?? 0 });
    if (it.x + w <= cap + 0.01) continue;
    it.text = fitText(it.text, it.size, cap - it.x, it.spacing ?? 0, it.weight ?? 400);
  }
  return { width: W, height: H, title: asciiText(txt.title), items };
}

function tile(x, y, w, h, { label, value, sub, accent }) {
  const val = String(value);
  const items = [
    PANEL(x, y, w, h),
    R(x, y, 6, h, accent, { r: 3 }),
    T(x + 30, y + 40, String(label).toUpperCase(), 17, { color: C.dim, spacing: 1.4, maxW: w - 50 }),
    T(x + 30, y + 98, val, val.length > 12 ? 40 : 48, { color: C.txt, weight: 700, maxW: w - 56 }),
  ];
  wrapText(sub, 16, w - 56, 2).forEach((line, i) => {
    items.push(T(x + 30, y + 130 + i * 22, line, 16, { color: C.dim, maxW: w - 56 }));
  });
  return items;
}

/** Sparkline items: a polyline with a translucent area under it and a dot on the last point. */
function sparkItems(values, x, y, w, h, color) {
  const list = Array.isArray(values) ? values : [];
  const pts = [];
  list.forEach((v, i) => { if (typeof v === 'number' && Number.isFinite(v)) pts.push([i, v]); });
  if (pts.length < 2) return [];
  const vmin = Math.min(...pts.map((p) => p[1]));
  const vmax = Math.max(...pts.map((p) => p[1]));
  const span = (vmax - vmin) || Math.abs(vmax) * 0.01 || 1;
  const PX = (i) => x + (list.length <= 1 ? w / 2 : (i / (list.length - 1)) * w);
  const PY = (v) => y + h - ((v - vmin) / span) * h;
  const p = pts.map(([i, v]) => [round(PX(i), 1), round(PY(v), 1)]);
  const last = p[p.length - 1];
  return [
    { t: 'polyline', pts: p, color, width: 5, fill: color, areaBottom: y + h, areaOpacity: 0.1 },
    R(last[0] - 7, last[1] - 7, 14, 14, color, { r: 7 }),
  ];
}

// ── the cards ──

function cardOverview(s, at, over = null) {
  const c = s.counts ?? {};
  const gap = (s.pricing?.biggest_gaps ?? [])[0] ?? null;
  const d = s.diem ?? {};
  const a = s.antseed ?? {};
  const sm = a.sales_summary ?? null;
  const body = [
    ...tile(56, 196, 532, 168, {
      label: 'Matched models (matched_total)', accent: C.blue,
      value: (() => { const sp = matchedSplit(s); return sp.total === null ? '—' : fmtNum(sp.total, 0); })(),
      sub: (() => {
        const sp = matchedSplit(s);
        const n = (v) => (v === null ? '—' : fmtNum(v, 0));
        return `matched_all_fresh ${n(sp.fresh)} · matched_with_stale_flagged ${n(sp.stale)} · ${fmtNum(c.paid_rows ?? c.priced_rows, 0)} priced rows`;
      })(),
    }),
    ...tile(612, 196, 532, 168, {
      label: 'Biggest price gap', accent: C.amber,
      value: gap ? pct1(gap.gap_pct) : '—',
      sub: gap ? `${gap.name}: ${gap.cheapest.source} ${money(gap.cheapest.blend)} vs ${gap.priciest.source} ${money(gap.priciest.blend)}` : 'no matched model with two priced sources yet',
    }),
    ...tile(56, 376, 532, 168, {
      label: 'DIEM staked (counts only)', accent: C.purple,
      value: d.unavailable ? 'unavailable' : fmtNum(d.staked, 2),
      // v9: a stale read prints its age ("stale, 24h") and its read date, never a bare "stale"
      sub: d.unavailable ? 'Base read failed — never shown as 0' : `${fmtNum(d.share_pct, 2)}% of ${fmtNum(d.supply, 2)} supply${d.stale ? ` · ${staleLabelFor(d.read_at, at, d.stale_label)} (read ${String(d.read_at ?? '').replace('T', ' ').slice(0, 16)} UTC)` : ''}`,
    }),
    ...tile(612, 376, 532, 168, {
      label: 'AntSeed settled, 24h', accent: C.accent,
      value: a.ok ? fmtUsd(sm?.settled_24h_usd ?? null) : 'unavailable',
      sub: a.ok ? `${fmtNum(sm?.sellers ?? a.sellers_total, 0)} sellers · ${fmtNum(sm?.buyers_24h, 0)} buyers · ${fmtNum(sm?.settles_24h, 0)} settles` : 'antseedstats did not answer — empty, not zero',
    }),
  ];
  return frame({ title: 'The board at a glance', subtitle: 'Venice · OpenRouter · AntSeed · DeepInfra · Surplus Intelligence — USD per 1M tokens', accent: C.blue, body, at, foot: 'blended = 0.75 x input + 0.25 x output · a Surplus spot ask varies per offer', split: matchedSplit(s), over });
}

/** How many sources this read priced: counted from the board counts when they are present (so a
 *  read from before DeepInfra was added says 4, a five-venue read says 5), else SOURCES_N. */
function sourcesInRead(s) {
  const c = s?.counts;
  if (!c || typeof c !== 'object') return SOURCES_N;
  let n = 0;
  for (const k of ['venice_text_priced', 'openrouter_priced', 'antseed_models', 'deepinfra_priced', 'surplus_reference_models']) {
    // v23: a null count is a source whose read failed, not one this read priced
    if (c[k] !== undefined && c[k] !== null) n += 1;
  }
  return n || SOURCES_N;
}

function cardGaps(s, at, over = null) {
  const pr = s.pricing ?? {};
  const gaps = (pr.biggest_gaps ?? []).slice(0, 5);
  const nSrc = sourcesInRead(s);
  const subtitle = gaps.length
    ? `median gap ${pct1(pr.median_gap_pct)} across ${fmtNum(pr.gaps_compared, 0)} matched models on ${nSrc} sources - avg ${pct1(pr.avg_gap_pct)}`
    : 'same model, cheapest vs priciest source, blended USD per 1M tokens';
  const body = [];
  if (!gaps.length) {
    body.push(T(56, 300, 'No matched model has two priced sources yet.', 30, { color: C.dim, maxW: W - 112 }));
  } else {
    gaps.forEach((g, i) => {
      const y = 224 + i * 72;
      const w = Math.max(24, (Number(g.gap_pct) / 100) * 1088);
      body.push(
        T(56, y, g.name, 27, { weight: 600, color: C.txt, maxW: 900 }),
        T(1144, y, pct1(g.gap_pct), 30, { weight: 700, color: C.amber, anchor: 'end' }),
        R(56, y + 12, 1088, 10, C.panel, { r: 5 }),
        R(56, y + 12, round(w, 1), 10, { id: 'fade', from: C.amber, to: C.amber, dir: 'x', fromOpacity: 0.85, toOpacity: 0.3 }, { r: 5 }),
        T(56, y + 44, `${sideLabel(g.cheapest)} ${pair(g.cheapest)}  ->  ${sideLabel(g.priciest)} ${pair(g.priciest)}`, 18, { color: C.dim, maxW: 1088 }),
      );
    });
  }
  return frame({ title: 'Biggest price gaps today', subtitle, accent: C.amber, body, at, foot: 'in/out USD per 1M · blended = 0.75 x input + 0.25 x output · a Surplus spot ask varies per offer', split: matchedSplit(s), over });
}

/** The daily inference price index (stored once per UTC day in D1): today's median gap, matched
 *  models, lowest and median cheapest price, DIEM staked, and on the right the index vs yesterday
 *  with a sparkline of median gap history when two or more days are stored. */
function cardIndex(s, at, over = null) {
  const idx = s.index ?? null;
  const t = idx?.today ?? null;
  const d = idx?.delta ?? null;
  const hist = Array.isArray(idx?.history) ? idx.history : [];
  const isN = (v) => v !== null && v !== undefined && Number.isFinite(Number(v));
  const body = [];
  if (!t) {
    body.push(
      T(56, 300, 'no index row yet', 48, { weight: 700, color: C.dim, maxW: W - 112 }),
      T(56, 350, 'one row is written on the first read of each UTC day', 22, { color: C.dim, maxW: W - 112 }),
    );
    return frame({ title: 'Daily inference price index', subtitle: 'one row per UTC day: median gap, matched models, cheapest price', accent: C.amber, body, at, foot: 'median gap = cheapest vs priciest source, blended USD per 1M tokens · a failed read is —, never 0', split: matchedSplit(s, null, { preferRow: true }), over });
  }
  const gapTxt = isN(t.median_gap_pct) ? pct1(t.median_gap_pct) : '—';
  const avgTxt = isN(t.avg_gap_pct) ? pct1(t.avg_gap_pct) : '—';
  body.push(
    T(56, 286, gapTxt, 78, { weight: 700, color: isN(t.median_gap_pct) ? C.amber : C.dim, maxW: 520 }),
    T(56, 328, 'median gap, cheapest vs priciest source', 21, { color: C.dim, maxW: 520 }),
    T(56, 384, `${fmtNum(t.matched, 0)} matched models  ·  avg ${avgTxt}`, 24, { weight: 600, color: C.txt, maxW: 520 }),
    T(56, 420, `lowest ${money(t.cheapest_blend_usd)}${isN(t.median_cheapest_usd) ? `  ·  median cheapest ${money(t.median_cheapest_usd)}` : ''}`, 19, { color: C.dim, maxW: 540 }),
    T(56, 452, `DIEM staked ${fmtNum(t.diem_staked, 2)}  ·  ${fmtNum(t.free_rows, 0)} free rows`, 19, { color: C.dim, maxW: 540 }),
  );
  // source wins: how often each source was the cheapest for a matched model (a bar + the counts)
  const SW = [['surplus', 'Surplus'], ['antseed', 'AntSeed'], ['openrouter', 'OpenRouter'], ['venice', 'Venice']];
  const wins = t.source_wins ?? null;
  const winRows = SW.map(([k, label], i) => ({ k, label, i, n: isN(wins?.[k]) ? Number(wins[k]) : null }))
    .filter((r) => r.n !== null)
    .sort((a, b) => b.n - a.n || a.i - b.i);
  const winPos = winRows.filter((r) => r.n > 0);
  const winsTotal = winPos.reduce((a, r) => a + r.n, 0);
  if (winPos.length) {
    body.push(T(56, 486, `CHEAPEST SOURCE, ${fmtNum(winsTotal, 0)} MATCHED MODELS`, 16, { color: C.dim, spacing: 1.2, maxW: 540 }));
    const BAR_X = 56; const BAR_W = 540; const BAR_Y = 498; const BAR_H = 14;
    body.push(R(BAR_X, BAR_Y, BAR_W, BAR_H, C.panel, { r: 7 }));
    let x = BAR_X;
    for (const r of winPos) {
      const w = Math.max(6, round((r.n / winsTotal) * BAR_W, 1));
      const ww = Math.min(w, BAR_X + BAR_W - x);
      if (ww <= 0) break;
      body.push(R(round(x, 1), BAR_Y, round(ww, 1), BAR_H, SRC[r.k] ?? C.blue, { r: 4, opacity: 0.9 }));
      x += w;
    }
    // the counts: one line when it fits the left column, else two balanced lines
    const pieces = winRows.map((r) => `${r.label} ${fmtNum(r.n, 0)}`);
    const oneLine = pieces.join('  ·  ');
    const winLines = measureWidth(oneLine, 19, { weight: 600 }) <= 540
      ? [oneLine]
      : [pieces.slice(0, Math.ceil(pieces.length / 2)).join('  ·  '), pieces.slice(Math.ceil(pieces.length / 2)).join('  ·  ')].filter(Boolean);
    winLines.slice(0, 2).forEach((line, i) => body.push(T(56, 536 + i * 24, line, 19, { weight: 600, color: C.txt, maxW: 540 })));
  } else {
    body.push(
      T(56, 486, 'CHEAPEST SOURCE', 16, { color: C.dim, spacing: 1.2, maxW: 540 }),
      T(56, 522, 'not recorded in this index row', 19, { color: C.dim, maxW: 540 }),
    );
  }
  // right panel: index vs yesterday, or an honest first-day note, plus the median gap sparkline
  body.push(PANEL(612, 196, 532, 268));
  const sgn = (v, dp, unit = '') => `${Number(v) > 0 ? '+' : ''}${Number(v).toFixed(dp)}${unit}`;
  const sgnUsd = (v) => `${Number(v) > 0 ? '+' : Number(v) < 0 ? '-' : ''}$${Math.abs(Number(v)).toFixed(4)}`;
  const rows = [];
  if (d) {
    if (isN(d.median_gap_pct)) rows.push({ text: `median gap ${sgn(d.median_gap_pct, 1, ' pts')}`, color: Number(d.median_gap_pct) <= 0 ? C.accent : C.amber });
    if (isN(d.matched)) rows.push({ text: `matched models ${sgn(d.matched, 0)}`, color: C.txt });
    if (isN(d.median_cheapest_usd)) rows.push({ text: `median cheapest ${sgnUsd(d.median_cheapest_usd)}`, color: C.txt });
    if (isN(d.diem_staked)) rows.push({ text: `DIEM staked ${sgn(d.diem_staked, 2)}`, color: C.txt });
    // the source whose cheapest-wins moved most, signed: "surplus cheapest +3"
    const wd = SW.map(([k, label]) => ({ k, label, n: isN(d.source_wins?.[k]) ? Number(d.source_wins[k]) : null }))
      .filter((r) => r.n !== null && r.n !== 0)
      .sort((a, b) => Math.abs(b.n) - Math.abs(a.n))[0] ?? null;
    if (wd) rows.push({ text: `${wd.label} cheapest ${sgn(wd.n, 0)}`, color: Number(wd.n) > 0 ? C.accent : C.amber });
  }
  if (rows.length) {
    body.push(T(640, 234, `INDEX VS ${String(d.against_day ?? 'YESTERDAY').toUpperCase()}`, 17, { color: C.dim, spacing: 1.2, maxW: 476 }));
    rows.slice(0, 5).forEach((r, i) => body.push(T(640, 270 + i * 30, r.text, 21, { weight: 600, color: r.color, maxW: 476 })));
  } else {
    body.push(
      T(640, 234, 'FIRST DAY OF THE INDEX', 17, { color: C.dim, spacing: 1.2, maxW: 476 }),
      T(640, 274, 'One row is written per UTC day.', 22, { weight: 600, color: C.txt, maxW: 476 }),
      T(640, 312, 'The delta and the history line start', 20, { color: C.dim, maxW: 476 }),
      T(640, 340, 'with the first full day stored.', 20, { color: C.dim, maxW: 476 }),
    );
  }
  const gaps = hist.map((h) => h?.median_gap_pct).map((v) => (isN(v) ? Number(v) : null));
  const spark = gaps.filter((v) => v !== null).length >= 2 ? sparkItems(gaps, 640, 406, 476, 22, C.amber) : [];
  if (spark.length) {
    const first = gaps.find((v) => v !== null);
    const last = [...gaps].reverse().find((v) => v !== null);
    body.push(...spark, T(640, 450, `median gap over ${hist.length} stored days: ${pct1(first)} -> ${pct1(last)}`, 16, { color: C.dim2, maxW: 476 }));
  }
  return frame({
    title: 'Daily inference price index',
    subtitle: `Venice · OpenRouter · AntSeed · Surplus — blended USD per 1M tokens${t.day ? `, ${t.day}` : ''}`,
    accent: C.amber,
    body,
    at,
    foot: 'median gap = cheapest vs priciest source across matched models · one row per UTC day, stored once · a failed read is —, never 0',
    split: matchedSplit(s, t, { preferRow: true }),
    over,
  });
}

/** v15: the daily brief card — the day's price-change counts and the single biggest move, from the
 *  same two stored snapshots GET /api/daily-brief reads (`stats.brief`). The direction word comes
 *  from the old -> new pair printed beside it, never typed in. No brief (or one that cannot be
 *  compared) draws the honest "no data yet" state: never a 0 and never an invented move. */
function cardBrief(s, at, over = null) {
  const b = s.brief ?? null;
  const isN = (v) => v !== null && v !== undefined && Number.isFinite(Number(v));
  const body = [];
  const title = 'The daily brief';
  if (!b || b.unavailable) {
    body.push(
      T(56, 296, 'no data yet', 54, { weight: 700, color: C.dim, maxW: W - 112 }),
      T(56, 344, b?.reason ? String(b.reason) : 'two stored UTC days are needed to compare prices', 21, { color: C.dim, maxW: W - 112 }),
      T(56, 380, 'one snapshot is stored on the first read of each UTC day', 19, { color: C.dim2, maxW: W - 112 }),
    );
    return frame({ title, subtitle: 'price changes, latest stored day against the previous stored day', accent: C.blue, body, at, foot: 'computed only from the stored snapshots - a failed read is never a 0', split: matchedSplit(s), over });
  }
  const c = b.counts ?? {};
  const ch = isN(c.changes) ? Number(c.changes) : null;
  const models = isN(c.models) ? Number(c.models) : null;
  const cut = isN(c.cut) ? Number(c.cut) : null;
  const raised = isN(c.raised) ? Number(c.raised) : null;
  const day = String(b.day ?? '');
  const prevDay = String(b.prev_day ?? '');
  const subtitle = `${day} vs ${prevDay} - USD per 1M tokens, Venice / OpenRouter / AntSeed / Surplus`;
  // v16: the coverage alarm. A low-coverage day draws the coverage itself, never a change count,
  // a direction word or a gap: the two days were not compared on enough models to say any of them.
  const cov = b.coverage ?? null;
  const covPct = cov && isN(cov.coverage) ? Math.round(Number(cov.coverage) * 100) : null;
  const lowCov = cov && cov.alarm === true;
  // v21 (#5240, Horizon Pulse): wherever the card prints a move flagged `spot`, it prints what
  // spot means — the same sentence /api/daily-brief carries in `spot_note`. One shared constant
  // (worker/lib.js SPOT_NOTE) so the card, the page and the JSON can never say different things.
  const spotNoteLines = (maxW = 500) => wrapText(SPOT_NOTE, 13, maxW, 5);
  if (lowCov) {
    // v16 (gohort's rule): on a low-coverage day the card states the coverage and the one
    // row-backed move it may name (its row is present in both stored days, so the old and new
    // price sit on the same row), and reports no day total and no gap.
    const th = isN(cov.threshold) ? Math.round(Number(cov.threshold) * 100) : 90;
    const bigLow = b.biggest ?? null;
    body.push(
      T(56, 286, `${covPct}%`, 78, { weight: 700, color: C.amber, maxW: 520 }),
      T(56, 328, `coverage: ${fmtNum(cov.overlap, 0)} of ${fmtNum(cov.smaller_day, 0)} models matched on both days, ${fmtNum(cov.dropped, 0)} dropped`, 21, { color: C.dim, maxW: 520 }),
      T(56, 384, `below the ${th}% threshold`, 22, { weight: 600, color: C.amber, maxW: 540 }),
      T(56, 414, `${day.slice(5)} vs ${prevDay.slice(5)} - day total and gap not reported`, 19, { color: C.dim, maxW: 540 }),
      T(56, 456, 'LOW COVERAGE', 16, { color: C.dim, spacing: 1.2, maxW: 540 }),
      T(56, 490, 'rows named are on models in both days', 19, { color: C.dim, maxW: 540 }),
    );
    // v21: a spot move draws the spot definition under it, so the panel grows to hold the note
    const lowSpot = bigLow && bigLow.spot === true;
    const lowNote = lowSpot ? spotNoteLines(490) : [];
    body.push(PANEL(612, 196, 532, lowSpot ? 324 : 300));
    if (bigLow) {
      const word = bigLow.word === 'cut' ? (bigLow.halved ? 'halved' : 'cut') : (bigLow.doubled ? 'doubled' : 'raised');
      const col = bigLow.word === 'cut' ? C.accent : C.amber;
      const from = price(bigLow.from);
      const to = price(bigLow.to);
      const pctTxt = isN(bigLow.pct) ? ` (${Number(bigLow.pct) > 0 ? '+' : ''}${pct1(bigLow.pct)})` : '';
      body.push(
        T(640, 234, 'ONE ROW, BOTH DAYS', 17, { color: C.dim, spacing: 1.2, maxW: 476 }),
        T(640, 276, String(bigLow.slug ?? '—'), 26, { weight: 600, color: C.txt, maxW: 476 }),
        T(640, 310, `${sideLabel({ source: bigLow.source, spot: bigLow.spot === true })} ${String(bigLow.field ?? '')} ${from} -> ${to}${pctTxt}`, 21, { weight: 600, color: col, maxW: 476 }),
        T(640, 346, `${bigLow.field === 'output' ? 'output' : 'input'} ${word}: ${from} -> ${to}`, 19, { color: C.dim, maxW: 476 }),
      );
      if (lowSpot) {
        // v21 (#5240): the same spot definition the JSON carries, wrapped under the move it explains
        lowNote.forEach((ln, i) => body.push(T(640, 388 + i * 20, ln, 13, { color: C.dim2, maxW: 490 })));
        body.push(
          T(640, 486, 'NO DAY TOTAL  ·  NO GAP', 17, { color: C.dim, spacing: 1.2, maxW: 476 }),
          T(640, 510, 'coverage below the threshold', 17, { color: C.amber, maxW: 476 }),
        );
      } else {
        body.push(
          T(640, 420, 'NO DAY TOTAL  ·  NO GAP', 17, { color: C.dim, spacing: 1.2, maxW: 476 }),
          T(640, 456, 'coverage below the threshold', 19, { color: C.amber, maxW: 476 }),
        );
      }
    } else {
      body.push(
        T(640, 234, 'NO GAP REPORTED', 17, { color: C.dim, spacing: 1.2, maxW: 476 }),
        T(640, 280, 'no row-backed move', 28, { weight: 600, color: C.amber, maxW: 476 }),
        T(640, 320, `coverage ${covPct}% is below ${th}%`, 20, { color: C.dim, maxW: 476 }),
        T(640, 352, 'no model is on both days with a move,', 19, { color: C.dim, maxW: 476 }),
        T(640, 378, 'so no total and no gap is stated', 19, { color: C.dim, maxW: 476 }),
      );
    }
    return frame({
      title,
      subtitle,
      accent: C.amber,
      body,
      at,
      foot: `coverage ${covPct}% (${fmtNum(cov.overlap, 0)} of ${fmtNum(cov.smaller_day, 0)} models matched, ${fmtNum(cov.dropped, 0)} dropped) - a model is named only when its row is in both days - the day total and the gap are shown only at ${th}% or more`,
      split: matchedSplit(s),
      over,
    });
  }
  body.push(
    T(56, 286, ch === null ? '—' : fmtNum(ch, 0), 78, { weight: 700, color: ch ? C.blue : C.dim, maxW: 520 }),
    T(56, 328, ch === null ? 'price changes' : `price change${ch === 1 ? '' : 's'} across ${models === null ? '—' : fmtNum(models, 0)} model${models === 1 ? '' : 's'}`, 21, { color: C.dim, maxW: 520 }),
  );
  if (ch) {
    const cutTxt = cut === null ? '—' : fmtNum(cut, 0);
    const raisedTxt = raised === null ? '—' : fmtNum(raised, 0);
    const halves = [];
    if (isN(c.halved) && Number(c.halved) > 0) halves.push(`${fmtNum(c.halved, 0)} halved`);
    if (isN(c.doubled) && Number(c.doubled) > 0) halves.push(`${fmtNum(c.doubled, 0)} doubled`);
    body.push(
      T(56, 384, `cut ${cutTxt}  ·  raised ${raisedTxt}`, 22, { weight: 600, color: C.txt, maxW: 540 }),
      T(56, 414, `${halves.length ? halves.join(' · ') + ' · ' : ''}${day.slice(5)} vs ${prevDay.slice(5)}`, 19, { color: C.dim, maxW: 540 }),
    );
  } else {
    body.push(T(56, 384, `no price change between ${prevDay || 'the previous day'} and ${day}`, 22, { weight: 600, color: C.txt, maxW: 540 }));
  }
  // counts by venue: one stacked bar plus the counts, for the venues that were compared
  const bv = b.by_venue ?? {};
  const rowsV = ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus'].map((k) => ({ k, label: k, n: isN(bv[k]) ? Number(bv[k]) : null })).filter((r) => r.n !== null);
  const posV = rowsV.filter((r) => r.n > 0);
  const sumV = posV.reduce((a, r) => a + r.n, 0);
  if (posV.length && sumV > 0) {
    body.push(T(56, 456, `CHANGES BY VENUE, ${fmtNum(sumV, 0)} IN ALL`, 16, { color: C.dim, spacing: 1.2, maxW: 540 }));
    const BAR_X = 56; const BAR_W = 540; const BAR_Y = 468; const BAR_H = 14;
    body.push(R(BAR_X, BAR_Y, BAR_W, BAR_H, C.panel, { r: 7 }));
    let x = BAR_X;
    for (const r of posV) {
      const w = Math.max(6, round((r.n / sumV) * BAR_W, 1));
      const ww = Math.min(w, BAR_X + BAR_W - x);
      if (ww <= 0) break;
      body.push(R(round(x, 1), BAR_Y, round(ww, 1), BAR_H, SRC[r.k] ?? C.blue, { r: 4, opacity: 0.9 }));
      x += w;
    }
    const pieces = rowsV.map((r) => `${r.label} ${fmtNum(r.n, 0)}`);
    const oneLine = pieces.join('  ·  ');
    const lines = measureWidth(oneLine, 19, { weight: 600 }) <= 540
      ? [oneLine]
      : [pieces.slice(0, 2).join('  ·  '), pieces.slice(2).join('  ·  ')].filter(Boolean);
    lines.slice(0, 2).forEach((line, i) => body.push(T(56, 512 + i * 24, line, 19, { weight: 600, color: C.txt, maxW: 540 })));
  } else if (ch) {
    body.push(T(56, 456, 'CHANGES BY VENUE', 16, { color: C.dim, spacing: 1.2, maxW: 540 }), T(56, 490, 'no venue had a comparable change', 19, { color: C.dim, maxW: 540 }));
  }
  // v15: the gap count on the same two stored snapshots (models with at least two priced sources
  // stored, and the median gap between the cheapest and the priciest of them). A gap the snapshot
  // could not measure is "not measured", never 0.
  // v15/v16: the gap count on the same two stored snapshots. A gap the snapshot could not measure
  // is "not measured", never 0; a low-coverage day already returned above and states no gap.
  const gp = b.gaps ?? null;
  if (gp && !gp.unavailable && isN(gp.models_with_gap) && !(gp.suppressed === true)) {
    const n = Number(gp.models_with_gap);
    const med = isN(gp.median_gap_pct) ? `${pct1(gp.median_gap_pct)}` : '—';
    const dlt = isN(gp.median_delta_pts) ? ` (${Number(gp.median_delta_pts) > 0 ? '+' : ''}${Number(gp.median_delta_pts).toFixed(1)} pts)` : '';
    // kept short so it always fits the left column: the count of models with a gap, and the median
    const line = `gaps on ${fmtNum(n, 0)} model${n === 1 ? '' : 's'}  ·  median ${med}${dlt}`;
    body.push(T(56, 556, line, 18, { color: C.dim, maxW: 540 }));
  } else if (gp && gp.suppressed === true) {
    body.push(T(56, 556, String(gp.reason ?? 'no gap reported for this day'), 17, { color: C.amber, maxW: 540 }));
  }
  // right panel: the single biggest move, with the old -> new pair its word came from
  const big = b.biggest ?? null;
  // v57: on a quiet day the right panel names the gap pick instead (the brief's quiet_day.used is true
  // only when no posted-list price moved and /api/finding picked its quiet-day gap)
  const nfq = b.named_finding ?? null;
  const quietGap = (!big && b.quiet_day && b.quiet_day.used === true && nfq && nfq.pick_kind === 'quiet_day_spread'
    && Array.isArray(nfq.venues) && nfq.venues.filter((v) => v && v.listed !== false && isN(v.input_usd) && isN(v.output_usd)).length >= 2)
    ? { ...nfq, venues: nfq.venues.filter((v) => v && v.listed !== false && isN(v.input_usd) && isN(v.output_usd)) }
    : null;
  const bigSpot = big && big.spot === true;
  const bigNote = bigSpot ? spotNoteLines(490) : [];
  body.push(PANEL(612, 196, 532, bigSpot ? 324 : 300));
  if (big) {
    const word = big.word === 'cut' ? (big.halved ? 'halved' : 'cut') : (big.doubled ? 'doubled' : 'raised');
    const col = big.word === 'cut' ? C.accent : C.amber;
    const from = price(big.from);
    const to = price(big.to);
    const pctTxt = isN(big.pct) ? ` (${Number(big.pct) > 0 ? '+' : ''}${pct1(big.pct)})` : '';
    body.push(
      T(640, 234, 'BIGGEST MOVE', 17, { color: C.dim, spacing: 1.2, maxW: 476 }),
      T(640, 276, String(big.slug ?? '—'), 26, { weight: 600, color: C.txt, maxW: 476 }),
      T(640, 310, `${sideLabel({ source: big.source, spot: big.spot === true })} ${String(big.field ?? '')} ${from} -> ${to}${pctTxt}`, 21, { weight: 600, color: col, maxW: 476 }),
      T(640, 346, `${big.field === 'output' ? 'output' : 'input'} ${word}: ${from} -> ${to}`, 19, { color: C.dim, maxW: 476 }),
    );
    if (bigSpot) {
      // v21 (#5240): a spot move prints what spot means, the same sentence the JSON carries
      bigNote.forEach((ln, i) => body.push(T(640, 386 + i * 20, ln, 13, { color: C.dim2, maxW: 490 })));
      const diffLine = `${String(prevDay || 'prev').slice(5)} ${from}  ->  ${String(day || 'today').slice(5)} ${to}`;
      body.push(T(640, 480, diffLine, 19, { weight: 600, color: C.txt, maxW: 476 }));
      body.push(T(640, 506, `"${word}" is read from this pair`, 15, { color: C.dim2, maxW: 476 }));
    } else {
      const diffLine = `${String(prevDay || 'prev').slice(5)} ${from}  ->  ${String(day || 'today').slice(5)} ${to}`;
      body.push(T(640, 420, diffLine, 21, { weight: 600, color: C.txt, maxW: 476 }));
      body.push(T(640, 456, `"${word}" is read from this pair`, 17, { color: C.dim2, maxW: 476 }));
    }
  } else if (quietGap) {
    // v57: a quiet day (no posted-list price moved) draws the named gap /api/finding picked, with the
    // same posted-list venue prices the brief headline names — never a spot ask, never a seller ask
    const sorted = quietGap.venues.slice().sort((x, y) => Number(x.input_usd) - Number(y.input_usd));
    const cheap = sorted[0];
    const next = sorted.find((v) => Number(v.input_usd) > Number(cheap.input_usd)) ?? sorted[1];
    const vlab = (v) => (v.venue === 'surplus' ? 'Surplus list' : String(v.label ?? v.venue ?? '—'));
    body.push(
      T(640, 234, 'WIDEST GAP', 17, { color: C.dim, spacing: 1.2, maxW: 476 }),
      T(640, 276, String(quietGap.pick?.slug ?? quietGap.model?.slug ?? '—'), 26, { weight: 600, color: C.txt, maxW: 476 }),
      T(640, 310, `${vlab(cheap)} ${price(cheap.input_usd)} / ${price(cheap.output_usd)}`, 21, { weight: 600, color: C.accent, maxW: 476 }),
      T(640, 346, `vs ${vlab(next)} ${price(next.input_usd)} / ${price(next.output_usd)}`, 19, { color: C.dim, maxW: 476 }),
      T(640, 386, 'no posted-list price moved today', 17, { color: C.dim2, maxW: 490 }),
      T(640, 412, `posted list prices only - gap ${isN(quietGap.gap_pct) ? pct1(quietGap.gap_pct) : 'n/a'}`, 15, { color: C.dim2, maxW: 490 }),
    );
  } else {
    body.push(
      T(640, 234, 'BIGGEST MOVE', 17, { color: C.dim, spacing: 1.2, maxW: 476 }),
      T(640, 280, 'no price change', 26, { weight: 600, color: C.txt, maxW: 476 }),
      T(640, 316, 'to report for this day', 21, { color: C.dim, maxW: 476 }),
    );
  }
  // v16: the coverage of the two stored days is in the footer beside the rule, so the card says
  // how much of the two days was actually compared (and when it was too little for a gap)
  const th = cov && isN(cov.threshold) ? Math.round(Number(cov.threshold) * 100) : 90;
  const foot = covPct === null
    ? 'computed only from the two stored snapshots - every direction word comes from the old -> new pair beside it - coverage not measurable for this day pair'
    : `coverage ${covPct}% (${fmtNum(cov.overlap, 0)} of ${fmtNum(cov.smaller_day, 0)} models matched, ${fmtNum(cov.dropped, 0)} dropped) - gap is shown only at ${th}% or more - direction words come from the old -> new pair beside them`;
  return frame({
    title,
    subtitle,
    accent: C.blue,
    body,
    at,
    foot,
    split: matchedSplit(s),
    over,
  });
}

function cardDiem(s, at, over = null) {
  const d = s.diem ?? {};
  const body = [];
  if (d.unavailable) {
    body.push(
      T(56, 300, 'unavailable', 54, { weight: 700, color: C.dim, maxW: W - 112 }),
      T(56, 350, 'the Base read failed — never shown as 0', 22, { color: C.dim, maxW: W - 112 }),
      T(56, 386, d.reason ?? 'all 5 RPCs failed', 18, { color: C.dim2, maxW: W - 112 }),
    );
  } else {
    const tr = d.trend ?? {};
    const shares = (tr.days ?? []).map((x) => x.share_pct);
    body.push(
      T(56, 296, fmtNum(d.staked, 2), 72, { weight: 700, color: C.txt, maxW: 526 }),
      T(56, 340, `DIEM staked, of ${fmtNum(d.supply, 2)} supply`, 21, { color: C.dim, maxW: 526 }),
      T(56, 430, `${fmtNum(d.share_pct, 2)}%`, 60, { weight: 700, color: C.purple, maxW: 526 }),
      T(56, 470, `of DIEM staked${d.stale ? ` · ${staleLabelFor(d.read_at, at, d.stale_label)}` : ''}`, 21, { color: C.dim, maxW: 526 }),
    );
    const sp = sparkItems(shares, 640, 236, 500, 190, C.purple);
    if (sp.length) {
      body.push(
        PANEL(612, 196, 532, 260),
        T(640, 234, `STAKED SHARE, ${tr.points} STORED DAYS`, 18, { color: C.dim, spacing: 1.2, maxW: 476 }),
        ...sp,
        T(640, 446, `${String(tr.from_day ?? '').slice(5)}  ${fmtNum(tr.days?.[0]?.share_pct, 2)}%`, 18, { color: C.dim, maxW: 220 }),
        T(1112, 446, `${String(tr.to_day ?? '').slice(5)}  ${fmtNum(tr.days?.[tr.days.length - 1]?.share_pct, 2)}%`, 18, { color: C.dim, anchor: 'end', maxW: 220 }),
      );
    } else {
      body.push(T(640, 300, 'Trend starts after two stored UTC days.', 21, { color: C.dim, maxW: 484 }));
    }
    if (tr.staked_delta !== null && tr.staked_delta !== undefined) {
      const share = tr.share_delta_pct !== null && tr.share_delta_pct !== undefined ? ` · share ${sign(tr.share_delta_pct, 2)} pts` : '';
      body.push(T(56, 540, `staked ${sign(tr.staked_delta, 2)} DIEM since ${tr.from_day ?? ''}${share}`, 21, { color: C.dim, maxW: W - 112 }));
    }
  }
  return frame({ title: 'DIEM staked', subtitle: 'Base eth_call totalSupply() and totalStaked() — counts only, never a price', accent: C.purple, body, at, foot: 'DIEM is shown as supply and staked counts only', split: matchedSplit(s), over });
}

function cardCheapest(s, at, over = null) {
  const list = (s.pricing?.cheapest ?? []).slice(0, 6);
  const body = [];
  if (!list.length) {
    body.push(T(56, 300, 'No matched model has a priced offer yet.', 30, { color: C.dim, maxW: W - 112 }));
  } else {
    const max = Math.max(...list.map((r) => Number(r.blend) || 0), 0.0001);
    list.forEach((r, i) => {
      const y = 224 + i * 56;
      const col = SRC[r.source] ?? C.blue;
      const w = Math.max(14, (Number(r.blend) / max) * 300);
      body.push(
        T(56, y, String(i + 1), 22, { color: C.dim }),
        T(96, y, r.name, 24, { weight: 600, color: C.txt, maxW: 528 }),
        R(640, y - 17, round(w, 1), 13, col, { r: 6, opacity: 0.85 }),
        T(990, y, r.source + (r.spot ? ' spot' : ''), 21, { color: col, anchor: 'end' }),
        T(1144, y, money(r.blend), 25, { weight: 700, color: C.txt, anchor: 'end' }),
      );
    });
  }
  return frame({ title: 'Cheapest to run', subtitle: 'matched models ranked by cheapest posted list price, USD per 1M tokens', accent: C.accent, body, at, foot: 'blended = 0.75 x input + 0.25 x output · a Surplus spot ask varies per offer · free ($0) listings excluded', split: matchedSplit(s), over });
}

function cardAntseed(s, at, over = null) {
  const a = s.antseed ?? {};
  const body = [];
  if (!a.ok) {
    body.push(
      T(56, 300, 'unavailable', 54, { weight: 700, color: C.dim, maxW: W - 112 }),
      T(56, 350, 'antseedstats.com did not answer — empty, not zero', 22, { color: C.dim, maxW: W - 112 }),
    );
  } else {
    const sm = a.sales_summary ?? {};
    const top = (a.top_sellers ?? []).slice(0, 4);
    body.push(
      T(56, 290, fmtUsd(sm.settled_24h_usd ?? null), 64, { weight: 700, color: C.txt, maxW: 560 }),
      T(56, 334, 'settled on Base in the last 24h', 21, { color: C.dim, maxW: 560 }),
      T(56, 404, `sellers ${fmtNum(sm.sellers ?? a.sellers_total, 0)}  ·  active 24h ${fmtNum(sm.sellers_24h, 0)}`, 21, { color: C.dim, maxW: 560 }),
      T(56, 440, `buyers 24h ${fmtNum(sm.buyers_24h, 0)}  ·  settles 24h ${fmtNum(sm.settles_24h, 0)}`, 21, { color: C.dim, maxW: 560 }),
      T(56, 476, `settled 7d ${fmtUsd(sm.settled_7d_usd ?? null)} · lifetime ${fmtUsd(sm.settled_lifetime_usd ?? null)}`, 21, { color: C.dim, maxW: 560 }),
    );
    top.forEach((ts, i) => {
      const y = 232 + i * 70;
      const w = Math.max(16, ((Number(ts.revenue_24h_usd) || 0) / Math.max(Number(top[0]?.revenue_24h_usd) || 0, 0.0001)) * 300);
      body.push(
        T(660, y, ts.name, 22, { weight: 600, color: C.txt, maxW: 320 }),
        T(1144, y, fmtUsd(ts.revenue_24h_usd ?? null), 22, { color: C.accent, anchor: 'end' }),
        R(660, y + 10, round(w, 1), 9, C.accent, { r: 4, opacity: 0.8 }),
      );
    });
    if (top.length) {
      body.push(T(660, 232 + top.length * 70 + 4, `top sellers by 24h revenue: #1 is ${pct1(top[0].share_24h_pct)}`, 17, { color: C.dim2, maxW: 484 }));
    }
  }
  return frame({ title: 'AntSeed network, last 24h', subtitle: 'on-chain settlement from antseedstats.com (CC BY 4.0, antseedstats.com)', accent: C.accent, body, at, foot: 'a seller revenue is what buyers paid it, not a count of outside buyers', split: matchedSplit(s), over });
}

function cardSurplus(s, at, over = null) {
  const sp = s.surplus ?? {};
  const body = [];
  const spotOk = sp.ok === true && sp.markets_ok === true;
  if (!sp.ok || !spotOk) {
    const why = !sp.ok
      ? 'api.surplusintelligence.ai did not answer — empty, not zero'
      : 'the live spot market read (/api/markets) failed — empty, not zero';
    body.push(
      T(56, 300, 'unavailable', 54, { weight: 700, color: C.dim, maxW: W - 112 }),
      T(56, 350, why, 22, { color: C.dim, maxW: W - 112 }),
    );
  } else {
    const st = sp.stats ?? {};
    const top = st.top_discount ?? [];
    // v9: a stale spot read prints its age ("stale, 24h") and read date, never a bare "stale"
    const staleTxt = sp.markets_stale === true
      ? `${staleLabelFor(sp.markets_read_at, at, sp.markets_stale_label)} (read ${String(sp.markets_read_at ?? '').replace('T', ' ').slice(0, 16)} UTC)`
      : null;
    body.push(
      T(56, 290, fmtNum(sp.markets, 0), 72, { weight: 700, color: C.txt, maxW: 560 }),
      T(56, 334, staleTxt ? `models with a live spot market - ${staleTxt}` : 'models with a live spot market', 21, { color: staleTxt ? C.amber : C.dim, maxW: 560 }),
      T(56, 404, `reference models ${fmtNum(sp.reference_models, 0)}  ·  with an ask ${fmtNum(st.with_ask, 0)}`, 21, { color: C.dim, maxW: 560 }),
      T(56, 440, `matched to board rows ${fmtNum(sp.models_matched, 0)}  ·  spot matched ${fmtNum(sp.spot_matched, 0)}`, 21, { color: C.dim, maxW: 560 }),
      T(56, 476, `median live discount ${pct1(st.median_live_discount_pct)}  ·  ${fmtNum(st.median_sellers, 0)} sellers`, 21, { color: C.dim, maxW: 560 }),
      T(640, 218, 'BEST LIVE DISCOUNT', 17, { color: C.dim, spacing: 1.2, maxW: 500 }),
    );
    top.forEach((m, i) => {
      const y = 254 + i * 62;
      body.push(
        T(640, y, m.slug, 22, { weight: 600, color: C.txt, maxW: 310 }),
        T(1144, y, `${pct1(m.live_discount_pct)}${m.ask ? ` · ${money(m.ask.blend)}` : ''}`, 22, { color: C.amber, anchor: 'end' }),
        T(640, y + 20, `${fmtNum(m.sellers_this_model, 0)} sellers on this model`, 16, { color: C.dim2, maxW: 300 }),
      );
    });
  }
  return frame({ title: 'Surplus Intelligence live market', subtitle: 'spot best ask per model — a spot market that varies per offer', accent: C.amber, body, at, foot: 'api.surplusintelligence.ai/v1/prices and /api/markets · micro-dollars per 1M divided by 1e6', split: matchedSplit(s), over });
}

function cardSources(s, at, over = null) {
  const wins = s.pricing?.source_wins ?? {};
  const total = wins.total ?? 0;
  // v23: a null win count is a source whose read failed (unavailable), never drawn as 0
  const rows = ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus'].map((k) => ({ k, n: wins[k] === null ? null : (wins[k] ?? 0), col: SRC[k] }));
  const max = Math.max(...rows.map((r) => r.n ?? 0), 1);
  const body = [];
  if (!total) {
    body.push(T(56, 300, 'No matched model has a priced source yet.', 30, { color: C.dim, maxW: W - 112 }));
  } else {
    rows.forEach((r, i) => {
      const y = 250 + i * 66;
      body.push(
        T(56, y, r.k, 27, { weight: 600, color: r.col, maxW: 190 }),
        R(260, y - 21, r.n === null ? 12 : round(Math.max(12, (r.n / max) * 400), 1), 16, r.col, { r: 8, opacity: r.n === null ? 0.3 : 0.85 }),
        T(700, y, r.n === null ? '—' : fmtNum(r.n, 0), 30, { weight: 700, color: C.txt }),
        T(748, y, r.n === null ? 'read failed — unavailable' : `of ${fmtNum(total, 0)} matched models (${fmtNum(wins.share_pct?.[r.k], 1)}%)`, 20, { color: C.dim, maxW: W - 748 - 48 }),
      );
    });
    body.push(T(56, 540, `median gap, cheapest vs priciest: ${pct1(wins.median_gap_pct)} over ${fmtNum(wins.gap_rows, 0)} models`, 21, { color: C.dim, maxW: W - 112 }));
  }
  return frame({ title: 'Where the same model is cheapest', subtitle: 'how often each source is the cheapest place, on the blended price', accent: C.blue, body, at, foot: 'blended = 0.75 x input + 0.25 x output · DeepInfra posted list prices · Surplus counts its live spot ask only', split: matchedSplit(s), over });
}

function cardCache(s, at, over = null) {
  const cs = s.cache_savings ?? {};
  const pairs = Number(cs.pairs) || 0;
  const top = (cs.top ?? []).slice(0, 4);
  const body = [];
  if (!pairs) {
    body.push(
      T(56, 300, 'No source lists a prompt-cache price today.', 30, { color: C.dim, maxW: W - 112 }),
      T(56, 342, 'Venice cache_input and OpenRouter input_cache_read were empty or 0.', 21, { color: C.dim2, maxW: W - 112 }),
    );
  } else {
    const vs = cs.by_source?.venice ?? {};
    const os = cs.by_source?.openrouter ?? {};
    body.push(
      T(56, 290, pct1(cs.median_saved_pct), 72, { weight: 700, color: C.accent, maxW: 504 }),
      T(56, 334, 'median saved on a cached input token', 21, { color: C.dim, maxW: 504 }),
      T(56, 404, `${fmtNum(pairs, 0)} price pairs · ${fmtNum(cs.models, 0)} models · deepest ${pct1(cs.max_saved_pct)}`, 21, { color: C.dim, maxW: 504 }),
      T(56, 440, `venice  ${fmtNum(vs.pairs, 0)}  ·  median ${pct1(vs.median_saved_pct)}  ·  deepest ${pct1(vs.max_saved_pct)}`, 21, { color: C.dim, maxW: 504 }),
      T(56, 476, `openrouter  ${fmtNum(os.pairs, 0)}  ·  median ${pct1(os.median_saved_pct)}  ·  deepest ${pct1(os.max_saved_pct)}`, 21, { color: C.dim, maxW: 504 }),
      T(580, 218, 'DEEPEST CACHE DISCOUNTS', 17, { color: C.dim, spacing: 1.2, maxW: 564 }),
    );
    top.forEach((p, i) => {
      const y = 246 + i * 70;
      const col = SRC[p.source] ?? C.blue;
      body.push(
        T(580, y, p.name, 22, { weight: 600, color: C.txt, maxW: 370 }),
        T(1144, y, pct1(p.saved_pct), 24, { weight: 700, color: col, anchor: 'end' }),
        T(580, y + 22, `${p.source} cached ${price4(p.cache)} vs fresh ${price4(p.input)} per 1M`, 16, { color: C.dim2, maxW: 564 }),
      );
    });
  }
  return frame({ title: 'Prompt-cache savings', subtitle: 'cached input (cache read) vs fresh input, USD per 1M tokens', accent: C.accent, body, at, foot: 'Venice cache_input · OpenRouter input_cache_read · null or 0 = not listed · AntSeed none', split: matchedSplit(s), over });
}

/** The four sources' blended prices for one model row: venice, openrouter, antseed, surplus (spot if live). */
export function spreadSources(row) {
  const out = [];
  const add = (source, e, label) => {
    if (e && e.blend !== null && e.blend !== undefined && Number.isFinite(Number(e.blend))) {
      out.push({ source, label, input: e.input ?? null, output: e.output ?? null, blend: Number(e.blend) });
    } else {
      out.push({ source, label, empty: true });
    }
  };
  add('venice', row?.venice, 'venice');
  add('openrouter', row?.openrouter, 'openrouter');
  add('antseed', row?.antseed, 'antseed');
  add('deepinfra', row?.deepinfra, 'deepinfra');
  const su = row?.surplus;
  const spot = su?.spot && su.spot.blend !== null && su.spot.blend !== undefined ? su.spot : null;
  if (spot) add('surplus', spot, 'surplus spot');
  else add('surplus', su?.lowest ?? su?.reference ?? null, 'surplus');
  return out;
}

function cardSpread(s, at, row, over = null) {
  const base = { accent: C.blue, at, over, split: matchedSplit(s), foot: 'blended = 0.75 x input + 0.25 x output · a Surplus spot ask is a live spot market and varies per offer' };
  if (!row) {
    return frame({
      ...base,
      title: 'Spread across sources',
      subtitle: 'bars: blended price per source, USD per 1M tokens',
      body: [T(56, 300, 'No matched model has a priced source yet.', 30, { color: C.dim, maxW: W - 112 })],
    });
  }
  const srcs = spreadSources(row);
  const priced = srcs.filter((x) => !x.empty);
  const max = Math.max(...priced.map((x) => x.blend), 0.000001);
  const cheap = priced.slice().sort((a, b) => a.blend - b.blend)[0] ?? null;
  const gap = row.gap_pct !== null && row.gap_pct !== undefined ? `, ${pct1(row.gap_pct)} gap` : '';
  const subtitle = cheap
    ? `blended per source - cheapest ${cheap.label} ${money(cheap.blend)}${gap}`
    : 'blended per source - no source lists a price for this model yet';
  const body = [];
  srcs.forEach((x, i) => {
    const y = 248 + i * 86;
    const col = SRC[x.source] ?? C.blue;
    body.push(T(56, y, x.label, 28, { weight: 600, color: col, maxW: 216 }));
    if (x.empty) {
      body.push(T(280, y, 'not listed', 22, { color: C.dim2, maxW: 480 }));
      return;
    }
    const w = Math.max(8, (x.blend / max) * 480);
    body.push(
      R(280, y - 24, 480, 22, C.panel, { r: 11 }),
      R(280, y - 24, round(w, 1), 22, col, { r: 11, opacity: 0.9 }),
      T(1144, y, money(x.blend), 30, { weight: 700, color: C.txt, anchor: 'end' }),
      T(280, y + 20, x.input !== null && x.output !== null ? `${price(x.input)} in / ${price(x.output)} out` : 'in/out not listed', 16, { color: C.dim, maxW: 480 }),
    );
    if (cheap && x.source === cheap.source && x.blend === cheap.blend) {
      body.push(T(1144, y + 20, 'cheapest', 16, { color: col, anchor: 'end' }));
    }
  });
  return frame({
    ...base,
    title: row.name ?? row.slug ?? 'spread',
    subtitle,
    accent: SRC[cheap?.source] ?? C.blue,
    body,
  });
}

// ── v27: the per-model finding card (GET /card/model/<slug>.png) ──────────────────────────────
//
// One model, five venues, one picture: a daily finding post can carry a code-made card instead of an
// image-model guess. Every number is drawn from the model row the board serves (/api/model) — the
// same row /api/prices and the MCP get_model_price tool answer with — so the picture and the post
// cannot disagree, and a test can assert the drawn text matches the row.
//
// Layout: five venue rows (venice, openrouter, antseed, deepinfra, surplus) with the posted list
// price in/out per 1M tokens and the blended price (0.75 x input + 0.25 x output) as a bar. The
// cheapest row among the five drawn is highlighted with its own panel and the word "cheapest"; a
// venue with no price is drawn as "not listed", never $0 (a $0/$0 listing is "free listing", never
// "$0.00"). The Surplus live spot ask is NOT one of the five posted rows: it is drawn on its own
// line below a divider, labelled "spot", because it varies per offer. The footer carries the board
// host, the UTC date of the read and "posted list prices".

export const MODEL_CARD_VENUES = ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus'];
export const MODEL_CARD_HOST = 'app-runway.automato.workers.dev';
export const MODEL_CARD_FOOTER_TAIL = 'posted list prices';
const MODEL_VENUE_LABEL = { venice: 'venice', openrouter: 'openrouter', antseed: 'antseed', deepinfra: 'deepinfra', surplus: 'surplus' };
const MODEL_CARD_NOTE = 'spot = live ask, varies per offer - not a posted list price; antseed = one seller offer';

const fin = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));

/** One venue's posted list price for a model row: { input, output, blend } or { free: true } or null
 *  when that venue lists no price for it (null -> the card prints "not listed", never $0).
 *  Surplus uses its posted reference matrix (lowest listed provider), never the live spot ask;
 *  AntSeed's free listing (paid: false) is a free listing, not a $0 price. */
export function modelVenuePrice(row, venue) {
  let e = null;
  if (venue === 'surplus') {
    const su = row?.surplus ?? null;
    e = su?.lowest ?? su?.reference ?? null;
  } else if (venue === 'antseed') {
    const a = row?.antseed ?? null;
    if (a && a.paid === false) return { free: true };
    e = a;
  } else {
    e = row?.[venue] ?? null;
  }
  if (!e || typeof e !== 'object') return null;
  const input = fin(e.input) ? Number(e.input) : null;
  const output = fin(e.output) ? Number(e.output) : null;
  if (input === null && output === null) return null;
  const b = blend(input, output);
  if (b === null || !Number.isFinite(b)) return null;
  if ((input ?? 0) === 0 && (output ?? 0) === 0) return { free: true };
  return { input, output, blend: b };
}

/** The five posted venue rows for one model: [{ venue, label, p }] where p is modelVenuePrice(). */
export function modelCardVenues(row) {
  return MODEL_CARD_VENUES.map((venue) => ({ venue, label: MODEL_VENUE_LABEL[venue], p: modelVenuePrice(row, venue) }));
}

/** The cheapest POSTED VENUE list price row among the ones the card draws — the board's own v26
 *  rule (POSTED_VENUE_ORDER: venice, openrouter, deepinfra, surplus; sorted on the unrounded blend,
 *  a tie keeps the earlier venue). AntSeed's cheapest listing is ONE SELLER'S OFFER, not a venue list
 *  price, so it is drawn on its own row and labelled "seller offer" — it is never the highlighted
 *  "cheapest" row, the same way it is never the rank key on the board. Null when no venue lists one. */
export function modelCardCheapest(venues) {
  const order = ['venice', 'openrouter', 'deepinfra', 'surplus'];
  let cheap = null;
  for (const v of order) {
    const x = (venues ?? []).find((y) => y.venue === v);
    if (!x?.p || x.p.free) continue;
    if (!cheap || x.p.blend < cheap.p.blend - 1e-12) cheap = x;
  }
  return cheap;
}

/** The UTC date a card is stamped with: the read's day, else today (UTC). */
export function modelCardDate(at) {
  const s = String(at ?? '');
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : new Date().toISOString().slice(0, 10);
}

/** The footer line: board host · UTC date · posted list prices. */
export function modelCardFooter(at) {
  return `${MODEL_CARD_HOST} · ${modelCardDate(at)} · ${MODEL_CARD_FOOTER_TAIL}`;
}

const modelSide = (input, output) => {
  const i = input === null ? 'in n/a' : `${price(input)} in`;
  const o = output === null ? 'out n/a' : `${price(output)} out`;
  return `${i} / ${o}`;
};

/** Build the per-model finding card as a backend-neutral draw list (1200x630). Never null: a row
 *  with no prices at all draws its honest "not listed" rows, never a $0. */
export function modelCardDrawList(row, { at = null, over = null } = {}) {
  const stamp = at ?? row?.fetched_at ?? null;
  const foot = modelCardFooter(stamp);
  const base = { accent: C.blue, at: null, over, foot };
  if (!row || typeof row !== 'object') {
    return frame({
      ...base,
      title: 'Model price',
      subtitle: 'posted list prices, USD per 1M tokens',
      body: [T(56, 300, 'No model row to draw.', 30, { color: C.dim, maxW: W - 112 })],
    });
  }
  const venues = modelCardVenues(row);
  const priced = venues.filter((x) => x.p && !x.p.free);
  const max = Math.max(...priced.map((x) => x.p.blend), 0.000001);
  const cheap = modelCardCheapest(venues);
  const spot = row?.surplus?.spot ? surplusLowestAsk(row.surplus.spot) : null;
  const accent = cheap ? (SRC[cheap.venue] ?? C.blue) : C.blue;
  const hasFree = venues.some((x) => x.p && x.p.free);
  const subtitle = cheap
    ? `posted list prices, USD per 1M tokens - cheapest venue row: ${cheap.venue} ${money(cheap.p.blend)}`
    : hasFree
      ? 'posted list prices, USD per 1M tokens - free listing, no priced offer to compare'
      : 'posted list prices, USD per 1M tokens - no venue lists a price';
  const body = [];
  venues.forEach((x, i) => {
    const y = 240 + i * 52;
    const col = SRC[x.venue] ?? C.blue;
    const isCheap = Boolean(cheap && cheap.venue === x.venue);
    if (isCheap) {
      body.push(R(44, y - 30, 1112, 46, col, { r: 12, opacity: 0.14, stroke: col, strokeWidth: 1 }));
    }
    body.push(T(64, y, x.label, 24, { weight: 600, color: x.p && !x.p.free ? col : C.dim2, maxW: 176 }));
    if (!x.p) {
      body.push(T(250, y, 'not listed', 22, { color: C.dim2, maxW: 300 }));
      return;
    }
    if (x.p.free) {
      body.push(T(250, y, 'free listing', 22, { color: C.dim, maxW: 300 }));
      return;
    }
    const w = Math.max(8, (x.p.blend / max) * 300);
    body.push(
      T(250, y, modelSide(x.p.input, x.p.output), 22, { color: C.txt, maxW: 320 }),
      R(580, y - 22, 300, 18, C.panel, { r: 9 }),
      R(580, y - 22, round(w, 1), 18, col, { r: 9, opacity: 0.9 }),
      T(980, y, money(x.p.blend), 26, { weight: 700, color: C.txt, anchor: 'end' }),
    );
    // the highlighted row is the posted-cheapest VENUE row; an AntSeed row that undercuts it is
    // labelled "seller offer" (one seller's offer, not a venue list price), never "cheapest"
    if (isCheap) body.push(T(1144, y, 'cheapest', 16, { color: col, anchor: 'end' }));
    else if (x.venue === 'antseed') body.push(T(1144, y, 'seller offer', 16, { color: C.dim, anchor: 'end' }));
  });
  // the Surplus live spot ask: its own line below a divider, labelled "spot" (it is not a posted price)
  body.push({ t: 'line', x1: 44, y1: 482, x2: 1156, y2: 482, color: C.line, width: 1 });
  body.push(T(64, 516, 'surplus spot', 22, { weight: 600, color: SRC.surplus, maxW: 176 }));
  if (spot) {
    body.push(
      T(250, 516, modelSide(spot.input, spot.output), 22, { color: C.txt, maxW: 320 }),
      T(980, 516, money(spot.blend), 26, { weight: 700, color: C.txt, anchor: 'end' }),
      T(1144, 516, 'spot', 16, { color: SRC.surplus, anchor: 'end' }),
    );
  } else {
    body.push(T(250, 516, 'not listed', 22, { color: C.dim2, maxW: 300 }));
  }
  body.push(T(64, 554, MODEL_CARD_NOTE, 15, { color: C.dim2, maxW: 1072 }));
  return frame({
    ...base,
    title: row.name ?? row.slug ?? 'Model price',
    subtitle,
    accent,
    body,
  });
}

const RENDER = { overview: cardOverview, index: cardIndex, brief: cardBrief, gaps: cardGaps, diem: cardDiem, cheapest: cardCheapest, antseed: cardAntseed, surplus: cardSurplus, sources: cardSources, cache: cardCache, spread: cardSpread };

/** Card name (or alias, with or without .svg/.png) -> canonical name, or null when unknown. */
export function resolveCardName(name) {
  const raw = String(name ?? '').toLowerCase().replace(/\.(svg|png)$/, '').trim();
  return RENDER[raw] ? raw : (CARD_ALIASES[raw] ?? null);
}

/**
 * Build one card's backend-neutral draw list. Returns null for an unknown card name.
 * `over` ({ title?, subtitle?, foot? }) replaces the card's own title, subtitle or footer text — used
 * for a card drawn from a hand-made fixture (scripts/render-card.mjs).
 */
export function cardDrawList(name, stats, { at = null, row = null, slug = null, over = null } = {}) {
  const key = resolveCardName(name);
  if (!key) return null;
  const s = stats ?? {};
  const stamp = at ?? s.fetched_at ?? null;
  if (key === 'spread') return cardSpread(s, stamp, row ?? null, over);
  return RENDER[key](s, stamp, over);
}

/** Build one stat card as a standalone SVG string. Returns null for an unknown card name. */
export function statCardSvg(name, stats, opts = {}) {
  const list = cardDrawList(name, stats, opts);
  return list ? drawListToSvg(list) : null;
}

/** Build one stat card as PNG bytes ({ png, width, height }). Returns null for an unknown card name. */
export async function statCardPng(name, stats, opts = {}) {
  const list = cardDrawList(name, stats, opts);
  if (!list) return null;
  const png = await pngFromDrawList(list, { compress: opts.compress });
  return { png, width: list.width, height: list.height, title: list.title, slug: opts.slug ?? null };
}

/** v27: the per-model finding card as a standalone SVG string (GET /card/model/<slug>.svg). */
export function modelCardSvg(row, opts = {}) {
  return drawListToSvg(modelCardDrawList(row, opts));
}

/** v27: the per-model finding card as PNG bytes ({ png, width, height, title, slug }). Pure JS:
 *  pngFromDrawList uses the 5x7 bitmap font and the runtime's CompressionStream (Node 18+ or the
 *  Worker), so the same renderer runs in both. `compress` overrides the zlib step. */
export async function modelCardPng(row, opts = {}) {
  const list = modelCardDrawList(row, opts);
  const png = await pngFromDrawList(list, { compress: opts.compress });
  return { png, width: list.width, height: list.height, title: list.title, slug: opts.slug ?? row?.slug ?? null };
}

/** v35: a token count as a short label: 20000 -> 20k, 2000 -> 2k, 750 -> 750. */
const kfmt = (n) => {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  if (Math.abs(v) >= 1000) return `${Math.round((v / 1000) * 10) / 10}k`;
  return String(v);
};

/** v35: the cost-estimator card (GET /card/cost/<slug>.png|svg): one model's workload and the top
 *  three venue rows ranked by monthly cost (30 days), the cheapest row highlighted, drawn from the
 *  same costEstimate() payload GET /api/cost serves — code-rendered by the same draw list + PNG
 *  encoder as /card/model/<slug>.png (no image model). `cost` is the cost payload; a null or
 *  malformed payload draws an honest "no cost estimate" card, never a $0. */
export function costCardDrawList(cost, { at = null, over = null } = {}) {
  const stamp = at ?? cost?.read_at ?? null;
  const foot = `${MODEL_CARD_HOST} · ${modelCardDate(stamp)} · monthly = 30 days · posted list prices · antseed = seller ask`;
  const base = { accent: C.blue, at: null, over, foot };
  if (!cost || typeof cost !== 'object' || !cost.workload) {
    return frame({
      ...base,
      title: 'Cost to run a model',
      subtitle: 'monthly bill per venue, cache-aware',
      body: [T(56, 300, 'No cost estimate to draw.', 30, { color: C.dim, maxW: W - 112 })],
    });
  }
  const wl = cost.workload ?? {};
  const name = cost.model?.name ?? cost.model?.slug ?? 'Model cost';
  const hitPct = Math.round((Number(wl.cache_hit) || 0) * 100);
  const subtitle = `${fmtNum(wl.calls_per_day, 0)} calls/day · ${kfmt(wl.tokens_in_per_call)} in / ${kfmt(wl.tokens_out_per_call)} out per call · cache hit ${hitPct}% · ${wl.days ?? 30} days`;
  const cheap = cost.cheapest ?? null;
  const accent = cheap ? (SRC[cheap.venue] ?? C.blue) : C.blue;
  const rows = (Array.isArray(cost.venues) ? cost.venues : []).slice(0, 3);
  const body = [];
  rows.forEach((v, i) => {
    const y = 258 + i * 76;
    const col = SRC[v.venue] ?? C.blue;
    const isCheap = Boolean(cheap && v.listed && v.venue === cheap.venue && v.rank === 1);
    if (isCheap) body.push(R(44, y - 44, 1112, 66, col, { r: 14, opacity: 0.14, stroke: col, strokeWidth: 1 }));
    body.push(T(64, y, v.listed ? String(v.rank ?? i + 1) : '—', 22, { color: C.dim2, maxW: 34 }));
    body.push(T(112, y, v.label ?? v.venue, 26, { weight: 600, color: v.listed ? col : C.dim2, maxW: 300 }));
    if (isCheap) body.push(T(300, y, cheap.tied ? 'cheapest (tied)' : 'cheapest', 17, { color: col, maxW: 180 }));
    if (!v.listed) {
      body.push(T(500, y, 'not listed', 24, { color: C.dim2, maxW: 240 }));
      return;
    }
    body.push(T(500, y, `${price(v.input_usd_per_1m)} in / ${price(v.output_usd_per_1m)} out`, 20, { color: C.dim, maxW: 250 }));
    const basis = v.input_basis === 'cached' && v.cached_input_usd_per_1m !== null && v.cached_input_usd_per_1m !== undefined
      ? `cached in ${price(v.cached_input_usd_per_1m)}`
      : 'list input';
    body.push(T(770, y, basis, 16, { color: C.dim2, maxW: 190 }));
    body.push(T(1144, y, money(v.monthly_usd), 32, { weight: 700, color: C.txt, anchor: 'end' }));
  });
  if (!rows.length) body.push(T(64, 280, 'No venue lists a posted price for this model on the stored day.', 26, { color: C.dim, maxW: W - 128 }));
  // the summary line: the cheapest venue and what it saves against the priciest
  let summary = '';
  if (cheap && cost.venues_listed >= 2 && cost.saving && cost.saving.monthly_usd !== null && cost.saving.monthly_usd !== undefined) {
    summary = `cheapest ${cheap.label} ${money(cheap.monthly_usd)}/mo${cheap.tied ? ` (tied with ${(cheap.tied_with ?? []).join(', ')})` : ''} · saves ${money(cost.saving.monthly_usd)}/mo (${pct1(cost.saving.pct)}) vs ${cost.priciest?.label ?? '—'}`;
  } else if (cheap) {
    summary = `cheapest ${cheap.label} ${money(cheap.monthly_usd)}/mo · one venue lists this model on the stored day`;
  } else {
    summary = 'no venue lists a posted price for this model on the stored day';
  }
  body.push({ t: 'line', x1: 44, y1: 486, x2: 1156, y2: 486, color: C.line, width: 1 });
  body.push(T(64, 520, summary, 21, { color: C.txt, weight: 600, maxW: W - 128 }));
  const withCache = (cost.cache?.venues_with_cached_price ?? []);
  const cacheLine = withCache.length
    ? `cached-input price published: ${withCache.join(', ')} · antseed and surplus publish none (list input)`
    : 'no cached-input price recorded on this stored day: every venue priced on list input';
  body.push(T(64, 556, cacheLine, 16, { color: C.dim2, maxW: W - 128 }));
  return frame({
    ...base,
    title: name,
    subtitle,
    accent,
    body,
  });
}

/** v35: the cost-estimator card as a standalone SVG string (GET /card/cost/<slug>.svg). */
export function costCardSvg(cost, opts = {}) {
  return drawListToSvg(costCardDrawList(cost, opts));
}

/** v35: the cost-estimator card as PNG bytes ({ png, width, height, title, slug }). */
export async function costCardPng(cost, opts = {}) {
  const list = costCardDrawList(cost, opts);
  const png = await pngFromDrawList(list, { compress: opts.compress });
  return { png, width: list.width, height: list.height, title: list.title, slug: opts.slug ?? cost?.model?.slug ?? null };
}

/** v40: the venue-spread finding card as a backend-neutral draw list (1200x630): the headline
 *  pair's number in one line — "<Venue> costs less on N of M shared models, median X%" — with the
 *  next pairs as compact rows. `spread` is the /api/spread payload (or null: an honest "no pair
 *  to draw" card, never a made-up 0). Pure. */
export function spreadCardDrawList(spread, { at = null, over = null } = {}) {
  const stamp = at ?? spread?.coverage?.read_at ?? spread?.generated_at ?? null;
  const scopeWord = spread?.params?.scope === 'with_asks' ? 'AntSeed ask included' : 'posted list prices';
  const foot = `${MODEL_CARD_HOST} · ${modelCardDate(stamp)} · ${scopeWord}`;
  const base = { accent: C.blue, at: null, over, foot };
  const hp = spread?.headline_pair ?? null;
  const basisWord = spread?.params?.basis === 'blend' ? 'blend 3 in + 1 out' : (spread?.params?.basis ?? 'blend');
  const day = spread?.coverage?.snapshot_day ?? spread?.snapshot?.day ?? null;
  if (!spread || !hp || !hp.n_models) {
    return frame({
      ...base,
      title: 'Venue spread',
      subtitle: `${basisWord} basis, ${scopeWord}${day ? `, stored snapshot ${day}` : ''}`,
      body: [T(56, 300, spread?.reason ?? 'No venue pair to draw on this snapshot.', 30, { color: C.dim, maxW: W - 112 })],
    });
  }
  const aWins = hp.cheaper_a >= hp.cheaper_b;
  const win = aWins ? { venue: hp.a, label: hp.a_label, n: hp.cheaper_a } : { venue: hp.b, label: hp.b_label, n: hp.cheaper_b };
  const other = aWins ? { label: hp.b_label, n: hp.cheaper_b } : { label: hp.a_label, n: hp.cheaper_a };
  const col = SRC[win.venue] ?? C.blue;
  const med = hp.median_gap_pct;
  const medAbs = typeof med === 'number' ? Math.abs(med) : null;
  const evenSplit = hp.cheaper_a === hp.cheaper_b;
  const big = evenSplit
    ? `${hp.a_label} and ${hp.b_label} split ${hp.n_models} shared models`
    : `${win.label} cheaper on ${win.n} of ${hp.n_models} shared models`;
  const subBits = [];
  if (evenSplit) subBits.push(`${hp.cheaper_a} cheaper each`);
  else if (other.n > 0) subBits.push(`${other.label} cheaper on ${other.n}`);
  if (hp.ties) subBits.push(`${hp.ties} tied`);
  if (medAbs !== null) subBits.push(`median gap ${medAbs}%`);
  const sub = subBits.join(' · ');
  const body = [];
  body.push(R(44, 178, 1112, 124, col, { r: 16, opacity: 0.14, stroke: col, strokeWidth: 1 }));
  body.push(T(70, 236, big, 36, { weight: 700, color: C.txt, maxW: 1060 }));
  body.push(T(70, 272, sub, 21, { color: C.dim, maxW: 1060 }));
  const rows = (Array.isArray(spread.pairs) ? spread.pairs : []).filter((p) => p && p.pair !== hp.pair).slice(0, 3);
  rows.forEach((p, i) => {
    const y = 356 + i * 62;
    const pWinA = p.cheaper_a >= p.cheaper_b;
    const pCol = SRC[pWinA ? p.a : p.b] ?? C.blue;
    const pLine = p.cheaper_a === 0 && p.cheaper_b === 0
      ? `same price on all ${p.n_models}`
      : (pWinA
        ? `${p.a_label} cheaper on ${p.cheaper_a} of ${p.n_models}`
        : `${p.b_label} cheaper on ${p.cheaper_b} of ${p.n_models}`);
    body.push(R(56, y - 26, 166, 8, pCol, { r: 4, opacity: 0.9 }));
    body.push(T(236, y, `${p.a_label} vs ${p.b_label}`, 22, { weight: 600, color: C.dim, maxW: 300 }));
    body.push(T(540, y, pLine, 22, { color: C.txt, maxW: 420 }));
    body.push(T(1144, y, typeof p.median_gap_pct === 'number' ? `${p.median_gap_pct > 0 ? '+' : ''}${p.median_gap_pct}%` : '—', 24, { weight: 700, anchor: 'end', color: C.txt }));
  });
  if (!rows.length) body.push(T(70, 350, `Shared models: ${hp.n_models}${hp.ties ? ` · ${hp.ties} tied` : ''}`, 22, { color: C.dim, maxW: 1060 }));
  body.push({ t: 'line', x1: 44, y1: 530, x2: 1156, y2: 530, color: C.line, width: 1 });
  body.push(T(56, 566, `${basisWord} basis · ${hp.a_label} is a, ${hp.b_label} is b · gap = (b - a) / a, positive = b costs more`, 18, { color: C.dim2, maxW: 1088 }));
  return frame({
    ...base,
    accent: col,
    title: 'Venue spread',
    subtitle: `${basisWord} basis · ${scopeWord}${day ? ` · stored snapshot ${day}` : ''}`,
    body,
  });
}

/** v40: the venue-spread card as a standalone SVG string (GET /card/venue-spread.svg). */
export function spreadCardSvg(spread, opts = {}) {
  return drawListToSvg(spreadCardDrawList(spread, opts));
}

/** v40: the venue-spread card as PNG bytes ({ png, width, height, title }). */
export async function spreadCardPng(spread, opts = {}) {
  const list = spreadCardDrawList(spread, opts);
  const png = await pngFromDrawList(list, { compress: opts.compress });
  return { png, width: list.width, height: list.height, title: list.title };
}

// ── v41: the day's named finding card (GET /card/finding.svg|png) ──
// The finding payload GET /api/finding serves (the dailyFinding object), drawn in code: the model,
// all five venues with input / output USD per 1M tokens (AntSeed labelled "ask"), the cheapest
// posted list highlighted, the venue that moved (from -> to) and the board URL. No image model and
// no fresh read: every number is the stored snapshot's, so the card and the JSON say the same
// thing. A day with no pick draws its reasons — never a card of zeros.

export const FINDING_CARD_NOTE = "AntSeed = one seller's ask, never a posted list price · a missing price is never $0";
export const FINDING_CARD_RULE = 'picked only when the cheapest posted-list price moved on a venue stored on both days';

/** The footer line: board host · the stored snapshot day · posted list prices. */
export function findingCardFooter(f) {
  const day = f?.day ?? null;
  return `${MODEL_CARD_HOST} · stored snapshot ${day ?? 'unknown'} · posted list prices`;
}

const signedPct = (p) => (p === null || p === undefined || !Number.isFinite(Number(p)) ? '' : ` (${Number(p) > 0 ? '+' : ''}${round(Number(p), 1)}%)`);

/** v41: the change line — the venue that moved, from -> to, on the input and/or output side.
 *  `compact` drops the percentages and shortens input/output to in/out, for a long line that
 *  would not fit the card at 17px (never truncating the numbers themselves). */
export function findingCardChange(f, { compact = false } = {}) {
  // v56: the quiet-day fallback — no posted-list price moved, so the line names the widest gap
  // (the model and its two venues are already on the card); short words only, no percentage signs.
  if (f?.quiet_day || f?.pick_kind === 'quiet_day_spread') {
    const cpl = f?.cheapest_posted_list ?? null;
    const ncn = f?.next_cheapest ?? f?.next_posted_list ?? null;
    const q = f?.quiet_day ?? {};
    const vsq = q.vs_day ? ` vs ${q.vs_day}` : '';
    if (cpl && ncn) {
      return compact
        ? { text: `no price moved${vsq} · ${cpl.label} ${price(cpl.input_usd)} vs ${ncn.label} ${price(ncn.input_usd)}`, color: C.dim2 }
        : { text: `no posted-list price moved${vsq} · widest gap: ${cpl.label} ${price(cpl.input_usd)} in vs ${ncn.label} ${price(ncn.input_usd)} in, ${q.multiple ?? ''} times more`, color: C.amber };
    }
    return { text: 'no posted-list price moved', color: C.dim2 };
  }
  const ch = f?.change ?? null;
  const vs = ch?.vs_day ? ` vs ${ch.vs_day}` : '';
  if (!ch) return { text: 'no earlier stored day to compare', color: C.dim2 };
  // v58: a pick named after a posted-list venue's own input / output move carries named_move
  // (moved_venue is only ever named when the venue was in the cheapest set, v39)
  const mv = f?.named_move ?? ch.moved_venue ?? null;
  if (mv && (mv.input || mv.output)) {
    const bits = [];
    const side = (name, m) => `${compact ? (name === 'input' ? 'in' : 'out') : name} ${price(m.from)} -> ${price(m.to)}${compact ? '' : signedPct(m.pct)}`;
    if (mv.input) bits.push(side('input', mv.input));
    if (mv.output) bits.push(side('output', mv.output));
    return { text: `moved${vs}: ${mv.label ?? mv.venue} ${bits.join(', ')}`, color: C.amber };
  }
  const prev = ch.previous_cheapest_posted_list ?? null;
  const cpl = f?.cheapest_posted_list ?? null;
  if (prev && cpl) {
    return { text: `cheapest posted list${vs}: ${prev.label} ${price(prev.input_usd)} -> ${cpl.label} ${price(cpl.input_usd)}`, color: C.amber };
  }
  return { text: 'no venue repriced on both stored days', color: C.dim2 };
}

/** v41: the day's named finding as a backend-neutral draw list (1200x630). Never null: a finding
 *  with no pick draws the day's reasons and the rule, never a card of zeros. */
export function findingCardDrawList(finding, { at = null, over = null } = {}) {
  const f = finding && typeof finding === 'object' ? finding : null;
  const day = f?.day ?? null;
  const foot = findingCardFooter(f);
  const base = { accent: C.blue, at: null, over, foot };
  if (!f || !f.model) {
    const col = C.amber;
    const body = [];
    body.push(R(44, 178, 1112, 110, col, { r: 16, opacity: 0.14, stroke: col, strokeWidth: 1 }));
    body.push(T(70, 226, `No named finding on ${day ?? 'this stored day'}`, 34, { weight: 700, color: C.txt, maxW: 1060 }));
    body.push(T(70, 264, "no popular model's cheapest posted-list price moved on a venue stored on both days", 20, { color: C.dim, maxW: 1060 }));
    const reasons = Array.isArray(f?.reasons) ? f.reasons : [];
    const lines = [];
    for (const code of reasons.slice(0, 4)) {
      const meaning = FINDING_REASONS[code] ?? String(code);
      for (const ln of wrapText(`- ${meaning}`, 19, 1088, 2)) {
        if (lines.length < 6) lines.push(ln);
      }
    }
    if (!lines.length) lines.push('- no reason recorded');
    let y = 336;
    for (const ln of lines) {
      body.push(T(56, y, ln, 19, { color: C.dim, maxW: 1088 }));
      y += 28;
    }
    body.push({ t: 'line', x1: 44, y1: 506, x2: 1156, y2: 506, color: C.line, width: 1 });
    body.push(T(56, 542, FINDING_CARD_RULE, 19, { color: C.dim2, maxW: 1088 }));
    return frame({
      ...base,
      accent: col,
      title: "The day's finding",
      subtitle: `stored snapshot ${day ?? 'unknown'} · nothing picked · prices per 1M tokens`,
      body,
    });
  }
  const venues = Array.isArray(f.venues) ? f.venues : [];
  const cpl = f.cheapest_posted_list ?? null;
  const cia = f.cheapest_including_asks ?? null;
  const accent = cpl ? (SRC[cpl.venue] ?? C.blue) : C.blue;
  const body = [];
  // the claim band: the cheapest posted list, then the cheapest including AntSeed's ask
  body.push(R(44, 178, 1112, 100, accent, { r: 16, opacity: 0.14, stroke: accent, strokeWidth: 1 }));
  const bandLine = cpl
    ? `cheapest posted list: ${cpl.label} ${price(cpl.input_usd)} in / ${price(cpl.output_usd)} out`
    : 'no posted-list venue lists this model';
  body.push(T(70, 224, bandLine, 30, { weight: 700, color: C.txt, maxW: 1060 }));
  // v56: quiet day — the band's second line is the far side of the gap (cheapest vs next-cheapest)
  const quietCard = Boolean(f.quiet_day) || f.pick_kind === 'quiet_day_spread';
  const qNext = quietCard ? (f.next_cheapest ?? f.next_posted_list ?? null) : null;
  const subLine = quietCard && qNext && cpl
    ? `next cheapest posted list: ${qNext.label} ${price(qNext.input_usd)} in / ${price(qNext.output_usd)} out — ${f.quiet_day?.multiple ?? ''} times more`
    : (cia && cia.kind === 'ask'
      ? `including AntSeed's seller ask: ${cia.label} ${price(cia.input_usd)} in / ${price(cia.output_usd)} out (ask, not a list price)`
      : (cia ? 'no seller ask undercuts the posted list' : 'no venue lists this model'));
  body.push(T(70, 260, subLine, 20, { color: C.dim, maxW: 1060 }));
  // five venue rows: label, in / out, a bar on the input price, the input price, and the tag
  const listedInputs = venues.filter((v) => v && v.listed && Number.isFinite(Number(v.input_usd))).map((v) => Number(v.input_usd));
  const maxIn = listedInputs.length ? Math.max(...listedInputs) : 0;
  venues.forEach((v, i) => {
    const y = 320 + i * 46;
    const col = SRC[v.venue] ?? C.blue;
    const isCheapPost = Boolean(cpl && cpl.venue === v.venue);
    if (isCheapPost) body.push(R(44, y - 28, 1112, 42, col, { r: 12, opacity: 0.14, stroke: col, strokeWidth: 1 }));
    body.push(T(64, y, v.label ?? v.venue, 24, { weight: 600, color: v.listed ? col : C.dim2, maxW: 170 }));
    if (!v.listed) {
      body.push(T(250, y, 'not listed', 22, { color: C.dim2, maxW: 300 }));
      return;
    }
    body.push(T(250, y, `${price(v.input_usd)} in / ${price(v.output_usd)} out`, 22, { color: C.txt, maxW: 340 }));
    const w = maxIn > 0 ? Math.max(8, (Number(v.input_usd) / maxIn) * 220) : 8;
    body.push(R(620, y - 20, 220, 16, C.panel, { r: 8 }));
    body.push(R(620, y - 20, round(w, 1), 16, col, { r: 8, opacity: 0.9 }));
    body.push(T(980, y, price(v.input_usd), 26, { weight: 700, color: C.txt, anchor: 'end' }));
    if (isCheapPost) body.push(T(1144, y, 'cheapest', 16, { color: col, anchor: 'end' }));
    else if (quietCard && qNext && v.venue === qNext.venue) body.push(T(1144, y, 'next', 16, { color: C.amber, anchor: 'end' }));
    else if (v.venue === 'antseed') body.push(T(1144, y, 'ask', 16, { color: C.amber, anchor: 'end' }));
  });
  // the change line: which venue moved, from -> to, and the baseline stored day. Drawn at 17px;
  // when the full line (with percentages) is wider than the card, the compact form is drawn
  // instead (no percentages), so the numbers themselves are never cut.
  let chg = findingCardChange(f);
  if (measureWidth(chg.text, 17) > 1080) chg = findingCardChange(f, { compact: true });
  body.push(T(56, 548, chg.text, 17, { color: chg.color, maxW: 1088 }));
  // the ask note: AntSeed is a seller ask and a missing price is "not listed", never $0
  body.push(T(56, 576, FINDING_CARD_NOTE, 16, { color: C.dim2, maxW: 1088 }));
  return frame({
    ...base,
    accent,
    title: f.model.name ?? f.model.slug ?? 'Model price',
    subtitle: quietCard
      ? `quiet day · widest posted-list gap · USD per 1M tokens · stored snapshot ${day ?? 'unknown'}`
      : `the day's named finding · USD per 1M tokens · stored snapshot ${day ?? 'unknown'}`,
    body,
  });
}

/** v41: the day's named finding card as a standalone SVG string (GET /card/finding.svg). */
export function findingCardSvg(finding, opts = {}) {
  return drawListToSvg(findingCardDrawList(finding, opts));
}

/** v41: the day's named finding card as PNG bytes ({ png, width, height, title }). Pure JS, the
 *  same 5x7 bitmap font and zlib step as /card/model/<slug>.png — no image model. */
export async function findingCardPng(finding, opts = {}) {
  const list = findingCardDrawList(finding, opts);
  const png = await pngFromDrawList(list, { compress: opts.compress });
  return { png, width: list.width, height: list.height, title: list.title };
}

/** The gallery page listing every card with its preview (HTML, self-contained), plus the v13
 *  embeddable section: the badges and the two live SVG charts with copy-paste Markdown + HTML
 *  snippets that link back to the board (absolute URLs from `origin` when given). */
export function cardsIndexHtml({ fetchedAt = null, origin = '' } = {}) {
  const when = fetchedAt ? `${String(fetchedAt).replace('T', ' ').slice(0, 16)} UTC` : '';
  const items = CARD_NAMES.map((n) => `<figure class="card"><a href="/card/${n}.svg"><img src="/card/${n}.svg" alt="${esc(CARD_TITLES[n])}" loading="lazy" width="1200" height="630"></a><figcaption><b>${esc(n)}</b> — ${esc(CARD_TITLES[n])}<br><a href="/card/${n}.svg">/card/${n}.svg</a> · <a href="/card/${n}.png">/card/${n}.png</a>${n === 'spread' ? '<br><span class="mono">/card/spread.png?slug=&lt;slug&gt;</span> — one model, bars for venice / openrouter / antseed / deepinfra / surplus' : ''}</figcaption></figure>`).join('\n');
  const embeds = embedGalleryHtml({ origin });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Stat cards and embeddable charts — inference price board</title>
<style>
:root{--bg:#070b11;--panel:#0f1725;--line:#1e2c3f;--txt:#e9eff7;--dim:#8b9db3;--accent:#7ee787;--accent2:#79c0ff}
*{box-sizing:border-box}body{margin:0 auto;max-width:1040px;padding:18px 14px 48px;background:var(--bg);color:var(--txt);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
h1{font-size:26px;letter-spacing:-.02em;margin:6px 0 6px}a{color:var(--accent2);text-decoration:none}a:hover{text-decoration:underline}
.sub{color:var(--dim);font-size:14px;max-width:70ch}.cards{display:grid;grid-template-columns:1fr;gap:18px;margin-top:18px}
@media(min-width:860px){.cards{grid-template-columns:1fr 1fr}}
figure{margin:0;background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:10px}
figure img{display:block;width:100%;height:auto;border-radius:10px;border:1px solid var(--line)}
figcaption{font-size:13px;color:var(--dim);padding:9px 4px 2px}figcaption b{color:var(--txt)}
.mono{font-family:ui-monospace,Menlo,monospace}
.note{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:12px 14px;font-size:13px;color:var(--dim);margin-top:14px}
h2{font-size:21px;letter-spacing:-.01em;margin:30px 0 4px}
h3{font-size:15px;margin:0 0 2px}
.embed{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:12px 14px;margin-top:12px}
.embed img{display:block;max-width:100%;height:auto}
.badgerow{margin:8px 0 4px;background:#0b1320;border:1px solid var(--line);border-radius:10px;padding:10px}
pre{background:#0b1320;border:1px solid var(--line);border-radius:10px;padding:10px;overflow-x:auto;font-size:12px;margin:6px 0 0}
.tiny{font-size:12.5px}.muted{color:var(--dim)}
</style>
</head>
<body>
<p><a href="/">← the price board</a> · <a href="/stats">stats</a> · <a href="/changes">changes</a> · <a href="/calculator">calculator</a> · <a href="/llms.txt">llms.txt</a></p>
<h1>Stat cards for X</h1>
<p class="sub">Every stat is a 1200 × 630 card rendered from the same live read as the board${when ? ` (data as of ${esc(when)})` : ''}, as an SVG at <span class="mono">/card/&lt;name&gt;.svg</span> and a PNG at <span class="mono">/card/&lt;name&gt;.png</span> (image/png, 10-min cache) so it can be posted without an image model. The spread card takes a model: <span class="mono">/card/spread.png?slug=&lt;slug&gt;</span>. Every card shows the read time, its sources and never draws a failed read as 0.</p>
<div class="cards">
${items}
</div>

<h2 id="embed">Embeddable charts and badges</h2>
<p class="sub">Live SVGs that update by themselves: embed them in a README or a site with <span class="mono">&lt;img src&gt;</span> inside an <span class="mono">&lt;a href&gt;</span> that links back to the board. No key, no script, no external font — inline SVG text only. A window with no recorded day draws a grey “no data yet” panel, never a zero line. <span class="mono">?theme=dark</span> for dark pages; <span class="mono">?days=1..90</span> (default 14) for the window; <span class="mono">image/svg+xml</span>, 5-minute cache.</p>
${embeds}
<div class="note">Also in JSON: <a href="/api/stats">/api/stats</a> (the same numbers), <a href="/api/board">/api/board</a>, and <a href="/llms.txt">/llms.txt</a> for agents. Names: ${CARD_NAMES.map((n) => `<span class="mono">${n}</span>`).join(', ')}.
And v40's venue-spread card, the headline pair drawn by code from the stored snapshot: <span class="mono">/card/venue-spread.svg</span> · <span class="mono">/card/venue-spread.png</span> (optional <span class="mono">basis</span>, <span class="mono">scope</span>, <span class="mono">pairs</span>, <span class="mono">snapshot</span>), on the page <a href="/spread">/spread</a>.
And v41's finding card, the day's named finding drawn by code from the stored snapshot: <span class="mono">/card/finding.svg</span> · <span class="mono">/card/finding.png</span> (optional <span class="mono">snapshot=YYYY-MM-DD</span> or <span class="mono">read_at=ISO</span> pins a stored snapshot), on the page <a href="/finding">/finding</a>.
One model across the five venues, drawn by code for a finding post: <span class="mono">/card/model/&lt;slug&gt;.png</span> (1200 × 630 PNG) or <span class="mono">/card/model/&lt;slug&gt;.svg</span> — the posted list price in / out per 1M tokens, the posted-cheapest venue row highlighted, the Surplus live spot ask on its own line labelled <i>spot</i>, and “not listed” for a venue with no price, never $0. Every model page links its own card; <span class="mono">/api/model?slug=&lt;slug&gt;</span> carries <span class="mono">card_png_url</span>.</div>
</body>
</html>`;
}
