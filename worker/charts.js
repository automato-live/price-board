// worker/charts.js — pure, server-rendered SVG for the /stats page and the embeddable
// shields-style badges. No network, no dependencies, no client script. Every label is escaped;
// a missing number is never drawn as 0.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const commas = (s) => String(s).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const isNum = (n) => typeof n === 'number' && Number.isFinite(n);

/** 29594.09 -> '29,594.09'; 5 -> '5'; null -> '—' (never 0). */
export function fmtPlain(n, d = 2) {
  if (!isNum(Number(n)) || n === null || n === undefined || n === '') return '—';
  const x = Number(n);
  const r = Number.isInteger(x) ? x : Number(x.toFixed(d));
  const [i, f] = String(r).split('.');
  return commas(i) + (f ? `.${f}` : '');
}

/** Truncate a label to fit an SVG cell; adds an ellipsis when it was cut. */
export function truncate(s, n) {
  const str = String(s ?? '');
  if (str.length <= n) return str;
  return str.slice(0, Math.max(1, n - 3)) + '...';
}

const SANS = 'ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif';

/** Vertical bar chart of matched priced models by price-gap bucket. */
export function gapHistogramSvg(hist, { width = 640 } = {}) {
  const buckets = Array.isArray(hist?.buckets) ? hist.buckets : [];
  if (!buckets.length) return '';
  const H = 212, padL = 42, padR = 14, padT = 28, padB = 46;
  const W = width;
  const innerW = W - padL - padR, innerH = H - padT - padB;
  const counts = buckets.map((b) => (isNum(Number(b?.count)) ? Number(b.count) : 0));
  const max = Math.max(1, ...counts);
  const y = (v) => padT + innerH - (v / max) * innerH;
  const n = buckets.length;
  const slot = innerW / n;
  const barW = Math.max(8, Math.min(72, slot * 0.64));
  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(`Models by price gap: ${buckets.map((b) => `${b.label} ${b.count}`).join(', ')}`)}" font-family="${SANS}">`);
  out.push(`<title>Matched priced models by price gap (cheapest vs priciest source)</title>`);
  out.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#161b22" rx="8"/>`);
  // grid: 0, half, max
  for (const tick of [0, max / 2, max]) {
    const ty = y(tick);
    out.push(`<line x1="${padL}" y1="${ty.toFixed(1)}" x2="${W - padR}" y2="${ty.toFixed(1)}" stroke="#2a3340" stroke-width="1"/>`);
    out.push(`<text x="${padL - 6}" y="${(ty + 3.5).toFixed(1)}" fill="#93a1b1" font-size="10" text-anchor="end">${esc(Math.round(tick * 10) / 10)}</text>`);
  }
  buckets.forEach((b, i) => {
    const c = counts[i];
    const x = padL + i * slot + (slot - barW) / 2;
    const top = y(c), h = Math.max(0, y(0) - top);
    out.push(`<rect x="${x.toFixed(1)}" y="${top.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="4" fill="#79c0ff"/>`);
    out.push(`<text x="${(x + barW / 2).toFixed(1)}" y="${(top - 6).toFixed(1)}" fill="#e6edf3" font-size="12" font-weight="700" text-anchor="middle">${esc(c)}</text>`);
    out.push(`<text x="${(padL + i * slot + slot / 2).toFixed(1)}" y="${H - padB + 18}" fill="#93a1b1" font-size="11" text-anchor="middle">${esc(String(b.label ?? ''))}</text>`);
  });
  out.push(`</svg>`);
  return out.join('');
}

/** Horizontal bars: how often each source is the cheapest place for the same matched model. */
export function sourceWinsSvg(wins, { width = 640 } = {}) {
  const total = Number(wins?.total) || 0;
  if (!(total > 0)) return '';
  const order = [
    ['venice', 'Venice', '#c9a3ff'],
    ['openrouter', 'OpenRouter', '#79c0ff'],
    ['antseed', 'AntSeed', '#7ee787'],
    ['deepinfra', 'DeepInfra', '#ff9bcb'],
    ['surplus', 'Surplus', '#f0b86e'],
  ];
  // v23: a source whose read failed has a null win count (it was in no comparison), drawn as "—"
  const rows = order.map(([k, label, color]) => ({ key: k, label, color, count: wins?.[k] === null ? null : (Number(wins?.[k]) || 0), share: wins?.share_pct?.[k] ?? null }));
  const W = width, rowH = 30, padT = 12, padL = 92, padR = 112;
  const H = padT * 2 + rows.length * rowH;
  const innerW = W - padL - padR;
  const max = Math.max(1, ...rows.map((r) => r.count ?? 0));
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(`Cheapest source wins: ${rows.map((r) => `${r.label} ${r.count === null ? 'unavailable' : r.count}`).join(', ')}`)}" font-family="${SANS}">`];
  out.push(`<title>Which source is cheapest for the same matched model</title>`);
  out.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#161b22" rx="8"/>`);
  rows.forEach((r, i) => {
    const cy = padT + i * rowH + rowH / 2;
    const bw = r.count === null ? 0 : Math.max(r.count > 0 ? 4 : 0, (r.count / max) * innerW);
    out.push(`<text x="${padL - 10}" y="${(cy + 4).toFixed(1)}" fill="#e6edf3" font-size="12" text-anchor="end">${esc(r.label)}</text>`);
    out.push(`<rect x="${padL}" y="${(cy - 8).toFixed(1)}" width="${innerW}" height="16" rx="4" fill="#1c232c"/>`);
    if (bw > 0) out.push(`<rect x="${padL}" y="${(cy - 8).toFixed(1)}" width="${bw.toFixed(1)}" height="16" rx="4" fill="${r.color}"/>`);
    const right = r.count === null ? 'unavailable' : `${r.count}${r.share === null || r.share === undefined ? '' : ` · ${r.share}%`}`;
    out.push(`<text x="${W - 12}" y="${(cy + 4).toFixed(1)}" fill="#93a1b1" font-size="11.5" text-anchor="end">${esc(right)}</text>`);
  });
  out.push(`</svg>`);
  return out.join('');
}

/** Horizontal bars of the top AntSeed sellers by 24h settled revenue. */
export function sellersBarSvg(sellers, { width = 640, n = 10 } = {}) {
  const list = (Array.isArray(sellers) ? sellers : [])
    .filter((s) => s && isNum(Number(s.revenue_24h_usd)) && Number(s.revenue_24h_usd) > 0)
    .slice(0, n);
  if (!list.length) return '';
  const W = width, rowH = 28, padT = 10, padL = 148, padR = 96;
  const H = padT * 2 + list.length * rowH;
  const innerW = W - padL - padR;
  const max = Math.max(...list.map((s) => Number(s.revenue_24h_usd)));
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(`Top AntSeed sellers by 24h settled USD: ${list[0].name} ${fmtPlain(list[0].revenue_24h_usd)} first`)}" font-family="${SANS}">`];
  out.push(`<title>Top AntSeed sellers by 24h settled revenue (what buyers paid on-chain)</title>`);
  out.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#161b22" rx="8"/>`);
  list.forEach((s, i) => {
    const cy = padT + i * rowH + rowH / 2;
    const rev = Number(s.revenue_24h_usd);
    const bw = Math.max(4, (rev / max) * innerW);
    out.push(`<text x="${padL - 10}" y="${(cy + 4).toFixed(1)}" fill="#e6edf3" font-size="11.5" text-anchor="end">${esc(truncate(s.name, 21))}</text>`);
    out.push(`<rect x="${padL}" y="${(cy - 7).toFixed(1)}" width="${innerW}" height="14" rx="4" fill="#1c232c"/>`);
    out.push(`<rect x="${padL}" y="${(cy - 7).toFixed(1)}" width="${bw.toFixed(1)}" height="14" rx="4" fill="#7ee787"/>`);
    out.push(`<text x="${W - 12}" y="${(cy + 4).toFixed(1)}" fill="#93a1b1" font-size="11" text-anchor="end">$${esc(commas(rev.toFixed(2)))}</text>`);
  });
  out.push(`</svg>`);
  return out.join('');
}

/** Line chart of DIEM staked by UTC day (counts only). A single day draws a point, not a line. */
export function diemLineSvg(days, { width = 640, height = 212 } = {}) {
  const pts = (Array.isArray(days) ? days : [])
    .filter((d) => d && typeof d.day === 'string' && isNum(Number(d.staked)))
    .map((d) => ({ day: d.day, staked: Number(d.staked), share: isNum(Number(d.share_pct)) ? Number(d.share_pct) : null }));
  if (!pts.length) return '';
  const W = width, H = height, padL = 62, padR = 20, padT = 26, padB = 36;
  const innerW = W - padL - padR, innerH = H - padT - padB;
  const vals = pts.map((p) => p.staked);
  let min = Math.min(...vals), max = Math.max(...vals);
  if (min === max) { const p = Math.max(1, Math.abs(max) * 0.01); min -= p; max += p; }
  else { const p = (max - min) * 0.12; min -= p; max += p; }
  const x = (i) => (pts.length === 1 ? padL + innerW / 2 : padL + (i / (pts.length - 1)) * innerW);
  const y = (v) => padT + (1 - (v - min) / (max - min)) * innerH;
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(`DIEM staked over time: ${pts.length} day${pts.length === 1 ? '' : 's'}, latest ${fmtPlain(pts[pts.length - 1].staked)} DIEM on ${pts[pts.length - 1].day}`)}" font-family="${SANS}">`];
  out.push(`<title>DIEM staked by UTC day (counts only, never a price)</title>`);
  out.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#161b22" rx="8"/>`);
  for (const tick of [min + (max - min) * 0.1, (min + max) / 2, max - (max - min) * 0.1]) {
    const ty = y(tick);
    out.push(`<line x1="${padL}" y1="${ty.toFixed(1)}" x2="${W - padR}" y2="${ty.toFixed(1)}" stroke="#2a3340" stroke-width="1"/>`);
    out.push(`<text x="${padL - 6}" y="${(ty + 3.5).toFixed(1)}" fill="#93a1b1" font-size="10" text-anchor="end">${esc(fmtPlain(tick, 0))}</text>`);
  }
  if (pts.length > 1) {
    out.push(`<polyline fill="none" stroke="#7ee787" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="${pts.map((p, i) => `${x(i).toFixed(1)},${y(p.staked).toFixed(1)}`).join(' ')}"/>`);
  }
  pts.forEach((p, i) => {
    out.push(`<circle cx="${x(i).toFixed(1)}" cy="${y(p.staked).toFixed(1)}" r="${pts.length === 1 ? 5 : 3}" fill="#7ee787"/>`);
  });
  const last = pts[pts.length - 1];
  const lx = x(pts.length - 1), ly = y(last.staked);
  const labelY = Math.max(padT + 8, ly - 10);
  out.push(`<text x="${Math.min(W - padR, Math.max(padL, lx)).toFixed(1)}" y="${labelY.toFixed(1)}" fill="#e6edf3" font-size="11.5" font-weight="700" text-anchor="${pts.length === 1 ? 'middle' : 'end'}">${esc(fmtPlain(last.staked, 2))}</text>`);
  out.push(`<text x="${padL}" y="${H - 12}" fill="#93a1b1" font-size="10.5" text-anchor="start">${esc(pts[0].day)}</text>`);
  if (pts.length > 1) out.push(`<text x="${W - padR}" y="${H - 12}" fill="#93a1b1" font-size="10.5" text-anchor="end">${esc(last.day)}</text>`);
  out.push(`</svg>`);
  return out.join('');
}

// ── shields-style badges ──

const BADGE_COLORS = {
  venice: '#8957e5',
  openrouter: '#1f6feb',
  antseed: '#2da44e',
  deepinfra: '#bf3989',
  surplus: '#d29922',
  site: '#1f6feb',
  neutral: '#6e7781',
};

const badgeWidth = (s) => Math.ceil(String(s).length * 6.5) + 16;

/** Flat shields-style badge SVG: left label on grey, right value on `color`. */
export function badgeSvg({ label, value, color = '#2da44e', title = null } = {}) {
  const left = truncate(String(label ?? ''), 34);
  const right = truncate(String(value ?? ''), 46);
  const lw = badgeWidth(left);
  const rw = badgeWidth(right);
  const W = lw + rw;
  const aria = `${left}: ${right}`;
  const ttl = title ? `${title}` : aria;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="20" role="img" aria-label="${esc(aria)}">
<title>${esc(ttl)}</title>
<rect width="${W}" height="20" rx="3" fill="#555"/>
<rect x="${lw}" width="${rw}" height="20" rx="3" fill="${esc(color)}"/>
<rect x="${lw}" width="4" height="20" fill="${esc(color)}"/>
<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">
<text x="${(lw / 2 + 1).toFixed(1)}" y="14">${esc(left)}</text>
<text x="${(lw + rw / 2 - 1).toFixed(1)}" y="14">${esc(right)}</text>
</g>
</svg>`;
}

/** Price per 1M tokens as a short string: 5 -> '5', 0.75 -> '0.75', 0.001 -> '0.001'. */
export function badgePrice(n) {
  if (!isNum(Number(n)) || n === null || n === undefined) return null;
  const x = Number(n);
  if (x === 0) return '0';
  const s = x < 1 ? String(Number(x.toFixed(4))) : String(Number(x.toFixed(2)));
  return s;
}

/** The model badge's value: "<source> cheapest $in/$out", or an honest fallback. */
export function modelBadge(row) {
  const slug = String(row?.slug ?? 'model');
  if (!row || row.free === true) return { label: slug, value: 'free listing', color: BADGE_COLORS.neutral };
  const c = row.cheapest;
  if (!c || c.source === undefined || c.input === null || c.input === undefined || c.output === null || c.output === undefined) {
    return { label: slug, value: 'no priced source', color: BADGE_COLORS.neutral };
  }
  const inP = badgePrice(c.input), outP = badgePrice(c.output);
  if (inP === null || outP === null) return { label: slug, value: 'no priced source', color: BADGE_COLORS.neutral };
  return {
    label: slug,
    value: `${c.source} cheapest $${inP}/$${outP}`,
    color: BADGE_COLORS[c.source] ?? BADGE_COLORS.neutral,
  };
}

/** The site badge: "inference prices" + "<matched> matched · <median>% median gap". */
export function siteBadge(stats) {
  const matched = stats?.matched_rows;
  const median = stats?.pricing?.median_gap_pct;
  let value = 'live prices';
  if (isNum(Number(matched)) && matched !== null && matched !== undefined) {
    value = `${matched} matched`;
    if (isNum(Number(median)) && median !== null && median !== undefined) value += ` · ${Number(median)}% median gap`;
  }
  return { label: 'inference prices', value, color: BADGE_COLORS.site };
}

/** Copy-paste Markdown and HTML snippets for a badge, linking back to the board. */
export function badgeSnippets({ origin = '', imgPath, linkPath = '/', alt }) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const img = `${base}${imgPath}`;
  const link = `${base}${linkPath}`;
  return {
    img,
    link,
    markdown: `[![${alt}](${img})](${link})`,
    html: `<a href="${link}"><img src="${img}" alt="${alt}" height="20"></a>`,
  };
}

export const BADGE_HEX = BADGE_COLORS;

/** Daily inference price index by UTC day: median gap (%, left axis) and matched models (right
 *  axis) from the stored price_index rows, two lines on two axes. A single day draws points, not a
 *  line; a day whose number is null is a gap in the line, never a 0. */
export function indexHistorySvg(history, { width = 640, height = 236 } = {}) {
  const pts = (Array.isArray(history) ? history : [])
    .filter((d) => d && typeof d.day === 'string')
    .map((d) => ({
      day: d.day,
      gap: d.median_gap_pct === null || d.median_gap_pct === undefined || !isNum(Number(d.median_gap_pct)) ? null : Number(d.median_gap_pct),
      matched: d.matched === null || d.matched === undefined || !isNum(Number(d.matched)) ? null : Number(d.matched),
    }))
    .filter((d) => d.gap !== null || d.matched !== null);
  if (!pts.length) return '';
  const W = width, H = height, padL = 46, padR = 46, padT = 34, padB = 34;
  const innerW = W - padL - padR, innerH = H - padT - padB;
  const mMaxRaw = Math.max(1, ...pts.map((p) => (p.matched === null ? 0 : p.matched)));
  const mMax = Math.max(1, Math.ceil(mMaxRaw * 1.15));
  const gapTop = 100; // fixed 0..100% so days stay comparable
  const x = (i) => (pts.length === 1 ? padL + innerW / 2 : padL + (i / (pts.length - 1)) * innerW);
  const yg = (v) => padT + (1 - (v - 0) / gapTop) * innerH;
  const ym = (v) => padT + (1 - v / mMax) * innerH;
  const lastGap = [...pts].reverse().find((p) => p.gap !== null) ?? null;
  const lastMatched = [...pts].reverse().find((p) => p.matched !== null) ?? null;
  const aria = `Daily inference price index over ${pts.length} day${pts.length === 1 ? '' : 's'}`
    + (lastGap ? `, latest median gap ${lastGap.gap}% on ${lastGap.day}` : '')
    + (lastMatched ? `, ${lastMatched.matched} matched models` : '');
  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(aria)}" font-family="${SANS}">`);
  out.push(`<title>Daily inference price index: median gap (%) and matched models by UTC day</title>`);
  out.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#161b22" rx="8"/>`);
  // legend
  out.push(`<line x1="${padL}" y1="17" x2="${padL + 16}" y2="17" stroke="#f0b86e" stroke-width="2.5"/><text x="${padL + 22}" y="21" fill="#93a1b1" font-size="10.5">median gap (left, %)</text>`);
  out.push(`<line x1="${padL + 170}" y1="17" x2="${padL + 186}" y2="17" stroke="#79c0ff" stroke-width="2.5"/><text x="${padL + 192}" y="21" fill="#93a1b1" font-size="10.5">matched models (right)</text>`);
  // grid + left axis (median gap %)
  for (const t of [0, 50, 100]) {
    const ty = yg(t);
    out.push(`<line x1="${padL}" y1="${ty.toFixed(1)}" x2="${W - padR}" y2="${ty.toFixed(1)}" stroke="#2a3340" stroke-width="1"/>`);
    out.push(`<text x="${padL - 6}" y="${(ty + 3.5).toFixed(1)}" fill="#f0b86e" font-size="10" text-anchor="end">${t}%</text>`);
  }
  // right axis (matched models)
  for (const t of [mMax, Math.round(mMax / 2)]) {
    const ty = ym(t);
    out.push(`<text x="${W - padR + 6}" y="${(ty + 3.5).toFixed(1)}" fill="#79c0ff" font-size="10" text-anchor="start">${esc(t)}</text>`);
  }
  const series = (key, yfn, color) => {
    let run = [];
    const flush = () => {
      if (run.length > 1) out.push(`<polyline fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="${run.join(' ')}"/>`);
      run = [];
    };
    pts.forEach((p, i) => {
      if (p[key] === null) { flush(); return; }
      run.push(`${x(i).toFixed(1)},${yfn(p[key]).toFixed(1)}`);
    });
    flush();
    pts.forEach((p, i) => {
      if (p[key] === null) return;
      out.push(`<circle cx="${x(i).toFixed(1)}" cy="${yfn(p[key]).toFixed(1)}" r="${pts.length === 1 ? 5 : 3}" fill="${color}"/>`);
    });
  };
  series('matched', ym, '#79c0ff');
  series('gap', yg, '#f0b86e');
  out.push(`<text x="${padL}" y="${H - 11}" fill="#93a1b1" font-size="10.5" text-anchor="start">${esc(pts[0].day)}</text>`);
  if (pts.length > 1) out.push(`<text x="${W - padR}" y="${H - 11}" fill="#93a1b1" font-size="10.5" text-anchor="end">${esc(pts[pts.length - 1].day)}</text>`);
  out.push(`</svg>`);
  return out.join('');
}
