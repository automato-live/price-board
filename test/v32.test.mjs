// test/v32.test.mjs — v32: the venue leaderboard made recountable and honest about AntSeed, from
// Oki (#6390) and Ines (#6392) on New Eden.
//
//   1. GET /api/prices?snapshot=<day> or ?read_at=<ISO> serves the STORED day snapshot the
//      leaderboard ranked (same rows, one read_at, NO fresh source read); an absent snapshot is
//      404/503 with an explicit error, never a fresh read or zeros.
//   2. The leaderboard carries `snapshot: {day, read_at, snapshot_url}` pointing at that pinned URL.
//   3. The pricing rule is in the response and the /leaderboard page: Surplus is priced by
//      surplus.lowest (cheapest provider behind it), falling back to reference; AntSeed counts as a
//      venue but its row is ONE SELLER'S ASK, not a posted list price.
//   4. `tables: {all_venues, posted_list_only}` — the same leaderboard WITHOUT AntSeed (posted list
//      prices only: Venice, OpenRouter, DeepInfra, Surplus); top-level fields are unchanged.
//   5. A day snapshot stored before the `p` field gets that ONE field filled in once, so the stored
//      day can be ranked and pinned.

import assert from 'node:assert/strict';
import {
  LEADERBOARD_VENUES, LEADERBOARD_POSTED_LIST_VENUES, LEADERBOARD_PRICING_RULE, LEADERBOARD_NOTE,
  leaderboardBasis, venueLeaderboard, leaderboardSnapshotBlock, leaderboardPageHtml,
} from '../worker/leaderboard.js';
import { makeSnapshot, surplusPostedPair } from '../worker/lib.js';
import { BOARD_VERSION, MCP_TOOLS, mcpServerCardV1 } from '../worker/mcp.js';
import { fakeD1, stubFetch, VENICE, OPENROUTER, ANTSEED_PRICES, SURPLUS_PRICES, DEEPINFRA } from './verify-fixtures.mjs';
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

const row = (slug, v = null, o = null, a = null, d = null, p = null, x = null, f = 0) => ({ k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x, f });
const snap = (rows, extra = {}) => ({ day: '2026-12-31', fetched_at: '2026-12-31T12:00:00.000Z', rows, ...extra });

// ── 1. the pricing rule in the data: Surplus lowest → reference ──
await test('surplusPostedPair / makeSnapshot: Surplus is priced by surplus.lowest, falling back to surplus.reference; the spot ask never enters p', () => {
  assert.deepEqual(surplusPostedPair({ lowest: { input: 1, output: 2 }, reference: { input: 3, output: 4 } }), [1, 2], 'lowest wins when listed');
  assert.deepEqual(surplusPostedPair({ lowest: null, reference: { input: 3, output: 4 } }), [3, 4], 'falls back to reference');
  assert.equal(surplusPostedPair({ lowest: null, reference: null, spot: { input: 0.1, output: 0.2 } }), null, 'never the spot ask');
  assert.equal(surplusPostedPair(null), null);
  const board = {
    fetched_at: '2026-12-31T00:05:00.000Z',
    rows: [
      { key: 'm1', slug: 'm1', surplus: { lowest: { input: 1, output: 2 }, reference: { input: 3, output: 4 }, spot: { input: 0.5, output: 1 } } },
      { key: 'm2', slug: 'm2', surplus: { lowest: null, reference: { input: 3, output: 4 }, spot: null } },
      { key: 'm3', slug: 'm3', surplus: { lowest: null, reference: null, spot: { input: 0.5, output: 1 } } },
      { key: 'm4', slug: 'm4', antseed: { input: 0.2, output: 0.4, paid: true }, free: false },
    ],
  };
  const s = makeSnapshot(board, '2026-12-31');
  const byK = Object.fromEntries(s.rows.map((r) => [r.k, r]));
  assert.deepEqual(byK.m1.p, [1, 2], 'snapshot p = surplus.lowest');
  assert.deepEqual(byK.m2.p, [3, 4], 'snapshot p falls back to surplus.reference');
  assert.equal(byK.m3.p, null, 'no lowest and no reference: no Surplus posted price (never the spot ask)');
  assert.deepEqual(byK.m3.x, [0.5, 1], 'the spot ask is stored separately as x');
  assert.deepEqual(byK.m4.a, [0.2, 0.4], 'a = AntSeed one seller\'s ask');
});

// ── 2. the pricing rule in the response ──
await test('LEADERBOARD_PRICING_RULE / note: Surplus = surplus.lowest falling back to reference; AntSeed counts as a venue but its row is one seller\'s ask', () => {
  assert.ok(/surplus\.lowest/.test(LEADERBOARD_PRICING_RULE.surplus) && /surplus\.reference/.test(LEADERBOARD_PRICING_RULE.surplus), 'surplus rule names lowest and the reference fallback');
  assert.ok(/one seller'?s ask/i.test(LEADERBOARD_PRICING_RULE.antseed) && /not a posted list price/i.test(LEADERBOARD_PRICING_RULE.antseed), 'antseed rule says one seller\'s ask');
  assert.ok(/surplus\.lowest/.test(LEADERBOARD_NOTE) && /reference/.test(LEADERBOARD_NOTE));
  assert.ok(/one seller'?s ask/i.test(LEADERBOARD_NOTE) && /posted_list_only/.test(LEADERBOARD_NOTE));
  const lb = venueLeaderboard(snap([row('m', [1, 1], [2, 2], [0.5, 0.5])]));
  // v34: the payload's pricing_rule is the static rule PLUS the computed surplus_lowest_below_reference
  // count; the static rule strings themselves are unchanged.
  const { surplus_lowest_below_reference: sbr, ...staticRule } = lb.pricing_rule;
  assert.deepEqual(staticRule, LEADERBOARD_PRICING_RULE, 'the rule rides in the payload');
  assert.ok(sbr && typeof sbr === 'object' && sbr.recorded === false, 'a snapshot without pl/pr rows reports the count as not recorded, never 0');
  assert.ok(/surplus\.lowest/.test(lb.note) && /AntSeed/.test(lb.note));
});

// ── 3. tables: all_venues and posted_list_only (no AntSeed) ──
await test('tables: posted_list_only leaves AntSeed out and ranks the four posted-list venues only; top-level fields are unchanged (all five venues)', () => {
  const rows = [
    row('m-cheap-antseed', [2, 4], [3, 6], [0.1, 0.2], [4, 8], [1, 2]), // antseed cheapest; posted-list cheapest = surplus 1/2
    row('m-venice', [1, 1], [5, 5], [0.2, 0.2], [6, 6], [2, 2]),       // venice cheapest everywhere
    row('m-antseed-only', null, null, [0.1, 0.1], [5, 5], null),        // only 2 venues, one of them AntSeed -> out of posted_list_only
  ];
  const lb = venueLeaderboard(snap(rows), { generatedAt: '2026-12-31T12:00:00.000Z' });
  assert.ok(lb.tables && lb.tables.all_venues && lb.tables.posted_list_only);
  // top-level unchanged: all five venues, the v30 table
  assert.deepEqual(lb.venues.map((v) => v.venue).sort(), [...LEADERBOARD_VENUES].sort());
  assert.equal(lb.models_compared, lb.tables.all_venues.models_compared);
  assert.deepEqual(lb.venues, lb.tables.all_venues.venues, 'tables.all_venues mirrors the top-level venues');
  assert.deepEqual(lb.bases, lb.tables.all_venues.bases);
  // posted_list_only: four venues, no antseed anywhere
  const pl = lb.tables.posted_list_only;
  assert.equal(pl.table, 'posted_list_only');
  assert.deepEqual(pl.venues_included, LEADERBOARD_POSTED_LIST_VENUES);
  assert.deepEqual(pl.venues_excluded, ['antseed']);
  assert.equal(pl.venues.some((v) => v.venue === 'antseed'), false, 'AntSeed is not a venue of the posted-list-only table');
  assert.equal(pl.venues.length, 4);
  assert.equal(pl.min_venues, 2);
  assert.equal(pl.min_venues_requested, 2);
  assert.equal(pl.available, true);
  // m-antseed-only has 1 posted-list venue (deepinfra) -> less than min_venues 2 -> excluded
  assert.equal(pl.models_compared, 2, 'only the two models with 2+ posted-list venues are compared');
  assert.equal(pl.bases.input.models_compared, 2);
  assert.equal(lb.models_compared, 3, 'all_venues compares all three (the AntSeed row counted there)');
  // the winner differs: in all_venues antseed is cheapest on all three models (0.1, 0.2, 0.1); without
  // AntSeed, surplus is cheapest on m-cheap-antseed (1) and venice on m-venice (1)
  const allWins = lb.bases.input.venues.find((v) => v.venue === 'antseed');
  assert.equal(allWins.cheapest_count, 3);
  assert.equal(allWins.share_cheapest_pct, 100);
  const plVen = Object.fromEntries(pl.bases.input.venues.map((v) => [v.venue, v]));
  assert.equal(plVen.surplus.cheapest_count, 1, 'surplus wins m-cheap-antseed once AntSeed is out');
  assert.equal(plVen.venice.cheapest_count, 1, 'venice wins m-venice');
  assert.equal(plVen.openrouter.cheapest_count, 0);
  assert.equal(plVen.surplus.models_listed, 2);
  assert.equal(plVen.surplus.share_cheapest_pct, 50);
});

await test('tables: posted_list_only share is over the posted-list venues; min_venues is clamped to the four venues it has (min_venues=5)', () => {
  const rows = [
    row('m1', [1, 1], [2, 2], [0.1, 0.1], [3, 3], [4, 4]),
    row('m2', [2, 2], [1, 1], [0.1, 0.1], [3, 3], [4, 4]),
  ];
  const lb = venueLeaderboard(snap(rows));
  const pl = lb.tables.posted_list_only;
  assert.equal(pl.min_venues, 2);
  const ven = Object.fromEntries(pl.bases.input.venues.map((v) => [v.venue, v]));
  assert.equal(ven.venice.cheapest_count, 1);
  assert.equal(ven.openrouter.cheapest_count, 1);
  // min_venues 5: all_venues compares nothing -> the all_venues table errors 503; min_venues=4 stays valid everywhere
  const at4 = venueLeaderboard(snap(rows), { minVenues: 4 });
  assert.equal(at4.tables.posted_list_only.min_venues, 4);
  assert.equal(at4.tables.posted_list_only.min_venues_requested, 4);
  assert.equal(at4.models_compared, 2);
  const at3 = venueLeaderboard(snap([row('m1', [1, 1], [2, 2], [0.1, 0.1], [3, 3])]), { minVenues: 3 });
  assert.equal(at3.tables.posted_list_only.min_venues, 3);
  // when the posted table has no comparable model it says so instead of breaking the payload: each
  // model is listed on one posted venue + AntSeed (2 venues for all_venues, 1 for posted_list_only)
  const noPosted = venueLeaderboard(snap([row('a', [1, 1], null, [0.1, 0.1]), row('b', null, [2, 2], [0.2, 0.2])]), { minVenues: 2 });
  assert.equal(noPosted.error, undefined, 'the all_venues table still answers 200');
  assert.equal(noPosted.models_compared, 2);
  const pt = noPosted.tables.posted_list_only;
  assert.equal(pt.available, false);
  assert.equal(pt.models_compared, 0);
  assert.ok(/no comparable model without AntSeed/.test(pt.note), pt.note);
  // min_venues 5 on the five-venue table: posted_list_only clamps to 4 and still compares the 5-venue rows
  const rows4 = [row('m1', [1, 1], [2, 2], [0.1, 0.1], [3, 3], [4, 4]), row('m2', [2, 2], [1, 1], [0.1, 0.1], [3, 3], [4, 4])];
  const at5 = venueLeaderboard(snap(rows4), { minVenues: 5 });
  assert.equal(at5.models_compared, 2);
  assert.equal(at5.tables.posted_list_only.min_venues, 4);
  assert.equal(at5.tables.posted_list_only.min_venues_requested, 5);
  assert.equal(at5.tables.posted_list_only.models_compared, 2);
  const twoWithAnt = venueLeaderboard(snap([row('a', null, null, [0.1, 0.1], null), row('b', null, null, [0.1, 0.1], null)]), { minVenues: 2 });
  assert.ok(twoWithAnt.error, 'no model has 2 of the five venues -> the whole payload is the 503 error, never zeros');
  assert.equal(twoWithAnt.venues, undefined);
});

// ── 4. the snapshot block and the pinned URL ──
await test('venueLeaderboard: snapshot block {day, read_at, snapshot_url} points at the pinned /api/prices URL with read_at', () => {
  const s = snap([row('m', [1, 1], [2, 2])], { fetched_at: '2026-12-31T05:00:00.000Z' });
  const lb = venueLeaderboard(s, { origin: 'https://board.example' });
  assert.ok(lb.snapshot, 'snapshot block present');
  assert.equal(lb.snapshot.day, '2026-12-31');
  assert.equal(lb.snapshot.read_at, '2026-12-31T05:00:00.000Z');
  assert.equal(lb.snapshot.stored, true);
  assert.equal(lb.snapshot.rows, 1);
  const u = new URL(lb.snapshot.snapshot_url);
  assert.equal(u.origin + u.pathname, 'https://board.example/api/prices');
  assert.equal(u.searchParams.get('snapshot'), '2026-12-31');
  assert.equal(u.searchParams.get('read_at'), '2026-12-31T05:00:00.000Z');
  // leaderboardSnapshotBlock is the same builder
  const b = leaderboardSnapshotBlock(s, { origin: 'https://board.example' });
  assert.deepEqual(b, lb.snapshot);
  // no origin: a path-only URL (still a usable pinned URL on the same host)
  const rel = venueLeaderboard(s);
  assert.equal(rel.snapshot.snapshot_url, '/api/prices?snapshot=2026-12-31&read_at=2026-12-31T05%3A00%3A00.000Z');
});

// ── 5. the page ──
await test('leaderboardPageHtml: prints the pricing rule, the posted-list-only table, and the pinned recount link', () => {
  const rows = [
    row('m1', [1, 1], [2, 2], [0.1, 0.1], [3, 3], [4, 4]),
    row('m2', [2, 2], [1, 1], [0.1, 0.1], [3, 3], [4, 4]),
  ];
  const lb = venueLeaderboard(snap(rows), { generatedAt: '2026-12-31T12:00:00.000Z', origin: 'https://board.example' });
  const page = leaderboardPageHtml({ lb, origin: 'https://board.example', fetchedAt: lb.read_at });
  assert.ok(page.includes('id="pricing-rule"'), 'pricing rule section');
  assert.ok(page.includes('surplus.lowest') && page.includes('surplus.reference'), 'the Surplus rule on the page');
  assert.ok(/one seller'?s ask/i.test(page) && /not a posted list price/i.test(page), 'the AntSeed rule on the page');
  assert.ok(page.includes('id="posted-list-only"'), 'posted-list-only table section');
  assert.ok(page.includes('id="posted-input"') && page.includes('id="posted-output"'), 'both bases of the posted-list-only table');
  assert.ok(page.includes('/api/prices?snapshot=2026-12-31'), 'the pinned recount link');
  assert.ok(page.includes('id="basis-input"') && page.includes('id="basis-output"'), 'the five-venue table is still there');
  assert.ok(!/NaN|undefined/.test(page), 'no NaN or undefined');
  const bad = leaderboardPageHtml({ lb: { error: 'no comparable model: none', status: 503 }, fetchedAt: 'x' });
  assert.ok(bad.includes('id="unavailable"') && !bad.includes('id="posted-list-only"'));
});

// ── the worker routes ──
const ORIGIN = 'https://app-price-board.example';
const calls = stubFetch();
const worker = (await import('../worker/index.js?t=v32')).default;
const env = { DB: fakeD1() };
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const get = async (p, opts = {}, e = env) => {
  const res = await worker.fetch(new Request(ORIGIN + p, opts), e, ctx);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, ct: res.headers.get('content-type') ?? '', text, body, res };
};
const mcpPost = async (w, e, body) => {
  const res = await w.fetch(new Request(ORIGIN + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), e, ctx);
  return { status: res.status, json: await res.json() };
};

await test('worker: /api/leaderboard carries snapshot {day, read_at, snapshot_url}, tables and pricing_rule; its snapshot_url serves the exact stored rows with one read_at and NO fresh source read', async () => {
  const r = await get('/api/leaderboard');
  assert.equal(r.status, 200);
  const b = r.body;
  assert.ok(b.snapshot && b.snapshot.day && b.snapshot.read_at && b.snapshot.snapshot_url, 'snapshot block');
  assert.equal(b.snapshot.read_at, b.read_at, 'the snapshot read_at is the leaderboard read_at');
  assert.equal(b.snapshot.day, b.snapshot_day);
  assert.equal(new URL(b.snapshot.snapshot_url).origin, ORIGIN, 'absolute pinned URL on this host');
  assert.ok(b.tables && b.tables.all_venues && b.tables.posted_list_only, 'two tables');
  assert.deepEqual(b.tables.posted_list_only.venues_excluded, ['antseed']);
  assert.ok(b.tables.posted_list_only.venues.every((v) => v.venue !== 'antseed'));
  assert.ok(b.pricing_rule && /surplus\.lowest/.test(b.pricing_rule.surplus));
  assert.equal(b.venues.length, 5, 'the top-level venues are still the five');
  // fetch the pinned URL: no upstream fetch at all (route handled ahead of the /api/ catch-all)
  const u = new URL(b.snapshot.snapshot_url);
  const before = calls.length;
  const pin = await get(u.pathname + u.search);
  assert.equal(calls.length, before, 'the pinned read made no upstream source call');
  assert.equal(pin.status, 200);
  assert.ok(pin.ct.includes('application/json'));
  const p = pin.body;
  assert.equal(p.pinned, true);
  assert.equal(p.read_at, b.snapshot.read_at, 'same read_at as the leaderboard');
  assert.equal(p.fetched_at, p.read_at, 'one read_at: fetched_at is the snapshot read, not now');
  assert.equal(p.snapshot_day, b.snapshot.day);
  assert.equal(p.snapshot.day, b.snapshot.day);
  assert.equal(p.requested_by, 'snapshot');
  assert.ok(Array.isArray(p.snapshot_rows) && p.snapshot_rows.length > 0, 'the stored snapshot rows');
  assert.ok(p.snapshot_rows.every((r) => 'k' in r && 'v' in r && 'o' in r && 'a' in r && 'd' in r && 'p' in r && 'x' in r && 'f' in r), 'rows are the stored compact matrix (k,s,v,o,a,d,p,x,f)');
  assert.ok(Array.isArray(p.rows) && p.rows.length > 0);
  assert.ok(Array.isArray(p.free_rows));
  assert.equal(p.rows.length + p.free_rows.length, p.snapshot_rows.length, 'rows + free_rows = every stored row');
  for (const r2 of p.rows) {
    assert.ok(r2.posted && 'venice' in r2.posted && 'openrouter' in r2.posted && 'antseed' in r2.posted && 'deepinfra' in r2.posted && 'surplus' in r2.posted, 'each row expands the five posted pairs');
  }
  assert.ok(p.row_keys && /surplus\.lowest/.test(p.row_keys.p), 'row key legend names the Surplus rule');
  assert.ok(p.pricing_rule && /one seller'?s ask/i.test(p.pricing_rule.antseed));
  assert.equal(p.read_at_by_source, null, 'a stored snapshot has ONE read_at, not per-source read times');
  // recount the leaderboard from the pinned rows: same result as /api/leaderboard
  const recount = leaderboardBasis(p.snapshot_rows, 'input', 2);
  assert.deepEqual(recount.venues, b.bases.input.venues, 'a checker recounts the exact matrix ranked from the pinned payload');
});

await test('worker: /api/prices?read_at=<ISO> pins the same snapshot; an exact p value is the stored snapshot\'s, not a fresh read', async () => {
  const lb = (await get('/api/leaderboard')).body;
  const r = await get('/api/prices?read_at=' + encodeURIComponent(lb.snapshot.read_at));
  assert.equal(r.status, 200);
  assert.equal(r.body.pinned, true);
  assert.equal(r.body.requested_by, 'read_at');
  assert.equal(r.body.read_at, lb.snapshot.read_at);
  assert.equal(r.body.snapshot.day, lb.snapshot.day);
});

await test('worker: an absent snapshot is 404 with an explicit error and no rows (never a fresh read or zeros); a malformed one is 400', async () => {
  const before = calls.length;
  const r = await get('/api/prices?snapshot=1999-01-01');
  assert.equal(r.status, 404);
  assert.equal(calls.length, before, 'no upstream fetch for an absent snapshot');
  assert.ok(/no stored snapshot for day 1999-01-01/.test(r.body.error), r.body.error);
  assert.equal(r.body.rows, undefined);
  assert.equal(r.body.snapshot_rows, undefined);
  assert.equal(r.body.unavailable, true);
  assert.ok(Array.isArray(r.body.available) && r.body.available.some((a) => a.day === r.body.available[0].day), 'lists the readable days');
  const r2 = await get('/api/prices?read_at=1999-01-01T00:00:00.000Z');
  assert.equal(r2.status, 404);
  assert.ok(/no stored snapshot with read_at/.test(r2.body.error));
  assert.equal(r2.body.rows, undefined);
  const r3 = await get('/api/prices?read_at=' + encodeURIComponent('2000-01-01T00:00:00.000Z'));
  assert.equal(r3.status, 404);
  // malformed
  const bad = await get('/api/prices?snapshot=not-a-day');
  assert.equal(bad.status, 400);
  assert.ok(/snapshot must be a UTC day/.test(bad.body.error));
  const bad2 = await get('/api/prices?read_at=nope');
  assert.equal(bad2.status, 400);
  assert.ok(/read_at must be an ISO timestamp/.test(bad2.body.error));
  // snapshot day that exists but a read_at that is not that snapshot's read_at -> 404, not a fallback
  const lb = (await get('/api/leaderboard')).body;
  const mis = await get(`/api/prices?snapshot=${lb.snapshot_day}&read_at=${encodeURIComponent('2020-01-01T00:00:00.000Z')}`);
  assert.equal(mis.status, 404);
  assert.ok(/no stored snapshot for day/.test(mis.body.error));
});

await test('worker: /api/prices?snapshot=<day> with an unreadable snapshots table is 503 {"error"}, never zeros', async () => {
  const inner = fakeD1();
  const broken = {
    prepare(sql) {
      if (/^\s*SELECT/i.test(sql) && /snapshots/i.test(sql)) throw new Error('D1 snapshots unreadable');
      return inner.prepare(sql);
    },
  };
  const w = (await import('../worker/index.js?t=v32-503')).default;
  const e = { DB: broken };
  const r = await w.fetch(new Request(ORIGIN + '/api/prices?snapshot=2026-12-31'), e, ctx);
  assert.equal(r.status, 503);
  const b = await r.json();
  assert.ok(/stored snapshots could not be read/i.test(b.error), b.error);
  assert.equal(b.rows, undefined);
  // and the leaderboard is the usual honest 503 too
  const l = await w.fetch(new Request(ORIGIN + '/api/leaderboard'), e, ctx);
  assert.equal(l.status, 503);
  assert.equal((await l.json()).unavailable, true);
});

await test('worker: a day snapshot stored before the p field gets that one field filled in once, so the stored day is ranked and pinned', async () => {
  const db = fakeD1();
  const e = { DB: db };
  const w = (await import('../worker/index.js?t=v32-fill')).default;
  const today = new Date().toISOString().slice(0, 10);
  // a v29-shaped stored day: rows with v/o/a/d/x/f and no p at all
  const old = {
    day: today,
    fetched_at: `${today}T00:05:00.000Z`,
    rows: [
      { k: 'gemini4carbon', s: 'gemini-4-carbon', v: [5, 25], o: [4, 20], a: null, d: null, x: null, f: 0 },
      { k: 'zai glm53', s: 'z-ai-glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: [0.2, 0.6], d: null, x: null, f: 0 },
    ],
    diem: { supply: 1, staked: 1, share_pct: 100 },
    antseed: { sellers: 1, settled_24h_usd: 1, models: 1 },
    surplus: { markets: 2, reference_models: 3, spot_ok: true },
    counts: {},
  };
  db.rows.set(today, { day: today, json: JSON.stringify(old), created_at: old.fetched_at });
  const r = await w.fetch(new Request(ORIGIN + '/api/leaderboard'), e, ctx);
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.snapshot_day, today);
  assert.ok(b.tables.all_venues.venues.length === 5, 'surplus is ranked now that p is filled');
  const stored = JSON.parse(db.rows.get(today).json);
  assert.ok(stored.rows.every((x) => 'p' in x), 'the stored day rows now carry the p field');
  assert.ok(typeof stored.surplus_posted_filled_at === 'string', 'the fill is recorded on the snapshot');
  assert.deepEqual(stored.rows.map((x) => x.v), old.rows.map((x) => x.v), 'the other prices are never touched');
  // the pinned URL serves exactly those stored rows
  const u = new URL(b.snapshot.snapshot_url);
  const pin = await w.fetch(new Request(ORIGIN + u.pathname + u.search), e, ctx);
  assert.equal(pin.status, 200);
  const p = await pin.json();
  assert.deepEqual(p.snapshot_rows, stored.rows);
  assert.equal(p.read_at, b.snapshot.read_at);
});

await test('MCP: venue_leaderboard returns the same JSON as /api/leaderboard, with snapshot, tables and pricing_rule', async () => {
  assert.ok(MCP_TOOLS.some((t) => t.name === 'venue_leaderboard'));
  const call = await mcpPost(worker, env, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'venue_leaderboard', arguments: { basis: 'input', min_venues: 2 } } });
  assert.equal(call.json.result.isError, undefined);
  const p = JSON.parse(call.json.result.content[0].text);
  for (const k of ['generated_at', 'read_at', 'snapshot_day', 'min_venues', 'basis', 'models_compared', 'venues', 'bases', 'snapshot', 'tables', 'pricing_rule', 'note']) assert.ok(k in p, `MCP payload ${k}`);
  assert.ok(p.snapshot.snapshot_url.startsWith('https://'), 'MCP snapshot_url is absolute');
  assert.ok(p.tables.posted_list_only && p.tables.posted_list_only.venues_excluded.includes('antseed'));
  const api = await get('/api/leaderboard');
  assert.deepEqual(Object.keys(p).filter((k) => k !== 'fetched_at').sort(), Object.keys(api.body).filter((k) => k !== 'fetched_at').sort());
});

await test('wiring: version 33.0.0, /api-docs, /llms.txt and the 404 endpoint list name the pinned read, the two tables and the pricing rule', async () => {
  assert.equal(BOARD_VERSION, '55.0.0');
  assert.equal(PKG.version, '55.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '55.0.0');
  const docs = await get('/api-docs');
  for (const s of ['v32 pinned read', '?snapshot=&lt;YYYY-MM-DD&gt;', 'snapshot_url', 'posted_list_only', 'surplus.lowest', 'ONE SELLER']) {
    assert.ok(docs.text.includes(s), `/api-docs names ${s}`);
  }
  const llms = await get('/llms.txt');
  for (const s of ['?snapshot=<YYYY-MM-DD>', 'posted_list_only', 'pricing_rule', 'surplus.reference']) assert.ok(llms.text.includes(s), `llms.txt names ${s}`);
  const nf = await get('/api/nope');
  assert.ok(nf.body.endpoints.includes('/api/prices?snapshot=<day>'), '404 list names the pinned read');
  assert.ok(nf.body.endpoints.includes('/api/prices?read_at=<ISO>'));
  const home = await get('/leaderboard');
  assert.ok(home.text.includes('posted-list-only') && home.text.includes('pricing-rule') && home.text.includes('Recount it'));
});

console.log(failed ? `\n${passed} passed, ${failed} failed` : `\n${passed} passed`);
