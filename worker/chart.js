// worker/chart.js — v13: embeddable, self-updating SVG charts (GET /chart/gap.svg and
// GET /chart/changes.svg) for READMEs, sites and agent dashboards.
//
// Pure functions only: no network, no D1, no DOM, no external fonts or CSS. Every dynamic string
// goes through esc(). A missing day is a break in the line (gap chart) or a dashed stub (changes
// chart), never a 0 point or a 0 bar; a window with no recorded day at all draws a grey panel that
// says "no data yet". Both charts carry the attribution text inside the SVG and answer ?theme=dark.

export const CHART_ATTR = 'app-runway.automato.workers.dev';
export const CHART_DAYS_DEFAULT = 14;
export const CHART_DAYS_MIN = 1;
export const CHART_DAYS_MAX = 90;
export const CHART_WIDTH = 480;
export const CHART_HEIGHT = 180;

const FONT = 'ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** A finite number, or null. A numeric string from D1 is read as its number; '' / null / NaN -> null. */
const toNum = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** One decimal, no trailing '.0': 74.5 -> '74.5', 70 -> '70'. null -> '—' (never 0). */
const fmt1 = (v) => {
  const n = toNum(v);
  if (n === null) return '—';
  const r = Math.round(n * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
};
const fmtInt = (v) => {
  const n = toNum(v);
  return n === null ? '—' : String(Math.round(n));
};
const mmdd = (day) => {
  const s = String(day ?? '');
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s.slice(5) : s.slice(0, 5);
};

/** ?days= : an integer string only. Anything non-integer or missing -> the default (14); a valid
 *  integer is clamped to 1..90. So ?days=abc, ?days=14.5, ?days= are 14 and ?days=0 is 1. */
export function parseDays(raw) {
  const s = String(raw ?? '').trim();
  if (!/^[+-]?\d+$/.test(s)) return CHART_DAYS_DEFAULT;
  const n = Number(s);
  if (!Number.isFinite(n)) return CHART_DAYS_DEFAULT;
  return Math.min(CHART_DAYS_MAX, Math.max(CHART_DAYS_MIN, Math.trunc(n)));
}

/** ?theme= : 'dark' for a dark background, anything else (or absent) is the light default. */
export function parseTheme(raw) {
  return String(raw ?? '').trim().toLowerCase() === 'dark' ? 'dark' : 'light';
}

/** The UTC days of the window, oldest first, ending on `today` (inclusive). [] for an unreadable day. */
export function dayWindow(today, days = CHART_DAYS_DEFAULT) {
  const t = Date.parse(`${String(today)}T00:00:00.000Z`);
  if (!Number.isFinite(t)) return [];
  const n = Math.min(CHART_DAYS_MAX, Math.max(CHART_DAYS_MIN, Number(days) || CHART_DAYS_DEFAULT));
  const out = [];
  for (let i = n - 1; i >= 0; i--) out.push(new Date(t - i * 86400000).toISOString().slice(0, 10));
  return out;
}

/** Daily cross-venue gap series: one point per UTC day of the window, oldest first, from the D1
 *  price_index rows. A day with no stored row is a missing point (recorded:false, gap:null,
 *  matched:null) — a gap in the line, never a 0. A row whose number is null stays null. */
export function gapSeries(indexRows, { days = CHART_DAYS_DEFAULT, today = null } = {}) {
  const t = today ?? new Date().toISOString().slice(0, 10);
  const win = dayWindow(t, days);
  const byDay = new Map();
  for (const r of Array.isArray(indexRows) ? indexRows : []) {
    if (r && typeof r.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.day)) byDay.set(r.day, r);
  }
  return win.map((day) => {
    const r = byDay.get(day) ?? null;
    const gap = r ? toNum(r.median_gap_pct) : null;
    const matched = r ? toNum(r.matched) : null;
    return { day, recorded: Boolean(r), hasData: gap !== null || matched !== null, gap, matched };
  });
}

/** Daily price-change counts: one point per UTC day of the window, oldest first, from the D1
 *  daily_changes rows (one per day, written with the day's snapshot). A day with no row, or a row
 *  whose count is null (no earlier day to compare against), is unavailable — never 0. */
export function changesSeries(changeRows, { days = CHART_DAYS_DEFAULT, today = null } = {}) {
  const t = today ?? new Date().toISOString().slice(0, 10);
  const win = dayWindow(t, days);
  const byDay = new Map();
  for (const r of Array.isArray(changeRows) ? changeRows : []) {
    if (r && typeof r.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.day)) byDay.set(r.day, r);
  }
  return win.map((day) => {
    const r = byDay.get(day) ?? null;
    const changes = r ? toNum(r.changes) : null;
    const models = r ? toNum(r.models) : null;
    return { day, recorded: Boolean(r), available: changes !== null, changes, models, against_day: r?.against_day ?? null };
  });
}

const THEMES = {
  light: {
    bg: '#ffffff', panel: '#f6f8fa', frame: '#d0d7de', grid: '#d8dee4', text: '#1f2328', muted: '#57606a',
    gap: '#b54708', gapFill: '#f79009', matched: '#0969da', bar: '#1a7f37', na: '#8c959f', zero: '#8c959f',
  },
  dark: {
    bg: '#161b22', panel: '#21262d', frame: '#30363d', grid: '#2a3340', text: '#e6edf3', muted: '#93a1b1',
    gap: '#f0b86e', gapFill: '#f0b86e', matched: '#79c0ff', bar: '#7ee787', na: '#6e7781', zero: '#6e7781',
  },
};

const themeOf = (theme) => THEMES[parseTheme(theme)];

const rootOpen = (t, { title, aria }) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${CHART_WIDTH} ${CHART_HEIGHT}" width="${CHART_WIDTH}" height="${CHART_HEIGHT}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${esc(aria)}" font-family="${FONT}" style="max-width:100%;height:auto">`
  + `<title>${esc(title)}</title>`
  + `<rect x="0.5" y="0.5" width="${CHART_WIDTH - 1}" height="${CHART_HEIGHT - 1}" rx="8" fill="${t.bg}" stroke="${t.frame}"/>`;

const attribution = (t) =>
  `<text x="${CHART_WIDTH - 8}" y="${CHART_HEIGHT - 7}" font-size="9" fill="${t.muted}" text-anchor="end">${esc(CHART_ATTR)}</text>`;

/** The honest empty state: a grey panel that says "no data yet" — never a zero line or zero bars. */
export function unavailableChartSvg({ theme = 'light', kind = 'gap', days = CHART_DAYS_DEFAULT } = {}) {
  const t = themeOf(theme);
  const n = parseDays(days);
  const what = kind === 'changes' ? 'price changes per day' : 'median cross-venue price gap';
  const dn = `${n} day${n === 1 ? '' : 's'}`;
  const title = kind === 'changes'
    ? `No daily price-change counts recorded yet (last ${dn})`
    : `No daily price index recorded yet (last ${dn})`;
  const out = [];
  out.push(rootOpen(t, { title, aria: `${title}: no data yet` }));
  out.push(`<rect x="12" y="40" width="${CHART_WIDTH - 24}" height="92" rx="8" fill="${t.panel}" stroke="${t.frame}"/>`);
  out.push(`<text x="${CHART_WIDTH / 2}" y="78" font-size="15" font-weight="700" fill="${t.text}" text-anchor="middle">no data yet</text>`);
  out.push(`<text x="${CHART_WIDTH / 2}" y="98" font-size="10" fill="${t.muted}" text-anchor="middle">${esc(`no recorded day for ${what} in the last ${n} day${n === 1 ? '' : 's'}`)}</text>`);
  out.push(`<text x="${CHART_WIDTH / 2}" y="114" font-size="9.5" fill="${t.muted}" text-anchor="middle">${esc('this is not a zero: the board records one day at 00:05 UTC')}</text>`);
  out.push(attribution(t));
  out.push('</svg>');
  return out.join('');
}

/** Contiguous runs of non-null values in `pts` for `key`: [{ i0, i1, vals: [{ i, v }] }]. */
function runsOf(pts, key) {
  const runs = [];
  let cur = null;
  pts.forEach((p, i) => {
    const v = p ? p[key] : null;
    if (v === null || v === undefined) { cur = null; return; }
    if (!cur) { cur = { vals: [] }; runs.push(cur); }
    cur.vals.push({ i, v });
  });
  return runs;
}

/** Line/area chart of the daily cross-venue price gap: median gap % (left axis, 0..max) as an
 *  amber line with a light fill, matched models (right axis) as a blue line. One point per UTC day
 *  of the window; a missing day breaks the line. Inline SVG text only (values, axis, days, source). */
export function gapChartSvg(points, { theme = 'light', days = CHART_DAYS_DEFAULT } = {}) {
  const t = themeOf(theme);
  const pts = Array.isArray(points) ? points : [];
  const withData = pts.filter((p) => p && (toNum(p.gap) !== null || toNum(p.matched) !== null));
  if (!withData.length) return unavailableChartSvg({ theme, kind: 'gap', days: pts.length || days });
  const W = CHART_WIDTH, H = CHART_HEIGHT;
  const padL = 34, padR = 42, padT = 26, padB = 34;
  const innerW = W - padL - padR, innerH = H - padT - padB;
  const n = pts.length;
  const x = (i) => (n === 1 ? padL + innerW / 2 : padL + (i / (n - 1)) * innerW);
  const norm = pts.map((p) => ({
    day: p.day,
    gap: toNum(p.gap),
    matched: toNum(p.matched),
  }));
  const gapVals = norm.map((p) => p.gap).filter((v) => v !== null);
  const matVals = norm.map((p) => p.matched).filter((v) => v !== null);
  const gapTop = Math.max(100, Math.ceil(Math.max(0, ...gapVals) * 1.1)); // fixed-ish 0..top so days compare
  const mMax = Math.max(1, Math.ceil(Math.max(0, ...matVals) * 1.15));
  const yg = (v) => padT + (1 - Math.max(0, Math.min(gapTop, v)) / gapTop) * innerH;
  const ym = (v) => padT + (1 - Math.max(0, Math.min(mMax, v)) / mMax) * innerH;
  const baseY = padT + innerH;

  const lastGap = [...norm].reverse().find((p) => p.gap !== null) ?? null;
  const lastMat = [...norm].reverse().find((p) => p.matched !== null) ?? null;
  const recordedN = withData.length;
  const missingN = n - recordedN;
  const aria = `Daily cross-venue price gap over ${n} day${n === 1 ? '' : 's'}`
    + (lastGap ? `, latest median gap ${fmt1(lastGap.gap)}% on ${lastGap.day}` : '')
    + (lastMat ? `, ${fmtInt(lastMat.matched)} matched models` : '')
    + (missingN ? `, ${missingN} day${missingN === 1 ? '' : 's'} missing` : '');
  const out = [];
  out.push(rootOpen(t, { title: 'Daily cross-venue price gap: median gap % and matched models by UTC day', aria }));
  // inline labels (they double as the legend, by colour)
  out.push(`<text x="8" y="16" font-size="12.5" font-weight="700" fill="${t.gap}">${esc(lastGap ? `${fmt1(lastGap.gap)}%` : '—')}<tspan font-size="9.5" font-weight="400" fill="${t.muted}"> median gap</tspan></text>`);
  out.push(`<text x="146" y="16" font-size="12.5" font-weight="700" fill="${t.matched}">${esc(lastMat ? fmtInt(lastMat.matched) : '—')}<tspan font-size="9.5" font-weight="400" fill="${t.muted}"> matched models</tspan></text>`);
  // grid + left axis (median gap %)
  const gapTicks = [0, Math.round(gapTop / 2), gapTop];
  for (const tick of gapTicks) {
    const ty = yg(tick);
    out.push(`<line x1="${padL}" y1="${ty.toFixed(1)}" x2="${W - padR}" y2="${ty.toFixed(1)}" stroke="${t.grid}" stroke-width="1"/>`);
    out.push(`<text x="${padL - 5}" y="${(ty + 3).toFixed(1)}" font-size="8.5" fill="${t.muted}" text-anchor="end">${esc(`${tick}%`)}</text>`);
  }
  // right axis (matched models)
  for (const tick of [mMax, Math.round(mMax / 2)]) {
    const ty = ym(tick);
    out.push(`<text x="${W - padR + 5}" y="${(ty + 3).toFixed(1)}" font-size="8.5" fill="${t.matched}" text-anchor="start">${esc(String(tick))}</text>`);
  }
  // gap area + line, one run per stretch of recorded days (a missing day breaks it)
  for (const run of runsOf(norm, 'gap')) {
    const ptsAttr = run.vals.map(({ i, v }) => `${x(i).toFixed(1)},${yg(v).toFixed(1)}`).join(' ');
    if (run.vals.length > 1) {
      const first = run.vals[0], last = run.vals[run.vals.length - 1];
      const area = `M ${x(first.i).toFixed(1)} ${baseY.toFixed(1)} L ${run.vals.map(({ i, v }) => `${x(i).toFixed(1)} ${yg(v).toFixed(1)}`).join(' L ')} L ${x(last.i).toFixed(1)} ${baseY.toFixed(1)} Z`;
      out.push(`<path d="${area}" fill="${t.gapFill}" fill-opacity="${t === THEMES.dark ? '0.16' : '0.14'}" stroke="none"/>`);
      out.push(`<polyline fill="none" stroke="${t.gap}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" points="${ptsAttr}"/>`);
    }
  }
  // matched line
  for (const run of runsOf(norm, 'matched')) {
    if (run.vals.length > 1) {
      const ptsAttr = run.vals.map(({ i, v }) => `${x(i).toFixed(1)},${ym(v).toFixed(1)}`).join(' ');
      out.push(`<polyline fill="none" stroke="${t.matched}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" points="${ptsAttr}"/>`);
    }
  }
  // points
  const r = n === 1 ? 4 : 2.3;
  norm.forEach((p, i) => {
    if (p.matched !== null) out.push(`<circle cx="${x(i).toFixed(1)}" cy="${ym(p.matched).toFixed(1)}" r="${(r - 0.4).toFixed(1)}" fill="${t.matched}"/>`);
  });
  norm.forEach((p, i) => {
    if (p.gap !== null) out.push(`<circle cx="${x(i).toFixed(1)}" cy="${yg(p.gap).toFixed(1)}" r="${r}" fill="${t.gap}"/>`);
  });
  // day labels (first, middle when the window is wide enough, last)
  const dayY = (baseY + 13).toFixed(1);
  out.push(`<text x="${padL}" y="${dayY}" font-size="9" fill="${t.muted}" text-anchor="start">${esc(mmdd(pts[0].day))}</text>`);
  if (n >= 7) {
    const mid = Math.floor((n - 1) / 2);
    out.push(`<text x="${x(mid).toFixed(1)}" y="${dayY}" font-size="9" fill="${t.muted}" text-anchor="middle">${esc(mmdd(pts[mid].day))}</text>`);
  }
  if (n > 1) out.push(`<text x="${W - padR}" y="${dayY}" font-size="9" fill="${t.muted}" text-anchor="end">${esc(mmdd(pts[n - 1].day))}</text>`);
  // footer: how many days are recorded, then the attribution
  const footLeft = `${recordedN} of ${n} day${n === 1 ? '' : 's'} recorded${missingN ? ` · ${missingN} missing` : ''}`;
  out.push(`<text x="8" y="${H - 7}" font-size="9" fill="${t.muted}" text-anchor="start">${esc(footLeft)}</text>`);
  out.push(attribution(t));
  out.push('</svg>');
  return out.join('');
}

/** Bars of the number of price changes per UTC day, from the daily_changes rows. A day with no
 *  stored count (or a null count) is a dashed stub at the baseline — unavailable, never a 0 bar.
 *  A recorded day with no change is a real 0, labelled "0". */
export function changesChartSvg(points, { theme = 'light', days = CHART_DAYS_DEFAULT } = {}) {
  const t = themeOf(theme);
  const pts = Array.isArray(points) ? points : [];
  const avail = pts.filter((p) => p && toNum(p.changes) !== null);
  if (!avail.length) return unavailableChartSvg({ theme, kind: 'changes', days: pts.length || days });
  const W = CHART_WIDTH, H = CHART_HEIGHT;
  const padL = 30, padR = 12, padT = 26, padB = 34;
  const innerW = W - padL - padR, innerH = H - padT - padB;
  const n = pts.length;
  const norm = pts.map((p) => ({ day: p.day, changes: toNum(p.changes), models: toNum(p.models) }));
  const nums = norm.filter((p) => p.changes !== null);
  const maxRaw = Math.max(1, ...nums.map((p) => p.changes));
  const yMax = Math.max(1, Math.ceil(maxRaw * 1.18)); // headroom for the value labels
  const y = (v) => padT + innerH - (Math.max(0, Math.min(yMax, v)) / yMax) * innerH;
  const baseY = padT + innerH;
  const slot = innerW / n;
  const barW = Math.max(3, Math.min(26, slot * 0.62));
  const unavailN = n - avail.length;
  const last = [...norm].reverse().find((p) => p.changes !== null) ?? null;
  const aria = `Price changes per UTC day over ${n} day${n === 1 ? '' : 's'}`
    + (last ? `, latest ${fmtInt(last.changes)} change${last.changes === 1 ? '' : 's'} on ${last.day}` : '')
    + (unavailN ? `, ${unavailN} day${unavailN === 1 ? '' : 's'} unavailable` : '');
  const out = [];
  out.push(rootOpen(t, { title: 'Number of inference price changes per UTC day', aria }));
  // inline labels: the latest recorded day's counts
  out.push(`<text x="8" y="16" font-size="12.5" font-weight="700" fill="${t.bar}">${esc(last ? fmtInt(last.changes) : '—')}<tspan font-size="9.5" font-weight="400" fill="${t.muted}"> price changes</tspan></text>`);
  out.push(`<text x="140" y="16" font-size="12.5" font-weight="700" fill="${t.text}">${esc(last && last.models !== null ? fmtInt(last.models) : '—')}<tspan font-size="9.5" font-weight="400" fill="${t.muted}"> models changed</tspan></text>`);
  // grid: top, half, baseline
  for (const tick of [yMax, Math.round(yMax / 2)]) {
    const ty = y(tick);
    out.push(`<line x1="${padL}" y1="${ty.toFixed(1)}" x2="${W - padR}" y2="${ty.toFixed(1)}" stroke="${t.grid}" stroke-width="1"/>`);
    out.push(`<text x="${padL - 5}" y="${(ty + 3).toFixed(1)}" font-size="8.5" fill="${t.muted}" text-anchor="end">${esc(String(tick))}</text>`);
  }
  out.push(`<line x1="${padL}" y1="${baseY.toFixed(1)}" x2="${W - padR}" y2="${baseY.toFixed(1)}" stroke="${t.frame}" stroke-width="1"/>`);
  norm.forEach((p, i) => {
    const bx = padL + i * slot + (slot - barW) / 2;
    if (p.changes === null) {
      // unavailable: a dashed stub on the baseline, never a zero-height bar that reads as 0
      out.push(`<line x1="${bx.toFixed(1)}" y1="${baseY.toFixed(1)}" x2="${(bx + barW).toFixed(1)}" y2="${baseY.toFixed(1)}" stroke="${t.na}" stroke-width="2" stroke-dasharray="3 3"/>`);
      return;
    }
    const top = y(p.changes);
    const h = Math.max(0, baseY - top);
    if (h > 0.5) {
      out.push(`<rect x="${bx.toFixed(1)}" y="${top.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="2.5" fill="${t.bar}"/>`);
    } else {
      // a recorded day with zero changes: a 1.5px tick so it is visibly a measured 0, not a gap
      out.push(`<rect x="${bx.toFixed(1)}" y="${(baseY - 1.5).toFixed(1)}" width="${barW.toFixed(1)}" height="1.5" rx="0.7" fill="${t.zero}"/>`);
    }
    const labelY = Math.max(padT - 4, top - 3.5);
    out.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${labelY.toFixed(1)}" font-size="8.5" fill="${p.changes === 0 ? t.muted : t.text}" text-anchor="middle">${esc(fmtInt(p.changes))}</text>`);
  });
  // day labels
  const dayY = (baseY + 13).toFixed(1);
  const mid = n >= 7 ? Math.floor((n - 1) / 2) : -1;
  const cx = (i) => (padL + i * slot + slot / 2).toFixed(1);
  if (n >= 7) out.push(`<text x="${cx(0)}" y="${dayY}" font-size="9" fill="${t.muted}" text-anchor="middle">${esc(mmdd(pts[0].day))}</text>`);
  else out.push(`<text x="${padL}" y="${dayY}" font-size="9" fill="${t.muted}" text-anchor="start">${esc(mmdd(pts[0].day))}</text>`);
  if (mid >= 0) out.push(`<text x="${cx(mid)}" y="${dayY}" font-size="9" fill="${t.muted}" text-anchor="middle">${esc(mmdd(pts[mid].day))}</text>`);
  if (n > 1) {
    if (n >= 7) out.push(`<text x="${cx(n - 1)}" y="${dayY}" font-size="9" fill="${t.muted}" text-anchor="middle">${esc(mmdd(pts[n - 1].day))}</text>`);
    else out.push(`<text x="${W - padR}" y="${dayY}" font-size="9" fill="${t.muted}" text-anchor="end">${esc(mmdd(pts[n - 1].day))}</text>`);
  }
  const footLeft = `${avail.length} of ${n} day${n === 1 ? '' : 's'} recorded${unavailN ? ` · ${unavailN} unavailable (dashed)` : ''}`;
  out.push(`<text x="8" y="${H - 7}" font-size="9" fill="${t.muted}" text-anchor="start">${esc(footLeft)}</text>`);
  out.push(attribution(t));
  out.push('</svg>');
  return out.join('');
}

/** Copy-paste embed snippets for one chart or badge: Markdown + HTML, both linking back to the board. */
export function chartSnippets({ origin = '', imgPath, linkPath = '/', alt = 'inference price board chart', width = CHART_WIDTH, height = CHART_HEIGHT } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const img = `${base}${imgPath}`;
  const link = `${base}${linkPath}`;
  return {
    img,
    link,
    markdown: `[![${alt}](${img})](${link})`,
    html: `<a href="${link}"><img src="${img}" alt="${alt}" width="${width}" height="${height}"></a>`,
  };
}

/** Every embeddable asset the /cards gallery lists: the badges and the two live charts. */
export const EMBED_ITEMS = [
  {
    id: 'site-badge', kind: 'badge', img: '/badge/site.svg', link: '/',
    title: 'Site badge', desc: 'inference prices: matched models and median gap',
    alt: 'inference prices badge', width: 20, height: 20,
  },
  {
    id: 'chart-gap', kind: 'chart', img: '/chart/gap.svg?days=14', link: '/stats',
    title: 'Daily cross-venue price gap', desc: 'median gap % and matched models per UTC day, from the stored daily price index',
    alt: 'daily cross-venue inference price gap', width: CHART_WIDTH, height: CHART_HEIGHT,
  },
  {
    id: 'chart-changes', kind: 'chart', img: '/chart/changes.svg?days=14', link: '/changes',
    title: 'Price changes per day', desc: 'how many inference prices changed each UTC day, across Venice, OpenRouter, AntSeed and Surplus',
    alt: 'inference price changes per day', width: CHART_WIDTH, height: CHART_HEIGHT,
  },
];

/** The /cards embed section: each badge and chart, previewed and with copy-paste Markdown + HTML
 *  that links back to the board. Absolute URLs when an origin is given, relative otherwise. */
export function embedGalleryHtml({ origin = '' } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  return EMBED_ITEMS.map((it) => {
    const snip = chartSnippets({ origin: base, imgPath: it.img, linkPath: it.link, alt: it.alt, width: it.width, height: it.height });
    const preview = `<a href="${esc(it.link)}"><img src="${esc(it.img)}" alt="${esc(it.alt)}" loading="lazy"${it.kind === 'chart' ? ' width="480" height="180"' : ' height="20"'}></a>`;
    const themeNote = it.kind === 'chart' ? ` <span class="mono">?theme=dark</span> for dark pages, <span class="mono">?days=1..90</span> for the window` : '';
    return `<div class="embed" id="embed-${esc(it.id)}">
<h3>${esc(it.title)}</h3>
<p class="tiny muted">${esc(it.desc)} — <span class="mono">${esc(it.img)}</span>${themeNote}</p>
<div class="badgerow">${preview}</div>
<p class="tiny muted" style="margin:8px 0 2px">Markdown</p>
<pre>${esc(snip.markdown)}</pre>
<p class="tiny muted" style="margin:8px 0 2px">HTML</p>
<pre>${esc(snip.html)}</pre>
</div>`;
  }).join('\n');
}

export const _internals = { toNum, fmt1, fmtInt, mmdd, runsOf, THEMES };
