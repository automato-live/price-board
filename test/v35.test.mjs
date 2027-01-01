// node test/v35.test.mjs — v35: the agent cost estimator (cache-aware): GET /api/cost, GET /cost,
// MCP tool cost_to_run, GET /card/cost/<slug>.png, and the cached-input prices makeSnapshot now
// records (vc, oc, dc).
//
// Checks the pure builder directly (the arithmetic with and without cache, cache_hit 0.8 vs 0,
// ties counted, missing venue null never $0, no spot ask in the cost, a pre-v35 snapshot with no
// cached-input keys, the error-not-zero paths, the pinned day, the model resolution and the hint)
// and the worker routes (200 JSON from the stored snapshot with NO upstream source call, 400/404/503
// errors, the page with its embedded JSON + inline script, the code-made card PNG/SVG, the MCP tool,
// the docs wiring).

import assert from 'node:assert/strict';
import {
  COST_VENUES, COST_DEFAULTS, COST_DAYS, COST_BASIS, COST_ASSUMPTIONS, COST_CACHE_KEYS,
  parseCostArgs, costWorkload, cachedInputFor, costVenue, rankCostVenues, resolveCostModel,
  knownSlugs, costEstimate, costPageData, costPageHtml, costRowsHtml, money6,
} from '../worker/cost.js';
import { makeSnapshot, cachePrice } from '../worker/lib.js';
import { costCardDrawList, costCardSvg, costCardPng } from '../worker/cards.js';
import { MCP_TOOLS, MCP_TOOL_NAMES, BOARD_VERSION, mcpServerCard, mcpServerCardV1 } from '../worker/mcp.js';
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

// A snapshot row in the v35 shape: k, s, v, o, a, d, p, x, f + the cached-input keys vc, oc, dc.
// `cache` = { vc, oc, dc } (each USD per 1M or null/absent).
const row = (slug, v = null, o = null, a = null, d = null, p = null, x = null, f = 0, cache = {}) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x, f,
  ...('vc' in cache ? { vc: cache.vc } : {}),
  ...('oc' in cache ? { oc: cache.oc } : {}),
  ...('dc' in cache ? { dc: cache.dc } : {}),
});
const snap = (day, rows, fetched_at = `${day}T05:00:00.000Z`) => ({ day, fetched_at, rows });

// gemini-4-carbon: venice 5/25 (cache 0.25), openrouter 4/20 (cache 0.2), deepinfra 4/20 (cache 0.8),
// surplus 5/25 (no cache published), antseed not listed.
const CARBON = () => row('gemini-4-carbon', [5, 25], [4, 20], null, [4, 20], [5, 25], null, 0, { vc: 0.25, oc: 0.2, dc: 0.8 });
const oneDay = () => [snap('2026-12-31', [
  CARBON(),
  row('gpt-4o-mini', [1, 2], [2, 4], [0.5, 2], null, [1.5, 3], null, 0, { vc: 0.1 }),
  row('gpt-5', [10, 40], [10, 40], null, [10, 40], [10, 40], null, 0, {}),
])];

// ── 1. argument parsing ──
await test('parseCostArgs: defaults, valid args, and honest 400s for a missing model, a bad number, an out-of-range cache_hit or a malformed day', () => {
  assert.ok(parseCostArgs({}).err, 'model is required');
  assert.ok(/model is required/.test(parseCostArgs({}).err));
  assert.ok(parseCostArgs({ model: '   ' }).err, 'blank model is missing');
  const d = parseCostArgs({ model: 'gemini-4-carbon' });
  assert.equal(d.err, undefined);
  assert.deepEqual(d.ok, { model: 'gemini-4-carbon', calls_per_day: 100, tokens_in_per_call: 20000, tokens_out_per_call: 2000, cache_hit: 0, day: null });
  assert.deepEqual(COST_DEFAULTS, { calls_per_day: 100, tokens_in_per_call: 20000, tokens_out_per_call: 2000, cache_hit: 0 });
  // query-string numbers arrive as strings and parse
  const s = parseCostArgs({ model: 'gemini-4-carbon', calls_per_day: '250', tokens_in_per_call: '1000', tokens_out_per_call: '0', cache_hit: '0.8', day: '2026-12-31' });
  assert.equal(s.err, undefined);
  assert.deepEqual(s.ok, { model: 'gemini-4-carbon', calls_per_day: 250, tokens_in_per_call: 1000, tokens_out_per_call: 0, cache_hit: 0.8, day: '2026-12-31' });
  // bad numbers
  for (const bad of [
    { model: 'm', calls_per_day: 'abc' }, { model: 'm', calls_per_day: '0' }, { model: 'm', calls_per_day: '-5' },
    { model: 'm', tokens_in_per_call: '-1' }, { model: 'm', tokens_out_per_call: 'x' },
    { model: 'm', cache_hit: '1.5' }, { model: 'm', cache_hit: '-0.1' }, { model: 'm', cache_hit: 'yes' },
    { model: 'm', day: '2026/12/31' },
  ]) {
    const p = parseCostArgs(bad);
    assert.ok(p.err, JSON.stringify(bad));
    assert.ok(p.err.length > 0);
  }
  assert.ok(/cache_hit must be a number from 0 to 1/.test(parseCostArgs({ model: 'm', cache_hit: '2' }).err));
  assert.ok(/day must be a UTC day/.test(parseCostArgs({ model: 'm', day: 'nope' }).err));
  // 0 tokens out is allowed; 0 calls is not
  assert.equal(parseCostArgs({ model: 'm', tokens_out_per_call: '0' }).err, undefined);
  assert.ok(parseCostArgs({ model: 'm', calls_per_day: '0' }).err);
});

// ── 2. the cached-input price makeSnapshot now records ──
await test('cachePrice / makeSnapshot v35: vc, oc, dc store the cached-input price a venue publishes (null when none, never 0; a cached price above input is dropped)', () => {
  assert.equal(cachePrice({ input: 5, cache: 0.25 }), 0.25);
  assert.equal(cachePrice({ input: 5, cache: 0 }), null, 'a 0 cache price is not a price');
  assert.equal(cachePrice({ input: 5, cache: null }), null);
  assert.equal(cachePrice({ input: 5, cache: -1 }), null);
  assert.equal(cachePrice({ input: 5, cache: 9 }), null, 'a cached price above the fresh input is bad data');
  assert.equal(cachePrice({ input: 0, cache: 0.1 }), null, 'a $0 input has no cached price');
  assert.equal(cachePrice(null), null);
  const board = {
    fetched_at: '2026-12-31T05:00:00.000Z',
    rows: [{
      key: 'gemini4carbon', slug: 'gemini-4-carbon', free: false,
      venice: { input: 5, output: 25, cache: 0.25 },
      openrouter: { input: 4, output: 20, cache: 0.2 },
      antseed: null,
      deepinfra: { input: 4, output: 20, cache: 0.8 },
      surplus: { lowest: { input: 5, output: 25 }, reference: { input: 5, output: 25, cacheRead: 0.25 }, spot: { input: 4, output: 20 } },
    }, {
      key: 'nocache', slug: 'nocache', free: false,
      venice: { input: 2, output: 4, cache: null }, openrouter: null, antseed: null, deepinfra: null,
      surplus: null,
    }, {
      key: 'free', slug: 'free', free: true,
      venice: { input: 0, output: 0, cache: 0 }, openrouter: null, antseed: null, deepinfra: null, surplus: null,
    }],
  };
  const s = makeSnapshot(board, '2026-12-31');
  const byK = Object.fromEntries(s.rows.map((r) => [r.k, r]));
  assert.equal(byK.gemini4carbon.vc, 0.25, 'Venice cached input');
  assert.equal(byK.gemini4carbon.oc, 0.2, 'OpenRouter cached input');
  assert.equal(byK.gemini4carbon.dc, 0.8, 'DeepInfra cached input');
  assert.equal(byK.gemini4carbon.a, null);
  assert.equal(byK.nocache.vc, null, 'a venue that publishes no cached price stores null, never 0');
  assert.equal(byK.nocache.oc, null);
  assert.equal(byK.nocache.dc, null);
  assert.equal(byK.free.vc, null, 'a free row stores no cached price');
  // the v30/v34 keys are untouched by v35
  assert.deepEqual(byK.gemini4carbon.v, [5, 25]);
  assert.deepEqual(byK.gemini4carbon.p, [5, 25]);
  assert.deepEqual(byK.gemini4carbon.x, [4, 20]);
  assert.equal(COST_CACHE_KEYS.venice, 'vc');
  assert.equal(COST_CACHE_KEYS.openrouter, 'oc');
  assert.equal(COST_CACHE_KEYS.deepinfra, 'dc');
  assert.equal(COST_CACHE_KEYS.antseed, undefined, 'AntSeed publishes no cached-input price');
  assert.equal(COST_CACHE_KEYS.surplus, undefined, 'Surplus publishes none on the stored row');
});

// ── 3. the arithmetic: cache_hit 0 vs 0.8 ──
await test('costEstimate arithmetic: default workload 100 calls x 20k in / 2k out; cache_hit 0 prices every input token at list; cache_hit 0.8 applies the published cached price to 80% of input tokens', () => {
  // cache_hit 0: in 2,000,000 tok/day, out 200,000 tok/day
  const z = costEstimate(oneDay(), { model: 'gemini-4-carbon', origin: 'https://x.example', generatedAt: 't' });
  assert.equal(z.error, undefined, z.error);
  const vz = z.venues.find((v) => v.venue === 'venice');
  const oz = z.venues.find((v) => v.venue === 'openrouter');
  const dz = z.venues.find((v) => v.venue === 'deepinfra');
  const sz = z.venues.find((v) => v.venue === 'surplus');
  const az = z.venues.find((v) => v.venue === 'antseed');
  // venice 5 in / 25 out: 2M x 5 / 1M = 10, 200k x 25 / 1M = 5 -> 15/day, 450/month
  assert.equal(vz.daily_usd, 15);
  assert.equal(vz.monthly_usd, 450);
  assert.equal(vz.input_cost_daily_usd, 10);
  assert.equal(vz.output_cost_daily_usd, 5);
  assert.equal(vz.input_basis, 'list', 'cache_hit 0 -> list input');
  assert.equal(vz.cached_input_usd_per_1m, 0.25, 'the published cached price is still reported');
  assert.equal(vz.cached_input_published, true);
  // openrouter 4 in / 20 out: 8 + 4 = 12/day, 360/month
  assert.equal(oz.daily_usd, 12);
  assert.equal(oz.monthly_usd, 360);
  assert.equal(oz.input_basis, 'list');
  // deepinfra same list price: 12/day, 360/month -> an exact tie with openrouter
  assert.equal(dz.monthly_usd, 360);
  assert.equal(dz.cached_input_usd_per_1m, 0.8);
  // surplus 5/25 (posted list, no cached price): 15/day, 450/month
  assert.equal(sz.monthly_usd, 450);
  assert.equal(sz.cached_input_usd_per_1m, null, 'Surplus publishes no cached-input price: null, never 0');
  assert.equal(sz.input_basis, 'list');
  // antseed not listed: null everywhere, never $0
  assert.equal(az.listed, false);
  assert.equal(az.monthly_usd, null);
  assert.equal(az.daily_usd, null);
  assert.equal(az.input_usd_per_1m, null);
  assert.ok(/seller ask/.test(az.note), az.note);

  // cache_hit 0.8: cached tokens 1,600,000; fresh 400,000
  const c = costEstimate(oneDay(), { model: 'gemini-4-carbon', cache_hit: 0.8, origin: 'https://x.example', generatedAt: 't' });
  const vc = c.venues.find((v) => v.venue === 'venice');
  const oc = c.venues.find((v) => v.venue === 'openrouter');
  const dc = c.venues.find((v) => v.venue === 'deepinfra');
  const sc = c.venues.find((v) => v.venue === 'surplus');
  // venice: fresh 0.4M x 5 = 2, cached 1.6M x 0.25 = 0.4 -> input 2.4; output 5 -> 7.4/day; 222/month
  assert.equal(vc.input_cost_daily_usd, 2.4);
  assert.equal(vc.daily_usd, 7.4);
  assert.equal(vc.monthly_usd, 222);
  assert.equal(vc.input_basis, 'cached');
  // openrouter: fresh 0.4M x 4 = 1.6, cached 1.6M x 0.2 = 0.32 -> 1.92; output 4 -> 5.92/day; 177.6/month
  assert.equal(oc.input_cost_daily_usd, 1.92);
  assert.equal(oc.output_cost_daily_usd, 4);
  assert.equal(oc.daily_usd, 5.92);
  assert.equal(oc.monthly_usd, 177.6);
  assert.equal(oc.input_basis, 'cached');
  // deepinfra: fresh 1.6 + cached 1.6M x 0.8 = 1.28 -> 2.88; output 4 -> 6.88/day; 206.4/month
  assert.equal(dc.input_cost_daily_usd, 2.88);
  assert.equal(dc.monthly_usd, 206.4);
  // surplus has no cached price: unchanged at 450/month, list basis
  assert.equal(sc.monthly_usd, 450);
  assert.equal(sc.input_basis, 'list');
  // cache_hit 0.8 is cheaper than 0 on every venue that publishes a cached price
  assert.ok(vc.monthly_usd < vz.monthly_usd && oc.monthly_usd < oz.monthly_usd && dc.monthly_usd < dz.monthly_usd);
  // ranking at 0.8: openrouter 177.6 < deepinfra 206.4 < venice 222 < surplus 450
  assert.deepEqual(c.ranking, ['openrouter', 'deepinfra', 'venice', 'surplus']);
  assert.deepEqual(c.venues.map((v) => v.venue), ['openrouter', 'deepinfra', 'venice', 'surplus', 'antseed'], 'unlisted venues last');
  assert.equal(c.cheapest.venue, 'openrouter');
  assert.equal(c.cheapest.tied, false);
  assert.equal(c.priciest.venue, 'surplus');
  assert.equal(c.saving.monthly_usd, 272.4, '450 - 177.6');
  assert.equal(c.saving.pct, 60.5, '272.4 / 450 = 60.53%');
  // the workload is echoed
  assert.deepEqual(c.workload, {
    calls_per_day: 100, tokens_in_per_call: 20000, tokens_out_per_call: 2000, cache_hit: 0.8, days: 30,
    tokens_in_per_day: 2000000, tokens_out_per_day: 200000, cached_input_tokens_per_day: 1600000, fresh_input_tokens_per_day: 400000,
  });
  assert.deepEqual(c.assumptions, COST_ASSUMPTIONS);
  assert.deepEqual(c.basis, COST_BASIS);
  assert.equal(c.day, '2026-12-31');
  assert.equal(c.read_at, '2026-12-31T05:00:00.000Z');
  // the card URL carries the non-default workload args
  assert.equal(c.model.card_url, 'https://x.example/card/cost/gemini-4-carbon.png?cache_hit=0.8');
  assert.equal(z.model.card_url, 'https://x.example/card/cost/gemini-4-carbon.png', 'defaults add no query');
});

await test('costVenue: the exact tie is counted for both venues (rank shared, tied_with set, cheapest names the first in board order); cache_hit 0 with published cached prices still uses list input', () => {
  const z = costEstimate(oneDay(), { model: 'gemini-4-carbon', origin: 'https://x.example', generatedAt: 't' });
  const or = z.venues.find((v) => v.venue === 'openrouter');
  const di = z.venues.find((v) => v.venue === 'deepinfra');
  const ve = z.venues.find((v) => v.venue === 'venice');
  const su = z.venues.find((v) => v.venue === 'surplus');
  assert.equal(or.rank, 1);
  assert.equal(di.rank, 1, 'the tie shares rank 1');
  assert.deepEqual(or.tied_with, ['deepinfra']);
  assert.deepEqual(di.tied_with, ['openrouter']);
  assert.equal(z.cheapest.venue, 'openrouter', 'the first tied venue in board order');
  assert.equal(z.cheapest.tied, true);
  assert.deepEqual(z.cheapest.tied_with, ['deepinfra']);
  assert.equal(z.cheapest.monthly_usd, 360);
  assert.equal(ve.rank, 2);
  assert.equal(su.rank, 2);
  assert.deepEqual(ve.tied_with, ['surplus']);
  assert.equal(z.priciest.venue, 'venice');
  assert.equal(z.priciest.tied, true);
  assert.deepEqual(z.priciest.tied_with, ['surplus']);
  assert.equal(z.saving.monthly_usd, 90, '450 - 360');
  assert.equal(z.saving.pct, 20, '90 / 450 = 20%');
  assert.equal(or.saving_vs_priciest_monthly_usd, 90);
  assert.equal(or.saving_vs_priciest_pct, 20);
  assert.equal(ve.saving_vs_priciest_monthly_usd, 0);
  assert.equal(ve.saving_vs_priciest_pct, 0);
  // an antseed row is labelled as seller asks, never as a posted list price
  const a = costEstimate(oneDay(), { model: 'gpt-4o-mini', origin: 'https://x.example', generatedAt: 't' });
  const ant = a.venues.find((v) => v.venue === 'antseed');
  assert.equal(ant.listed, true);
  assert.ok(/seller ask/i.test(ant.note), ant.note);
  assert.equal(ant.input_basis, 'list', 'AntSeed publishes no cached-input price');
  assert.equal(ant.cached_input_usd_per_1m, null);
  assert.equal(ant.input_usd_per_1m, 0.5);
  assert.equal(ant.output_usd_per_1m, 2);
});

// ── 4. missing venue null, never 0; no spot ask in the cost ──
await test('a venue that does not list the model is null / "not listed", never $0; the Surplus live spot ask (x) is never in the cost', () => {
  const only = [snap('2026-12-31', [row('gpt-5', [10, 40], null, null, null, null, [0.0001, 0.0002], 0, { vc: 1 })])];
  const out = costEstimate(only, { model: 'gpt-5', origin: 'https://x.example', generatedAt: 't' });
  assert.equal(out.venues_listed, 1);
  const ve = out.venues.find((v) => v.venue === 'venice');
  assert.equal(ve.listed, true);
  assert.equal(ve.monthly_usd, (2e6 * 10 + 2e5 * 40) / 1e6 * 30, '200k... = 20 + 8 = 28/day -> 840/month');
  for (const v of out.venues.filter((x) => x.venue !== 'venice')) {
    assert.equal(v.listed, false, v.venue);
    assert.equal(v.input_usd_per_1m, null);
    assert.equal(v.output_usd_per_1m, null);
    assert.equal(v.cached_input_usd_per_1m, null);
    assert.equal(v.daily_usd, null);
    assert.equal(v.monthly_usd, null);
    assert.equal(v.rank, null);
    assert.ok(/not listed/.test(v.note), `${v.venue}: ${v.note}`);
  }
  // the spot ask [0.0001, 0.0002] is far below venice's list price and is still never used:
  // surplus (which would be priced by p) is not listed, and no venue costs the spot ask
  assert.equal(out.venues.find((v) => v.venue === 'surplus').listed, false);
  assert.equal(out.cheapest.venue, 'venice');
  assert.equal(out.priciest.venue, 'venice');
  assert.equal(out.saving.monthly_usd, null, 'one listed venue: no saving to claim');
  assert.ok(/only one venue/.test(out.saving.reason), out.saving.reason);
  // with a surplus posted price p present, the cost uses p and never the lower spot ask x
  const withP = [snap('2026-12-31', [row('gpt-5', [10, 40], null, null, null, [8, 30], [0.0001, 0.0002], 0, {})])];
  const out2 = costEstimate(withP, { model: 'gpt-5', origin: 'https://x.example', generatedAt: 't' });
  const su = out2.venues.find((v) => v.venue === 'surplus');
  assert.equal(su.listed, true);
  assert.equal(su.input_usd_per_1m, 8, 'surplus is priced by p (posted list), not x (spot)');
  assert.equal(su.monthly_usd, ((2e6 * 8 + 2e5 * 30) / 1e6) * 30);
  // and dropping x entirely changes nothing about the cost
  const noX = [snap('2026-12-31', [row('gpt-5', [10, 40], null, null, null, [8, 30], null, 0, {})])];
  const out3 = costEstimate(noX, { model: 'gpt-5', origin: 'https://x.example', generatedAt: 't' });
  assert.deepEqual(out3.venues.map((v) => v.monthly_usd), out2.venues.map((v) => v.monthly_usd));
});

await test('a pre-v35 snapshot (no vc/oc/dc keys) reads cached_input null and prices on list input at any cache_hit — never $0, never an invented cache price', () => {
  const old = [snap('2026-12-30', [row('gemini-4-carbon', [5, 25], [4, 20], null, [4, 20], [5, 25])])];
  const z = costEstimate(old, { model: 'gemini-4-carbon', origin: 'https://x.example', generatedAt: 't' });
  const c = costEstimate(old, { model: 'gemini-4-carbon', cache_hit: 0.8, origin: 'https://x.example', generatedAt: 't' });
  for (const v of [...z.venues, ...c.venues]) {
    assert.equal(v.cached_input_usd_per_1m, null, `${v.venue}: no cached price recorded`);
    assert.equal(v.cached_input_published, false);
    if (v.listed) assert.equal(v.input_basis, 'list');
  }
  assert.deepEqual(c.venues.map((v) => v.monthly_usd), z.venues.map((v) => v.monthly_usd), 'no cached price: cache_hit changes nothing');
  assert.deepEqual(c.cache.venues_with_cached_price, []);
  assert.deepEqual(c.cache.venues_without_cached_price, COST_VENUES);
  assert.equal(cachedInputFor(row('x', [5, 25]), 'venice'), null);
  assert.equal(cachedInputFor(row('x', [5, 25], null, null, null, null, null, 0, { vc: 0 }), 'venice'), null, 'a 0 is not a cached price');
  assert.equal(cachedInputFor(row('x', [5, 25], null, null, null, null, null, 0, { vc: 9 }), 'venice'), null, 'a cached price above input is dropped');
  assert.equal(cachedInputFor(row('x', [5, 25], null, null, null, null, null, 0, { vc: 0.25 }), 'antseed'), null, 'AntSeed has no cache key');
});

await test('a free ($0) row is never costed as $0: every venue is "not listed", free_listing true, no cheapest and a saving with a reason', () => {
  const free = [snap('2026-12-31', [row('free-giveaway-model', [0, 0], null, null, null, null, null, 1, {})])];
  const out = costEstimate(free, { model: 'free-giveaway-model', origin: 'https://x.example', generatedAt: 't' });
  assert.equal(out.free_listing, true);
  assert.equal(out.venues_listed, 0);
  assert.ok(out.venues.every((v) => v.listed === false && v.monthly_usd === null && v.daily_usd === null));
  assert.equal(out.cheapest, null);
  assert.equal(out.priciest, null);
  assert.equal(out.saving.monthly_usd, null);
  assert.ok(/no venue lists a posted price/.test(out.saving.reason), out.saving.reason);
});

// ── 5. model resolution, the unknown-model 400 and its hint ──
await test('resolveCostModel / knownSlugs: a slug, a compact spelling and a popular basket alias resolve; an unknown model is a 400 with a hint listing known slugs', () => {
  const rows = oneDay()[0].rows;
  assert.equal(resolveCostModel(rows, 'gemini-4-carbon').slug, 'gemini-4-carbon');
  assert.equal(resolveCostModel(rows, 'gemini4carbon').slug, 'gemini-4-carbon', 'compact key resolves');
  assert.equal(resolveCostModel(rows, 'Gemini-4-Carbon').slug, 'gemini-4-carbon');
  assert.equal(resolveCostModel(rows, 'gemini-4-carbon').name, 'gemini-4-carbon');
  assert.equal(resolveCostModel(rows, 'gpt-4o-mini').name, 'gpt-4o-mini', 'basket name resolves');
  assert.equal(resolveCostModel(rows, 'nope'), null);
  const known = knownSlugs(rows);
  assert.ok(Array.isArray(known) && known.length >= 2, JSON.stringify(known));
  const miss = costEstimate(oneDay(), { model: 'no-such-model', origin: 'https://x.example', generatedAt: 't' });
  assert.equal(miss.status, 400);
  assert.ok(/no model matches "no-such-model"/.test(miss.error), miss.error);
  assert.ok(Array.isArray(miss.extra.known_slugs) && miss.extra.known_slugs.length >= 2, 'hint lists a few known slugs');
  assert.ok(/\/api\/cost\?model=/.test(miss.extra.example), miss.extra.example);
  assert.equal(miss.venues, undefined, 'no venues on an error');
  assert.equal(miss.cheapest, undefined);
  // a bad number is 400 too
  const bad = costEstimate(oneDay(), { model: 'gemini-4-carbon', cache_hit: 3 });
  assert.equal(bad.status, 400);
  assert.ok(/cache_hit/.test(bad.error));
});

// ── 6. errors, never zeros; the pinned day ──
await test('costEstimate: no snapshot is 503, a malformed day 400, a pinned day that is not stored 404 with the stored days; a pinned day pins that snapshot', () => {
  for (const bad of [null, undefined, [], {}, [{ day: '2026-12-31' }]]) {
    const out = costEstimate(bad, { model: 'gemini-4-carbon' });
    assert.ok(typeof out.error === 'string' && out.error.length > 0, JSON.stringify(bad));
    assert.equal(out.status, 503);
    assert.equal(out.venues, undefined);
    assert.equal(out.cheapest, undefined);
  }
  const days = [
    snap('2026-12-30', [row('gemini-4-carbon', [10, 50], [4, 20], null, [4, 20], null, null, 0, { vc: 0.5 })]),
    snap('2026-12-31', [CARBON()]),
  ];
  const pin = costEstimate(days, { model: 'gemini-4-carbon', day: '2026-12-30', origin: 'https://x.example', generatedAt: 't' });
  assert.equal(pin.day, '2026-12-30');
  assert.equal(pin.pinned, true);
  assert.equal(pin.venues.find((v) => v.venue === 'venice').input_usd_per_1m, 10);
  assert.ok(/day=2026-12-30/.test(pin.model.card_url), pin.model.card_url);
  const latest = costEstimate(days, { model: 'gemini-4-carbon', origin: 'https://x.example', generatedAt: 't' });
  assert.equal(latest.day, '2026-12-31');
  assert.equal(latest.pinned, false);
  const miss = costEstimate(days, { model: 'gemini-4-carbon', day: '1999-01-01' });
  assert.equal(miss.status, 404);
  assert.ok(/no stored snapshot for day 1999-01-01/.test(miss.error));
  assert.ok(Array.isArray(miss.extra.available) && miss.extra.available.length === 2);
  const badDay = costEstimate(days, { model: 'gemini-4-carbon', day: '2026/12/31' });
  assert.equal(badDay.status, 400);
});

await test('costWorkload / money6: tokens per day, a tiny real cost is never printed as 0, and a zero cost is a real 0', () => {
  const wl = costWorkload({ calls_per_day: 2, tokens_in_per_call: 1000, tokens_out_per_call: 500, cache_hit: 0.5 });
  assert.deepEqual(wl.raw, { tokens_in_per_day: 2000, tokens_out_per_day: 1000, cached_tokens: 1000, fresh_tokens: 1000 });
  assert.equal(wl.display.tokens_in_per_day, 2000);
  assert.equal(wl.display.cached_input_tokens_per_day, 1000);
  assert.equal(money6(0.1234567), 0.123457);
  assert.equal(money6(0), 0);
  assert.ok(money6(1e-9) > 0, 'a real but tiny cost keeps precision rather than rounding to 0');
  assert.equal(money6(null), null);
  // a tiny workload still costs something on a priced venue
  const out = costEstimate(oneDay(), { model: 'gemini-4-carbon', calls_per_day: 1, tokens_in_per_call: 10, tokens_out_per_call: 0, origin: 'https://x.example', generatedAt: 't' });
  const ve = out.venues.find((v) => v.venue === 'venice');
  assert.ok(ve.daily_usd > 0, `a real cost, not $0 (got ${ve.daily_usd})`);
});

// ── 7. the page and the card ──
await test('costPageData / costPageHtml: a self-contained page with the model select, the four inputs, the embedded JSON blob, an inline script and a server-rendered table; an error renders the unavailable panel', () => {
  const snapshot = oneDay()[0];
  const data = costPageData(snapshot);
  assert.equal(data.day, '2026-12-31');
  assert.deepEqual(data.venues, COST_VENUES);
  const carbon = data.models.find((m) => m.slug === 'gemini-4-carbon');
  assert.ok(carbon, 'the basket model is in the embedded data');
  assert.deepEqual(carbon.venues.venice, { input: 5, output: 25, cached_input: 0.25 });
  assert.deepEqual(carbon.venues.openrouter, { input: 4, output: 20, cached_input: 0.2 });
  assert.equal(carbon.venues.antseed, null);
  assert.equal(carbon.venues.surplus.cached_input, null, 'no cached price for Surplus: null, never 0');
  const cost = costEstimate([snapshot], { model: 'gemini-4-carbon', origin: 'https://x.example', generatedAt: 't' });
  const html = costPageHtml({ cost, data, model: 'gemini-4-carbon', origin: 'https://x.example' });
  for (const s of [
    'id="cost-model"', 'id="cost-calls"', 'id="cost-in"', 'id="cost-out"', 'id="cost-hit"',
    'id="cost-tbody"', 'id="cost-data"', 'id="cost-summary"', 'id="cost-card-link"', 'id="rule"',
    'name="viewport"', '/card/cost/gemini-4-carbon.png', 'not listed', 'cf-cheap',
    'AntSeed is one seller', 'cached-input', 'cache_hit', 'cost_to_run', '/api/cost',
  ]) {
    assert.ok(html.includes(s), `page has ${s}`);
  }
  // the embedded blob is valid JSON and the script is inline (no external src, no fetch)
  const m = /<script type="application\/json" id="cost-data">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m, 'embedded JSON blob');
  const parsed = JSON.parse(m[1]);
  assert.equal(parsed.models.length, data.models.length);
  assert.ok(!/<script[^>]+src=/.test(html), 'no external script');
  assert.ok(!/\bfetch\s*\(/.test(html), 'no fetch in the page');
  assert.ok(!/https?:\/\/[^"']*\.js/.test(html), 'no external js');
  // server-rendered rows: the cheapest venue is highlighted, the unlisted one says not listed
  const rows = costRowsHtml(cost);
  assert.ok(rows.includes('cf-cheap'), 'cheapest row highlighted');
  assert.ok(rows.includes('not listed'), 'missing venue says not listed');
  assert.ok(rows.includes('$450.00'), 'venice monthly cost in the table');
  // the page shows the default model's monthly cost and the cache note
  assert.ok(html.includes('$360.00'), 'openrouter monthly cost on the page (cache_hit 0: list input)');
  assert.ok(html.includes('$450.00'), 'venice monthly cost on the page');
  // an error renders the unavailable panel, never a table
  const bad = costPageHtml({ cost: { error: 'no snapshot: nothing stored', status: 503 } });
  assert.ok(bad.includes('id="unavailable"') && bad.includes('no snapshot'));
  assert.ok(!bad.includes('id="cost-tbody"'), 'no table on an unavailable page');
  // ?model picks the model the server renders first
  const gpt = costEstimate([snapshot], { model: 'gpt-4o-mini', origin: 'https://x.example', generatedAt: 't' });
  const html2 = costPageHtml({ cost: gpt, data, model: 'gpt-4o-mini', origin: 'https://x.example' });
  assert.ok(html2.includes('value="gpt-4o-mini" selected'));
});

await test('costCardDrawList / costCardSvg / costCardPng: the model name, the workload line and the top 3 venue rows with monthly cost; cheapest highlighted; PNG bytes from the code encoder', async () => {
  const cost = costEstimate(oneDay(), { model: 'gemini-4-carbon', cache_hit: 0.8, origin: 'https://x.example', generatedAt: 't' });
  const list = costCardDrawList(cost, { at: cost.read_at });
  assert.equal(list.width, 1200);
  assert.equal(list.height, 630);
  assert.equal(list.title, 'gemini-4-carbon');
  const texts = list.items.filter((i) => i.t === 'text').map((i) => i.text);
  const joined = texts.join(' | ');
  assert.ok(texts.some((t) => /100 calls\/day/.test(t) && /20k in \/ 2k out per call/.test(t) && /cache hit 80%/.test(t) && /30 days/.test(t)), `workload line: ${joined}`);
  // the draw list folds non-ASCII (middle dot -> '-') before it reaches the font
  assert.ok(texts.includes('OpenRouter'), `venue row drawn: ${joined}`);
  assert.ok(texts.includes('cheapest'), `cheapest row labelled: ${joined}`);
  assert.ok(texts.includes('$177.60'), 'openrouter monthly cost drawn');
  assert.ok(texts.includes('$206.40'), 'deepinfra monthly cost drawn');
  assert.ok(texts.includes('$222.00'), 'venice monthly cost drawn');
  assert.ok(!texts.includes('AntSeed') && !texts.includes('Surplus'), 'only the top 3 venue rows are drawn (AntSeed and Surplus are 4th and 5th)');
  assert.ok(texts.includes('Venice'), 'the third row is drawn');
  assert.ok(texts.some((t) => /cheapest OpenRouter/.test(t) && /saves \$272\.40\/mo/.test(t)), `summary line: ${joined}`);
  // a model with one listed venue draws "not listed" rows for the rest, never $0
  const one = costEstimate([snap('2026-12-31', [row('gpt-5', [10, 40], null, null, null, null, null, 0, {})])], { model: 'gpt-5', origin: 'https://x.example', generatedAt: 't' });
  const list2 = costCardDrawList(one, { at: one.read_at });
  const t2 = list2.items.filter((i) => i.t === 'text').map((i) => i.text);
  assert.ok(t2.filter((t) => t === 'not listed').length >= 2, 'missing venues say not listed');
  assert.ok(t2.some((t) => /\$840\.00/.test(t)), 'the one listed venue monthly cost');
  // no payload: an honest card, not a $0
  const none = costCardDrawList(null);
  assert.ok(none.items.some((i) => i.t === 'text' && /No cost estimate to draw/.test(i.text)));
  // svg + png
  const svg = costCardSvg(cost, { at: cost.read_at });
  assert.ok(typeof svg === 'string' && svg.includes('<svg') && svg.includes('openrouter'));
  const png = await costCardPng(cost, { at: cost.read_at });
  assert.ok(png.png && png.png.length > 2000, 'png bytes');
  assert.deepEqual(Array.from(png.png.slice(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10], 'PNG signature');
  assert.equal(png.width, 1200);
  assert.equal(png.height, 630);
});

// ── 8. the worker routes ──
const ORIGIN = 'https://app-price-board.example';
const calls = stubFetch();
const worker = (await import('../worker/index.js?t=v35')).default;
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const get = async (p, opts = {}, e = { DB: fakeD1() }) => {
  const res = await worker.fetch(new Request(ORIGIN + p, opts), e, ctx);
  const buf = await res.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const text = res.headers.get('content-type')?.includes('image/png') ? '' : new TextDecoder().decode(bytes);
  let body = null;
  try { body = JSON.parse(text); } catch { /* html or png */ }
  return { status: res.status, ct: res.headers.get('content-type') ?? '', text, body, bytes, res };
};
const mcpPost = async (body) => {
  const res = await worker.fetch(new Request(ORIGIN + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), { DB: db }, ctx);
  return { status: res.status, json: await res.json() };
};

const db = fakeD1();
const env = { DB: db };
const today = new Date().toISOString().slice(0, 10);

await test('worker: GET /api/cost with no stored snapshot is 503 {"error"} and makes NO upstream source call', async () => {
  const before = calls.length;
  const r = await get('/api/cost?model=gemini-4-carbon', {}, { DB: fakeD1() });
  assert.equal(r.status, 503);
  assert.ok(r.ct.includes('application/json'));
  assert.equal(r.res.headers.get('access-control-allow-origin'), '*');
  assert.ok(/no snapshot/i.test(r.body.error), r.body.error);
  assert.equal(r.body.unavailable, true);
  assert.equal(r.body.venues, undefined, 'no venues on an error');
  assert.equal(r.body.cheapest, undefined);
  assert.equal(calls.length, before, 'the cost route made no upstream source call');
  // a missing model is 400 even with no snapshot (the argument is checked first)
  const noModel = await get('/api/cost', {}, { DB: fakeD1() });
  assert.equal(noModel.status, 400);
  assert.ok(/model is required/.test(noModel.body.error));
});

await test('worker: GET /api/cost is 200 JSON from the stored snapshot (no upstream read), cache_hit 0.8 changes the numbers, and a bad or unknown model is 400 with a hint', async () => {
  // seed today's stored snapshot the normal way (the first /api/ request of the day stores it)
  const seed = await get('/api/leaderboard', {}, env);
  assert.equal(seed.status, 200);
  const before = calls.length;
  const r = await get('/api/cost?model=gemini-4-carbon', {}, env);
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'));
  assert.equal(calls.length, before, 'the cost read made no upstream source call');
  const b = r.body;
  for (const k of ['fetched_at', 'generated_at', 'day', 'read_at', 'snapshot_url', 'pinned', 'model', 'workload', 'assumptions', 'venues', 'ranking', 'venues_listed', 'cheapest', 'priciest', 'saving', 'cache', 'basis', 'note']) {
    assert.ok(k in b, `top-level ${k}`);
  }
  assert.equal(b.day, today);
  assert.equal(b.pinned, false);
  assert.equal(b.model.slug, 'gemini-4-carbon');
  assert.ok(b.model.card_url.startsWith(ORIGIN + '/card/cost/') && b.model.card_url.endsWith('.png'));
  assert.equal(b.venues.length, 5, 'all five venues, listed or not');
  assert.equal(b.venues.filter((v) => v.listed).length, b.venues_listed);
  assert.ok(b.venues_listed >= 3);
  assert.ok(b.cheapest && b.cheapest.monthly_usd > 0);
  assert.ok(b.venues.every((v) => v.listed || (v.monthly_usd === null && v.daily_usd === null && v.input_usd_per_1m === null)), 'a missing venue is null, never 0');
  // the stored snapshot (makeSnapshot v35) carries the cached-input prices for the fixture board
  const vz = b.venues.find((v) => v.venue === 'venice');
  assert.equal(vz.cached_input_usd_per_1m, 0.25);
  assert.equal(vz.input_basis, 'list', 'cache_hit defaults to 0');
  assert.ok(vz.monthly_usd > 0);
  // cache_hit=0.8: a cheaper bill on the venues that publish a cached price
  const c = await get('/api/cost?model=gemini-4-carbon&cache_hit=0.8', {}, env);
  assert.equal(c.status, 200);
  assert.equal(calls.length, before, 'still no upstream source call');
  const cvz = c.body.venues.find((v) => v.venue === 'venice');
  assert.equal(cvz.input_basis, 'cached');
  assert.ok(cvz.monthly_usd < vz.monthly_usd, 'cached input costs less than list input');
  assert.ok(c.body.model.card_url.includes('cache_hit=0.8'));
  // missing model -> 400; unknown model -> 400 with the known slugs as a hint; bad number -> 400
  const nm = await get('/api/cost', {}, env);
  assert.equal(nm.status, 400);
  assert.ok(/model is required/.test(nm.body.error));
  const un = await get('/api/cost?model=no-such-model-xyz', {}, env);
  assert.equal(un.status, 400);
  assert.ok(/no model matches/.test(un.body.error), un.body.error);
  assert.ok(Array.isArray(un.body.known_slugs) && un.body.known_slugs.length >= 2, 'hint lists known slugs');
  assert.ok(un.body.hint);
  const badNum = await get('/api/cost?model=gemini-4-carbon&cache_hit=4', {}, env);
  assert.equal(badNum.status, 400);
  assert.ok(/cache_hit/.test(badNum.body.error));
  const badDay = await get('/api/cost?model=gemini-4-carbon&day=nope', {}, env);
  assert.equal(badDay.status, 400);
  const missDay = await get('/api/cost?model=gemini-4-carbon&day=1999-01-01', {}, env);
  assert.equal(missDay.status, 404);
  assert.ok(/no stored snapshot for day 1999-01-01/.test(missDay.body.error));
});

await test('worker: GET /cost renders the estimator page from the stored snapshot; with no snapshot it renders the unavailable panel; GET /card/cost/<slug>.png is a PNG and /card/cost/<slug>.svg an SVG', async () => {
  const before = calls.length;
  const page = await get('/cost', {}, env);
  assert.equal(page.status, 200);
  assert.ok(page.ct.includes('text/html'));
  for (const s of ['id="cost-model"', 'id="cost-calls"', 'id="cost-data"', 'id="cost-tbody"', 'id="rule"', 'name="viewport"', '/card/cost/']) {
    assert.ok(page.text.includes(s), `page has ${s}`);
  }
  assert.ok(page.text.includes('$'), 'server-rendered costs');
  const page80 = await get('/cost?model=gemini-4-carbon&cache_hit=0.8', {}, env);
  assert.equal(page80.status, 200);
  assert.ok(page80.text.includes('value="0.8"'), 'the cache_hit input carries the query value');
  const empty = await get('/cost', {}, { DB: fakeD1() });
  assert.equal(empty.status, 200);
  assert.ok(empty.text.includes('id="unavailable"'), 'no snapshot renders the unavailable panel');
  assert.ok(!empty.text.includes('id="cost-tbody"'));
  // the card PNG and SVG, from the stored snapshot (no upstream read)
  const png = await get('/card/cost/gemini-4-carbon.png', {}, env);
  assert.equal(png.status, 200);
  assert.ok(png.ct.includes('image/png'));
  assert.deepEqual(Array.from(png.bytes.slice(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10], 'PNG signature');
  assert.ok(png.bytes.length > 2000);
  const png80 = await get('/card/cost/gemini-4-carbon.png?cache_hit=0.8&calls_per_day=250', {}, env);
  assert.equal(png80.status, 200);
  assert.ok(png80.bytes.length > 2000);
  const svg = await get('/card/cost/gemini-4-carbon.svg?cache_hit=0.8', {}, env);
  assert.equal(svg.status, 200);
  assert.ok(svg.ct.includes('image/svg+xml'));
  assert.ok(svg.text.includes('<svg') && svg.text.includes('OpenRouter'));
  const bad = await get('/card/cost/no-such-model-xyz.png', {}, env);
  assert.equal(bad.status, 400);
  assert.ok(bad.body && /no model matches/.test(bad.body.error), JSON.stringify(bad.body));
  assert.equal(calls.length, before, 'the page and the card made no upstream source call');
});

await test('worker: MCP lists cost_to_run (9 tools) and tools/call cost_to_run answers from the stored snapshot; a bad model is an honest tool error', async () => {
  const list = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tools = list.json.result.tools;
  assert.equal(tools.length, 12, 'the v35 tools plus price_history (v38) and venue_spread (v40)');
  const tool = tools.find((t) => t.name === 'cost_to_run');
  assert.ok(tool, 'cost_to_run is listed');
  assert.deepEqual(tool.inputSchema.required, ['model']);
  for (const k of ['model', 'calls_per_day', 'tokens_in_per_call', 'tokens_out_per_call', 'cache_hit', 'day']) {
    assert.ok(tool.inputSchema.properties[k], `schema ${k}`);
  }
  assert.equal(tool.inputSchema.properties.cache_hit.minimum, 0);
  assert.equal(tool.inputSchema.properties.cache_hit.maximum, 1);
  assert.ok(MCP_TOOL_NAMES.includes('cost_to_run'));
  for (const old of ['get_model_price', 'cheapest_models', 'price_changes', 'price_index', 'diem', 'venue_leaderboard', 'inference_index', 'daily_finding']) {
    assert.ok(MCP_TOOL_NAMES.includes(old), `existing tool ${old} kept`);
  }
  const call = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cost_to_run', arguments: { model: 'gemini-4-carbon', cache_hit: 0.8 } } });
  assert.equal(call.json.result.isError, undefined);
  const payload = JSON.parse(call.json.result.content[0].text);
  assert.equal(payload.model.slug, 'gemini-4-carbon');
  assert.equal(payload.workload.cache_hit, 0.8);
  assert.equal(payload.venues.length, 5);
  assert.equal(payload.venues.find((v) => v.venue === 'venice').input_basis, 'cached');
  assert.ok(payload.cheapest && payload.cheapest.venue);
  assert.equal(payload.day, today);
  // a missing model and an unknown model are tools/call results with isError:true, never zeros
  const miss = await mcpPost({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cost_to_run', arguments: {} } });
  assert.equal(miss.json.result.isError, true);
  assert.ok(/model is required/.test(miss.json.result.content[0].text));
  const unk = await mcpPost({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'cost_to_run', arguments: { model: 'no-such-model-xyz' } } });
  assert.equal(unk.json.result.isError, true);
  assert.ok(/no model matches/.test(unk.json.result.content[0].text));
  // v33/v34 tools still answer (nothing removed)
  const f = await mcpPost({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'daily_finding', arguments: {} } });
  assert.equal(f.json.result.isError, undefined);
  const l = await mcpPost({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'venue_leaderboard', arguments: {} } });
  assert.equal(l.json.result.isError, undefined);
});

await test('docs wiring: /api-docs, /llms.txt, /mcp and the finding / leaderboard pages name /api/cost, /cost, /card/cost and cost_to_run; the version is 35', async () => {
  assert.equal(PKG.version, '50.0.0');
  assert.equal(BOARD_VERSION, '50.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '50.0.0');
  assert.ok(JSON.stringify(mcpServerCard(ORIGIN)).includes('cost_to_run'), 'the /.well-known/mcp.json server card lists cost_to_run');
  const docs = await get('/api-docs', {}, env);
  assert.equal(docs.status, 200);
  for (const s of ['/api/cost', 'cost_to_run', '/cost', '/card/cost/']) assert.ok(docs.text.includes(s), `/api-docs has ${s}`);
  assert.ok(/Twelve tools/.test(docs.text), 'api-docs says twelve tools');
  const llms = await get('/llms.txt', {}, env);
  assert.equal(llms.status, 200);
  for (const s of ['/api/cost', 'cost_to_run', '/card/cost/<slug>.png', '/cost']) assert.ok(llms.text.includes(s), `llms.txt has ${s}`);
  const mcpPage = await get('/mcp', { headers: { accept: 'text/html' } }, env);
  assert.equal(mcpPage.status, 200);
  assert.ok(mcpPage.text.includes('cost_to_run'), '/mcp install page lists cost_to_run');
  assert.ok(mcpPage.text.includes('Tools (12)'), '/mcp install page says 12 tools');
  const finding = await get('/finding', {}, env);
  assert.equal(finding.status, 200);
  assert.ok(finding.text.includes('/cost'), '/finding links to the cost estimator');
  const lb = await get('/leaderboard', {}, env);
  assert.equal(lb.status, 200);
  assert.ok(lb.text.includes('/cost'), '/leaderboard links to the cost estimator');
});

console.log(`\n${passed} passed, ${failed} failed`);
