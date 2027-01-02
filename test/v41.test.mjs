// test/v41.test.mjs — price-board v41: the code-drawn finding card.
//
// GET /card/finding.svg and GET /card/finding.png render the day's named finding (the payload
// GET /api/finding serves, v33/v36/v39) as a 1200x630 picture, drawn in code — no image model, no
// fresh read: the model name, all five venues with input/output USD per 1M tokens (AntSeed clearly
// labelled "ask"), the cheapest posted list highlighted, the change line (which venue moved,
// from -> to) and the board URL app-runway.automato.workers.dev. Optional ?snapshot=YYYY-MM-DD or
// ?read_at=ISO (or ?day=) pins a stored snapshot — the same stored-snapshot logic as /api/finding:
// a pin that is not stored is 404 with available, a malformed pin is 400, no stored snapshot is
// 503 — never a card of zeros. A day with no pick draws its reasons.
//
// This file checks: the pure change line, the draw list (five venues, ask label, cheapest highlight,
// not listed, the footer host), the SVG and the PNG (signature + 1200x630), the no-pick card,
// parseFindingPin, the worker routes (pin by snapshot / read_at / day, 400/404/503, no upstream
// call), /api/finding carrying card_url / card_svg_url, the /finding page embedding the card, the
// MCP tool, and the docs wiring.

import assert from 'node:assert/strict';
import {
  findingCardDrawList, findingCardSvg, findingCardPng, findingCardChange, findingCardFooter,
  FINDING_CARD_NOTE, FINDING_CARD_RULE, MODEL_CARD_HOST,
} from '../worker/cards.js';
import {
  dailyFinding, parseFindingPin, FINDING_REASONS, FINDING_PRICING_RULE,
} from '../worker/finding.js';
import { MCP_TOOLS, BOARD_VERSION, mcpServerCardV1 } from '../worker/mcp.js';
import { fakeD1, stubFetch } from './verify-fixtures.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// A stored snapshot row: k, s, v (venice), o (openrouter), a (antseed ask), d (deepinfra),
// p (surplus posted list), x (surplus live spot ask — never used), f (free listing flag).
const row = (slug, v = null, o = null, a = null, d = null, p = null, x = null, f = 0) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x, f,
});
const snap = (day, rows, fetched_at = `${day}T05:00:00.000Z`) => ({ day, fetched_at, rows });

// The picked pair: on 12-30 DeepInfra listed gpt-4o-mini at $0.20 in, on 12-31 at $0.10 in — its own
// move takes the cheapest posted list from Surplus ($0.13) to DeepInfra ($0.10). AntSeed's ask
// ($0.12 in) is under the posted list and is never called a posted list price.
const pickedPair = () => ([
  snap('2026-12-30', [
    row('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.12, 0.24], [0.2, 0.8], [0.13, 0.52]),
    row('gemini-4-carbon', [1.25, 5], [1.25, 5], [1.1, 4.4], [0.98, 3.9], [0.98, 4.8]),
  ]),
  snap('2026-12-31', [
    row('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.12, 0.24], [0.1, 0.4], [0.13, 0.52]),
    row('gemini-4-carbon', [1.25, 5], [1.25, 5], [1.1, 4.4], [0.98, 3.9], [0.98, 4.8]),
  ]),
]);

// The no-pick pair: DeepInfra and Surplus are recorded for NO model on 12-30 and are cheaper on
// 12-31 — a venue appearing is not a price change (v39), so nothing is picked.
const noPickPair = () => ([
  snap('2026-12-30', [
    row('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.12, 0.24]),
    row('gemini-4-carbon', [1.25, 5], [1.25, 5], [1.1, 4.4]),
  ]),
  snap('2026-12-31', [
    row('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.12, 0.24], [0.1, 0.4], [0.1, 0.4]),
    row('gemini-4-carbon', [1.25, 5], [1.25, 5], [1.1, 4.4], [0.98, 3.9], [0.98, 4.8]),
  ]),
]);

const ORIGIN = 'https://app-price-board.example';
const findingFor = (snaps, day = null) => dailyFinding(snaps, { day, origin: ORIGIN, generatedAt: '2026-12-31T06:00:00.000Z' });
const textsOf = (list) => list.items.filter((i) => i.t === 'text').map((i) => i.text).join(' | ');

// ── 1. parseFindingPin: day | snapshot | read_at, and the errors ──
await test('parseFindingPin: day, snapshot (the same stored day) and read_at (an ISO instant) pin a read; a disagreement, a malformed day/snapshot or a bad read_at is an error', () => {
  assert.deepEqual(parseFindingPin({}), { day: null, read_at: null });
  assert.deepEqual(parseFindingPin({ day: '2026-12-31' }), { day: '2026-12-31', read_at: null });
  assert.deepEqual(parseFindingPin({ snapshot: '2026-12-31' }), { day: '2026-12-31', read_at: null }, 'snapshot is the same stored day as day');
  assert.deepEqual(parseFindingPin({ day: '2026-12-31', snapshot: '2026-12-31' }), { day: '2026-12-31', read_at: null }, 'the same day twice is fine');
  assert.deepEqual(parseFindingPin({ read_at: '2026-12-31T00:11:31.740Z' }), { day: null, read_at: '2026-12-31T00:11:31.740Z' });
  assert.deepEqual(parseFindingPin({ snapshot: '2026-12-31', read_at: '2026-12-31T05:00:00.000Z' }), { day: '2026-12-31', read_at: '2026-12-31T05:00:00.000Z' });
  // a malformed day keeps the v33 message; a malformed snapshot names snapshot
  assert.ok(/^day must be a UTC day as YYYY-MM-DD/.test(parseFindingPin({ day: 'nope' }).err));
  assert.ok(/^snapshot must be a UTC day as YYYY-MM-DD/.test(parseFindingPin({ snapshot: '31-12-2026' }).err));
  assert.ok(/disagree/.test(parseFindingPin({ day: '2026-12-30', snapshot: '2026-12-31' }).err));
  assert.ok(/read_at must be an ISO timestamp/.test(parseFindingPin({ read_at: 'yesterday' }).err));
  assert.ok(parseFindingPin({ snapshot: 'nope' }).extra.example.includes('/card/finding.png'));
});

// ── 2. the change line ──
await test('findingCardChange: the venue that moved, from -> to, with the signed pct; the output side when it moved too; never a fabricated move', () => {
  const both = findingCardChange({
    day: '2026-12-31',
    cheapest_posted_list: { venue: 'deepinfra', label: 'DeepInfra', input_usd: 0.1, output_usd: 0.3 },
    change: {
      vs_day: '2026-12-30',
      moved_venue: {
        venue: 'deepinfra', label: 'DeepInfra',
        input: { from: 0.2, to: 0.1, pct: -50, direction: 'cut' },
        output: { from: 0.8, to: 0.3, pct: -62.5, direction: 'cut' },
      },
    },
  });
  assert.equal(both.text, 'moved vs 2026-12-30: DeepInfra input $0.20 -> $0.10 (-50%), output $0.80 -> $0.30 (-62.5%)');
  assert.equal(both.color, '#f0b86e');
  const inOnly = findingCardChange({
    day: '2026-12-31',
    change: { vs_day: '2026-12-30', moved_venue: { venue: 'venice', label: 'Venice', input: { from: 0.15, to: 0.3, pct: 100 }, output: null } },
  });
  assert.equal(inOnly.text, 'moved vs 2026-12-30: Venice input $0.15 -> $0.30 (+100%)');
  // no moved venue but a previous cheapest posted list: the swap is still stated, not invented
  const swap = findingCardChange({
    day: '2026-12-31',
    cheapest_posted_list: { venue: 'deepinfra', label: 'DeepInfra', input_usd: 0.1 },
    change: { vs_day: '2026-12-30', moved_venue: null, previous_cheapest_posted_list: { venue: 'surplus', label: 'Surplus', input_usd: 0.13 } },
  });
  assert.equal(swap.text, 'cheapest posted list vs 2026-12-30: Surplus $0.13 -> DeepInfra $0.10');
  // no change block at all: honest, never a move
  const none = findingCardChange({ day: '2026-12-31', change: null });
  assert.ok(/no earlier stored day/.test(none.text), none.text);
  const flat = findingCardChange({ day: '2026-12-31', cheapest_posted_list: { venue: 'venice', label: 'Venice', input_usd: 0.15 }, change: { vs_day: '2026-12-30', moved_venue: null, previous_cheapest_posted_list: null } });
  assert.ok(/no venue repriced on both stored days/.test(flat.text), flat.text);
});

// ── 3. the draw list ──
await test('findingCardDrawList: the picked model, all five venues with in / out USD per 1M, AntSeed labelled ask, the cheapest posted list highlighted and tagged, the change line and the board URL', () => {
  const f = findingFor(pickedPair());
  assert.equal(f.pick.slug, 'gpt-4o-mini', JSON.stringify(f.pick));
  assert.equal(f.cheapest_posted_list.venue, 'deepinfra');
  assert.equal(f.change.moved_venue.venue, 'deepinfra');
  const list = findingCardDrawList(f);
  assert.equal(list.width, 1200);
  assert.equal(list.height, 630);
  assert.equal(list.title, 'gpt-4o-mini');
  const t = textsOf(list);
  // the model and the snapshot day
  assert.ok(t.includes('gpt-4o-mini'), 'the model name is the title');
  assert.ok(t.includes("the day's named finding - USD per 1M tokens - stored snapshot 2026-12-31"), t);
  // the claim band
  assert.ok(t.includes('cheapest posted list: DeepInfra $0.10 in / $0.40 out'), t);
  assert.ok(t.includes('no seller ask undercuts the posted list'), t);
  // all five venues, in board order, each with in / out
  for (const v of ['Venice', 'OpenRouter', 'AntSeed', 'DeepInfra', 'Surplus']) assert.ok(t.split(' | ').includes(v), `row label ${v}`);
  assert.ok(t.includes('$0.15 in / $0.60 out'), 'Venice and OpenRouter both post 0.15 / 0.60');
  assert.ok(t.includes('$0.12 in / $0.24 out'), 'AntSeed ask row');
  assert.ok(t.includes('$0.10 in / $0.40 out'), 'DeepInfra row');
  assert.ok(t.includes('$0.13 in / $0.52 out'), 'Surplus row');
  // the cheapest posted list is tagged cheapest, AntSeed is tagged ask, and AntSeed is never the cheapest posted list
  const tags = list.items.filter((i) => i.t === 'text' && (i.text === 'cheapest' || i.text === 'ask')).map((i) => i.text);
  assert.deepEqual(tags.sort(), ['ask', 'cheapest'], 'one cheapest tag and one ask tag');
  assert.ok(!/cheapest posted list: AntSeed/.test(t), 'AntSeed is never called the cheapest posted list');
  // the highlighted row is DeepInfra's
  const hl = list.items.filter((i) => i.t === 'rect' && i.stroke && i.opacity && i.w === 1112 && i.h === 42);
  assert.equal(hl.length, 1, 'exactly one venue row highlighted');
  assert.equal(hl[0].stroke, '#ff9bcb', 'the DeepInfra colour');
  // the change line
  assert.ok(t.includes('moved vs 2026-12-30: DeepInfra input $0.20 -> $0.10 (-50%), output $0.80 -> $0.40 (-50%)'), t);
  assert.equal(findingCardChange(f, { compact: true }).text, 'moved vs 2026-12-30: DeepInfra in $0.20 -> $0.10, out $0.80 -> $0.40');
  // the board URL in the footer, with the snapshot day and the ask note
  assert.ok(t.includes(MODEL_CARD_HOST) && t.includes('app-runway.automato.workers.dev'), 'the board URL is on the card');
  assert.ok(t.includes(FINDING_CARD_NOTE.replace(/·/g, '-')), 'the ask note is on the card');
  assert.ok(!/NaN|undefined|\$0\.00|\$0 in|\$0 out/.test(t), `no NaN, undefined or a $0 price: ${t}`);
  assert.equal(findingCardFooter(f), `${MODEL_CARD_HOST} · stored snapshot 2026-12-31 · posted list prices`);
});

await test('findingCardDrawList: a venue that does not list the model says "not listed" (never $0) and is never highlighted', () => {
  const snaps = pickedPair();
  // Surplus does not list gpt-4o-mini on either day
  snaps[0].rows[0] = row('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.12, 0.24], [0.2, 0.8]);
  snaps[1].rows[0] = row('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.12, 0.24], [0.1, 0.4]);
  const f = findingFor(snaps);
  assert.equal(f.pick.slug, 'gpt-4o-mini');
  const surplus = f.venues.find((v) => v.venue === 'surplus');
  assert.equal(surplus.listed, false);
  assert.equal(surplus.input_usd, null);
  const t = textsOf(findingCardDrawList(f));
  assert.ok(t.includes('not listed'), t);
  assert.ok(!/\$0\.00/.test(t), 'a missing price is never drawn as $0.00');
  assert.ok(t.includes('$0.10 in / $0.40 out'));
});

await test('findingCardDrawList: when AntSeed\'s ask undercuts the posted list the band says so and calls it an ask, never a posted list', () => {
  const snaps = pickedPair();
  // AntSeed's ask drops to $0.09 in on 12-31, under DeepInfra's $0.10 posted list
  snaps[1].rows[0] = row('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.09, 0.18], [0.1, 0.4], [0.13, 0.52]);
  const f = findingFor(snaps);
  assert.equal(f.pick.slug, 'gpt-4o-mini');
  assert.equal(f.cheapest_posted_list.venue, 'deepinfra', 'the posted list is still DeepInfra: AntSeed is never in it');
  assert.equal(f.cheapest_including_asks.venue, 'antseed');
  assert.equal(f.cheapest_including_asks.kind, 'ask');
  const t = textsOf(findingCardDrawList(f));
  assert.ok(t.includes('cheapest posted list: DeepInfra $0.10 in / $0.40 out'), t);
  assert.ok(t.includes("including AntSeed's seller ask: AntSeed $0.09 in / $0.18 out (ask, not a list price)"), t);
  assert.ok(!t.includes('cheapest posted list: AntSeed'), 'never called a posted list');
  const tags = findingCardDrawList(f).items.filter((i) => i.t === 'text' && (i.text === 'cheapest' || i.text === 'ask')).map((i) => i.text);
  assert.deepEqual(tags.sort(), ['ask', 'cheapest']);
});

// ── 4. the SVG and the PNG ──
await test('findingCardSvg / findingCardPng: one card, two backends — SVG text, and a real 1200x630 PNG from the 5x7 bitmap font (no image model)', async () => {
  const f = findingFor(pickedPair());
  const svg = findingCardSvg(f);
  assert.ok(svg.startsWith('<svg') && svg.includes('viewBox="0 0 1200 630"'));
  assert.ok(svg.includes('gpt-4o-mini'));
  assert.ok(svg.includes('app-runway.automato.workers.dev'));
  assert.ok(svg.includes('cheapest posted list: DeepInfra'));
  assert.ok(svg.includes('AntSeed'));
  assert.ok(svg.includes('ask'));
  assert.ok(!/NaN|undefined/.test(svg), 'no NaN or undefined in the SVG');
  const out = await findingCardPng(f);
  assert.equal(out.width, 1200);
  assert.equal(out.height, 630);
  assert.equal(out.title, 'gpt-4o-mini');
  const png = Buffer.from(out.png);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG signature');
  assert.equal(png.readUInt32BE(16), 1200, 'PNG IHDR width');
  assert.equal(png.readUInt32BE(20), 630, 'PNG IHDR height');
  assert.ok(png.length > 2000, 'a real image, not an empty canvas');
});

// ── 5. the no-pick card ──
await test('findingCardDrawList: a day with no pick draws the reasons and the rule — an honest card, never a fabricated change or a card of zeros', () => {
  const f = findingFor(noPickPair());
  assert.equal(f.pick, null);
  assert.equal(f.headline, null);
  assert.ok(f.reasons.includes('no_both_day_venue_cheapest_move'), JSON.stringify(f.reasons));
  const list = findingCardDrawList(f);
  const t = textsOf(list);
  assert.ok(t.includes("The day's finding"), 'title');
  assert.ok(t.includes('No named finding on 2026-12-31'), t);
  assert.ok(t.includes(FINDING_CARD_RULE), 'the picking rule is on the card');
  assert.ok(t.includes(FINDING_REASONS.no_both_day_venue_cheapest_move), t);
  assert.ok(!t.includes('cheapest posted list:'), 'no claim band on a no-pick card');
  assert.ok(!/NaN|undefined/.test(t), t);
  assert.ok(list.items.every((i) => i.t !== 'text' || !i.text.includes('moved vs')), 'never a move line');
  const svg = findingCardSvg(f);
  assert.ok(svg.startsWith('<svg') && svg.includes('No named finding on 2026-12-31'));
  // a null / missing finding still draws an honest card, never throws
  const empty = textsOf(findingCardDrawList(null));
  assert.ok(/No named finding on this stored day/.test(empty), empty);
  assert.ok(empty.includes('- no reason recorded'), empty);
});

// ── 6. the worker routes ──
const calls = stubFetch();
const worker = (await import('../worker/index.js?t=v41')).default;
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const get = async (p, opts = {}, e = { DB: fakeD1() }) => {
  const res = await worker.fetch(new Request(ORIGIN + p, opts), e, ctx);
  const buf = await res.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const ct = res.headers.get('content-type') ?? '';
  const text = ct.includes('image/png') ? '' : new TextDecoder().decode(bytes);
  let body = null;
  try { body = JSON.parse(text); } catch { /* html or png */ }
  return { status: res.status, ct, text, body, bytes, res };
};
const seedDb = (snaps) => {
  const db = fakeD1();
  for (const s of snaps) db.rows.set(s.day, { day: s.day, json: JSON.stringify(s), created_at: s.fetched_at });
  return db;
};
const envPicked = { DB: seedDb(pickedPair()) };
const envNone = { DB: seedDb(noPickPair()) };

await test('worker: GET /card/finding.svg and .png serve the card from the stored snapshot with NO upstream call; ?snapshot= and ?read_at= pin the same snapshot as /api/finding', async () => {
  const before = calls.length;
  const svg = await get('/card/finding.svg?snapshot=2026-12-31', {}, envPicked);
  assert.equal(svg.status, 200, svg.text.slice(0, 200));
  assert.ok(svg.ct.includes('image/svg+xml'));
  assert.ok(svg.res.headers.get('cache-control').includes('max-age=600'));
  assert.equal(svg.res.headers.get('access-control-allow-origin'), '*');
  assert.ok(svg.text.startsWith('<svg'));
  assert.ok(svg.text.includes('gpt-4o-mini'));
  assert.ok(svg.text.includes('cheapest posted list: DeepInfra'));
  assert.ok(svg.text.includes('app-runway.automato.workers.dev'));
  assert.ok(svg.text.includes('AntSeed'));
  assert.ok(!/NaN|undefined/.test(svg.text));
  // the PNG is a real 1200x630 PNG
  const png = await get('/card/finding.png?snapshot=2026-12-31', {}, envPicked);
  assert.equal(png.status, 200);
  assert.ok(png.ct.includes('image/png'));
  assert.deepEqual([...png.bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const dv = new DataView(png.bytes.buffer, png.bytes.byteOffset, png.bytes.byteLength);
  assert.equal(dv.getUint32(16), 1200);
  assert.equal(dv.getUint32(20), 630);
  assert.equal(calls.length, before, 'the card made NO upstream source call');
  // pinned by read_at: the 12-31 stored snapshot was read at 2026-12-31T05:00:00.000Z
  const byRead = await get('/card/finding.svg?read_at=2026-12-31T05:00:00.000Z', {}, envPicked);
  assert.equal(byRead.status, 200);
  assert.ok(byRead.text.includes('gpt-4o-mini') && byRead.text.includes('stored snapshot 2026-12-31'));
  // pinned by day (the /api/finding name) too
  const byDay = await get('/card/finding.svg?day=2026-12-31', {}, envPicked);
  assert.equal(byDay.status, 200);
  assert.equal(byDay.text, svg.text, 'day, snapshot and read_at all resolve the same stored snapshot card');
  // the earlier stored day is a no-pick day: its card says so, never a fabricated move
  const prev = await get('/card/finding.svg?snapshot=2026-12-30', {}, envPicked);
  assert.equal(prev.status, 200);
  assert.ok(prev.text.includes('No named finding on 2026-12-30'));
  assert.equal(calls.length, before, 'still no upstream source call');
});

await test('worker: the card is 404 for a pin that is not stored (with available), 400 for a malformed pin, 503 with no stored snapshot — never a card of zeros', async () => {
  const before = calls.length;
  const missDay = await get('/card/finding.svg?snapshot=2020-01-01', {}, envPicked);
  assert.equal(missDay.status, 404);
  assert.ok(missDay.ct.includes('application/json'));
  assert.ok(/no stored snapshot for day 2020-01-01/.test(missDay.body.error));
  assert.equal(missDay.body.unavailable, true);
  assert.ok(Array.isArray(missDay.body.available) && missDay.body.available.length === 2);
  assert.ok(missDay.body.available.some((a) => a.day === '2026-12-31' && a.read_at === '2026-12-31T05:00:00.000Z'));
  const missRead = await get('/card/finding.png?read_at=2020-01-01T00:00:00.000Z', {}, envPicked);
  assert.equal(missRead.status, 404);
  assert.ok(/no stored snapshot with read_at 2020-01-01T00:00:00.000Z/.test(missRead.body.error));
  // a day and a read_at that belong to different snapshots is 404, not a guess
  const cross = await get('/card/finding.svg?snapshot=2026-12-30&read_at=2026-12-31T05:00:00.000Z', {}, envPicked);
  assert.equal(cross.status, 404);
  assert.ok(/no stored snapshot for day 2026-12-30 with read_at/.test(cross.body.error));
  // malformed pins are 400
  for (const q of ['snapshot=nope', 'day=31-12-2026', 'read_at=yesterday', 'day=2026-12-30&snapshot=2026-12-31']) {
    const bad = await get(`/card/finding.svg?${q}`, {}, envPicked);
    assert.equal(bad.status, 400, q);
    assert.equal(bad.body.unavailable, true);
    assert.ok(bad.body.error.length > 0, q);
  }
  // no stored snapshot at all is 503
  const none = await get('/card/finding.svg', {}, { DB: fakeD1() });
  assert.equal(none.status, 503);
  assert.equal(none.body.unavailable, true);
  assert.ok(/no snapshot/i.test(none.body.error));
  const nonePng = await get('/card/finding.png', {}, { DB: fakeD1() });
  assert.equal(nonePng.status, 503);
  assert.equal(calls.length, before, 'no error path made an upstream source call');
});

await test('worker: GET /api/finding carries card_url / card_svg_url pinned to the snapshot day and read time it describes, and takes ?snapshot= and ?read_at= like ?day=', async () => {
  const r = await get('/api/finding?snapshot=2026-12-31', {}, envPicked);
  assert.equal(r.status, 200);
  assert.equal(r.body.day, '2026-12-31');
  assert.equal(r.body.read_at, '2026-12-31T05:00:00.000Z');
  assert.equal(r.body.pinned, true);
  assert.equal(r.body.pick.slug, 'gpt-4o-mini');
  assert.equal(r.body.card_url, `${ORIGIN}/card/finding.png?snapshot=2026-12-31&read_at=2026-12-31T05%3A00%3A00.000Z`);
  assert.equal(r.body.card_svg_url, `${ORIGIN}/card/finding.svg?snapshot=2026-12-31&read_at=2026-12-31T05%3A00%3A00.000Z`);
  assert.ok(/pinned: true/.test(r.body.pinned_note));
  // the same snapshot pinned by read_at alone gives the same payload (fetched_at aside)
  const byRead = await get('/api/finding?read_at=2026-12-31T05:00:00.000Z', {}, envPicked);
  assert.equal(byRead.status, 200);
  assert.equal(byRead.body.day, '2026-12-31');
  assert.equal(byRead.body.pick.slug, 'gpt-4o-mini');
  assert.equal(byRead.body.card_url, r.body.card_url);
  // a read_at that is not stored is 404 with available; a bad pin is 400
  const miss = await get('/api/finding?read_at=2020-01-01T00:00:00.000Z', {}, envPicked);
  assert.equal(miss.status, 404);
  assert.ok(Array.isArray(miss.body.available));
  const bad = await get('/api/finding?snapshot=nope', {}, envPicked);
  assert.equal(bad.status, 400);
  assert.ok(/snapshot must be a UTC day as YYYY-MM-DD/.test(bad.body.error));
  // the no-pick day carries the card urls too (a card of the reasons)
  const np = await get('/api/finding?snapshot=2026-12-31', {}, envNone);
  assert.equal(np.status, 200);
  assert.equal(np.body.pick, null);
  assert.ok(np.body.card_url.includes('/card/finding.png?snapshot=2026-12-31'));
  assert.ok(np.body.card_svg_url.includes('/card/finding.svg?snapshot=2026-12-31'));
});

await test('worker: the /finding page embeds the finding card (its img is /card/finding.png pinned to the snapshot) and links both formats and the model card', async () => {
  const r = await get('/finding?snapshot=2026-12-31', { headers: { accept: 'text/html' } }, envPicked);
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('text/html'));
  assert.ok(r.text.includes('<img src="/card/finding.png?snapshot=2026-12-31&amp;read_at=2026-12-31T05%3A00%3A00.000Z"'), 'the finding card is the embedded picture');
  assert.ok(r.text.includes('/card/finding.svg?snapshot=2026-12-31'), 'the SVG is linked');
  assert.ok(r.text.includes('/card/model/gpt-4o-mini.png'), 'the model card is still linked (v33)');
  assert.ok(r.text.includes('gpt-4o-mini'));
  // the no-pick page keeps its card link too, and renders
  const np = await get('/finding?snapshot=2026-12-31', { headers: { accept: 'text/html' } }, envNone);
  assert.equal(np.status, 200);
  assert.ok(np.text.includes('id="fd-nopick"'));
  assert.ok(np.text.includes('<img src="/card/finding.png?snapshot=2026-12-31&amp;read_at=2026-12-31T05%3A00%3A00.000Z"'), 'the no-pick page embeds the reasons card too');
});

// ── 7. the MCP tool ──
const mcpPost = async (body, e = envPicked) => {
  const res = await worker.fetch(new Request(ORIGIN + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), e, ctx);
  return { status: res.status, json: await res.json() };
};

await test('MCP: daily_finding takes snapshot and read_at, returns card_url / card_svg_url, and its description names the finding card', async () => {
  const tool = MCP_TOOLS.find((t) => t.name === 'daily_finding');
  assert.ok(tool);
  for (const k of ['day', 'snapshot', 'read_at']) assert.ok(k in tool.inputSchema.properties, `daily_finding has ${k}`);
  assert.ok(/card_url/.test(tool.description), 'the description names card_url');
  assert.ok(/\/card\/finding\.png/.test(tool.description), 'the description names /card/finding.png');
  assert.ok(/no image model/.test(tool.description), 'the description says the card needs no image model');
  const call = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'daily_finding', arguments: { snapshot: '2026-12-31' } } });
  assert.equal(call.json.result.isError, undefined, JSON.stringify(call.json).slice(0, 300));
  const p = JSON.parse(call.json.result.content[0].text);
  assert.equal(p.day, '2026-12-31');
  assert.equal(p.pick.slug, 'gpt-4o-mini');
  assert.ok(p.card_url.endsWith('/card/finding.png?snapshot=2026-12-31&read_at=2026-12-31T05%3A00%3A00.000Z'), p.card_url);
  assert.equal(p.card_url, `https://app-runway.automato.workers.dev/card/finding.png?snapshot=2026-12-31&read_at=2026-12-31T05%3A00%3A00.000Z`, 'the MCP card url uses the canonical board origin');
  assert.ok(p.card_svg_url.endsWith('/card/finding.svg?snapshot=2026-12-31&read_at=2026-12-31T05%3A00%3A00.000Z'), p.card_svg_url);
  const api = await get('/api/finding?snapshot=2026-12-31', {}, envPicked);
  assert.equal(p.card_url.split('/card/')[1], api.body.card_url.split('/card/')[1], 'same pinned card path');
  // pinned by read_at through the tool too
  const byRead = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'daily_finding', arguments: { read_at: '2026-12-31T05:00:00.000Z' } } });
  const pr = JSON.parse(byRead.json.result.content[0].text);
  assert.equal(pr.day, '2026-12-31');
  assert.equal(pr.card_url, p.card_url);
  // a pin that is not stored is an honest tool error, never zeros
  const miss = await mcpPost({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'daily_finding', arguments: { snapshot: '2020-01-01' } } });
  assert.equal(miss.json.result.isError, true);
  assert.ok(/no stored snapshot for day 2020-01-01/.test(miss.json.result.content[0].text));
});

// ── 8. docs wiring ──
await test('docs wiring: version 55.0.0 in package.json / BOARD_VERSION / the server card; /api-docs, /llms.txt, /mcp, /cards and the 404 endpoint list name /card/finding.png and the pin', async () => {
  assert.equal(PKG.version, '55.0.0');
  assert.equal(BOARD_VERSION, '55.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '55.0.0');
  assert.ok(PKG.scripts.test.includes('test/v41.test.mjs'), 'npm test runs this file');
  const docs = await get('/api-docs', { headers: { accept: 'text/html' } }, envPicked);
  assert.equal(docs.status, 200);
  for (const s of ['/card/finding.png', '/card/finding.svg', 'card_url', 'card_svg_url', 'snapshot=', 'read_at=', 'daily_finding {day?, snapshot?, read_at?}']) {
    assert.ok(docs.text.includes(s), `/api-docs names ${s}`);
  }
  const llms = await get('/llms.txt', {}, envPicked);
  assert.equal(llms.status, 200);
  for (const s of ['/card/finding.png', '/card/finding.svg', 'card_url', 'daily_finding {day?, snapshot?, read_at?}', 'no image model']) {
    assert.ok(llms.text.includes(s), `/llms.txt names ${s}`);
  }
  const mcpPage = await get('/mcp', { headers: { accept: 'text/html' } }, envPicked);
  assert.equal(mcpPage.status, 200);
  assert.ok(mcpPage.text.includes('/card/finding.png'), '/mcp names the finding card');
  assert.ok(mcpPage.text.includes('Tools (13)'), 'still 13 tools (the card is a route, not a new tool)');
  const cards = await get('/cards', { headers: { accept: 'text/html' } }, envPicked);
  assert.equal(cards.status, 200);
  assert.ok(cards.text.includes('/card/finding.svg') && cards.text.includes('/card/finding.png'), '/cards names the finding card');
  const nf = await get('/api/nope-nope', {}, envPicked);
  assert.equal(nf.status, 404);
  assert.ok(nf.body.endpoints.includes('/card/finding.png'));
  assert.ok(nf.body.endpoints.includes('/card/finding.svg'));
  assert.ok(nf.body.endpoints.includes('/api/finding?snapshot=<day>'));
  assert.ok(nf.body.endpoints.includes('/api/finding?read_at=<ISO>'));
  assert.ok(FINDING_PRICING_RULE.includes('AntSeed'));
  assert.ok(FINDING_CARD_NOTE.includes("one seller's ask"));
  assert.ok(FINDING_CARD_NOTE.includes('never $0'));
});

console.log(`\n${passed} passed${failed ? `, ${failed} failed` : ''}`);
if (failed > 0) process.exitCode = 1;
