#!/usr/bin/env node
// scripts/card-local.mjs — render one model's finding card to a PNG in the sandbox. No network.
//
//   node scripts/card-local.mjs gemini-4-carbon                        # built-in sample snapshot -> card-gemini-4-carbon.png
//   node scripts/card-local.mjs gemini-4-carbon --model=api-model.json # a saved GET /api/model body -> card-gemini-4-carbon.png
//   node scripts/card-local.mjs --model=api-model.json --slug=gemini-4-carbon --out=card.png
//   flags: --slug= --model= --out= --at=ISO --svg=out.svg --quiet
//
// It draws the SAME card the Worker serves at /card/model/<slug>.png: worker/cards.js
// modelCardDrawList -> worker/draw.js pngFromDrawList (the 5x7 bitmap font and the PNG encoder the
// brief card uses — no image model, no npm). Compression is the runtime's CompressionStream('deflate')
// (Node 18+ has it; the encoder falls back to stored deflate blocks without it), so the sandbox PNG
// and the Worker PNG are the same picture.
//
// The saved JSON can be any of: the body of GET /api/model?slug=<slug> ({model: {...}, fetched_at}),
// one model row, {rows: [...]} (the /api/prices body), or {rows: {<slug>: row}} (tools/fixture.json).
// With no --model and no file, a small built-in sample snapshot is used (clearly labelled, not a
// live read) so the script runs with nothing but a slug.
//
// After writing, it re-reads the file and checks the PNG signature, the 1200x630 IHDR, every chunk
// CRC and that the IDAT inflates to the expected scanline length.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { modelCardDrawList, modelCardPng, modelCardCheapest, modelCardVenues } from '../worker/cards.js';
import { drawListToSvg, PNG_SIGNATURE, crc32 } from '../worker/draw.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

// ── the built-in sample snapshot (NOT a live read: a shape-faithful model row for the five venues) ──
const SAMPLE_SNAPSHOT = {
  sample: true,
  note: 'built-in sample snapshot for scripts/card-local.mjs — a shape-faithful model row, not a live read. Pass --model=<saved /api/model json> for real numbers.',
  fetched_at: '2026-12-31T08:00:00.000Z',
  model: {
    slug: 'sample-model',
    name: 'Sample Model',
    matched: true,
    free: false,
    venice: { id: 'sample-model', input: 5, output: 25, blend: 10 },
    openrouter: { id: 'vendor/sample-model', input: 4, output: 20, blend: 8 },
    antseed: { input: 0.8, output: 4, blend: 1.6, seller: 'HallPass', sellers: 2, paid: true },
    deepinfra: { input: 3.2, output: 16, blend: 6.4, cache: 0.64 },
    surplus: {
      reference: { input: 5, output: 25, blend: 10, provider: 'venice' },
      lowest: { input: 3.2, output: 16, blend: 6.4, provider: 'deepinfra' },
      spot: { input: 0.0025, output: 0.015, blend: 0.005625, live_discount_pct: 99.9, spot_market: true, sellers_this_model: 93 },
    },
    cheapest: { source: 'surplus', input: 0.0025, output: 0.015, blend: 0.005625, spot: true },
    priciest: { source: 'venice', input: 5, output: 25, blend: 10, spot: false },
    gap_pct: 99.9,
  },
};

const opts = {};
const positional = [];
for (const a of process.argv.slice(2)) {
  if (a.startsWith('--')) {
    const i = a.indexOf('=');
    if (i === -1) opts[a.slice(2)] = 'true';
    else opts[a.slice(2, i)] = a.slice(i + 1);
  } else positional.push(a);
}
if (opts.help || opts.h === 'true') {
  console.log('usage: node scripts/card-local.mjs <slug> [--model=saved-api-model.json] [--out=card-<slug>.png] [--at=ISO] [--svg=out.svg] [--quiet]');
  process.exit(0);
}

const slugArg = opts.slug ?? positional[0] ?? null;
const modelFile = opts.model ?? positional[1] ?? null;

// ── load a row: from a saved JSON file, else the built-in sample snapshot ──
let payload = null;
let sourceNote = '';
if (modelFile) {
  const filePath = path.resolve(process.cwd(), modelFile);
  if (!fs.existsSync(filePath)) {
    console.error(`no such model JSON: ${filePath}`);
    process.exit(2);
  }
  payload = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  sourceNote = path.relative(process.cwd(), filePath) || filePath;
} else {
  payload = SAMPLE_SNAPSHOT;
  sourceNote = 'built-in sample snapshot (not a live read)';
}

const rowFrom = (p, slug) => {
  if (!p || typeof p !== 'object') return null;
  const want = String(slug ?? '').trim().toLowerCase();
  const same = (r) => Boolean(r && typeof r === 'object' && (!want || String(r.slug ?? '').toLowerCase() === want));
  if (p.model && same(p.model)) return p.model; // the body of GET /api/model?slug=<slug>
  if (Array.isArray(p.rows)) return p.rows.find(same) ?? null; // the body of GET /api/prices
  if (p.rows && typeof p.rows === 'object') {
    if (want && p.rows[want]) return p.rows[want];
    const hit = Object.values(p.rows).find(same);
    if (hit) return hit;
    return want ? null : (Object.values(p.rows)[0] ?? null); // tools/fixture.json shape
  }
  if (same(p)) return p; // a saved model row
  if (p.model && !want) return p.model;
  return null;
};

const row = rowFrom(payload, slugArg);
if (!row || typeof row !== 'object') {
  const have = payload?.model?.slug ? [payload.model.slug]
    : Array.isArray(payload?.rows) ? payload.rows.map((r) => r?.slug).filter(Boolean)
      : payload?.rows && typeof payload.rows === 'object' ? Object.keys(payload.rows)
        : payload?.slug ? [payload.slug] : [];
  console.error(`no model row${slugArg ? ` for slug ${slugArg}` : ''} in ${sourceNote}${have.length ? ` (models there: ${have.join(', ')})` : ''}`);
  if (!modelFile) console.error('the built-in sample snapshot holds one made-up row (sample-model) only; for real numbers save the row first: curl -s "https://app-runway.automato.workers.dev/api/model?slug=<slug>" > model.json, then add --model=model.json');
  process.exit(2);
}
// the card is drawn from the row; the file name follows the slug asked for (card-<slug>.png)
const fileSlug = String(slugArg ?? row.slug ?? 'model').toLowerCase();
const at = opts.at ?? payload?.fetched_at ?? row.fetched_at ?? null;
const outPath = path.resolve(process.cwd(), opts.out ?? `card-${fileSlug}.png`);

const rowSlug = String(row.slug ?? fileSlug);
const list = modelCardDrawList(row, { at, slug: rowSlug });
if (opts.svg) {
  const svgPath = path.resolve(process.cwd(), opts.svg);
  fs.mkdirSync(path.dirname(svgPath), { recursive: true });
  fs.writeFileSync(svgPath, drawListToSvg(list));
}

const out = await modelCardPng(row, { at, slug: rowSlug });
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, out.png);

// ── verify what was written ──
const bytes = fs.readFileSync(outPath);
const problems = [];
const sigOk = bytes.length >= 8 && Buffer.compare(bytes.subarray(0, 8), Buffer.from(PNG_SIGNATURE)) === 0;
if (!sigOk) problems.push('PNG signature is missing');
const W = bytes.length >= 24 ? bytes.readUInt32BE(16) : 0;
const H = bytes.length >= 24 ? bytes.readUInt32BE(20) : 0;
const depth = bytes[24];
const color = bytes[25];
if (W !== 1200 || H !== 630) problems.push(`IHDR says ${W}x${H}, expected 1200x630`);
if (depth !== 8 || color !== 2) problems.push(`bit depth ${depth} colour type ${color}, expected 8-bit RGB`);
const idat = [];
if (sigOk) {
  let off = 8;
  const order = [];
  while (off + 12 <= bytes.length) {
    const len = bytes.readUInt32BE(off);
    const type = bytes.toString('latin1', off + 4, off + 8);
    const want = bytes.readUInt32BE(off + 8 + len);
    const got = crc32(bytes, off + 4, off + 8 + len);
    if (want !== got) problems.push(`${type} chunk CRC mismatch`);
    order.push(type);
    if (type === 'IDAT') idat.push(bytes.subarray(off + 8, off + 8 + len));
    off += 12 + len;
    if (type === 'IEND') break;
  }
  if (off !== bytes.length) problems.push('trailing bytes after IEND');
  if (!order.includes('IHDR') || !order.includes('IDAT') || order[order.length - 1] !== 'IEND') problems.push(`chunk order ${order.join(',')}`);
  const inflated = zlib.inflateSync(Buffer.concat(idat));
  if (inflated.length !== (1 + 1200 * 3) * 630) problems.push(`IDAT inflates to ${inflated.length} bytes, expected ${(1 + 1200 * 3) * 630}`);
}

const venues = modelCardVenues(row);
const cheap = modelCardCheapest(venues);
const line = venues.map((v) => {
  if (!v.p) return `${v.label} not listed`;
  if (v.p.free) return `${v.label} free listing`;
  return `${v.label} $${v.p.input} in / $${v.p.output} out`;
}).join(' · ');

const rel = path.relative(process.cwd(), outPath) || outPath;
console.log(`wrote ${rel}: ${row.name ?? rowSlug} finding card, ${W}x${H} PNG, ${bytes.length} bytes, ${list.items.length} draw items, read ${at ?? 'undated'}`);
console.log(`rows: ${line}`);
console.log(`cheapest posted venue row: ${cheap ? `${cheap.venue} $${cheap.p.blend} blended` : 'none'}`);
console.log(`model row from ${sourceNote}`);
if (opts.svg) console.log(`svg: ${opts.svg}`);
if (problems.length) {
  for (const p of problems) console.error(`FAIL ${p}`);
  process.exit(1);
}
if (!opts.quiet) console.log('ok   PNG signature, 1200x630 IHDR, every chunk CRC, IDAT inflates to 1200x630 RGB scanlines');
