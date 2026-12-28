#!/usr/bin/env node
// tools/card.mjs — render one stat card to a PNG from the local fixture. No network.
//
//   node tools/card.mjs <name> <out.png> [slug]
//
// It reads tools/fixture.json (one board read saved locally: 2026-12-28T08:30Z, 141 matched
// models, median gap 72.3%, avg 71.1%), builds the same draw list the Worker builds
// (worker/cards.js cardDrawList) and encodes the PNG with Node's zlib.deflateSync — the Worker
// uses CompressionStream('deflate') instead; same draw list, same 1200x630 card.
//
// Examples:
//   node tools/card.mjs gaps public/card.png
//   node tools/card.mjs spread /tmp/spread.png gemini-3-flash-preview
//   node tools/card.mjs diem /tmp/diem.png

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { cardDrawList, CARD_NAMES, resolveCardName } from '../worker/cards.js';
import { pngFromDrawList } from '../worker/draw.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const [name, out, slugArg] = process.argv.slice(2);

if (!name || !out) {
  console.error(`usage: node tools/card.mjs <name> <out.png> [slug]\ncards: ${CARD_NAMES.join(', ')}`);
  process.exit(2);
}
const key = resolveCardName(name);
if (!key) {
  console.error(`no such card: ${name}\ncards: ${CARD_NAMES.join(', ')}`);
  process.exit(2);
}

const fixturePath = path.join(here, 'fixture.json');
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
const stats = fixture.stats ?? {};
const rows = fixture.rows ?? {};
let slug = slugArg ?? null;
let row = null;

if (key === 'spread') {
  if (!slug) slug = (stats.pricing?.biggest_gaps ?? [])[0]?.slug ?? null;
  row = slug ? rows[slug] ?? null : null;
  if (slug && !row) {
    console.error(`no row for slug ${slug} in tools/fixture.json (rows: ${Object.keys(rows).join(', ') || 'none'})`);
    process.exit(2);
  }
}

// a section the local snapshot does not carry renders as the honest empty state — say so
if (key === 'sources' && !stats.pricing?.source_wins) console.error('note: fixture has no pricing.source_wins — the sources card is drawn in its empty state');
if (key === 'cache' && !stats.cache_savings) console.error('note: fixture has no cache_savings — the cache card is drawn in its empty state');

const list = cardDrawList(name, stats, { at: stats.fetched_at ?? fixture.fetched_at ?? null, slug, row });
if (!list) {
  console.error(`no such card: ${name}`);
  process.exit(2);
}

const png = await pngFromDrawList(list, { compress: (bytes) => new Uint8Array(zlib.deflateSync(bytes, { level: 9 })) });
const dest = path.resolve(process.cwd(), out);
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, png);

const detail = key === 'gaps'
  ? ` — median gap ${stats.pricing?.median_gap_pct}% across ${stats.pricing?.gaps_compared} matched models, avg ${stats.pricing?.avg_gap_pct}%, biggest ${stats.pricing?.biggest_gaps?.[0]?.name} ${stats.pricing?.biggest_gaps?.[0]?.gap_pct}%`
  : key === 'spread' && row ? ` — ${row.name} (${slug})` : '';
console.log(`wrote ${out}${detail}`);
console.log(`${key} card: ${list.width}x${list.height}, ${png.length} bytes, ${list.items.length} draw items, read at ${stats.fetched_at ?? 'unknown'}`);
