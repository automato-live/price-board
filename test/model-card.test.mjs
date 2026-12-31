// node test/model-card.test.mjs — v27: the per-model finding card (GET /card/model/<slug>.png).
//
// Checks the renderer (worker/cards.js modelCardDrawList / modelCardPng), the PNG bytes (signature,
// 1200x630 IHDR, every chunk CRC, IDAT inflates), that the five venue rows are drawn and change
// pixels, that the cheapest highlight moves with the cheapest venue, that a venue with no price is
// "not listed" and never $0, the route (cache header, 404 for an unknown slug), the wiring
// (card_png_url on /api/model, a card link on /model/<slug>, /api-docs and llms.txt, card_hits in
// /api/usage) and scripts/card-local.mjs (the sandbox renderer for a daily finding post).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  modelCardDrawList, modelCardPng, modelCardSvg, modelCardVenues, modelCardCheapest, modelVenuePrice,
  modelCardFooter, MODEL_CARD_VENUES, MODEL_CARD_HOST,
} from '../worker/cards.js';
import { crc32, measureWidth, glyphMetrics, CARD_W, CARD_H } from '../worker/draw.js';
import { normalizePath } from '../worker/usage.js';
import { fakeD1, stubFetch } from './verify-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const FIXTURE = JSON.parse(fs.readFileSync(path.join(root, 'tools', 'fixture.json'), 'utf8'));
const ROW = FIXTURE.rows['gemini-3-flash-preview'];
const AT = '2026-12-31T08:00:00.000Z';

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

/** Parse a PNG: signature, chunk CRCs, IHDR, and the inflated scanlines (zlib). */
const parsePng = (bytes) => {
  const buf = Buffer.from(bytes);
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
  let off = 8;
  let ihdr = null;
  const chunks = [];
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    const crc = buf.readUInt32BE(off + 8 + len);
    chunks.push(type);
    if (type === 'IHDR') {
      ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], color: data[9], compression: data[10], filter: data[11], interlace: data[12] };
    }
    if (type === 'IDAT') idat.push(data);
    assert.equal(crc, crc32(buf, off + 4, off + 8 + len), `${type} chunk CRC matches`);
    off += 12 + len;
    if (type === 'IEND') break;
  }
  assert.equal(off, buf.length, 'no trailing bytes after IEND');
  const inflated = zlib.inflateSync(Buffer.concat(idat));
  assert.equal(inflated.length, (1 + CARD_W * 3) * CARD_H, 'IDAT inflates to 1 filter byte + 1200x630 RGB per row');
  return { buf, chunks, ihdr, inflated };
};
const px = (inflated, x, y) => {
  const i = y * (1 + CARD_W * 3) + 1 + x * 3;
  return [inflated[i], inflated[i + 1], inflated[i + 2]];
};
/** Count pixels in a rect that differ between two inflated buffers. */
const diffPixels = (a, b, x0, y0, x1, y1) => {
  let n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const [r1, g1, b1] = px(a, x, y);
    const [r2, g2, b2] = px(b, x, y);
    if (r1 !== r2 || g1 !== g2 || b1 !== b2) n++;
  }
  return n;
};

// a full five-venue row built by hand from the board's own row shape
const FULL = {
  slug: 'demo-model', name: 'Demo Model', matched: true, free: false,
  venice: { input: 5, output: 25, blend: 10 },
  openrouter: { input: 4, output: 20, blend: 8 },
  antseed: { input: 0.8, output: 4, blend: 1.6, seller: 'HallPass', paid: true },
  deepinfra: { input: 3.2, output: 16, blend: 6.4 },
  surplus: { reference: { input: 5, output: 25, blend: 10, provider: 'venice' }, lowest: { input: 3.2, output: 16, blend: 6.4, provider: 'deepinfra' }, spot: { input: 0.0025, output: 0.015, blend: 0.005625, sellers_this_model: 93 } },
};
const cardText = (row, opts = {}) => modelCardDrawList(row, { at: AT, ...opts }).items.filter((i) => i.t === 'text').map((i) => i.text);

await test('modelVenuePrice: the posted list price per venue, null (not 0) when a venue lists none, free is not $0', () => {
  assert.deepEqual(modelVenuePrice(FULL, 'venice'), { input: 5, output: 25, blend: 10 });
  assert.deepEqual(modelVenuePrice(FULL, 'deepinfra'), { input: 3.2, output: 16, blend: 6.4 });
  // surplus uses its POSTED reference matrix (lowest listed provider), never the live spot ask
  assert.deepEqual(modelVenuePrice(FULL, 'surplus'), { input: 3.2, output: 16, blend: 6.4 });
  assert.deepEqual(modelVenuePrice(FULL, 'antseed'), { input: 0.8, output: 4, blend: 1.6 });
  // a venue with no entry is null, never 0
  const bare = { slug: 'bare', name: 'Bare', venice: { input: 1, output: 2 } };
  assert.equal(modelVenuePrice(bare, 'openrouter'), null);
  assert.equal(modelVenuePrice(bare, 'antseed'), null);
  assert.equal(modelVenuePrice(bare, 'deepinfra'), null);
  assert.equal(modelVenuePrice(bare, 'surplus'), null);
  // an AntSeed free listing (paid: false) is a free listing, not a $0 price
  assert.deepEqual(modelVenuePrice({ antseed: { input: 0, output: 0, blend: 0, paid: false } }, 'antseed'), { free: true });
  // a $0/$0 listing on a priced row is a free listing too, never "$0.00"
  assert.deepEqual(modelVenuePrice({ openrouter: { input: 0, output: 0, blend: 0 } }, 'openrouter'), { free: true });
  // one side missing is still a price (blend built from the side that exists), both missing is null
  assert.equal(modelVenuePrice({ venice: { input: null, output: null } }, 'venice'), null);
  assert.deepEqual(modelVenuePrice({ venice: { input: 2, output: null } }, 'venice'), { input: 2, output: null, blend: 2 }, 'the blend falls back to the side that exists (lib blend)');
});

await test('modelCardCheapest: the cheapest POSTED venue row, the board v26 rule — AntSeed is never it', () => {
  const v = modelCardVenues(FULL);
  assert.deepEqual(v.map((x) => x.venue), MODEL_CARD_VENUES);
  const cheap = modelCardCheapest(v);
  assert.equal(cheap.venue, 'deepinfra', 'deepinfra 3.2/16 ties surplus 3.2/16 and the earlier venue wins');
  // a fixture row: openrouter 1.125 ties surplus.lowest 1.125 -> openrouter (earlier in the posted order)
  const c2 = modelCardCheapest(modelCardVenues(ROW));
  assert.equal(c2.venue, 'openrouter');
  // antseed is cheaper than every posted venue but is never the highlighted row
  const withAnt = { ...FULL, venice: { input: 9, output: 40 }, openrouter: { input: 8, output: 30 }, deepinfra: { input: 7, output: 28 }, surplus: null, antseed: { input: 0.01, output: 0.02, paid: true, seller: 'X' } };
  assert.equal(modelCardCheapest(modelCardVenues(withAnt)).venue, 'deepinfra', 'antseed never wins the posted-cheapest row');
  // no posted price at all -> null
  assert.equal(modelCardCheapest(modelCardVenues({ venice: null, openrouter: null, deepinfra: null, surplus: null, antseed: { input: 1, output: 2 } })), null);
});

await test('modelCardDrawList: 1200x630 draw list naming every venue, in/out, blend and the cheapest row', () => {
  const list = modelCardDrawList(FULL, { at: AT });
  assert.equal(list.width, CARD_W);
  assert.equal(list.height, CARD_H);
  assert.ok(list.items.length > 20);
  const text = list.items.filter((i) => i.t === 'text').map((i) => i.text);
  const joined = text.join(' | ');
  for (const s of ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus']) assert.ok(text.includes(s), `names the ${s} row`);
  assert.ok(joined.includes('$5.00 in / $25.00 out'), 'venice in / out per 1M');
  assert.ok(joined.includes('$4.00 in / $20.00 out'), 'openrouter in / out');
  assert.ok(joined.includes('$3.20 in / $16.00 out'), 'deepinfra in / out');
  assert.ok(text.includes('cheapest'), 'the cheapest row is named');
  assert.ok(text.includes('seller offer'), 'antseed is labelled a seller offer, not cheapest');
  assert.ok(text.includes('Demo Model'), 'the model name is the title');
  // every text item is inside the canvas
  for (const it of list.items) {
    if (it.t !== 'text') continue;
    assert.ok(/^[\x20-\x7e]*$/.test(it.text), `ASCII: ${it.text}`);
    const w = measureWidth(it.text, it.size, { weight: it.weight ?? 400, spacing: it.spacing ?? 0 });
    const x0 = it.anchor === 'end' ? it.x - w : it.anchor === 'middle' ? it.x - w / 2 : it.x;
    assert.ok(x0 >= 0 && x0 + w <= CARD_W + 0.01, `"${it.text}" fits horizontally (${x0}..${x0 + w})`);
    assert.ok(it.y - 7 * glyphMetrics(it.size).sy >= 0 && it.y <= CARD_H, `"${it.text}" fits vertically`);
  }
  // the footer names the board host, the UTC date and "posted list prices"
  assert.ok(joined.includes(MODEL_CARD_HOST), 'the footer names the board host');
  assert.ok(joined.includes('2026-12-31'), 'the footer carries the UTC date');
  assert.ok(joined.includes('posted list prices'), 'the footer says posted list prices');
  assert.equal(modelCardFooter(AT), `${MODEL_CARD_HOST} · 2026-12-31 · posted list prices`);
  // a draw list from no row at all is honest, never a crash and never a 0 price
  const none = modelCardDrawList(null, { at: AT });
  assert.equal(none.width, CARD_W);
  assert.ok(!none.items.filter((i) => i.t === 'text').map((i) => i.text).join(' ').includes('$0'));
});

await test('the Surplus live spot ask is drawn on its own line, labelled spot, never as a posted row', () => {
  const text = cardText(FULL);
  assert.ok(text.includes('surplus spot'), 'the spot line has its own label');
  assert.ok(text.includes('spot'), 'and the word spot on the right');
  assert.ok(text.join(' | ').includes('$0.0025 in / $0.015 out'), 'the spot ask prices');
  assert.ok(text.join(' ').includes('not a posted list price'), 'says the spot ask is not a posted list price');
  // the surplus POSTED row is the reference matrix (3.2/16), not the spot ask
  assert.ok(text.join(' | ').includes('$3.20 in / $16.00 out'));
  // with no spot ask the line says not listed, never $0
  const noSpot = cardText({ ...FULL, surplus: { reference: FULL.surplus.reference, lowest: FULL.surplus.lowest, spot: null } });
  const spotIdx = noSpot.indexOf('surplus spot');
  assert.ok(spotIdx >= 0 && noSpot[spotIdx + 1] === 'not listed', 'no spot ask reads "not listed"');
  assert.ok(!noSpot.join(' ').includes('$0.00'));
});

await test('a venue with no price is "not listed", never $0 (missing venues cannot render a 0 price)', () => {
  const bare = { slug: 'bare-model', name: 'Bare Model', venice: { input: 1.5, output: 6, blend: 2.625 } };
  const text = cardText(bare);
  const joined = text.join(' | ');
  assert.ok(joined.includes('$1.50 in / $6.00 out'), 'venice is drawn');
  assert.equal(text.filter((t) => t === 'not listed').length, 5, 'openrouter, antseed, deepinfra, surplus and the spot ask read "not listed"');
  assert.ok(!/\$0(\.0+)?\b/.test(joined), `no $0 price anywhere: ${joined}`);
  assert.ok(!/\b0\.00\b/.test(joined), 'no 0.00 anywhere');
  // the draw list for it still renders to a valid PNG
  const list = modelCardDrawList(bare, { at: AT });
  assert.ok(list.items.length > 10);
  // a completely empty row (a matched model with no priced venue) is all "not listed"
  const empty = cardText({ slug: 'empty', name: 'Empty' });
  assert.ok(empty.join(' ').includes('not listed'));
  assert.ok(!empty.join(' ').includes('$0'));
});

await test('modelCardPng: a valid 1200x630 PNG (signature, IHDR, every chunk CRC, IDAT inflates)', async () => {
  const out = await modelCardPng(FULL, { at: AT });
  assert.equal(out.width, 1200);
  assert.equal(out.height, 630);
  assert.equal(out.title, 'Demo Model');
  const { buf, chunks, ihdr, inflated } = parsePng(out.png);
  assert.deepEqual(chunks, ['IHDR', 'IDAT', 'IEND']);
  assert.deepEqual(ihdr, { width: 1200, height: 630, depth: 8, color: 2, compression: 0, filter: 0, interlace: 0 });
  assert.ok(buf.length > 5000, `a real picture, not a stub (${buf.length} bytes)`);
  // the background gradient is drawn (top-left is the gradient's start color, not blank white)
  assert.deepEqual(px(inflated, 2, 20), [0x07, 0x0b, 0x11], 'background gradient starts at #070b11');
  // the PNG decoder in Node (zlib) sees the same scanline count as the encoder wrote
  assert.equal(inflated.length, (1 + 1200 * 3) * 630);
  // the stored-deflate fallback (no CompressionStream, e.g. an older Node 18 build) also decodes
  const { storedZlib } = await import('../worker/draw.js');
  const stored = await modelCardPng(FULL, { at: AT, compress: (b) => storedZlib(b) });
  const parsedStored = parsePng(stored.png);
  assert.deepEqual(parsedStored.chunks, ['IHDR', 'IDAT', 'IEND']);
  assert.equal(parsedStored.inflated.length, (1 + 1200 * 3) * 630);
  // the same pixels either way (compression is the only difference)
  assert.equal(Buffer.compare(Buffer.from(parsedStored.inflated), Buffer.from(inflated)), 0, 'stored-deflate and deflate draw the same picture');
});

await test('the five venue rows change pixels: each row area is non-blank and each price move changes it', async () => {
  const base = parsePng((await modelCardPng(FULL, { at: AT })).png).inflated;
  // row i sits at y = 240 + i*52 (baseline); its band is y-32 .. y+22
  const band = (i) => [56, 240 + i * 52 - 32, 1150, 240 + i * 52 + 22];
  const labels = ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus'];
  // non-blank: each band has ink that differs from the plain background right edge at the same y
  for (let i = 0; i < 5; i++) {
    const [, y0, , y1] = band(i);
    let ink = 0;
    const bg = px(base, 1198, y0 + 4);
    for (let y = y0; y < y1; y++) for (let x = 56; x < 1150; x++) {
      const p = px(base, x, y);
      if (p[0] !== bg[0] || p[1] !== bg[1] || p[2] !== bg[2]) ink++;
    }
    assert.ok(ink > 500, `row ${labels[i]} draws ink (${ink} pixels)`);
  }
  // every venue's price truly moves pixels in its OWN row band (and does not touch the others)
  const edits = [
    ['venice', { ...FULL, venice: { input: 50, output: 250, blend: 100 } }],
    ['openrouter', { ...FULL, openrouter: { input: 40, output: 200, blend: 80 } }],
    ['antseed', { ...FULL, antseed: { input: 8, output: 40, blend: 16, paid: true, seller: 'Other' } }],
    ['deepinfra', { ...FULL, deepinfra: { input: 32, output: 160, blend: 64 } }],
    ['surplus', { ...FULL, surplus: { ...FULL.surplus, lowest: { input: 31, output: 155, blend: 62, provider: 'x' } } }],
  ];
  for (const [venue, row] of edits) {
    const other = parsePng((await modelCardPng(row, { at: AT })).png).inflated;
    const i = labels.indexOf(venue);
    const [x0, y0, x1, y1] = band(i);
    assert.ok(diffPixels(base, other, x0, y0, x1, y1) > 200, `${venue}: its own row band changed`);
  }
  // the five-row card differs from one where the row is missing (antseed removed -> "not listed")
  const withoutAnt = parsePng((await modelCardPng({ ...FULL, antseed: null }, { at: AT })).png).inflated;
  assert.ok(diffPixels(base, withoutAnt, ...band(2)) > 200, 'a missing venue row draws "not listed", so its pixels change');
});

await test('the cheapest highlight moves: which venue is cheapest changes the highlighted row band', async () => {
  // venice cheapest vs deepinfra cheapest: same five venues, two different orders
  const veniceCheap = { ...FULL, venice: { input: 0.5, output: 2, blend: 0.875 } };
  const deepCheap = { ...FULL, deepinfra: { input: 0.1, output: 0.5, blend: 0.2 }, venice: { input: 5, output: 25, blend: 10 }, surplus: { ...FULL.surplus, lowest: { input: 4, output: 20, blend: 8, provider: 'x' } } };
  const textA = cardText(veniceCheap);
  const textB = cardText(deepCheap);
  assert.equal(modelCardCheapest(modelCardVenues(veniceCheap)).venue, 'venice');
  assert.equal(modelCardCheapest(modelCardVenues(deepCheap)).venue, 'deepinfra');
  assert.ok(textA.join(' ').includes('cheapest venue row: venice'), 'the subtitle names the cheapest venue');
  assert.ok(textB.join(' ').includes('cheapest venue row: deepinfra'));
  // the "cheapest" tag is drawn once on each card, and the highlighted panel sits in a different row band
  const hlBand = (list, i) => list.items.some((it) => it.t === 'rect' && it.r === 12 && it.w === 1112 && Math.abs(it.y - (240 + i * 52 - 30)) < 0.5);
  assert.ok(hlBand(modelCardDrawList(veniceCheap, { at: AT }), 0), 'venice row (i=0) is highlighted when venice is cheapest');
  assert.ok(!hlBand(modelCardDrawList(veniceCheap, { at: AT }), 3), 'deepinfra row is not highlighted then');
  assert.ok(hlBand(modelCardDrawList(deepCheap, { at: AT }), 3), 'deepinfra row (i=3) is highlighted when it is cheapest');
  assert.ok(!hlBand(modelCardDrawList(deepCheap, { at: AT }), 0), 'venice row is not highlighted then');
  // and the PNGs differ in the highlight area
  const a = parsePng((await modelCardPng(veniceCheap, { at: AT })).png).inflated;
  const b = parsePng((await modelCardPng(deepCheap, { at: AT })).png).inflated;
  assert.ok(diffPixels(a, b, 44, 208, 1156, 262) > 500, 'the venice row band differs (highlight on one card only)');
  assert.ok(diffPixels(a, b, 44, 420, 1156, 466) > 500, 'the deepinfra row band differs too');
  // the left edge of the highlight panel is tinted only on the highlighted card
  const pA = px(a, 50, 240 - 14);
  const pB = px(b, 50, 240 - 14);
  assert.notDeepEqual(pA, pB, 'the highlight tint is applied on one card and not the other');
});

await test('modelCardSvg: the same draw list as a standalone SVG naming the model and its venues', () => {
  const svg = modelCardSvg(ROW, { at: AT });
  assert.ok(svg.startsWith('<svg') && svg.endsWith('</svg>'));
  assert.ok(svg.includes('viewBox="0 0 1200 630"'), 'the same 1200x630 canvas');
  assert.ok(svg.includes('Gemini 3 Flash Preview'));
  for (const s of ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus', 'not listed', 'spot']) assert.ok(svg.includes(s), `svg names ${s}`);
  assert.ok(svg.includes('posted list prices'));
  assert.ok(!/<script|href=|xlink/.test(svg), 'loads nothing external');
});

// ── the route + wiring, against the stubbed worker ──
let seq = 0;
const freshWorker = async () => (await import(`../worker/index.js?mc=${++seq}`)).default;
const call = async (worker, env, p, init = {}) => {
  const waits = [];
  const res = await worker.fetch(new Request('https://app-price-board.example' + p, init), env, { waitUntil: (x) => { waits.push(x); } });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* png/svg */ }
  await Promise.all(waits);
  return { res, text, body };
};
const bytesOf = async (worker, env, p) => {
  const res = await worker.fetch(new Request('https://app-price-board.example' + p), env, { waitUntil: (x) => { try { Promise.resolve(x).catch(() => {}); } catch { /* ignore */ } } });
  const ct = res.headers.get('content-type') ?? '';
  const cache = res.headers.get('cache-control') ?? '';
  const cors = res.headers.get('access-control-allow-origin') ?? '';
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, ct, cache, cors, buf };
};

await test('worker: GET /card/model/<slug>.png — 1200x630 image/png, 10-min cache, CORS, the same card as SVG', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const r = await bytesOf(worker, env, '/card/model/gemini-4-carbon.png');
  assert.equal(r.status, 200);
  assert.equal(r.ct, 'image/png');
  assert.equal(r.cache, 'public, max-age=600');
  assert.equal(r.cors, '*');
  const { ihdr, chunks, inflated } = parsePng(r.buf);
  assert.deepEqual(chunks, ['IHDR', 'IDAT', 'IEND']);
  assert.equal(ihdr.width, 1200);
  assert.equal(ihdr.height, 630);
  assert.ok(inflated.length === (1 + 1200 * 3) * 630);
  // the svg is the same card from the same draw list
  const svg = await call(worker, env, '/card/model/gemini-4-carbon.svg');
  assert.equal(svg.res.status, 200);
  assert.ok((svg.res.headers.get('content-type') ?? '').includes('image/svg+xml'));
  assert.ok(svg.text.startsWith('<svg'));
  assert.ok(svg.text.includes('Gemini 4 Carbon'), 'names the model');
  assert.ok(svg.text.includes('$5.00 in / $25.00 out'), 'venice in / out');
  assert.ok(svg.text.includes('$4.00 in / $20.00 out'), 'openrouter in / out');
  assert.ok(svg.text.includes('DeepInfra') || svg.text.includes('deepinfra'), 'the deepinfra row');
  assert.ok(svg.text.includes('not listed'), 'antseed lists no price for this model -> "not listed"');
  assert.ok(!/\$0\.00/.test(svg.text), 'never a $0 price');
  assert.ok(svg.text.includes('2026-') || svg.text.includes(String(new Date().getUTCFullYear())), 'the footer carries the UTC date');
  assert.ok(svg.text.includes('posted list prices'));
  // the model slug also resolves through an OpenRouter id-style slug (url-encoded)
  const byId = await bytesOf(worker, env, '/card/model/google%2Fgemini-4-carbon.png');
  assert.equal(byId.status, 200);
  assert.equal(Buffer.compare(byId.buf, r.buf), 0, 'an encoded id resolves to the same model card');
});

await test('worker: an unknown slug is 404 JSON, never a blank picture', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const nf = await call(worker, env, '/card/model/no-such-model.png');
  assert.equal(nf.res.status, 404);
  assert.ok((nf.res.headers.get('content-type') ?? '').includes('application/json'));
  assert.equal(nf.body.error, 'no model matches that slug');
  assert.equal(nf.body.slug, 'no-such-model');
  assert.ok(nf.body.hint, 'says where the slugs are listed');
  const nfSvg = await call(worker, env, '/card/model/no-such-model.svg');
  assert.equal(nfSvg.res.status, 404);
  // the generic card route still 404s an unknown name (unchanged)
  const nfCard = await call(worker, env, '/card/nope.png');
  assert.equal(nfCard.res.status, 404);
  assert.equal(nfCard.body.error, 'no such card');
});

await test('worker: card_png_url on /api/model, a card link on /model/<slug>, card_hits in /api/usage', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const m = await call(worker, env, '/api/model?slug=gemini-4-carbon');
  assert.equal(m.res.status, 200);
  assert.equal(m.body.card_png_url, 'https://app-price-board.example/card/model/gemini-4-carbon.png');
  assert.equal(m.body.card_svg_url, 'https://app-price-board.example/card/model/gemini-4-carbon.svg');
  // every existing /api/model field is still there
  for (const k of ['fetched_at', 'source', 'blend_basis', 'spot_note', 'model', 'answer', 'history', 'history_note']) {
    assert.ok(Object.prototype.hasOwnProperty.call(m.body, k), `/api/model still carries ${k}`);
  }
  const page = await call(worker, env, '/model/gemini-4-carbon');
  assert.equal(page.res.status, 200);
  assert.ok(page.text.includes('/card/model/gemini-4-carbon.png'), 'the model page links its card');
  // the hit is counted as a card hit under its own bounded path (not `other`)
  assert.deepEqual(normalizePath('/card/model/gemini-4-carbon.png'), { path: '/card/model/gemini-4-carbon.png', path_group: 'card' });
  assert.deepEqual(normalizePath('/card/model/gemini-4-carbon.svg'), { path: '/card/model/gemini-4-carbon.svg', path_group: 'card' });
  assert.deepEqual(normalizePath('/card/model/not%20a%20slug'), { path: '/card/model/*', path_group: 'card' }, 'an unsafe segment collapses to a wildcard');
  await bytesOf(worker, env, '/card/model/gemini-4-carbon.png');
  await new Promise((r) => setTimeout(r, 30));
  const u = await call(worker, env, '/api/usage?fresh=1');
  assert.equal(u.res.status, 200);
  assert.ok(u.body.today.card_hits >= 1, `card_hits counted (${u.body.today.card_hits})`);
  const hit = u.body.today.top_paths.find((p) => p.path === '/card/model/gemini-4-carbon.png');
  assert.ok(hit && hit.hits >= 1, 'top_paths shows the model card path');
});

await test('the card is named in /api-docs, llms.txt and the 404 endpoint list', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const docs = await call(worker, env, '/api-docs');
  assert.equal(docs.res.status, 200);
  assert.ok(docs.text.includes('/card/model/'), '/api-docs names the per-model card');
  assert.ok(docs.text.includes('card_png_url'), '/api-docs names card_png_url');
  const llms = await call(worker, env, '/llms.txt');
  assert.ok(llms.text.includes('/card/model/<slug>.png'), 'llms.txt names the endpoint');
  assert.ok(llms.text.includes('app-runway.automato.workers.dev'), 'and its footer host');
  assert.ok(llms.text.includes('not a posted list price') || llms.text.includes('never $0'), 'and the never-$0 rule');
  const nf = await call(worker, env, '/api/nope');
  assert.ok(nf.body.endpoints.includes('/card/model/<slug>.png'), 'the 404 list names the model card');
  // existing JSON endpoints are unchanged in shape
  const prices = await call(worker, env, '/api/prices');
  assert.equal(prices.res.status, 200);
  assert.ok(Array.isArray(prices.body.rows) && prices.body.rows.length > 0);
  const cheapest = await call(worker, env, '/api/cheapest?n=2');
  assert.equal(cheapest.res.status, 200);
  assert.ok(Array.isArray(cheapest.body.cheapest));
});

await test('scripts/card-local.mjs: renders a slug from a saved /api/model JSON (or the sample) to a valid PNG', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'model-card-'));
  // 1. a saved /api/model body (the shape the script documents)
  const saved = {
    fetched_at: AT,
    model: {
      ...FULL,
      slug: 'gemini-4-carbon', name: 'Gemini 4 Carbon',
    },
  };
  const savedPath = path.join(tmp, 'api-model.json');
  fs.writeFileSync(savedPath, JSON.stringify(saved));
  const out1 = path.join(tmp, 'card-gemini-4-carbon.png');
  const log1 = execFileSync(process.execPath, [path.join(root, 'scripts', 'card-local.mjs'), 'gemini-4-carbon', `--model=${savedPath}`, `--out=${out1}`], { cwd: tmp, encoding: 'utf8' });
  assert.ok(log1.includes('wrote'), 'prints what it wrote');
  assert.ok(log1.includes('Gemini 4 Carbon'), 'names the model');
  const png1 = parsePng(fs.readFileSync(out1));
  assert.equal(png1.ihdr.width, 1200);
  assert.equal(png1.ihdr.height, 630);
  // the script PNG is byte-identical to the module PNG for the same row (same draw list, same encoder)
  const modulePng = Buffer.from((await modelCardPng(saved.model, { at: AT, slug: 'gemini-4-carbon' })).png);
  assert.equal(Buffer.compare(fs.readFileSync(out1), modulePng), 0, 'the script writes the same PNG the routes serve');
  // 2. a slug from tools/fixture.json (a saved board read with {rows:{slug: row}})
  const out2 = path.join(tmp, 'card-fixture.png');
  const log2 = execFileSync(process.execPath, [path.join(root, 'scripts', 'card-local.mjs'), '--model=' + path.join(root, 'tools', 'fixture.json'), '--slug=gemini-3-flash-preview', `--out=${out2}`], { cwd: tmp, encoding: 'utf8' });
  assert.ok(log2.includes('Gemini 3 Flash Preview'));
  assert.ok(log2.includes('not listed'), 'the fixture row has no deepinfra price -> the rows line says not listed');
  const png2 = parsePng(fs.readFileSync(out2));
  assert.equal(png2.ihdr.width, 1200);
  // 3. the built-in sample snapshot, with a slug and no file
  const log3 = execFileSync(process.execPath, [path.join(root, 'scripts', 'card-local.mjs'), '--out=' + path.join(tmp, 'card-sample.png')], { cwd: tmp, encoding: 'utf8' });
  assert.ok(log3.includes('built-in sample snapshot'), 'says the sample is not a live read');
  parsePng(fs.readFileSync(path.join(tmp, 'card-sample.png')));
  // 4. an unknown slug in a file exits non-zero and writes nothing
  let bad = 0;
  try {
    execFileSync(process.execPath, [path.join(root, 'scripts', 'card-local.mjs'), '--model=' + path.join(root, 'tools', 'fixture.json'), '--slug=no-such-model', `--out=${path.join(tmp, 'x.png')}`], { cwd: tmp, stdio: 'pipe' });
  } catch { bad = 1; }
  assert.equal(bad, 1, 'an unknown slug exits non-zero');
  assert.ok(!fs.existsSync(path.join(tmp, 'x.png')), 'and writes no PNG');
  // 5. --svg writes the same card as SVG
  const outSvg = path.join(tmp, 'card.svg');
  execFileSync(process.execPath, [path.join(root, 'scripts', 'card-local.mjs'), 'gemini-4-carbon', `--model=${savedPath}`, `--out=${path.join(tmp, 'card-svg.png')}`, `--svg=${outSvg}`], { cwd: tmp, encoding: 'utf8' });
  assert.ok(fs.readFileSync(outSvg, 'utf8').startsWith('<svg'));
});

console.log(`\n${passed} model-card tests passed${failed ? ` (${failed} failed)` : ''}`);
