// test/v37.test.mjs — v37: the documented /api/cost contract (cache-aware agent cost estimator).
// Covers: argument parsing (tokens_in / tokens_out / days + the v35 aliases), the snapshot block,
// cache_hit with a published cached-input price and without one (never a silent discount), AntSeed
// labelled ask and excluded from cheapest_posted_list, a missing venue null (never $0), the savings
// math, diem_to_stake_per_day, the `days` horizon, a pinned snapshot, the 503 with no snapshot, and
// the worker routes + MCP tool + docs.
import assert from 'node:assert/strict';
import {
  COST_V37_DAYS_DEFAULT, COST_V37_DAYS_MAX, COST_PRICING_RULE, COST_ASSUMPTIONS_LIST,
  parseCostV37Args, costEstimate, costRowsHtml, costPageData, costPageHtml,
} from '../worker/cost.js';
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

// A stored snapshot row in the v35/v37 shape: k, s, v, o, a, d, p, x, f + cached-input keys vc/oc/dc.
const row = (slug, v = null, o = null, a = null, d = null, p = null, x = null, f = 0, cache = {}) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x, f,
  ...('vc' in cache ? { vc: cache.vc } : {}),
  ...('oc' in cache ? { oc: cache.oc } : {}),
  ...('dc' in cache ? { dc: cache.dc } : {}),
});
const snap = (day, rows, fetched_at = `${day}T05:00:00.000Z`) => ({ day, fetched_at, rows });

// gemini-4-carbon: venice 5/25 (cache 0.25), openrouter 4/20 (cache 0.2), deepinfra 4/20 (cache 0.8),
// surplus 5/25 (no cached price published), antseed not listed.
const CARBON = () => row('gemini-4-carbon', [5, 25], [4, 20], null, [4, 20], [5, 25], null, 0, { vc: 0.25, oc: 0.2, dc: 0.8 });
// gpt-4o-mini: AntSeed's ask 0.5/2 is cheaper than every posted list price.
const MINI = () => row('gpt-4o-mini', [1, 2], [2, 4], [0.5, 2], null, [1.5, 3], null, 0, { vc: 0.1 });
// gpt-5: every venue posts the same list price (10/40); no cached price anywhere.
const BIG = () => row('gpt-5', [10, 40], [10, 40], null, [10, 40], [10, 40], null, 0, {});
const oneDay = () => [snap('2026-12-31', [CARBON(), MINI(), BIG()])];

// ── 1. argument parsing (v37 names, v35 aliases, days) ──
await test('parseCostV37Args: model required; defaults calls 100, tokens_in 20000, tokens_out 2000, cache_hit 0, days 30; tokens_in/tokens_out map onto the v35 keys; the v35 names still work; bad days is an error', () => {
  assert.ok(parseCostV37Args({}).err && /model is required/.test(parseCostV37Args({}).err));
  assert.equal(COST_V37_DAYS_DEFAULT, 30);
  const d = parseCostV37Args({ model: 'gemini-4-carbon' });
  assert.equal(d.err, undefined);
  assert.deepEqual(d.ok, {
    model: 'gemini-4-carbon', calls_per_day: 100, tokens_in_per_call: 20000, tokens_out_per_call: 2000, cache_hit: 0, days: 30, day: null,
  });
  // the documented v37 names
  const v37 = parseCostV37Args({ model: 'gemini-4-carbon', calls_per_day: '200', tokens_in: '2000', tokens_out: '500', cache_hit: '0.5', days: '7' });
  assert.equal(v37.err, undefined);
  assert.deepEqual(v37.ok, {
    model: 'gemini-4-carbon', calls_per_day: 200, tokens_in_per_call: 2000, tokens_out_per_call: 500, cache_hit: 0.5, days: 7, day: null,
  });
  // the v35 names still resolve, and tokens_in wins when both are given
  const alias = parseCostV37Args({ model: 'm', tokens_in_per_call: '1000', tokens_out_per_call: '100' });
  assert.equal(alias.ok.tokens_in_per_call, 1000);
  assert.equal(alias.ok.tokens_out_per_call, 100);
  const both = parseCostV37Args({ model: 'm', tokens_in: '300', tokens_in_per_call: '1000' });
  assert.equal(both.ok.tokens_in_per_call, 300);
  // days bounds
  for (const bad of ['0', '-1', '366', 'abc', '1.5e9']) {
    const p = parseCostV37Args({ model: 'm', days: bad });
    assert.ok(p.err && /days must be a number from 1 to 365/.test(p.err), `days ${bad}`);
  }
  assert.equal(COST_V37_DAYS_MAX, 365);
  assert.equal(parseCostV37Args({ model: 'm', days: '1' }).ok.days, 1);
  assert.equal(parseCostV37Args({ model: 'm', days: '365' }).ok.days, 365);
  // a bad token count is still the v35 400
  assert.ok(/tokens_in_per_call must be/.test(parseCostV37Args({ model: 'm', tokens_in: 'x' }).err));
});

// ── 2. defaults + the v37 payload shape ──
await test('costEstimate defaults: params echoes every argument with its defaults, a snapshot block (day, read_at, snapshot_url), days 30, total_usd equals monthly_usd at 30 days, assumptions_list and pricing_rule present', () => {
  const c = costEstimate(oneDay(), { model: 'gemini-4-carbon', origin: 'https://x.example', generatedAt: 't' });
  assert.equal(c.error, undefined);
  assert.equal(c.slug, 'gemini-4-carbon');
  assert.deepEqual(c.params, {
    model: 'gemini-4-carbon', requested_model: 'gemini-4-carbon',
    calls_per_day: 100, tokens_in: 20000, tokens_out: 2000, tokens_in_per_call: 20000, tokens_out_per_call: 2000,
    cache_hit: 0, days: 30, day: null,
  });
  assert.equal(c.days, 30);
  assert.deepEqual(c.snapshot, {
    day: '2026-12-31', read_at: '2026-12-31T05:00:00.000Z',
    snapshot_url: 'https://x.example/api/prices?snapshot=2026-12-31&read_at=2026-12-31T05%3A00%3A00.000Z',
    pinned: false,
  });
  assert.equal(c.snapshot_url, c.snapshot.snapshot_url);
  assert.ok(Array.isArray(c.assumptions_list) && c.assumptions_list.length >= 8, 'assumptions_list is an array of strings');
  assert.ok(c.assumptions_list.every((s) => typeof s === 'string' && s.length > 10));
  assert.ok(c.assumptions_list.some((s) => /cache_rate_available/.test(s)), 'the no-silent-discount assumption is listed');
  assert.ok(c.assumptions_list.some((s) => /1 staked DIEM/.test(s)), 'the DIEM rule is listed');
  assert.deepEqual(COST_ASSUMPTIONS_LIST, c.assumptions_list.slice(0, COST_ASSUMPTIONS_LIST.length));
  assert.deepEqual(c.pricing_rule, COST_PRICING_RULE);
  for (const k of ['posted_list', 'antseed', 'cache', 'missing', 'total', 'cheapest_posted_list', 'savings_percent', 'diem']) {
    assert.ok(typeof c.pricing_rule[k] === 'string' && c.pricing_rule[k].length > 10, `pricing_rule.${k}`);
  }
  // 30 days: total_usd === monthly_usd on every listed venue
  for (const v of c.venues.filter((x) => x.listed)) {
    assert.equal(v.days, 30);
    assert.equal(v.total_usd, v.monthly_usd, `${v.venue} total = monthly at 30 days`);
    assert.equal(v.total_usd, Math.round(v.daily_usd * 30 * 1e6) / 1e6);
  }
  assert.equal(c.cheapest.total_usd, c.cheapest.monthly_usd);
});

// ── 3. the `days` horizon ──
await test('days: total_usd = daily_usd x days (7 days), monthly_usd stays daily_usd x 30, params and snapshot echo the horizon, and a pinned day is carried in the card URL', () => {
  const c = costEstimate(oneDay(), { model: 'gemini-4-carbon', days: 7, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(c.error, undefined);
  assert.equal(c.days, 7);
  assert.equal(c.params.days, 7);
  assert.ok(c.model.card_url.includes('days=7'), c.model.card_url);
  for (const v of c.venues.filter((x) => x.listed)) {
    assert.equal(v.days, 7);
    assert.equal(v.total_usd, Math.round(v.daily_usd * 7 * 1e6) / 1e6, `${v.venue} 7-day total`);
    assert.equal(v.monthly_usd, Math.round(v.daily_usd * 30 * 1e6) / 1e6, `${v.venue} monthly stays 30 days`);
  }
  assert.equal(c.cheapest.total_usd, Math.round(c.cheapest.daily_usd * 7 * 1e6) / 1e6);
  assert.equal(c.most_expensive.total_usd, Math.round(c.most_expensive.daily_usd * 7 * 1e6) / 1e6);
  const bad = costEstimate(oneDay(), { model: 'gemini-4-carbon', days: 0, origin: 'https://x.example' });
  assert.equal(bad.status, 400);
  assert.ok(/days must be a number from 1 to 365/.test(bad.error));
});

// ── 4. cache_hit with a published cached-input price ──
await test('cache_hit with a published cache rate: the cached-input price applies to cache_hit of the input tokens only on venues that publish one (Venice vc, OpenRouter oc, DeepInfra dc); cache_rate_available true; surplus keeps list input', () => {
  const c = costEstimate(oneDay(), { model: 'gemini-4-carbon', calls_per_day: 200, tokens_in: 2000, tokens_out: 500, cache_hit: 0.5, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(c.error, undefined);
  assert.equal(c.params.tokens_in, 2000);
  assert.equal(c.params.tokens_out, 500);
  assert.equal(c.params.calls_per_day, 200);
  const byV = Object.fromEntries(c.venues.map((v) => [v.venue, v]));
  // in 400k tokens/day (half cached), out 100k tokens/day
  // venice 5 in / 25 out, cached 0.25: (200k*5 + 200k*0.25 + 100k*25)/1e6 = (1e6 + 50k + 2.5e6)/1e6 = 3.55
  const vz = byV.venice;
  assert.equal(vz.cache_rate_available, true);
  assert.equal(vz.pricing, 'posted_list');
  assert.equal(vz.cached_input_price, 0.25);
  assert.equal(vz.cached_input_usd_per_1m, 0.25);
  assert.equal(vz.input, 5);
  assert.equal(vz.output, 25);
  assert.equal(vz.input_basis, 'cached');
  assert.equal(vz.daily_usd, 3.55);
  assert.equal(vz.cache_rate_note, null);
  // openrouter 4/20, cached 0.2: (200k*4 + 200k*0.2 + 100k*20)/1e6 = (800k + 40k + 2e6)/1e6 = 2.84
  assert.equal(byV.openrouter.daily_usd, 2.84);
  assert.equal(byV.openrouter.cache_rate_available, true);
  // deepinfra 4/20, cached 0.8: (800k + 160k + 2e6)/1e6 = 2.96
  assert.equal(byV.deepinfra.daily_usd, 2.96);
  // surplus 5/25 publishes no cached price: list input for every token = (400k*5 + 100k*25)/1e6 = 4.5
  assert.equal(byV.surplus.cache_rate_available, false);
  assert.equal(byV.surplus.cached_input_price, null);
  assert.equal(byV.surplus.input_basis, 'list');
  assert.equal(byV.surplus.daily_usd, 4.5);
  // the cheapest venue with the cache on is openrouter at 2.84/day
  assert.equal(c.cheapest.venue, 'openrouter');
  assert.equal(c.cheapest.pricing, 'posted_list');
  assert.equal(c.cheapest.daily_usd, 2.84);
  assert.equal(byV.openrouter.cheapest, true);
  assert.equal(byV.venice.cheapest, false);
});

// ── 5. cache_hit WITHOUT a published cache rate: no silent discount ──
await test('cache_hit without a published cache rate: every input token is billed at the posted input price (cache_rate_available false, a note saying so, never an assumed discount); the bill equals the cache_hit 0 bill', () => {
  const wl = { model: 'gemini-4-carbon', calls_per_day: 200, tokens_in: 2000, tokens_out: 500, origin: 'https://x.example', generatedAt: 't' };
  const off = costEstimate(oneDay(), { ...wl, cache_hit: 0 });
  const on = costEstimate(oneDay(), { ...wl, cache_hit: 0.9 });
  const su0 = off.venues.find((v) => v.venue === 'surplus');
  const su9 = on.venues.find((v) => v.venue === 'surplus');
  assert.equal(su9.cache_rate_available, false);
  assert.equal(su9.cached_input_price, null);
  assert.equal(su9.input_basis, 'list');
  assert.equal(su9.daily_usd, su0.daily_usd, 'surplus publishes no cached price: cache_hit 0.9 bills the same as cache_hit 0');
  assert.equal(su9.daily_usd, 4.5);
  assert.ok(/no cached-input price is published/.test(su9.cache_rate_note), su9.cache_rate_note);
  assert.ok(/no assumed discount/.test(su9.cache_rate_note), su9.cache_rate_note);
  // a model with no cached price anywhere: every venue is unchanged by cache_hit
  const g0 = costEstimate(oneDay(), { model: 'gpt-5', cache_hit: 0, origin: 'https://x.example', generatedAt: 't' });
  const g9 = costEstimate(oneDay(), { model: 'gpt-5', cache_hit: 0.9, origin: 'https://x.example', generatedAt: 't' });
  assert.deepEqual(g9.venues.map((v) => v.daily_usd), g0.venues.map((v) => v.daily_usd));
  for (const v of g9.venues.filter((x) => x.listed)) {
    assert.equal(v.cache_rate_available, false);
    assert.equal(v.input_basis, 'list');
    assert.equal(v.cached_input_price, null);
    assert.ok(/no assumed discount/.test(v.cache_rate_note));
  }
  // with cache_hit 0 and no published price the note does not claim a discount was skipped
  const g00 = g0.venues.find((v) => v.venue === 'venice');
  assert.ok(!/no assumed discount/.test(g00.cache_rate_note), g00.cache_rate_note);
});

// ── 6. AntSeed is an ask, never a posted list price ──
await test('AntSeed: priced with pricing "ask" and excluded from cheapest_posted_list; the cheapest overall can be the ask, the cheapest posted list is a different venue, and the AntSeed row says seller asks', () => {
  const c = costEstimate(oneDay(), { model: 'gpt-4o-mini', calls_per_day: 200, tokens_in: 2000, tokens_out: 500, cache_hit: 0, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(c.error, undefined);
  const byV = Object.fromEntries(c.venues.map((v) => [v.venue, v]));
  // in 400k/day, out 100k/day: antseed 0.5/2 -> (400k*0.5 + 100k*2)/1e6 = 0.4/day
  assert.equal(byV.antseed.pricing, 'ask');
  assert.equal(byV.antseed.daily_usd, 0.4);
  assert.ok(/seller ask/i.test(byV.antseed.note), byV.antseed.note);
  assert.equal(byV.antseed.cheapest, true, 'the ask is the cheapest priced row');
  assert.equal(c.cheapest.venue, 'antseed');
  assert.equal(c.cheapest.pricing, 'ask');
  // posted-list rows
  assert.equal(byV.venice.pricing, 'posted_list');
  assert.equal(byV.openrouter.pricing, 'posted_list');
  assert.equal(byV.deepinfra.pricing, 'posted_list');
  assert.equal(byV.surplus.pricing, 'posted_list');
  // cheapest POSTED LIST: venice 1/2 -> (400k*1 + 100k*2)/1e6 = 0.6/day; openrouter 2/4 -> 1.2; surplus 1.5/3 -> 0.9
  assert.equal(c.cheapest_posted_list.venue, 'venice');
  assert.equal(c.cheapest_posted_list.pricing, 'posted_list');
  assert.equal(c.cheapest_posted_list.daily_usd, 0.6);
  assert.equal(c.cheapest_posted_list.tied_with.length, 0);
  assert.ok(/AntSeed/.test(c.cheapest_posted_list.excludes), 'the exclusion is stated');
  assert.notEqual(c.cheapest_posted_list.venue, c.cheapest.venue);

  // a model with NO AntSeed listing: the ask is not listed, and cheapest_posted_list agrees with cheapest
  const g = costEstimate(oneDay(), { model: 'gemini-4-carbon', origin: 'https://x.example', generatedAt: 't' });
  const ga = g.venues.find((v) => v.venue === 'antseed');
  assert.equal(ga.listed, false);
  assert.equal(ga.pricing, 'ask', 'an unlisted AntSeed row is still labelled an ask');
  assert.equal(g.cheapest_posted_list.venue, g.cheapest.venue);
  assert.equal(g.cheapest_posted_list.pricing, 'posted_list');
});

// ── 7. a missing venue is null with a reason, never $0 ──
await test('missing venue: listed false, pricing kept, input/output/cached_input_price/daily_usd/total_usd all null, cheapest false, reason "not listed" — never $0', () => {
  const c = costEstimate(oneDay(), { model: 'gemini-4-carbon', origin: 'https://x.example', generatedAt: 't' });
  const a = c.venues.find((v) => v.venue === 'antseed');
  assert.equal(a.listed, false);
  assert.equal(a.rank, null);
  assert.equal(a.cheapest, false);
  for (const k of ['input', 'output', 'cached_input_price', 'cached_input_usd_per_1m', 'daily_usd', 'monthly_usd', 'total_usd', 'input_usd_per_1m', 'output_usd_per_1m']) {
    assert.equal(a[k], null, `${k} is null, never 0`);
  }
  assert.equal(a.cache_rate_available, false);
  assert.equal(a.reason, 'not listed');
  assert.ok(/not listed/.test(a.note));
  // no venue anywhere reports a 0 cost: a priced venue costs more than 0, a missing one is null
  for (const v of c.venues) {
    assert.ok(v.daily_usd === null || v.daily_usd > 0, `${v.venue} daily cost is null or > 0`);
  }
});

// ── 8. savings_percent, most_expensive, and the tied case ──
await test('savings math: savings_percent = (most_expensive - cheapest) / most_expensive x 100 (1 decimal) over the priced venues; most_expensive names the priciest venue and its pricing; one priced venue is null with a reason', () => {
  const c = costEstimate(oneDay(), { model: 'gpt-4o-mini', calls_per_day: 200, tokens_in: 2000, tokens_out: 500, origin: 'https://x.example', generatedAt: 't' });
  // priced: antseed 0.4, venice 0.6, surplus 0.9, openrouter 1.2; deepinfra not listed
  const cheapest = c.cheapest.daily_usd;
  const priciest = c.most_expensive.daily_usd;
  assert.equal(cheapest, 0.4);
  assert.equal(priciest, 1.2);
  assert.equal(c.most_expensive.venue, 'openrouter');
  assert.equal(c.most_expensive.pricing, 'posted_list');
  const expect = Math.round(((priciest - cheapest) / priciest) * 1000) / 10;
  assert.equal(c.savings_percent, expect);
  assert.equal(c.savings_percent, 66.7);
  assert.equal(c.savings_percent, c.saving.pct, 'savings_percent is the same number as saving.pct');
  assert.equal(c.most_expensive.total_usd, Math.round(priciest * 30 * 1e6) / 1e6);
  // the unlisted deepinfra venue is never compared
  assert.equal(c.venues.find((v) => v.venue === 'deepinfra').listed, false);
  // ties: gpt-5 posts 10/40 everywhere, so every venue ties, savings_percent is 0
  const g = costEstimate(oneDay(), { model: 'gpt-5', origin: 'https://x.example', generatedAt: 't' });
  assert.equal(g.savings_percent, 0);
  assert.equal(g.cheapest.tied, true);
  assert.ok(g.cheapest.tied_with.length >= 3);
  assert.equal(g.venues.filter((v) => v.cheapest).length, g.cheapest.tied_with.length + 1, 'every tied venue is flagged cheapest');
  // one priced venue only: null with a reason
  const solo = [snap('2026-12-31', [row('solo-model', [2, 8], null, null, null, null, null, 0, {})])];
  const s = costEstimate(solo, { model: 'solo-model', origin: 'https://x.example', generatedAt: 't' });
  assert.equal(s.venues_listed, 1);
  assert.equal(s.savings_percent, null);
  assert.equal(s.saving.pct, null);
  assert.ok(s.saving.reason);
  assert.equal(s.cheapest.venue, 'venice');
  assert.equal(s.most_expensive.venue, 'venice');
  assert.equal(s.cheapest_posted_list.venue, 'venice');
});

// ── 9. diem_to_stake_per_day ──
await test('diem_to_stake_per_day = ceil of the cheapest daily_usd (1 staked DIEM buys about $1 a day of inference credit); diem {rule, per_day, basis, note}; null when nothing is priced', () => {
  // gpt-4o-mini at 200 calls x 2000 in / 500 out: cheapest is AntSeed at 0.4/day -> 1 DIEM
  const c = costEstimate(oneDay(), { model: 'gpt-4o-mini', calls_per_day: 200, tokens_in: 2000, tokens_out: 500, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(c.cheapest.daily_usd, 0.4);
  assert.equal(c.diem_to_stake_per_day, 1, 'ceil(0.4) = 1');
  assert.equal(c.diem.per_day, 1);
  assert.deepEqual(c.diem.basis, { venue: 'antseed', daily_usd: 0.4 });
  assert.ok(/1 staked DIEM/.test(c.diem.rule));
  assert.ok(/about 1 staked DIEM/.test(c.diem.note), c.diem.note);
  // gemini-4-carbon with cache on, 200 calls: openrouter at 2.84/day -> ceil 3
  const carb = costEstimate(oneDay(), { model: 'gemini-4-carbon', calls_per_day: 200, tokens_in: 2000, tokens_out: 500, cache_hit: 0.5, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(carb.cheapest.daily_usd, 2.84);
  assert.equal(carb.diem_to_stake_per_day, 3, 'ceil(2.84) = 3');
  // an exact whole number stays whole (ceil(4) = 4), never 5 from float noise
  const exact = [snap('2026-12-31', [row('flat-model', [4, 20], null, null, null, null, null, 0, {})])];
  const e = costEstimate(exact, { model: 'flat-model', calls_per_day: 200, tokens_in: 2000, tokens_out: 500, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(e.cheapest.daily_usd, 3.6);
  assert.equal(e.diem_to_stake_per_day, 4);
  const whole = costEstimate(exact, { model: 'flat-model', calls_per_day: 100, tokens_in: 20000, tokens_out: 2000, origin: 'https://x.example', generatedAt: 't' });
  // (2e6*4 + 2e5*20)/1e6 = 8 + 4 = 12/day exactly
  assert.equal(whole.cheapest.daily_usd, 12);
  assert.equal(whole.diem_to_stake_per_day, 12);
  // nothing priced: null with a note, never 0
  const none = [snap('2026-12-31', [row('unpriced-model', null, null, null, null, null, null, 0, {})])];
  const n = costEstimate(none, { model: 'unpriced-model', origin: 'https://x.example', generatedAt: 't' });
  assert.equal(n.cheapest, null);
  assert.equal(n.diem_to_stake_per_day, null);
  assert.equal(n.diem.per_day, null);
  assert.equal(n.diem.basis, null);
  assert.ok(/no venue prices this model/.test(n.diem.note));
  assert.equal(n.cheapest_posted_list.venue, null);
  assert.equal(n.most_expensive, null);
  assert.equal(n.savings_percent, null);
});

// ── 10. a pinned snapshot ──
await test('pinned snapshot: day pins the stored day, the prices are that day\'s, snapshot.pinned is true, the snapshot_url pins both day and read_at, and a day that is not stored is 404', () => {
  const two = [
    snap('2026-12-30', [row('gemini-4-carbon', [2, 10], [4, 20], null, null, null, null, 0, { vc: 0.1 })]),
    snap('2026-12-31', [CARBON()]),
  ];
  const latest = costEstimate(two, { model: 'gemini-4-carbon', origin: 'https://x.example', generatedAt: 't' });
  assert.equal(latest.day, '2026-12-31');
  assert.equal(latest.pinned, false);
  assert.equal(latest.snapshot.day, '2026-12-31');
  assert.equal(latest.venues.find((v) => v.venue === 'venice').input, 5);
  const pinned = costEstimate(two, { model: 'gemini-4-carbon', day: '2026-12-30', origin: 'https://x.example', generatedAt: 't' });
  assert.equal(pinned.error, undefined);
  assert.equal(pinned.day, '2026-12-30');
  assert.equal(pinned.pinned, true);
  assert.equal(pinned.snapshot.pinned, true);
  assert.equal(pinned.params.day, '2026-12-30');
  assert.equal(pinned.snapshot.day, '2026-12-30');
  assert.equal(pinned.snapshot.read_at, '2026-12-30T05:00:00.000Z');
  assert.ok(pinned.snapshot.snapshot_url.includes('snapshot=2026-12-30'));
  assert.ok(pinned.snapshot.snapshot_url.includes('read_at=2026-12-30T05%3A00%3A00.000Z'));
  assert.equal(pinned.venues.find((v) => v.venue === 'venice').input, 2, 'the pinned day\'s price');
  assert.equal(pinned.venues.find((v) => v.venue === 'venice').cached_input_price, 0.1, 'the pinned day\'s cached price');
  assert.ok(pinned.model.card_url.includes('day=2026-12-30'), pinned.model.card_url);
  const missing = costEstimate(two, { model: 'gemini-4-carbon', day: '2026-12-01', origin: 'https://x.example' });
  assert.equal(missing.status, 404);
  assert.ok(/no stored snapshot for day 2026-12-01/.test(missing.error));
  assert.deepEqual(missing.extra.available.map((x) => x.day), ['2026-12-30', '2026-12-31']);
});

// ── 11. no stored snapshot is 503, an unknown model is 400 ──
await test('costEstimate with no stored snapshot is 503 {error, status} (never zeros); an unknown model is 400 with the known slugs', () => {
  const none = costEstimate([], { model: 'gemini-4-carbon', origin: 'https://x.example' });
  assert.equal(none.status, 503);
  assert.ok(/no snapshot/i.test(none.error));
  assert.equal(none.venues, undefined);
  assert.equal(none.cheapest, undefined);
  assert.equal(none.error.length > 0, true);
  const unk = costEstimate(oneDay(), { model: 'no-such-model-xyz', origin: 'https://x.example' });
  assert.equal(unk.status, 400);
  assert.ok(/no model matches/.test(unk.error));
  assert.ok(Array.isArray(unk.extra.known_slugs) && unk.extra.known_slugs.length >= 2);
  const noModel = costEstimate(oneDay(), { origin: 'https://x.example' });
  assert.equal(noModel.status, 400);
  assert.ok(/model is required/.test(noModel.error));
});

// ── 12. the page: the days input, the DIEM line, the caveats, and total_usd in the rows ──
await test('page: /cost has a days input, a DIEM line, the v37 pricing caveats (AntSeed ask, no silent discount), the rows show total_usd for the horizon, and the embedded data still computes in the browser with no fetch', () => {
  const snapshot = oneDay()[0];
  const data = costPageData(snapshot);
  const cost = costEstimate([snapshot], { model: 'gemini-4-carbon', origin: 'https://x.example', generatedAt: 't' });
  const html = costPageHtml({ cost, data, model: 'gemini-4-carbon', origin: 'https://x.example' });
  for (const s of ['id="cost-days"', 'id="cost-diem"', 'id="cost-total-head"', 'id="cost-rule-v37"', 'staked DIEM', 'cache_rate_available', 'posted list price', 'savings_percent']) {
    assert.ok(html.includes(s), `page has ${s}`);
  }
  assert.ok(html.includes('total (30d)'), 'the total column names the horizon');
  assert.ok(/about 12 staked DIEM/.test(html), 'the server-rendered DIEM line: openrouter 12/day -> 12 DIEM');
  assert.ok(!/\bfetch\s*\(/.test(html), 'no fetch in the page');
  // a 7-day page renders the 7-day total in the table, not the 30-day monthly
  const c7 = costEstimate([snapshot], { model: 'gemini-4-carbon', days: 7, origin: 'https://x.example', generatedAt: 't' });
  const html7 = costPageHtml({ cost: c7, data, model: 'gemini-4-carbon', origin: 'https://x.example' });
  const rows7 = costRowsHtml(c7);
  const oz = c7.venues.find((v) => v.venue === 'openrouter');
  assert.ok(rows7.includes(`$${oz.total_usd.toFixed(2)}`), `7-day openrouter total ${oz.total_usd} in the rows`);
  assert.ok(html7.includes('total (7d)'));
  assert.ok(html7.includes('for 7 days'));
  // the four v35 form ids are still there
  for (const id of ['cost-model', 'cost-calls', 'cost-in', 'cost-out', 'cost-hit']) assert.ok(html.includes(`id="${id}"`), id);
});

// ── 13. the worker routes ──
const ORIGIN = 'https://app-price-board.example';
const calls = stubFetch();
const worker = (await import('../worker/index.js?t=v37')).default;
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
const mcpPost = async (body, e = env) => {
  const res = await worker.fetch(new Request(ORIGIN + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), e, ctx);
  return { status: res.status, json: await res.json() };
};
const db = fakeD1();
const env = { DB: db };
const today = new Date().toISOString().slice(0, 10);

await test('worker: GET /api/cost with no stored snapshot is 503 {error, unavailable} and makes NO upstream source call; days=0 is 400', async () => {
  const before = calls.length;
  const r = await get('/api/cost?model=gemini-4-carbon', {}, { DB: fakeD1() });
  assert.equal(r.status, 503);
  assert.equal(r.body.unavailable, true);
  assert.ok(/no snapshot/i.test(r.body.error));
  assert.equal(r.body.venues, undefined);
  assert.equal(calls.length, before, 'no upstream source call');
  const bad = await get('/api/cost?model=gemini-4-carbon&days=0', {}, { DB: fakeD1() });
  assert.equal(bad.status, 400);
  assert.ok(/days must be a number from 1 to 365/.test(bad.body.error));
});

await test('worker: GET /api/cost?calls_per_day=200&tokens_in=2000&tokens_out=500&days=7&cache_hit=0.5 returns the v37 payload from the stored snapshot (no upstream read)', async () => {
  const seed = await get('/api/leaderboard', {}, env);
  assert.equal(seed.status, 200);
  const before = calls.length;
  const r = await get('/api/cost?model=gemini-4-carbon&calls_per_day=200&tokens_in=2000&tokens_out=500&days=7&cache_hit=0.5', {}, env);
  assert.equal(r.status, 200);
  assert.equal(calls.length, before, 'the cost read made no upstream source call');
  const b = r.body;
  for (const k of ['slug', 'params', 'snapshot', 'days', 'assumptions_list', 'pricing_rule', 'cheapest_posted_list', 'most_expensive', 'savings_percent', 'diem_to_stake_per_day', 'diem']) {
    assert.ok(k in b, `top-level ${k}`);
  }
  assert.equal(b.slug, 'gemini-4-carbon');
  assert.equal(b.days, 7);
  assert.equal(b.params.calls_per_day, 200);
  assert.equal(b.params.tokens_in, 2000);
  assert.equal(b.params.tokens_out, 500);
  assert.equal(b.params.cache_hit, 0.5);
  assert.equal(b.params.days, 7);
  assert.equal(b.snapshot.day, today);
  assert.ok(b.snapshot.snapshot_url.includes(`snapshot=${today}`));
  assert.equal(b.venues.length, 5);
  for (const v of b.venues) {
    assert.ok(['posted_list', 'ask'].includes(v.pricing), `${v.venue} pricing`);
    assert.equal(typeof v.cache_rate_available, 'boolean');
    assert.equal(typeof v.cheapest, 'boolean');
    if (v.listed) assert.equal(v.total_usd, Math.round(v.daily_usd * 7 * 1e6) / 1e6);
    else assert.equal(v.total_usd, null);
  }
  assert.equal(b.venues.find((v) => v.venue === 'antseed').pricing, 'ask');
  assert.equal(b.cheapest_posted_list.pricing, 'posted_list');
  assert.notEqual(b.cheapest_posted_list.venue, 'antseed');
  const cheapDaily = b.cheapest.daily_usd;
  assert.equal(b.diem_to_stake_per_day, Math.max(1, Math.ceil(cheapDaily - 1e-9)));
  // the v37 spelling and the v35 alias give the same bill
  const alias = await get('/api/cost?model=gemini-4-carbon&calls_per_day=200&tokens_in_per_call=2000&tokens_out_per_call=500&days=7&cache_hit=0.5', {}, env);
  assert.equal(alias.status, 200);
  assert.deepEqual(alias.body.venues.map((v) => v.daily_usd), b.venues.map((v) => v.daily_usd));
  // the page renders
  const page = await get('/cost?model=gemini-4-carbon&days=7', { headers: { accept: 'text/html' } }, env);
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('id="cost-days"') && page.text.includes('total (7d)') && page.text.includes('id="cost-diem"'));
});

await test('worker: MCP lists cost_to_run with the v37 arguments (tokens_in, tokens_out, days) and tools/call answers with the v37 payload', async () => {
  assert.equal(BOARD_VERSION, '49.0.0');
  const list = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tools = list.json.result.tools;
  assert.equal(tools.length, 12);
  const tool = tools.find((t) => t.name === 'cost_to_run');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, ['model']);
  for (const k of ['model', 'calls_per_day', 'tokens_in', 'tokens_out', 'tokens_in_per_call', 'tokens_out_per_call', 'cache_hit', 'days', 'day']) {
    assert.ok(tool.inputSchema.properties[k], `schema ${k}`);
  }
  assert.equal(tool.inputSchema.properties.days.minimum, 1);
  assert.equal(tool.inputSchema.properties.days.maximum, 365);
  assert.ok(tool.description.includes('days'));
  assert.ok(tool.description.includes('diem_to_stake_per_day'));
  assert.ok(tool.description.includes('cache_rate_available'));
  const call = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cost_to_run', arguments: { model: 'gemini-4-carbon', calls_per_day: 200, tokens_in: 2000, tokens_out: 500, cache_hit: 0.5, days: 7 } } });
  assert.equal(call.json.result.isError, undefined);
  const p = JSON.parse(call.json.result.content[0].text);
  assert.equal(p.params.days, 7);
  assert.equal(p.days, 7);
  assert.equal(p.params.tokens_in, 2000);
  assert.ok(p.snapshot && p.snapshot.day === today);
  assert.ok(typeof p.diem_to_stake_per_day === 'number');
  assert.ok(p.cheapest_posted_list && p.cheapest_posted_list.pricing === 'posted_list');
  assert.equal(p.venues.find((v) => v.venue === 'antseed').pricing, 'ask');
  // a bad days is a tool error, not zeros
  const bad = await mcpPost({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cost_to_run', arguments: { model: 'gemini-4-carbon', days: 999 } } });
  assert.equal(bad.json.result.isError, true);
  assert.ok(/days must be a number from 1 to 365/.test(bad.json.result.content[0].text));
});

await test('docs wiring: version 49.0.0, /api-docs, /llms.txt and /mcp name tokens_in, tokens_out, days, diem_to_stake_per_day and cache_rate_available', async () => {
  assert.equal(PKG.version, '49.0.0');
  assert.equal(BOARD_VERSION, '49.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '49.0.0');
  const docs = await get('/api-docs', { headers: { accept: 'text/html' } }, env);
  assert.equal(docs.status, 200);
  for (const s of ['/api/cost', 'tokens_in=', 'days=', 'diem_to_stake_per_day', 'cache_rate_available', 'cheapest_posted_list', 'pricing']) {
    assert.ok(docs.text.includes(s), `/api-docs has ${s}`);
  }
  const llms = await get('/llms.txt', {}, env);
  assert.equal(llms.status, 200);
  for (const s of ['/api/cost?model=<slug>', 'tokens_in=20000', 'days=30', 'diem_to_stake_per_day', 'cost_to_run {model, calls_per_day?, tokens_in?, tokens_out?, cache_hit?, days?, day?}']) {
    assert.ok(llms.text.includes(s), `llms.txt has ${s}`);
  }
  const mcpPage = await get('/mcp', { headers: { accept: 'text/html' } }, env);
  assert.equal(mcpPage.status, 200);
  assert.ok(mcpPage.text.includes('cost_to_run'));
  assert.ok(/cost_to_run/.test(JSON.stringify(MCP_TOOLS.map((t) => t.name))));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
