// node test/draw.test.mjs — the draw list, the SVG serializer, the pure-JS PNG rasterizer/encoder
// and tools/card.mjs (the offline fixture renderer that wrote public/card.png).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  CARD_W, CARD_H, PNG_SIGNATURE, asciiText, glyphMetrics, textWidth, fitText, wrapText,
  svgTextWidth, measureWidth,
  drawListToSvg, rasterize, encodePng, pngFromDrawList, pngScanlines, storedZlib, compressDeflate, crc32, adler32,
} from '../worker/draw.js';
import { GLYPHS, GLYPH_COLS, GLYPH_ROWS, glyphBits } from '../worker/font5x7.js';
import { CARD_NAMES, cardDrawList, statCardSvg, statCardPng, spreadSources, resolveCardName, cardsIndexHtml } from '../worker/cards.js';
import { inferenceStats } from '../worker/stats.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const FIXTURE = JSON.parse(fs.readFileSync(path.join(root, 'tools', 'fixture.json'), 'utf8'));
const STATS = FIXTURE.stats;
const ROW = FIXTURE.rows['gemini-3-flash-preview'];

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.message ?? e}`); if (process.env.VERBOSE) console.error(e); process.exitCode = 1; }
};

/** Read a PNG's chunks, IHDR and inflated scanlines with Node's zlib (independent of our encoder). */
function decodePng(bytes) {
  const buf = Buffer.from(bytes);
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
  let off = 8;
  const chunks = [];
  let ihdr = null;
  let idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    const crc = buf.readUInt32BE(off + 8 + len);
    chunks.push(type);
    if (type === 'IHDR') ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], color: data[9], compression: data[10], filter: data[11], interlace: data[12] };
    if (type === 'IDAT') idat.push(data);
    assert.equal(crc, crc32(buf, off + 4, off + 8 + len), `${type} chunk CRC matches`);
    off += 12 + len;
  }
  assert.equal(off, buf.length, 'no trailing bytes after IEND');
  const inflated = zlib.inflateSync(Buffer.concat(idat));
  return { buf, chunks, ihdr, inflated };
}

const px = (inflated, W, x, y) => {
  const stride = 1 + W * 3;
  const i = y * stride + 1 + x * 3;
  return [inflated[i], inflated[i + 1], inflated[i + 2]];
};

await test('font5x7: all 95 printable ASCII glyphs, 7x5 each, ink only where expected', () => {
  assert.equal(Object.keys(GLYPHS).length, 95, '95 glyphs (0x20-0x7E)');
  for (let c = 32; c <= 126; c++) {
    const ch = String.fromCharCode(c);
    const g = GLYPHS[ch];
    assert.ok(g, `glyph for ${JSON.stringify(ch)}`);
    const rows = g.split('/');
    assert.equal(rows.length, GLYPH_ROWS, `${ch} has 7 rows`);
    for (const r of rows) {
      assert.equal(r.length, GLYPH_COLS, `${ch} row is 5 wide`);
      assert.ok(/^[.#]+$/.test(r), `${ch} row uses . and # only`);
    }
  }
  assert.equal(glyphBits(' ').length, 0, 'space has no ink');
  assert.ok(glyphBits('A').length >= 12, 'A has ink');
  assert.ok(glyphBits('\u00e9').length === glyphBits('?').length, 'an unknown char falls back to ?');
});

await test('text metrics: ascii fold, widths scale with size, fitText cuts with ..., wrapText makes lines that fit', () => {
  assert.equal(asciiText('Venice · OpenRouter — 1M → x…'), 'Venice - OpenRouter - 1M -> x...');
  assert.equal(asciiText('💬 Banter'), 'Banter', 'non-ASCII dropped');
  const m = glyphMetrics(28);
  assert.equal(m.sy, 4, '28px -> 4 rows per bitmap row');
  assert.equal(m.sx, 3, 'condensed: 3 px per column');
  assert.equal(textWidth('abc', 16), 3 * 6 * 2 - 2, '3 glyphs at 2px/col advance 12, minus the trailing gap');
  assert.equal(textWidth('', 16), 0);
  assert.ok(textWidth('abcd', 40) > textWidth('abcd', 16), 'bigger size is wider');
  const long = 'Google Gemma 4 26B A4B Instruct is a very long model name for one line';
  const fitted = fitText(long, 22, 200);
  assert.ok(fitted.endsWith('...'), 'fitText ends with ...');
  assert.ok(textWidth(fitted, 22) <= 200, 'and fits in maxW');
  assert.ok(fitted.length > 4 && long.startsWith(fitted.slice(0, -3).trimEnd()), 'keeps the start of the text');
  assert.equal(fitText('short', 22, 400), 'short', 'text that fits is untouched');
  assert.equal(fitText('x', 22, 0), '', 'no room, nothing drawn');
  const lines = wrapText('148 priced rows - 110 on OpenRouter - 139 on AntSeed - 124 on Surplus', 16, 476, 2);
  assert.equal(lines.length, 2, 'two lines');
  for (const l of lines) assert.ok(textWidth(l, 16) <= 476, `line fits: ${l}`);
  assert.equal(wrapText('one two', 16, 400, 2).length, 1, 'short text is one line');
});

await test('draw list: every card renders from the fixture as rects/text/lines/polylines and nothing leaves the 1200x630 canvas', () => {
  for (const n of CARD_NAMES) {
    const list = cardDrawList(n, STATS, { row: ROW, slug: ROW.slug });
    assert.ok(list, `${n} has a draw list`);
    assert.equal(list.width, CARD_W);
    assert.equal(list.height, CARD_H);
    assert.ok(Array.isArray(list.items) && list.items.length > 8, `${n} has items`);
    const seen = new Set();
    for (const it of list.items) {
      seen.add(it.t);
      assert.ok(['rect', 'text', 'line', 'polyline'].includes(it.t), `${n}: known item type ${it.t}`);
      if (it.t === 'rect') {
        for (const k of ['x', 'y', 'w', 'h']) assert.ok(Number.isFinite(it[k]), `${n} rect ${k} is a number`);
        assert.ok(it.x >= 0 && it.y >= 0 && it.x + it.w <= CARD_W && it.y + it.h <= CARD_H, `${n} rect inside the canvas`);
      }
      if (it.t === 'text') {
        assert.ok(it.text && typeof it.text === 'string', `${n} text is a string`);
        assert.ok(Number.isFinite(it.size) && it.size >= 10, `${n} text size`);
        assert.ok(['start', 'middle', 'end'].includes(it.anchor), `${n} text anchor`);
        assert.ok(/^#[0-9a-f]{6}$/i.test(it.color), `${n} text color`);
        const w = textWidth(it.text, it.size, it.spacing ?? 0);
        const x0 = it.anchor === 'end' ? it.x - w : it.anchor === 'middle' ? it.x - w / 2 : it.x;
        assert.ok(x0 >= 0 && x0 + w <= CARD_W + 0.01, `${n} text "${it.text}" fits horizontally (${x0}..${x0 + w})`);
        assert.ok(it.y - 7 * glyphMetrics(it.size).sy >= 0 && it.y <= CARD_H, `${n} text "${it.text}" fits vertically`);
        assert.ok(/^[\x20-\x7e]*$/.test(it.text), `${n} text is ASCII the bitmap font draws`);
      }
      if (it.t === 'polyline') {
        assert.ok(it.pts.length >= 2, `${n} polyline has points`);
        for (const [x, y] of it.pts) assert.ok(x >= 0 && x <= CARD_W && y >= 0 && y <= CARD_H, `${n} polyline point inside the canvas`);
      }
    }
    assert.ok(seen.has('rect') && seen.has('text'), `${n} draws rects and text`);
  }
  // the gaps card carries today's read: 141 matched models, median 72.3%, avg 71.1%, the named model + its prices
  const gaps = cardDrawList('gaps', STATS);
  const gapText = gaps.items.filter((i) => i.t === 'text').map((i) => i.text).join(' | ');
  assert.ok(gapText.includes('median gap 72.3% across 141 matched models on 4 sources'), 'median + count + sources');
  assert.ok(gapText.includes('avg 71.1%'), 'avg gap');
  assert.ok(gapText.includes('Gemini 3 Flash Preview'), 'names Gemini 3 Flash Preview');
  assert.ok(gapText.includes('surplus spot $0.0025/$0.015 -> venice $0.70/$3.75'), 'shows its in/out prices on both sources');
  assert.ok(gapText.includes('99.6%'), 'and its gap');
  assert.ok(gaps.items.some((i) => i.t === 'polyline' || (i.t === 'rect' && typeof i.fill === 'object')), 'gaps card has gradient bars');
});

await test('draw list: aliases, unknown names, and a failed read draws unavailable, never 0', async () => {
  assert.equal(resolveCardName('cache-savings'), 'cache');
  assert.equal(resolveCardName('gaps.png'), 'gaps');
  assert.equal(resolveCardName('spread.svg'), 'spread');
  assert.equal(resolveCardName('nope'), null);
  assert.equal(cardDrawList('nope', STATS), null);
  assert.equal(statCardSvg('nope', STATS), null);
  assert.equal(await statCardPng('nope', STATS), null);
  const failed = inferenceStats({
    fetched_at: '2026-12-28T06:00:00.000Z', rows: [],
    diem: { unavailable: true, reason: 'all 5 RPCs failed', fetched_at: '2026-12-28T06:00:00.000Z' },
    antseed: { ok: false, error: 'HTTP 503' },
    surplus: { ok: false, error: 'HTTP 503' },
  }, { snaps: [] });
  for (const n of ['diem', 'antseed', 'surplus', 'gaps', 'overview', 'cache', 'sources', 'cheapest']) {
    const list = cardDrawList(n, failed);
    const text = list.items.filter((i) => i.t === 'text').map((i) => i.text).join(' | ');
    assert.ok(!/NaN|undefined/.test(text), `${n} has no NaN/undefined`);
    if (['diem', 'antseed', 'surplus', 'overview'].includes(n)) assert.ok(text.includes('unavailable'), `${n} says unavailable`);
    if (['antseed', 'surplus'].includes(n)) assert.ok(text.includes('empty, not zero'), `${n} says empty, not zero`);
    const svg = statCardSvg(n, failed);
    assert.ok(!/>0(\.00+)?</.test(svg), `${n} draws no zero for a failed read`);
  }
});

await test('SVG serializer: standalone, escaped, same text as the draw list, gradient defs for the fade bars', () => {
  const svg = statCardSvg('gaps', STATS, { at: '2026-12-28T08:30:00.000Z' });
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.endsWith('</svg>'));
  assert.ok(svg.includes('viewBox="0 0 1200 630"'));
  assert.ok(svg.includes('<linearGradient id="bg"') && svg.includes('<linearGradient id="fade"'), 'gradient defs');
  assert.ok(svg.includes('2026-12-28 08:30 UTC'), 'read time');
  assert.ok(!/&(?!amp;|lt;|gt;|quot;|#39;)/.test(svg), 'no bare ampersand');
  assert.ok(!/<script|href=|xlink/.test(svg), 'loads nothing external');
  const nasty = cardDrawList('gaps', { ...STATS, pricing: { ...STATS.pricing, biggest_gaps: [{ ...STATS.pricing.biggest_gaps[0], name: '<script>alert(1)</script> & Co' }] } });
  const nastySvg = drawListToSvg(nasty);
  assert.ok(!nastySvg.includes('<script>'), 'a hostile model name is escaped');
  assert.ok(nastySvg.includes('&lt;script&gt;'), 'and kept as text');
  // a polyline card keeps its sparkline as path + polyline + dot
  const diemSvg = statCardSvg('diem', { ...STATS, diem: { ...STATS.diem, trend: { days: [{ day: '2026-12-27', share_pct: 78.46 }, { day: '2026-12-28', share_pct: 78.51 }], points: 2, from_day: '2026-12-27', to_day: '2026-12-28', staked_delta: 10.3, share_delta_pct: 0.05 } } });
  assert.ok(diemSvg.includes('<polyline') && diemSvg.includes('<path d="M '), 'sparkline serialized');
});

await test('PNG: signature, IHDR 1200x630 8-bit RGB, chunk CRCs, Node zlib decode of IDAT, real pixels', async () => {
  const list = cardDrawList('gaps', STATS);
  const png = await pngFromDrawList(list); // default: CompressionStream('deflate') in Node/Workers
  const { buf, chunks, ihdr, inflated } = decodePng(png);
  assert.deepEqual([...buf.subarray(0, 8)], [...PNG_SIGNATURE]);
  assert.deepEqual(chunks, ['IHDR', 'IDAT', 'IEND'], 'chunk order');
  assert.deepEqual(ihdr, { width: 1200, height: 630, depth: 8, color: 2, compression: 0, filter: 0, interlace: 0 }, 'IHDR: 1200x630, 8-bit truecolour RGB');
  assert.equal(inflated.length, 630 * (1 + 1200 * 3), '630 scanlines of 1 filter byte + 1200 RGB pixels');
  for (let y = 0; y < 630; y++) assert.equal(inflated[y * (1 + 1200 * 3)], 0, `scanline ${y} uses filter 0`);
  assert.deepEqual(px(inflated, 1200, 10, 2), [0xf0, 0xb8, 0x6e], 'the 6px top bar is amber (#f0b86e)');
  assert.deepEqual(px(inflated, 1200, 10, 20), [0x07, 0x0b, 0x11], 'the background gradient starts at #070b11');
  assert.deepEqual(px(inflated, 1200, 1199, 629), [0x0f, 0x1a, 0x28], 'and ends at #0f1a28');
  // ink: the title and amber bars must have painted pixels over the background
  let amber = 0;
  let bright = 0;
  for (let y = 0; y < 630; y++) for (let x = 0; x < 1200; x++) {
    const [r, g, b] = px(inflated, 1200, x, y);
    if (r > 200 && g > 140 && b < 150) amber++;
    if (r > 200 && g > 200 && b > 200) bright++;
  }
  assert.ok(amber > 2000, `amber bars painted (${amber} px)`);
  assert.ok(bright > 500, `title text painted (${bright} px)`);
  assert.ok(png.length > 8000, `compressed, ${png.length} bytes`);
});

await test('PNG: Node zlib compress override and the stored-block fallback both decode; every card encodes', async () => {
  const zlibCompress = (bytes) => new Uint8Array(zlib.deflateSync(bytes, { level: 6 }));
  for (let i = 0; i < CARD_NAMES.length; i++) {
    const n = CARD_NAMES[i];
    const opts = { row: ROW, slug: ROW.slug };
    // odd cards go through Node's zlib (as tools/card.mjs does), even cards through CompressionStream
    const out = await statCardPng(n, STATS, i % 2 ? { ...opts, compress: zlibCompress } : opts);
    assert.equal(out.width, 1200);
    assert.equal(out.height, 630);
    const { ihdr, chunks, inflated } = decodePng(out.png);
    assert.deepEqual(chunks, ['IHDR', 'IDAT', 'IEND'], `${n} chunks`);
    assert.equal(ihdr.width, 1200);
    assert.equal(ihdr.height, 630);
    assert.equal(inflated.length, 630 * (1 + 1200 * 3), `${n} decodes`);
  }
  const list = cardDrawList('overview', STATS);
  const rgb = rasterize(list);
  assert.equal(rgb.width, 1200);
  assert.equal(rgb.height, 630);
  assert.equal(rgb.rgb.length, 1200 * 630 * 3);
  // stored (uncompressed) deflate blocks: a zlib stream Node's inflate can read
  const scan = pngScanlines(rgb.rgb, 1200, 630);
  const stored = storedZlib(scan);
  assert.equal(stored[0], 0x78, 'zlib header');
  const back = zlib.inflateSync(Buffer.from(stored));
  assert.equal(back.length, scan.length, 'storedZlib inflates to the same length');
  assert.equal(Buffer.compare(back, Buffer.from(scan)), 0, 'storedZlib inflates back to the scanlines');
  const storedPng = await encodePng(rgb.rgb, 1200, 630, { compress: () => stored });
  assert.equal(decodePng(storedPng).inflated.length, 630 * (1 + 1200 * 3), 'a stored-block PNG decodes');
  // adler32 / crc32 match Node's own
  assert.equal(adler32(new Uint8Array([1, 2, 3])), 851975);
  assert.equal(crc32(new Uint8Array([1, 2, 3])), 1438416925);
  if (typeof zlib.crc32 === 'function') assert.equal(crc32(new Uint8Array([1, 2, 3, 250])), zlib.crc32(new Uint8Array([1, 2, 3, 250])), 'crc32 matches zlib.crc32');
  const cs = await compressDeflate(scan);
  assert.equal(cs[0] & 0x0f, 8, 'CompressionStream("deflate") is a zlib stream');
  assert.equal(Buffer.compare(Buffer.from(zlib.inflateSync(Buffer.from(cs))), Buffer.from(scan)), 0, 'and inflates back to the scanlines');
});

await test('spread card: four bars in source order, callers blended price + in/out, missing sources say not listed', () => {
  const srcs = spreadSources(ROW);
  assert.deepEqual(srcs.map((s) => s.source), ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus']);
  assert.deepEqual(srcs.map((s) => s.label), ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus spot']);
  assert.equal(srcs[0].blend, 1.4625);
  assert.equal(srcs[1].blend, 1.125);
  assert.equal(srcs[3].empty, true, 'DeepInfra is not listed for this fixture row');
  assert.equal(srcs[4].blend, 0.0056);
  const list = cardDrawList('spread', STATS, { row: ROW, slug: ROW.slug });
  const text = list.items.filter((i) => i.t === 'text').map((i) => i.text).join(' | ');
  for (const s of ['venice', 'openrouter', 'antseed', 'surplus spot', '$0.70 in / $3.75 out', '$0.0025 in / $0.015 out', 'cheapest', '99.6% gap']) {
    assert.ok(text.includes(s), `spread card shows ${s}`);
  }
  // bars: the cheapest source gets the shortest bar, the priciest the full 480px
  const bars = list.items.filter((i) => i.t === 'rect' && i.h === 22 && i.x === 280);
  assert.equal(bars.length, 8, '4 backgrounds + 4 bars (DeepInfra is not listed on this fixture row)');
  const filled = bars.filter((b) => typeof b.fill === 'string' && b.fill !== '#111a27');
  assert.equal(filled.length, 4, '4 filled bars');
  assert.equal(Math.max(...filled.map((b) => b.w)), 480, 'the priciest source fills the bar');
  // a source with no price: the row says not listed and draws no bar
  const partial = { ...ROW, openrouter: null, surplus: { reference: null, lowest: null, spot: null } };
  const pList = cardDrawList('spread', STATS, { row: partial });
  const pText = pList.items.filter((i) => i.t === 'text').map((i) => i.text).join(' | ');
  assert.ok(pText.includes('not listed') && pText.includes('surplus'), 'missing sources say not listed');
  assert.equal(pList.items.filter((i) => i.t === 'rect' && i.h === 22 && typeof i.fill === 'string' && i.fill !== '#111a27').length, 2, 'only two filled bars (venice and antseed)');
  // no row at all: an honest empty card, no crash
  const none = cardDrawList('spread', STATS, { row: null });
  assert.ok(none.items.some((i) => i.t === 'text' && i.text.includes('No matched model has a priced source yet')));
});

await test('tools/card.mjs: renders gaps + spread from the local fixture with Node zlib, no network; public/card.png is the gaps card', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'card-'));
  const gapsOut = path.join(tmp, 'gaps.png');
  const out = execFileSync(process.execPath, [path.join(root, 'tools', 'card.mjs'), 'gaps', gapsOut], { cwd: root, encoding: 'utf8' });
  assert.ok(out.includes('median gap 72.3% across 141 matched models'), 'reports the read');
  const bytes = fs.readFileSync(gapsOut);
  const { ihdr, inflated } = decodePng(bytes);
  assert.equal(ihdr.width, 1200);
  assert.equal(ihdr.height, 630);
  assert.equal(inflated.length, 630 * (1 + 1200 * 3));
  assert.deepEqual(px(inflated, 1200, 10, 2), [0xf0, 0xb8, 0x6e], 'gaps card top bar is amber');
  const spreadOut = path.join(tmp, 'spread.png');
  const sOut = execFileSync(process.execPath, [path.join(root, 'tools', 'card.mjs'), 'spread', spreadOut, 'gemini-3-flash-preview'], { cwd: root, encoding: 'utf8' });
  assert.ok(sOut.includes('Gemini 3 Flash Preview'), 'names the slug model');
  assert.equal(decodePng(fs.readFileSync(spreadOut)).ihdr.width, 1200);
  // a section the fixture lacks is called out, not faked
  const cacheOut = path.join(tmp, 'cache.png');
  const cOut = execFileSync(process.execPath, [path.join(root, 'tools', 'card.mjs'), 'cache', cacheOut], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.ok(cOut.includes('cache card'), 'cache card renders its empty state');
  // an unknown card exits non-zero
  let bad = 0;
  try { execFileSync(process.execPath, [path.join(root, 'tools', 'card.mjs'), 'nope', path.join(tmp, 'x.png')], { cwd: root, stdio: 'ignore' }); } catch { bad = 1; }
  assert.equal(bad, 1, 'unknown card name exits non-zero');
  // the committed public/card.png is that same gaps card
  const committed = fs.readFileSync(path.join(root, 'public', 'card.png'));
  const dec = decodePng(committed);
  assert.equal(dec.ihdr.width, 1200);
  assert.equal(dec.ihdr.height, 630);
  assert.equal(dec.inflated.length, inflated.length);
  assert.equal(Buffer.compare(dec.inflated, inflated), 0, 'public/card.png matches the fixture gaps card pixel for pixel');
  assert.equal(Buffer.compare(committed, bytes), 0, 'and is byte-identical to a fresh render of the fixture');
  fs.rmSync(tmp, { recursive: true, force: true });
});

await test('cards gallery: lists svg + png for every card and the spread slug url', () => {
  const html = cardsIndexHtml({ fetchedAt: '2026-12-28T08:30:00.000Z' });
  assert.ok(html.startsWith('<!doctype html>'));
  for (const n of CARD_NAMES) {
    assert.ok(html.includes(`/card/${n}.svg`), `gallery svg ${n}`);
    assert.ok(html.includes(`/card/${n}.png`), `gallery png ${n}`);
  }
  assert.ok(html.includes('/card/spread.png?slug=&lt;slug&gt;'), 'spread slug url');
  assert.ok(html.includes('/card/&lt;name&gt;.png'), 'names the PNG endpoint');
  assert.ok(html.includes('2026-12-28 08:30 UTC'));
  assert.ok(html.includes('/api/stats') && html.includes('/llms.txt'));
});

await test('text fit: lines are fitted to the wider of the SVG proportional font and the PNG bitmap, never crossing 1144 (with the date) or 1150', () => {
  // the SVG font is proportional: a W is much wider than an i, so fitText must respect svgTextWidth too
  const caps = 'WWW WWW WWW WWW WWW WWW WWM MWM';
  const fitted = fitText(caps, 21, 200);
  assert.ok(svgTextWidth(fitted, 21, 400) <= 200, `svg width ${svgTextWidth(fitted, 21, 400)} fits 200`);
  assert.ok(textWidth(fitted, 21) <= 200, 'bitmap width fits too');
  assert.ok(fitted.endsWith('...'));
  assert.equal(measureWidth('Wi', 21), Math.max(textWidth('Wi', 21), svgTextWidth('Wi', 21)), 'measureWidth is the wider of the two');
  assert.ok(svgTextWidth('WWWW', 21) > textWidth('WWWW', 21), 'bitmap is wider for narrow text, proportional for wide letters');

  const right = (it) => {
    const w = measureWidth(it.text, it.size, { weight: it.weight ?? 400, spacing: it.spacing ?? 0 });
    return it.anchor === 'end' ? it.x : it.anchor === 'middle' ? it.x + w / 2 : it.x + w;
  };
  const longOver = {
    title: 'Biggest price gaps today across every model matched on Venice, OpenRouter, AntSeed and Surplus Intelligence',
    subtitle: 'median gap 74.5% across 141 matched models on 4 sources - avg 71% - and a footnote that runs on far past the edge of the card',
    foot: 'in/out USD per 1M - blended = 0.75 x input + 0.25 x output - a Surplus spot ask varies per offer - and one more clause that is far too long for the footer',
  };
  for (const at of ['2026-12-28T08:42:00Z', null]) {
    const cap = at ? 1144 : 1150;
    for (const n of CARD_NAMES) {
      const row = n === 'spread' ? ROW : null;
      for (const over of [null, longOver]) {
        const list = cardDrawList(n, STATS, { at, row, over });
        for (const it of list.items) {
          if (it.t !== 'text') continue;
          assert.ok(right(it) <= cap + 0.01, `${n}${over ? ' (long over)' : ''}${at ? '' : ' (no date)'} "${it.text}" ends at ${right(it).toFixed(1)} <= ${cap}`);
        }
      }
    }
  }
  // the footer no longer splits mid-phrase or leaves a dangling article: it wraps to two clean lines
  const gaps = cardDrawList('gaps', STATS, { at: '2026-12-28T08:30:00Z' });
  const foot = gaps.items.filter((i) => i.t === 'text' && i.y > 560 && i.anchor === 'start').map((i) => i.text);
  assert.deepEqual(foot, ['in/out USD per 1M - blended = 0.75 x input + 0.25 x output', 'a Surplus spot ask varies per offer']);
  const sub = gaps.items.find((i) => i.t === 'text' && i.y === 158);
  assert.equal(sub.text, 'median gap 72.3% across 141 matched models on 4 sources - avg 71.1%', 'the subtitle is whole');
});

await test('scripts/render-card.mjs: renders tools/card-today.json to a 1200x630 PNG with the exact fixture text; root card-today.png is that render', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'render-card-'));
  const out = path.join(tmp, 'today.png');
  const svgOut = path.join(tmp, 'today.svg');
  const log = execFileSync(process.execPath, [path.join(root, 'scripts', 'render-card.mjs'), path.join('tools', 'card-today.json'), out, 'gaps', `--svg=${svgOut}`], { cwd: root, encoding: 'utf8' });
  assert.ok(log.includes('gaps card'), 'says which card it drew');
  assert.ok(log.includes('1200x630'), 'says the size');
  const bytes = fs.readFileSync(out);
  const dec = decodePng(bytes);
  assert.equal(dec.ihdr.width, 1200);
  assert.equal(dec.ihdr.height, 630);
  assert.equal(dec.ihdr.depth, 8);
  assert.equal(dec.ihdr.color, 2);
  const svg = fs.readFileSync(svgOut, 'utf8');
  for (const s of [
    'Biggest price gaps today',
    'median gap 74.5% across 141 matched models on 4 sources - avg 71%',
    'OpenAI GPT OSS 120B', '99.9%', 'surplus spot $0.0001/$0.0002 -&gt; openrouter $0.09/$0.36',
    'Google Gemma 4 26B A4B Instruct', '99.7%', 'surplus spot $0.0003/$0.0012 -&gt; venice $0.13/$0.40',
    'Gemini 3 Flash Preview', '99.6%', 'surplus spot $0.0024/$0.015 -&gt; venice $0.70/$3.75',
    'Gemini 3.5 Flash-Lite', '99.2%', 'surplus spot $0.003/$0.025 -&gt; venice $0.375/$3.13',
    'Gemini 3.6 Flash', 'surplus spot $0.0074/$0.037 -&gt; venice $0.938/$4.69',
    'in/out USD per 1M - blended = 0.75 x input + 0.25 x output', 'Surplus spot ask varies per offer',
    '2026-12-28 08:42 UTC',
  ]) assert.ok(svg.includes(s), `card-today.svg has ${JSON.stringify(s)}`);
  // the PNG in the project root is exactly this render
  const committed = fs.readFileSync(path.join(root, 'card-today.png'));
  assert.equal(Buffer.compare(committed, bytes), 0, 'card-today.png in the project root matches a fresh render');
  // a missing fixture is a clean failure
  let bad = 0;
  try { execFileSync(process.execPath, [path.join(root, 'scripts', 'render-card.mjs'), path.join(tmp, 'nope.json')], { cwd: root, stdio: 'ignore' }); } catch { bad = 1; }
  assert.equal(bad, 1, 'a missing fixture exits non-zero');
  fs.rmSync(tmp, { recursive: true, force: true });
});

await test('scripts/render-card.mjs: renders tools/card-index-today.json to the index card with today\'s numbers; root card-index-today.png is that render', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'render-index-card-'));
  const out = path.join(tmp, 'index.png');
  const svgOut = path.join(tmp, 'index.svg');
  const log = execFileSync(process.execPath, [path.join(root, 'scripts', 'render-card.mjs'), '--fixture=tools/card-index-today.json', `--out=${out}`, `--svg=${svgOut}`], { cwd: root, encoding: 'utf8' });
  assert.ok(log.includes('index card'), 'says which card it drew');
  assert.ok(log.includes('1200x630'), 'says the size');
  const bytes = fs.readFileSync(out);
  const dec = decodePng(bytes);
  assert.equal(dec.ihdr.width, 1200);
  assert.equal(dec.ihdr.height, 630);
  const svg = fs.readFileSync(svgOut, 'utf8');
  for (const s of [
    'Daily inference price index',
    'Venice - OpenRouter - AntSeed - Surplus - blended USD per 1M tokens, 2026-12-28',
    '74.5%', 'median gap, cheapest vs priciest source', '141 matched models - avg 71.1%',
    'lowest $0.0004 - median cheapest $0.4423', 'DIEM staked 29,594.36 - 50 free rows',
    'CHEAPEST SOURCE, 141 MATCHED MODELS', 'Surplus 82 - AntSeed 58', 'OpenRouter 1 - Venice 0',
    'FIRST DAY OF THE INDEX', '2026-12-28 10:03 UTC',
  ]) assert.ok(svg.includes(s), `card-index-today.svg has ${JSON.stringify(s)}`);
  assert.ok(!svg.includes('no index row yet'), 'the index card fixture is a stored row, not the empty state');
  assert.ok(!/NaN|undefined/.test(svg));
  // the PNG in the project root is exactly this render
  const committed = fs.readFileSync(path.join(root, 'card-index-today.png'));
  assert.equal(Buffer.compare(committed, bytes), 0, 'card-index-today.png in the project root matches a fresh render');
  fs.rmSync(tmp, { recursive: true, force: true });
});

console.log(`\n${passed} draw tests passed${process.exitCode ? ' (with failures)' : ''}`);
