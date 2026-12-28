#!/usr/bin/env node
// scripts/render-card.mjs — render one stat card to a static PNG from a JSON fixture. No network.
//
//   node scripts/render-card.mjs                            # tools/card-today.json -> card-today.png (project root)
//   node scripts/render-card.mjs <fixture.json> [out.png] [card]
//   node scripts/render-card.mjs --fixture=tools/fixture.json --card=spread --slug=gemini-3-flash-preview --out=/tmp/x.png
//   flags: --fixture= --out= --card= --slug= --at=ISO --svg=out.svg --quiet
//
// The fixture is JSON in the shape of tools/card-today.json:
//   {
//     "card": "gaps",                     // default card name (a 3rd positional or --card wins)
//     "at":   "2026-12-28T08:42:00Z",     // read time, drawn bottom-right as "2026-12-28 08:42 UTC"
//     "over": { "title": "...", "subtitle": "...", "foot": "..." },   // optional text overrides
//     "stats": { ... },                   // the board snapshot worker/cards.js takes (tools/fixture.json shape)
//     "rows": { "<slug>": { ... } }       // optional, for the spread card
//   }
//
// The card is laid out by the same worker/cards.js cardDrawList the Worker serves at /card/<name>.svg and
// /card/<name>.png, serialized by drawListToSvg, and rasterized + PNG-encoded by worker/draw.js
// pngFromDrawList (5x7 bitmap font, Node zlib deflate). After writing, the script re-reads the file and
// checks the PNG signature and the 1200x630 IHDR, and checks that no text crosses the card's right limit:
// 1144 px when the bottom-right date is drawn, 1150 px when it is not.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { cardDrawList, CARD_NAMES, resolveCardName } from '../worker/cards.js';
import {
  drawListToSvg, pngFromDrawList, PNG_SIGNATURE, CARD_W, CARD_H, measureWidth,
} from '../worker/draw.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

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
  console.log('usage: node scripts/render-card.mjs [fixture.json] [out.png] [card] [--fixture= --out= --card= --slug= --at= --svg= --quiet]');
  console.log(`cards: ${CARD_NAMES.join(', ')}`);
  process.exit(0);
}

const fixturePath = opts.fixture ? path.resolve(process.cwd(), opts.fixture)
  : positional[0] ? path.resolve(process.cwd(), positional[0])
    : path.join(root, 'tools', 'card-today.json');
const outPath = opts.out ? path.resolve(process.cwd(), opts.out)
  : positional[1] ? path.resolve(process.cwd(), positional[1])
    : path.join(root, 'card-today.png');

if (!fs.existsSync(fixturePath)) {
  console.error(`no such fixture: ${fixturePath}`);
  process.exit(2);
}
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
const stats = fixture.stats ?? fixture;
const rows = fixture.rows ?? {};

const nameArg = opts.card ?? positional[2] ?? fixture.card ?? 'gaps';
const key = resolveCardName(nameArg);
if (!key) {
  console.error(`no such card: ${nameArg}\ncards: ${CARD_NAMES.join(', ')}`);
  process.exit(2);
}
const at = opts.at ?? fixture.at ?? fixture.fetched_at ?? stats.fetched_at ?? null;

let slug = opts.slug ?? null;
let row = null;
if (key === 'spread') {
  if (!slug) slug = (stats.pricing?.biggest_gaps ?? [])[0]?.slug ?? null;
  row = slug ? rows[slug] ?? null : null;
  if (slug && !row) {
    console.error(`no row for slug ${slug} in ${path.basename(fixturePath)} (rows: ${Object.keys(rows).join(', ') || 'none'})`);
    process.exit(2);
  }
}

const list = cardDrawList(nameArg, stats, { at, row, slug, over: fixture.over ?? null });
if (!list) {
  console.error(`no such card: ${nameArg}`);
  process.exit(2);
}

// the same SVG the Worker serves at /card/<name>.svg (written alongside with --svg=<file>)
const svg = drawListToSvg(list);
if (opts.svg) {
  const svgPath = path.resolve(process.cwd(), opts.svg);
  fs.mkdirSync(path.dirname(svgPath), { recursive: true });
  fs.writeFileSync(svgPath, svg);
}

const png = await pngFromDrawList(list, { compress: (b) => new Uint8Array(zlib.deflateSync(b, { level: 9 })) });
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, png);

// ── verify what was written ──
const bytes = fs.readFileSync(outPath);
const sigOk = Buffer.from(bytes.subarray(0, 8)).toString('hex') === Buffer.from(PNG_SIGNATURE).toString('hex');
const width = bytes.length >= 24 ? bytes.readUInt32BE(16) : 0;
const height = bytes.length >= 24 ? bytes.readUInt32BE(20) : 0;
const depth = bytes.length >= 26 ? bytes[24] : 0;
const color = bytes.length >= 26 ? bytes[25] : 0;

// text fit: nothing may cross x=1144 (date at bottom right) or x=1150 (no date), in either backend's metric
const date = at ? `${String(at).replace('T', ' ').slice(0, 16)} UTC` : '';
const cap = date ? 1144 : 1150;
let worst = 0;
const over = [];
for (const it of list.items) {
  if (it.t !== 'text') continue;
  const w = measureWidth(it.text, it.size, { weight: it.weight ?? 400, spacing: it.spacing ?? 0 });
  const right = it.anchor === 'end' ? it.x : it.anchor === 'middle' ? it.x + w / 2 : it.x + w;
  worst = Math.max(worst, right);
  if (right > cap + 0.01) over.push(`"${it.text}" ends at ${right.toFixed(1)} > ${cap}`);
}

const problems = [];
if (!sigOk) problems.push('PNG signature is missing');
if (width !== CARD_W || height !== CARD_H) problems.push(`PNG is ${width}x${height}, expected ${CARD_W}x${CARD_H}`);
if (depth !== 8 || color !== 2) problems.push(`PNG is bit depth ${depth} colour type ${color}, expected 8-bit RGB`);
if (!svg.startsWith('<svg') || !svg.endsWith('</svg>')) problems.push('SVG did not serialize as a standalone <svg>');
if (over.length) problems.push(...over.map((o) => `text crosses the right limit: ${o}`));

const rel = path.relative(process.cwd(), outPath) || outPath;
const dateNote = date ? `date "${date}"` : 'no date';
console.log(`wrote ${rel}: ${key} card, ${width}x${height} PNG, ${bytes.length} bytes, ${list.items.length} draw items, ${dateNote}, max text right edge ${Math.round(worst)} px (limit ${cap})`);
if (problems.length) {
  for (const p of problems) console.error(`FAIL ${p}`);
  process.exit(1);
}
if (!opts.quiet) console.log(`ok   PNG signature, ${CARD_W}x${CARD_H} IHDR, every line ends inside x<=${cap} by both the SVG and bitmap metrics`);
