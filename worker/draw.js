// worker/draw.js — the backend-neutral draw list behind every stat card.
//
// A card is one flat list of items on a fixed canvas (1200x630):
//   { t: 'rect',     x, y, w, h, r?, fill, opacity?, stroke?, strokeWidth? }
//   { t: 'text',     x, y, text, size, weight?, anchor?, color, spacing? }   (y = baseline)
//   { t: 'line',     x1, y1, x2, y2, color, width?, opacity? }
//   { t: 'polyline', pts: [[x, y], ...], color, width?, opacity?, fill?, areaBottom?, areaOpacity? }
// fill is a '#rrggbb' string or a gradient { id, from, to, dir: 'x'|'y'|'diag', fromOpacity?, toOpacity? }.
//
// Two backends read the same list:
//   drawListToSvg(list)           -> standalone SVG string
//   rasterize(list) + encodePng() -> PNG bytes (pure JS: 5x7 bitmap font, PNG via zlib deflate)
// The PNG encoder uses CompressionStream('deflate') where it exists (Cloudflare Workers, Node 18+)
// and takes a `compress` override (tools/card.mjs passes Node's zlib.deflateSync). No npm, no canvas.

import { GLYPH_COLS, GLYPH_ROWS, glyphBits } from './font5x7.js';

export const CARD_W = 1200;
export const CARD_H = 630;

const SANS = "ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const num2 = (v) => (Number.isFinite(Number(v)) ? Number(Number(v).toFixed(2)) : 0);

// ── text metrics (the PNG bitmap font's, shared with the SVG so both draw the same fitted text) ──

/** Fold a string to the printable ASCII the bitmap font draws ('·' -> '-', '→' -> '->', '…' -> '...'). */
export function asciiText(s) {
  return String(s ?? '')
    .replace(/…/g, '...')
    .replace(/→/g, '->')
    .replace(/←/g, '<-')
    .replace(/[·•]/g, '-')
    .replace(/[—–]/g, '-')
    .replace(/[×✕]/g, 'x')
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Bitmap glyph scale for a requested font size: 7 rows tall x 5 columns wide, condensed a little. */
export function glyphMetrics(size) {
  const sy = Math.max(1, Math.round((Number(size) || 14) / GLYPH_ROWS));
  const sx = Math.max(1, Math.round(sy * 0.8));
  return { sx, sy };
}

/** Width in pixels of a text string at a size, as the bitmap font draws it (ASCII-folded). */
export function textWidth(text, size, spacing = 0) {
  const t = asciiText(text);
  const n = t.length;
  if (!n) return 0;
  const { sx } = glyphMetrics(size);
  return n * (GLYPH_COLS + 1) * sx - sx + Math.max(0, n - 1) * Number(spacing || 0);
}

// Arial/Helvetica advance widths, per 1000 em, for printable ASCII. The SVG backend draws with
// ui-sans-serif / system-ui / Helvetica / Arial — a proportional face — so SVG lines are measured
// with these as well as with the bitmap metric the PNG is drawn in.
const SVG_ADV = {
  ' ': 278, '!': 278, '"': 355, '#': 556, '$': 556, '%': 889, '&': 667, "'": 191, '(': 333, ')': 333,
  '*': 389, '+': 584, ',': 278, '-': 333, '.': 278, '/': 278, ':': 278, ';': 278, '<': 584, '=': 584,
  '>': 584, '?': 556, '@': 1015, '[': 278, '\\': 278, ']': 278, '^': 469, '_': 556, '`': 333,
  '{': 334, '|': 260, '}': 334, '~': 584,
  A: 667, B: 667, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278, J: 500, K: 667, L: 556,
  M: 833, N: 722, O: 778, P: 667, Q: 778, R: 722, S: 667, T: 611, U: 722, V: 667, W: 944, X: 667,
  Y: 667, Z: 611,
  a: 556, b: 556, c: 500, d: 556, e: 556, f: 278, g: 556, h: 556, i: 222, j: 222, k: 500, l: 222,
  m: 833, n: 556, o: 556, p: 556, q: 556, r: 333, s: 500, t: 278, u: 556, v: 500, w: 722, x: 500,
  y: 500, z: 500,
};
for (let d = 0; d <= 9; d++) SVG_ADV[String(d)] = 556;

/** Width in pixels of a text string as the SVG backend's proportional font draws it. */
export function svgTextWidth(text, size, weight = 400, spacing = 0) {
  const t = asciiText(text);
  const n = t.length;
  if (!n) return 0;
  const bold = (Number(weight) || 400) >= 600 ? 1.06 : 1;
  let em = 0;
  for (const ch of t) em += (SVG_ADV[ch] ?? 556) / 1000;
  return em * (Number(size) || 14) * bold + Math.max(0, n - 1) * Number(spacing || 0);
}

/**
 * The width a line has to fit: the wider of the bitmap metric (what the PNG draws) and the
 * proportional metric (what /card/<name>.svg draws in a browser). Fitting to this makes one
 * fitted text fit in both backends.
 */
export function measureWidth(text, size, { weight = 400, spacing = 0 } = {}) {
  return Math.max(textWidth(text, size, spacing), svgTextWidth(text, size, weight, spacing));
}

const DANGLE = new Set(['a', 'an', 'the', 'of', 'to', 'in', 'on', 'or', 'and', 'at', 'by', 'for', 'with', 'from', 'as', 'is', 'vs', 'not']);
const TAIL_SEP = /[\s\-|/,;:=+]+$/;
/** Trim a cut prefix: back out of a half-cut word, drop trailing separators and a dangling connector ("- a"). */
function trimCut(s, nextChar) {
  let out = String(s);
  if (nextChar && nextChar !== ' ' && !/\s$/.test(out)) {
    const sp = out.lastIndexOf(' ');
    if (sp > 0 && sp >= out.length * 0.6) out = out.slice(0, sp);
  }
  out = out.replace(TAIL_SEP, '');
  for (let pass = 0; pass < 2; pass++) {
    const m = /(?:^|\s)([A-Za-z]{1,3})$/.exec(out);
    if (!m || !DANGLE.has(m[1].toLowerCase())) break;
    out = out.slice(0, out.length - m[1].length).replace(TAIL_SEP, '');
  }
  return out;
}

/** `text` if it fits in maxW pixels, else the longest prefix that fits followed by '...'. */
export function fitText(text, size, maxW, spacing = 0, weight = 400) {
  const raw = asciiText(text);
  if (!raw) return '';
  if (!(maxW > 0)) return '';
  const mw = (s) => measureWidth(s, size, { weight, spacing });
  if (mw(raw) <= maxW) return raw;
  const ell = '...';
  if (mw(ell) > maxW) return '';
  let out = '';
  for (const ch of raw) {
    if (mw(out + ch + ell) > maxW) break;
    out += ch;
  }
  out = trimCut(out, raw[out.length] ?? '');
  return out ? out + ell : ell;
}

/** Word-wrap into at most `lines` lines, each fitted to maxW; the last line is cut with '...' if needed. */
export function wrapText(text, size, maxW, lines = 2, spacing = 0, weight = 400) {
  const raw = asciiText(text).trim();
  if (!raw || !(maxW > 0)) return [];
  const mw = (s) => measureWidth(s, size, { weight, spacing });
  if (mw(raw) <= maxW) return [raw];
  const words = raw.split(/\s+/);
  const out = [];
  let cur = '';
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    const next = cur ? `${cur} ${w}` : w;
    if (mw(next) <= maxW) { cur = next; i++; continue; }
    if (cur) {
      // when another line will follow, leave a dangling connector ("- a", "of") for that line
      if (out.length < lines - 1) {
        const parts = cur.split(' ');
        if (parts.length > 1 && DANGLE.has(parts[parts.length - 1].toLowerCase())) {
          cur = parts.slice(0, -1).join(' ');
          i -= 1;
        }
      }
      out.push(cur.replace(TAIL_SEP, ''));
      cur = '';
      if (out.length >= lines - 1) break;
      continue; // retry the same word on the next line
    }
    if (out.length >= lines - 1) break;
    // a single word wider than a line: cut it
    out.push(fitText(w, size, maxW, spacing, weight));
    i++;
  }
  const rest = [cur, ...words.slice(i)].filter(Boolean).join(' ');
  if (rest) {
    if (out.length >= lines) out.length = lines - 1;
    out.push(fitText(rest, size, maxW, spacing, weight));
  }
  const res = out.slice(0, lines).filter(Boolean);
  // balance two lines: when the second line came out much shorter than the first, move trailing words down
  // (so a footer reads "… output" / "Surplus spot ask varies per offer" rather than splitting a name or a phrase)
  if (res.length === 2) {
    let [a, b] = res;
    for (let guard = 0; guard < 6; guard++) {
      if (mw(b) >= 0.5 * mw(a)) break;
      const pa = a.split(' ');
      if (pa.length < 2) break;
      // carry a dangling connector along with the word it belongs to ("null or" + "0")
      let take = 1;
      while (pa.length - take > 1 && DANGLE.has(pa[pa.length - take].toLowerCase())) take++;
      const moved = pa.slice(pa.length - take).filter((w) => w && !/^[\-|/,;:=+]+$/.test(w));
      const head = pa.slice(0, pa.length - take).join(' ').replace(TAIL_SEP, '');
      const cand = [...moved, b].join(' ');
      if (!head || !moved.length || mw(cand) > maxW) break;
      a = head;
      b = cand;
    }
    // and never end the first line on a dangling connector
    let pa = a.split(' ');
    while (pa.length > 1 && DANGLE.has(pa[pa.length - 1].toLowerCase())) {
      const cand = [pa[pa.length - 1], b].join(' ');
      if (mw(cand) > maxW) break;
      b = cand;
      a = pa.slice(0, -1).join(' ').replace(TAIL_SEP, '');
      pa = a.split(' ');
    }
    res[0] = a;
    res[1] = b;
  }
  return res;
}

// ── SVG backend ──

const GRAD_DIR = { x: 'x1="0" y1="0" x2="1" y2="0"', y: 'x1="0" y1="0" x2="0" y2="1"', diag: 'x1="0" y1="0" x2="1" y2="1"' };

/** Serialize a draw list to a standalone SVG string (no scripts, no external references). */
export function drawListToSvg(list) {
  const W = Number(list?.width) || CARD_W;
  const H = Number(list?.height) || CARD_H;
  const items = Array.isArray(list?.items) ? list.items : [];
  const title = list?.title ?? 'Stat card';
  const grads = [];
  for (const it of items) {
    const f = it.fill;
    if (it.t === 'rect' && f && typeof f === 'object' && f.id && !grads.some((g) => g.id === f.id)) grads.push(f);
  }
  const gradXml = (g) => `<linearGradient id="${esc(g.id)}" ${GRAD_DIR[g.dir] ?? GRAD_DIR.diag}>`
    + `<stop offset="0" stop-color="${esc(g.from)}"${g.fromOpacity != null && g.fromOpacity < 1 ? ` stop-opacity="${num2(g.fromOpacity)}"` : ''}/>`
    + `<stop offset="1" stop-color="${esc(g.to)}"${g.toOpacity != null && g.toOpacity < 1 ? ` stop-opacity="${num2(g.toOpacity)}"` : ''}/>`
    + '</linearGradient>';
  const defs = grads.length ? `<defs>${grads.map(gradXml).join('')}</defs>` : '';
  let body = '';
  for (const it of items) {
    if (it.t === 'rect') {
      const fill = it.fill && typeof it.fill === 'object' ? `url(#${esc(it.fill.id)})` : esc(it.fill ?? 'none');
      const op = it.opacity != null && it.opacity < 1 ? ` fill-opacity="${num2(it.opacity)}"` : '';
      const rx = it.r ? ` rx="${num2(it.r)}"` : '';
      const stroke = it.stroke ? ` stroke="${esc(it.stroke)}" stroke-width="${num2(it.strokeWidth ?? 1)}"` : '';
      body += `<rect x="${num2(it.x)}" y="${num2(it.y)}" width="${num2(it.w)}" height="${num2(it.h)}"${rx} fill="${fill}"${op}${stroke}/>`;
    } else if (it.t === 'text') {
      const anchor = it.anchor && it.anchor !== 'start' ? ` text-anchor="${esc(it.anchor)}"` : '';
      const weight = it.weight && it.weight !== 400 ? ` font-weight="${it.weight}"` : '';
      const spacing = it.spacing ? ` letter-spacing="${num2(it.spacing)}"` : '';
      body += `<text x="${num2(it.x)}" y="${num2(it.y)}" font-family="${SANS}" font-size="${num2(it.size)}"${weight} fill="${esc(it.color)}"${anchor}${spacing}>${esc(it.text)}</text>`;
    } else if (it.t === 'line') {
      body += `<line x1="${num2(it.x1)}" y1="${num2(it.y1)}" x2="${num2(it.x2)}" y2="${num2(it.y2)}" stroke="${esc(it.color)}" stroke-width="${num2(it.width ?? 1)}"${it.opacity != null && it.opacity < 1 ? ` stroke-opacity="${num2(it.opacity)}"` : ''}/>`;
    } else if (it.t === 'polyline') {
      const pts = Array.isArray(it.pts) ? it.pts : [];
      const line = pts.map((p) => `${num2(p[0])},${num2(p[1])}`).join(' ');
      if (it.fill && it.areaBottom != null && pts.length >= 2) {
        const first = pts[0];
        const last = pts[pts.length - 1];
        const d = `M ${num2(first[0])},${num2(it.areaBottom)} L ${line.replace(/ /g, ' L ')} L ${num2(last[0])},${num2(it.areaBottom)} Z`;
        body += `<path d="${d}" fill="${esc(it.fill)}"${it.areaOpacity != null ? ` fill-opacity="${num2(it.areaOpacity)}"` : ''}/>`;
      }
      body += `<polyline points="${line}" fill="none" stroke="${esc(it.color)}" stroke-width="${num2(it.width ?? 1)}" stroke-linejoin="round" stroke-linecap="round"${it.opacity != null && it.opacity < 1 ? ` stroke-opacity="${num2(it.opacity)}"` : ''}/>`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(title)}">${defs}${body}</svg>`;
}

// ── PNG rasterizer (pure JS, RGB, no anti-aliasing) ──

const hexToRgb = (c) => {
  const s = String(c ?? '').trim();
  if (/^#[0-9a-f]{3}$/i.test(s)) return [parseInt(s[1] + s[1], 16), parseInt(s[2] + s[2], 16), parseInt(s[3] + s[3], 16)];
  if (/^#[0-9a-f]{6}$/i.test(s)) return [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
  return [0, 0, 0];
};

/** The [x0, x1) span of one pixel row inside a rounded rect (x, y, w, h, corner r). */
function rowSpan(x, y, w, h, r, py) {
  if (w <= 0 || h <= 0) return [0, 0];
  let inset = 0;
  const rr = Math.min(r, w / 2, h / 2);
  if (rr > 0) {
    const pc = py + 0.5;
    let dy = -1;
    if (pc < y + rr) dy = y + rr - pc;
    else if (pc > y + h - rr) dy = pc - (y + h - rr);
    if (dy >= 0) inset = rr - Math.sqrt(Math.max(0, rr * rr - dy * dy));
  }
  return [Math.round(x + inset), Math.round(x + w - inset)];
}

/** Rasterize a draw list to an RGB byte buffer (width * height * 3). Pure, no I/O. */
export function rasterize(list) {
  const W = Number(list?.width) || CARD_W;
  const H = Number(list?.height) || CARD_H;
  const buf = new Uint8ClampedArray(W * H * 3);
  const items = Array.isArray(list?.items) ? list.items : [];

  const blend = (px, py, r, g, b, a) => {
    if (px < 0 || py < 0 || px >= W || py >= H) return;
    const i = (py * W + px) * 3;
    if (a >= 1) { buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; return; }
    if (a <= 0) return;
    buf[i] = buf[i] + (r - buf[i]) * a;
    buf[i + 1] = buf[i + 1] + (g - buf[i + 1]) * a;
    buf[i + 2] = buf[i + 2] + (b - buf[i + 2]) * a;
  };

  const drawRect = (it) => {
    const x = Math.round(Number(it.x) || 0);
    const y = Math.round(Number(it.y) || 0);
    const w = Math.round(Number(it.w) || 0);
    const h = Math.round(Number(it.h) || 0);
    if (w <= 0 || h <= 0) return;
    const r = Math.max(0, Number(it.r) || 0);
    const opacity = it.opacity == null ? 1 : Number(it.opacity);
    const grad = it.fill && typeof it.fill === 'object' ? it.fill : null;
    const solid = grad ? null : hexToRgb(it.fill);
    const g0 = grad ? hexToRgb(grad.from) : null;
    const g1 = grad ? hexToRgb(grad.to) : null;
    const ga0 = grad ? (grad.fromOpacity == null ? 1 : Number(grad.fromOpacity)) : 1;
    const ga1 = grad ? (grad.toOpacity == null ? 1 : Number(grad.toOpacity)) : 1;
    const stroke = it.stroke ? hexToRgb(it.stroke) : null;
    const sw = Math.max(1, Math.round(Number(it.strokeWidth ?? 1)) || 1);
    const yFrom = Math.max(0, y);
    const yTo = Math.min(H, y + h);
    for (let py = yFrom; py < yTo; py++) {
      const [sx0, sx1] = rowSpan(x, y, w, h, r, py);
      const xa = Math.max(0, sx0);
      const xb = Math.min(W, sx1);
      if (xb <= xa) continue;
      let [ix0, ix1] = [0, 0];
      const hasInner = Boolean(stroke) && w > 2 * sw && h > 2 * sw;
      if (hasInner) [ix0, ix1] = rowSpan(x + sw, y + sw, w - 2 * sw, h - 2 * sw, Math.max(0, r - sw), py);
      const innerY = hasInner && py >= y + sw && py < y + h - sw;
      const rowBase = py * W * 3;
      const gd = grad ? grad.dir : null;
      const dr = grad ? g1[0] - g0[0] : 0;
      const dg = grad ? g1[1] - g0[1] : 0;
      const db = grad ? g1[2] - g0[2] : 0;
      const dao = grad ? ga1 - ga0 : 0;
      const denom = Math.max(1, (w - 1) + (h - 1));
      for (let px = xa; px < xb; px++) {
        const i = rowBase + px * 3;
        if (stroke && !(innerY && px >= ix0 && px < ix1)) { buf[i] = stroke[0]; buf[i + 1] = stroke[1]; buf[i + 2] = stroke[2]; continue; }
        let rr, gg, bb, aa;
        if (grad) {
          let t = gd === 'x' ? (w > 1 ? (px - x) / (w - 1) : 0)
            : gd === 'y' ? (h > 1 ? (py - y) / (h - 1) : 0)
              : ((px - x) + (py - y)) / denom;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          rr = g0[0] + dr * t;
          gg = g0[1] + dg * t;
          bb = g0[2] + db * t;
          aa = opacity * (ga0 + dao * t);
        } else {
          rr = solid[0]; gg = solid[1]; bb = solid[2]; aa = opacity;
        }
        if (aa >= 1) { buf[i] = rr; buf[i + 1] = gg; buf[i + 2] = bb; }
        else if (aa > 0) {
          buf[i] = buf[i] + (rr - buf[i]) * aa;
          buf[i + 1] = buf[i + 1] + (gg - buf[i + 1]) * aa;
          buf[i + 2] = buf[i + 2] + (bb - buf[i + 2]) * aa;
        }
      }
    }
  };

  const drawText = (it) => {
    const size = Number(it.size) || 14;
    const { sx, sy } = glyphMetrics(size);
    const text = asciiText(it.text);
    if (!text) return;
    const spacing = Number(it.spacing) || 0;
    const width = textWidth(text, size, spacing);
    let x = Number(it.x) || 0;
    if (it.anchor === 'middle') x -= width / 2;
    else if (it.anchor === 'end') x -= width;
    const top = Math.round((Number(it.y) || 0) - GLYPH_ROWS * sy);
    const bold = (Number(it.weight) || 400) >= 600;
    const boldOff = Math.max(1, Math.round(sx * 0.5));
    const col = hexToRgb(it.color);
    const opacity = it.opacity == null ? 1 : Number(it.opacity);
    const advance = (GLYPH_COLS + 1) * sx + spacing;
    const [cr, cg, cb] = col;
    const opaque = opacity >= 1;
    const putBlock = (px0, py0) => {
      const ax = px0 < 0 ? 0 : px0;
      const bx = px0 + sx > W ? W : px0 + sx;
      const ay = py0 < 0 ? 0 : py0;
      const by = py0 + sy > H ? H : py0 + sy;
      for (let py = ay; py < by; py++) {
        let i = (py * W + ax) * 3;
        for (let px = ax; px < bx; px++, i += 3) {
          if (opaque) { buf[i] = cr; buf[i + 1] = cg; buf[i + 2] = cb; }
          else {
            buf[i] = buf[i] + (cr - buf[i]) * opacity;
            buf[i + 1] = buf[i + 1] + (cg - buf[i + 1]) * opacity;
            buf[i + 2] = buf[i + 2] + (cb - buf[i + 2]) * opacity;
          }
        }
      }
    };
    let cx = Math.round(x);
    for (const ch of text) {
      for (const [rx, ry] of glyphBits(ch)) {
        const px0 = cx + rx * sx;
        const py0 = top + ry * sy;
        putBlock(px0, py0);
        if (bold) putBlock(px0 + boldOff, py0);
      }
      cx += advance;
    }
  };

  const drawSeg = (ax, ay, bx, by, col, width, opacity) => {
    const half = Math.max(0.7, width / 2);
    const xa = Math.max(0, Math.floor(Math.min(ax, bx) - half - 1));
    const xb = Math.min(W - 1, Math.ceil(Math.max(ax, bx) + half + 1));
    const ya = Math.max(0, Math.floor(Math.min(ay, by) - half - 1));
    const yb = Math.min(H - 1, Math.ceil(Math.max(ay, by) + half + 1));
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy || 1;
    for (let py = ya; py <= yb; py++) {
      for (let px = xa; px <= xb; px++) {
        const cx = px + 0.5;
        const cy = py + 0.5;
        let t = ((cx - ax) * dx + (cy - ay) * dy) / len2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const qx = ax + t * dx - cx;
        const qy = ay + t * dy - cy;
        if (qx * qx + qy * qy <= half * half) blend(px, py, col[0], col[1], col[2], opacity);
      }
    }
  };

  const drawLine = (it) => {
    const col = hexToRgb(it.color);
    drawSeg(Number(it.x1) || 0, Number(it.y1) || 0, Number(it.x2) || 0, Number(it.y2) || 0, col, Math.max(1, Number(it.width) || 1), it.opacity == null ? 1 : Number(it.opacity));
  };

  const drawPolyline = (it) => {
    const pts = Array.isArray(it.pts) ? it.pts.filter((p) => Array.isArray(p) && p.length >= 2) : [];
    if (pts.length < 2) return;
    if (it.fill && it.areaBottom != null) {
      const col = hexToRgb(it.fill);
      const a = it.areaOpacity == null ? 0.1 : Number(it.areaOpacity);
      const xa = Math.max(0, Math.floor(Math.min(...pts.map((p) => Number(p[0]))) - 1));
      const xb = Math.min(W - 1, Math.ceil(Math.max(...pts.map((p) => Number(p[0]))) + 1));
      const bottom = Math.min(H - 1, Math.max(0, Math.round(Number(it.areaBottom))));
      for (let px = xa; px <= xb; px++) {
        const xq = px + 0.5;
        let yq = null;
        for (let i = 0; i < pts.length - 1; i++) {
          const ax = Number(pts[i][0]);
          const ay = Number(pts[i][1]);
          const bx = Number(pts[i + 1][0]);
          const by = Number(pts[i + 1][1]);
          if ((xq >= ax && xq <= bx) || (xq <= ax && xq >= bx)) {
            const t = bx === ax ? 0 : (xq - ax) / (bx - ax);
            yq = ay + (by - ay) * t;
            break;
          }
        }
        if (yq === null) continue;
        const ys = Math.max(0, Math.round(yq));
        for (let py = ys; py <= bottom; py++) blend(px, py, col[0], col[1], col[2], a);
      }
    }
    const col = hexToRgb(it.color);
    const width = Math.max(1, Number(it.width) || 1);
    const opacity = it.opacity == null ? 1 : Number(it.opacity);
    for (let i = 0; i < pts.length - 1; i++) drawSeg(Number(pts[i][0]), Number(pts[i][1]), Number(pts[i + 1][0]), Number(pts[i + 1][1]), col, width, opacity);
  };

  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    if (it.t === 'rect') drawRect(it);
    else if (it.t === 'text') drawText(it);
    else if (it.t === 'line') drawLine(it);
    else if (it.t === 'polyline') drawPolyline(it);
  }
  return { width: W, height: H, rgb: buf };
}

// ── PNG encoder (signature + IHDR + IDAT + IEND, RGB 8-bit, filter 0) ──

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) { a = (a + bytes[i]) % 65521; b = (b + a) % 65521; }
  return ((b << 16) | a) >>> 0;
}

/** Filter-0 scanlines: one 0x00 filter byte before each RGB row. */
export function pngScanlines(rgb, W, H) {
  const out = new Uint8Array((1 + W * 3) * H);
  const stride = 1 + W * 3;
  for (let y = 0; y < H; y++) {
    out[y * stride] = 0;
    out.set(rgb.subarray(y * W * 3, (y + 1) * W * 3), y * stride + 1);
  }
  return out;
}

/** A zlib stream with uncompressed (stored) deflate blocks — the fallback when CompressionStream is missing. */
export function storedZlib(bytes) {
  const parts = [];
  const max = 65535;
  let off = 0;
  do {
    const n = Math.min(max, bytes.length - off);
    const last = off + n >= bytes.length;
    const hdr = new Uint8Array(5);
    hdr[0] = last ? 1 : 0;
    hdr[1] = n & 0xff;
    hdr[2] = (n >> 8) & 0xff;
    hdr[3] = ~n & 0xff;
    hdr[4] = (~n >> 8) & 0xff;
    parts.push(hdr, bytes.subarray(off, off + n));
    off += n;
  } while (off < bytes.length);
  const adler = adler32(bytes);
  const head = new Uint8Array([0x78, 0x01]);
  const tail = new Uint8Array([(adler >>> 24) & 0xff, (adler >>> 16) & 0xff, (adler >>> 8) & 0xff, adler & 0xff]);
  const total = 2 + parts.reduce((a, p) => a + p.length, 0) + 4;
  const out = new Uint8Array(total);
  out.set(head, 0);
  let o = 2;
  for (const p of parts) { out.set(p, o); o += p.length; }
  out.set(tail, o);
  return out;
}

/** zlib-deflate bytes with the runtime's own CompressionStream('deflate') (zlib format, RFC 1950). */
export async function compressDeflate(bytes) {
  if (typeof CompressionStream === 'function') {
    const cs = new CompressionStream('deflate');
    const writer = cs.writable.getWriter();
    const reader = cs.readable.getReader();
    const chunks = [];
    let total = 0;
    const reading = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) { chunks.push(value); total += value.length; }
      }
    })();
    const writing = (async () => { await writer.write(bytes); await writer.close(); })();
    await Promise.all([reading, writing]);
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  }
  return storedZlib(bytes);
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

export const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Encode an RGB buffer as a PNG. `compress(bytes)` overrides the zlib step (default: CompressionStream). */
export async function encodePng(rgb, W, H, { compress } = {}) {
  const scan = pngScanlines(rgb, W, H);
  const idat = compress ? await compress(scan) : await compressDeflate(scan);
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, W);
  dv.setUint32(4, H);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts = [PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat instanceof Uint8Array ? idat : new Uint8Array(idat)), pngChunk('IEND', new Uint8Array(0))];
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

/** Render a draw list straight to PNG bytes. */
export async function pngFromDrawList(list, opts = {}) {
  const { width, height, rgb } = rasterize(list);
  return encodePng(rgb, width, height, opts);
}
