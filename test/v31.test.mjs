// node test/v31.test.mjs — v31: the inference price index (GET /api/index, GET /index, MCP tool
// inference_index).
//
// Checks the pure builder directly (basket selection, the coverage-normalised mean with a missing
// venue, a missing venue never $0, the headline, null-not-0 history, the chart SVG from 2+ points
// and from 1 point, the error-not-zero path) and the worker routes (200 JSON with the documented
// top-level fields, 400 bad arguments, 503 {"error"} when D1 is unreadable or no basket model
// exists, the mobile-first page, the MCP tool, the docs, the sitemap, the 404 list, the usage
// grouping).

import assert from 'node:assert/strict';
import {
  POPULAR_BASKET, INDEX_BASKET_ID, INDEX_MIN_VENUES, INDEX_VENUES,
  venuePrices, rowsByKey, selectBasket, basketDay, headlineChange, parseIndexArgs, inferenceIndex,
  indexChartSvg, indexPageHtml,
} from '../worker/basket-index.js';
import { MCP_TOOLS, MCP_TOOL_NAMES, BOARD_VERSION } from '../worker/mcp.js';
import { normalizePath } from '../worker/usage.js';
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

const row = (slug, v = null, o = null, a = null, d = null, p = null, f = 0) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x: null, f,
});
const snap = (day, rows, fetched_at = `${day}T05:00:00.000Z`) => ({ day, fetched_at, rows });

// ── the fixed basket definition ──
await test('POPULAR_BASKET: the fixed documented list names the widely used models, with board slug aliases', () => {
  const names = POPULAR_BASKET.map((b) => b.name);
  for (const n of ['gpt-4o-mini', 'gpt-4o', 'gpt-5', 'claude-sonnet-4-5', 'claude-haiku-4-5', 'gemini-2-5-flash', 'gemini-2-5-pro', 'deepseek-v3-2', 'deepseek-r1', 'llama-3-3-70b', 'qwen-3-235b', 'glm-4-6', 'gpt-oss-120b']) {
    assert.ok(names.includes(n), `the basket names ${n}`);
  }
  assert.ok(POPULAR_BASKET.every((b) => Array.isArray(b.slugs) && b.slugs.length > 0), 'every entry carries its slug spellings');
  assert.equal(INDEX_BASKET_ID, 'popular');
  assert.equal(INDEX_MIN_VENUES, 3, 'a basket model needs 3 venues by default');
  assert.deepEqual(INDEX_VENUES, ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus']);
  assert.equal(new Set(names).size, names.length, 'no duplicate basket candidate');
});

// ── the pure helpers ──
await test('venuePrices: a venue lists a model only with a finite positive posted pair for BOTH bases; free rows, zero, negative and missing are not prices', () => {
  const r = row('m', [1, 2], [0, 2], [3, 0], [null, 4], [0.5, -1]);
  assert.deepEqual(venuePrices(r), { venice: { input_mu: 1000000, output_mu: 2000000 } });
  assert.deepEqual(venuePrices(row('free', [0, 0], null, null, null, null, 1)), {}, 'a free row lists no venue');
  assert.deepEqual(venuePrices(row('none')), {});
  assert.deepEqual(venuePrices(null), {});
  const both = row('q', [1.5, 3], null, null, [2, 1], [0.25, 0.5]);
  assert.deepEqual(Object.keys(venuePrices(both)), ['venice', 'deepinfra', 'surplus']);
});

await test('rowsByKey: indexes a snapshot by the compact key, first row wins, skips junk', () => {
  const m = rowsByKey([row('gemini-4-carbon', [5, 25]), row('gemini-4-carbon', [9, 9]), null, {}]);
  assert.equal(m.get('gemini4carbon').v[0], 5, 'first row wins');
  assert.equal(m.size, 1);
  assert.equal(rowsByKey(null).size, 0);
});

await test('selectBasket: a candidate enters when its row exists and is listed on at least minVenues venues; short ones are skipped with a reason, missing ones absent', () => {
  const rows = [
    row('gemini-4-carbon', [5, 25], [4, 20], [0.8, 1.99], [4, 20], [2, 10]), // 5 venues -> in
    row('openai-gpt-6-astra', [10, 50], [10, 50], [1.33, 6.63]),             // 3 venues -> in at 3
    row('llama-3-3-70b', [0.7, 2.8], null, [0.378, 1.512]),                  // 2 venues -> skipped
    row('deepseek-v3-2', [0.26, 0.38], null, [0.14, 0.209], null, [0.26, 0.38]), // 4 venues -> in
    row('openai-gpt-oss-120b', [0, 0], null, null, null, null, 1),            // free row -> skipped (0 venues)
  ];
  const { basket, skipped, absent } = selectBasket(rows, { minVenues: 3 });
  const slugs = basket.map((b) => b.slug);
  assert.deepEqual(slugs, ['openai-gpt-6-astra', 'gemini-4-carbon', 'deepseek-v3-2'], 'chosen in POPULAR_BASKET order, only the listed ones');
  assert.deepEqual(basket.find((b) => b.slug === 'gemini-4-carbon').venues, ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus']);
  assert.deepEqual(basket.find((b) => b.slug === 'openai-gpt-6-astra').venues, ['venice', 'openrouter', 'antseed']);
  const sk = Object.fromEntries(skipped.map((s) => [s.name, s]));
  assert.deepEqual(sk['llama-3-3-70b'].venues, ['venice', 'antseed']);
  assert.ok(/fewer than min_venues 3/.test(sk['llama-3-3-70b'].reason), 'the reason names min_venues');
  assert.ok(/listed on 0 of the five venues/.test(sk['gpt-oss-120b'].reason), 'a free row has no posted price');
  assert.ok(absent.includes('gpt-4o-mini'), 'a candidate with no row is absent, not skipped');
  // min_venues=2 lets the two-venue model in
  const two = selectBasket(rows, { minVenues: 2 });
  assert.ok(two.basket.some((b) => b.slug === 'llama-3-3-70b'), 'min_venues=2 admits llama-3-3-70b');
  // a candidate whose alias resolves a vendor-prefixed slug: gpt-oss-120b -> openai-gpt-oss-120b
  const oss = selectBasket([row('openai-gpt-oss-120b', [0.07, 0.3], [0.09, 0.36], [0.024, 0.096], [0.037, 0.17], [0.07, 0.3])]);
  assert.equal(oss.basket.length, 1);
  assert.equal(oss.basket[0].name, 'gpt-oss-120b');
  assert.equal(oss.basket[0].slug, 'openai-gpt-oss-120b');
  // qwen-3-235b resolves the board's long slug
  const qwen = selectBasket([row('qwen3-235b-a22b-instruct-2507', [0.15, 0.75], null, [0.075, 0.375], [0.09, 0.55], [0.15, 0.75])]);
  assert.equal(qwen.basket[0].name, 'qwen-3-235b');
});

// ── the math ──
await test('basketDay: the coverage-normalised mean with a missing venue (sum over the models it lists, mean = sum / covered, 0 covered is null, never 0)', () => {
  const basket = [
    { name: 'a', slug: 'a', key: 'a', venues: ['venice', 'openrouter'] },
    { name: 'b', slug: 'b', key: 'b', venues: ['venice', 'openrouter'] },
    { name: 'c', slug: 'c', key: 'c', venues: ['venice'] },
  ];
  const rows = [
    row('a', [1, 4], [1.5, 3]),      // venice 1/4, openrouter 1.5/3
    row('b', [2, 5], [2.5, 6]),      // venice 2/5, openrouter 2.5/6
    row('c', [3, 6]),                // venice 3/6 only (no other venue)
  ];
  const day = basketDay(snap('2026-12-30', rows), basket);
  const v = Object.fromEntries(day.venues.map((x) => [x.venue, x]));
  // venice covers all 3: sum 1+2+3 = 6 in, 4+5+6 = 15 out; mean 2 in, 5 out
  assert.equal(v.venice.models_covered, 3);
  assert.equal(v.venice.coverage_pct, 100);
  assert.equal(v.venice.input_sum_usd, 6);
  assert.equal(v.venice.output_sum_usd, 15);
  assert.equal(v.venice.mean_input_usd, 2);
  assert.equal(v.venice.mean_output_usd, 5);
  // openrouter covers 2 of 3: sum 4 in, 9 out; mean 2 in, 4.5 out; coverage 66.7%
  assert.equal(v.openrouter.models_covered, 2);
  assert.equal(v.openrouter.coverage_pct, 66.7);
  assert.equal(v.openrouter.input_sum_usd, 4);
  assert.equal(v.openrouter.output_sum_usd, 9);
  assert.equal(v.openrouter.mean_input_usd, 2);
  assert.equal(v.openrouter.mean_output_usd, 4.5);
  // a venue that lists none of the basket is null everywhere, never 0
  for (const name of ['antseed', 'deepinfra', 'surplus']) {
    assert.equal(v[name].models_covered, 0);
    assert.equal(v[name].coverage_pct, 0);
    assert.equal(v[name].input_sum_usd, null, `${name} input sum is null, never 0`);
    assert.equal(v[name].output_sum_usd, null);
    assert.equal(v[name].mean_input_usd, null, `${name} mean is null, never 0`);
    assert.equal(v[name].mean_output_usd, null);
  }
  // headline: each model at its cheapest posted venue: a 1 (venice in) + b 2 + c 3 = 6 in;
  // a 3 (openrouter out) + b 5 (venice out) + c 6 = 14 out
  assert.deepEqual(day.headline, { input_usd: 6, output_usd: 14, models_priced: 3, basket_size: 3 });
  assert.equal(day.models_priced, 3);
});

await test('basketDay: an exact tie for the cheapest counts once (the price is the same), and a basket model missing from the day is not charged as 0', () => {
  const basket = [
    { name: 'a', slug: 'a', key: 'a', venues: ['venice', 'openrouter'] },
    { name: 'b', slug: 'b', key: 'b', venues: ['venice'] },
  ];
  const rows = [
    row('a', [1, 2], [1, 2]), // tied cheapest input 1 and output 2
    row('b', null, null, null), // row exists but lists no venue today
  ];
  const day = basketDay(snap('2026-12-30', rows), basket);
  assert.equal(day.models_priced, 1, 'only the priced basket model counts');
  assert.deepEqual(day.headline, { input_usd: 1, output_usd: 2, models_priced: 1, basket_size: 2 });
  const v = Object.fromEntries(day.venues.map((x) => [x.venue, x]));
  assert.equal(v.venice.models_covered, 1);
  assert.equal(v.venice.mean_input_usd, 1);
  const m = day.by_model[0];
  assert.deepEqual(m.cheapest_input.venues, ['venice', 'openrouter'], 'both tied venues are named');
  assert.equal(m.cheapest_input.price, 1);
  // a missing row on an earlier day: no venue counts it (never a $0 sum)
  const earlier = basketDay(snap('2026-12-29', [row('a', [1, 2], [1, 2])]), basket);
  assert.equal(earlier.models_priced, 1);
  assert.equal(earlier.headline.input_usd, 1);
});

await test('headlineChange: null + a reason when there is no earlier day or the coverage differs, never 0; otherwise the delta and pct', () => {
  const b = (day, input, output, priced = 2, size = 2) => ({
    day, basket_size: size, models_priced: priced,
    headline: { input_usd: input, output_usd: output, models_priced: priced, basket_size: size },
  });
  const none = headlineChange(b('2026-12-30', 4, 10), null);
  assert.equal(none.change, null);
  assert.ok(/no earlier stored day/.test(none.reason));
  const same = headlineChange(b('2026-12-30', 4, 10), b('2026-12-30', 4, 10));
  assert.equal(same.change, null);
  assert.ok(/earliest stored day/.test(same.reason));
  const diff = headlineChange(b('2026-12-31', 3, 8), b('2026-12-30', 4, 10));
  assert.equal(diff.reason, null);
  assert.equal(diff.change.against_day, '2026-12-30');
  assert.equal(diff.change.days_back, 1);
  assert.deepEqual(diff.change.input, { from_usd: 4, to_usd: 3, delta_usd: -1, pct: -25 });
  assert.deepEqual(diff.change.output, { from_usd: 10, to_usd: 8, delta_usd: -2, pct: -20 });
  // coverage differs (one basket model priced on the earlier day only): null with a reason
  const cov = headlineChange(b('2026-12-31', 3, 8, 2, 2), b('2026-12-30', 4, 10, 1, 2));
  assert.equal(cov.change, null);
  assert.ok(/basket coverage differs/.test(cov.reason), cov.reason);
  // the earlier day priced nothing at all: null with a reason, never a division by zero
  const zero = headlineChange(b('2026-12-31', 3, 8, 2, 2), { day: '2026-12-30', basket_size: 2, models_priced: 0, headline: { input_usd: null, output_usd: null, models_priced: 0, basket_size: 2 } });
  assert.equal(zero.change, null);
  assert.ok(/no basket model/.test(zero.reason));
});

// ── the whole index ──
const basketRows = (gemIn, astraIn = [10, 50]) => [
  row('gemini-4-carbon', [gemIn, gemIn * 4], [gemIn - 1, gemIn * 4 - 5], [0.8, 1.99], [gemIn - 1, gemIn * 4 - 5], [gemIn - 2, gemIn * 4 - 10]),
  row('openai-gpt-6-astra', astraIn, astraIn, [0.04, 0.2]),
];

await test('inferenceIndex: null-not-0 history — one stored day is no change with a reason, never 0; two days give a like-for-like change', () => {
  const one = inferenceIndex([snap('2026-12-31', basketRows(5))], { generatedAt: 'x' });
  assert.equal(one.days, 1);
  assert.equal(one.change_1d, null);
  assert.ok(typeof one.change_1d_reason === 'string' && one.change_1d_reason.length > 0);
  assert.equal(one.change_since_first, null);
  assert.ok(typeof one.change_since_first_reason === 'string');
  assert.equal(one.basket_size, 2);
  assert.deepEqual(one.basket_models.map((b) => b.name), ['gpt-6-astra', 'gemini-4-carbon']);
  assert.equal(one.headline.models_priced, 2);
  assert.equal(one.history.length, 1);
  assert.equal(one.history[0].day, '2026-12-31');
  // headline: gemini cheapest input = 3 (surplus p 3) -> wait: min(5,4,0.8,4,3) = 0.8 (antseed); astra min(10,10,0.04) = 0.04
  assert.equal(one.headline.input_usd, 0.84);
  // output: gemini min(20,15,1.99,15,10) = 1.99; astra min(50,50,0.2) = 0.2
  assert.equal(one.headline.output_usd, 2.19);

  const two = inferenceIndex([snap('2026-12-30', basketRows(6)), snap('2026-12-31', basketRows(5))], { generatedAt: 'x' });
  assert.equal(two.days, 2);
  assert.ok(two.change_1d, 'two days with the same coverage give a change');
  assert.equal(two.change_1d.against_day, '2026-12-30');
  assert.equal(two.change_1d.days_back, 1);
  assert.equal(two.change_1d.models_priced, 2);
  // the gemini change only moves the cheapest venue when the cheap one moves: 0.8 and 0.04 unchanged -> 0
  assert.equal(two.change_1d.input.from_usd, two.change_1d.input.to_usd);
  assert.equal(two.change_1d.input.delta_usd, 0);
  // change_since_first is the same earlier day when only two days are stored
  assert.equal(two.change_since_first.against_day, '2026-12-30');
  assert.deepEqual(two.history.map((d) => d.day), ['2026-12-30', '2026-12-31']);
  // three days: change_1d is the previous day, change_since_first is the earliest
  const three = inferenceIndex([
    snap('2026-12-29', basketRows(9, [20, 80])),
    snap('2026-12-30', basketRows(6, [15, 60])),
    snap('2026-12-31', basketRows(5)),
  ], { generatedAt: 'x' });
  assert.equal(three.change_1d.against_day, '2026-12-30');
  assert.equal(three.change_since_first.against_day, '2026-12-29');
  assert.equal(three.change_since_first.days_back, 2);
  // 2026-12-29: gemini cheapest input = min(9,8,0.8,8,7)=0.8; astra min(20,20,0.04)=0.04 -> 0.84; same as today?
  // today gemini 0.8 + astra 0.04 = 0.84: the cheap venues held, so the change is a real 0 (not null)
  assert.equal(three.change_since_first.input.delta_usd, 0);
  assert.equal(three.change_since_first.input.pct, 0);
  // a day whose basket coverage differs makes the change null + a reason
  const partial = inferenceIndex([snap('2026-12-30', [row('gemini-4-carbon', [5, 20], [4, 15], [0.8, 1.99], [4, 15], [3, 10])]), snap('2026-12-31', basketRows(5))], { generatedAt: 'x' });
  // the basket is chosen from the LAST day (2 models); on 2026-12-30 only gemini is priced -> coverage differs
  assert.equal(partial.change_1d, null);
  assert.ok(/basket coverage differs/.test(partial.change_1d_reason), partial.change_1d_reason);
});

await test('inferenceIndex: error, not zeros — no snapshot, no rows, or no basket model is { error, status: 503 } with no headline and no history', () => {
  for (const bad of [null, undefined, [], {}, [{ day: '2026-12-31', rows: [] }], [{ day: '2026-12-31' }]]) {
    const out = inferenceIndex(bad);
    assert.ok(typeof out.error === 'string' && out.error.length > 0, `error for ${JSON.stringify(bad)}`);
    assert.equal(out.status, 503);
    assert.equal(out.headline, undefined, 'no headline on an error');
    assert.equal(out.venues, undefined);
    assert.equal(out.history, undefined);
  }
  // rows exist but no popular model is listed on 3 venues
  const thin = inferenceIndex([snap('2026-12-31', [row('gemini-4-carbon', [5, 25], [4, 20])])]);
  assert.ok(/no basket model/i.test(thin.error));
  assert.equal(thin.status, 503);
  assert.equal(thin.headline, undefined);
  // min_venues too high for the data (every basket model here lists 4 venues) is the same error
  const four = [row('gemini-4-carbon', [5, 20], [4, 15], [0.8, 1.99], [4, 15], null)];
  const high = inferenceIndex([snap('2026-12-31', four)], { minVenues: 5 });
  assert.ok(/no basket model/i.test(high.error));
  assert.equal(high.status, 503);
  // bad arguments are 400, not 503 and not a payload
  const badMv = inferenceIndex([snap('2026-12-31', basketRows(5))], { minVenues: 9 });
  assert.equal(badMv.status, 400);
  assert.ok(/min_venues/.test(badMv.error));
  const badBasket = inferenceIndex([snap('2026-12-31', basketRows(5))], { basket: 'cheap' });
  assert.equal(badBasket.status, 400);
  assert.ok(/basket "cheap" is not supported/.test(badBasket.error));
  // parseIndexArgs: defaults and rejections
  assert.deepEqual(parseIndexArgs(null, null), { basket: 'popular', minVenues: 3 });
  assert.deepEqual(parseIndexArgs('popular', '2'), { basket: 'popular', minVenues: 2 });
  assert.ok(parseIndexArgs('nope', '').err);
  assert.ok(parseIndexArgs('popular', '0').err);
});

await test('inferenceIndex: the basket is chosen from the latest stored day and the same basket prices every earlier day; ?detail=1 adds the per-model cheapest venue', () => {
  const days = [snap('2026-12-29', basketRows(9, [20, 80])), snap('2026-12-31', basketRows(5))];
  const out = inferenceIndex(days, { detail: true, generatedAt: 'x' });
  assert.deepEqual(out.history.map((d) => d.day), ['2026-12-29', '2026-12-31']);
  assert.equal(out.change_1d.against_day, '2026-12-29', 'the previous STORED day, even with a gap in the dates');
  assert.equal(out.change_1d.days_back, 2);
  for (const d of out.history) {
    assert.equal(d.basket_size, 2, 'the same 2-model basket on every stored day');
    assert.equal(d.by_model.length, 2);
    assert.ok(Array.isArray(d.by_model[0].cheapest_input.venues));
  }
  assert.equal(out.history[0].venues.length, 5);
  const noDetail = inferenceIndex(days, { generatedAt: 'x' });
  assert.equal(noDetail.history[0].by_model, undefined, 'by_model is only there with detail=1');
  // top-level mirrors the latest day
  assert.deepEqual(out.headline, out.history[out.history.length - 1].headline);
  assert.deepEqual(out.venues, out.history[out.history.length - 1].venues);
  assert.ok(out.note.includes('posted list prices only'));
});

// ── the chart SVG ──
const hist = (points) => points.map(([day, input, output]) => ({ day, headline: { input_usd: input, output_usd: output } }));

await test('indexChartSvg: 2+ points draw polylines (input and output), y-axis labels in $ per 1M tokens and x labels as dates', () => {
  const svg = indexChartSvg(hist([['2026-12-29', 4.2, 16.8], ['2026-12-30', 3.1, 12.4], ['2026-12-31', 2.05, 8.2]]));
  assert.ok(svg.startsWith('<svg') && svg.includes('viewBox="0 0 640 240"'), 'an inline svg with a viewBox');
  assert.ok(svg.includes('style="display:block;width:100%'), 'width 100% of its container, no fixed width');
  assert.equal((svg.match(/<polyline/g) || []).length, 2, 'one polyline for input and one for output');
  assert.ok(/<polyline[^>]*points="\d+(\.\d+)?,\d+(\.\d+)? \d/.test(svg), 'a polyline of at least 2 points');
  assert.ok(svg.includes('input') && svg.includes('output'), 'the legend names both series');
  assert.ok(/>\$[\d.]+</.test(svg), 'y-axis labels in $ per 1M tokens');
  assert.ok(svg.includes('$ per 1M tokens'), 'the axis is labelled $ per 1M tokens');
  for (const d of ['2026-12-29', '2026-12-30', '2026-12-31']) assert.ok(svg.includes(d), `x label ${d}`);
  assert.ok(!svg.includes('no history yet'), 'no empty note with 2+ points');
  assert.ok(!/NaN|undefined/.test(svg));
  // a gap (null headline) breaks the line instead of drawing a 0
  const gap = indexChartSvg(hist([['2026-12-29', 4.2, 16.8], ['2026-12-30', null, null], ['2026-12-31', 2.05, 8.2]]));
  assert.ok(!/<polyline/.test(gap), 'a single point on each side of a gap is a dot, not a line');
  assert.equal((gap.match(/<circle/g) || []).length, 4, 'both points drawn as dots');
});

await test('indexChartSvg: exactly 1 point draws the point and the "no history yet" note; no point is an empty string', () => {
  const svg = indexChartSvg(hist([['2026-12-31', 2.05, 8.2]]));
  assert.ok(svg.startsWith('<svg') && svg.includes('viewBox="0 0 640 240"'));
  assert.ok(!/<polyline/.test(svg), 'no line with a single point');
  assert.equal((svg.match(/<circle/g) || []).length, 2, 'the single point is drawn for input and for output');
  assert.ok(svg.includes('no history yet'), 'the no-history note');
  assert.ok(svg.includes('2026-12-31'), 'its date');
  assert.ok(/>\$[\d.]+</.test(svg), 'a y-axis label in $ per 1M tokens');
  assert.equal(indexChartSvg([]), '');
  assert.equal(indexChartSvg(null), '');
  assert.equal(indexChartSvg([{ day: '2026-12-31', headline: { input_usd: null, output_usd: null } }]), '', 'a point with no price is not a point');
});

// ── the page ──
await test('indexPageHtml: mobile-first (viewport meta, no fixed widths), the basket, the inline SVG chart, the per-venue table, links back to / and /api-docs', () => {
  const idx = inferenceIndex([snap('2026-12-30', basketRows(6)), snap('2026-12-31', basketRows(5))], { generatedAt: '2026-12-31T12:00:00.000Z' });
  const page = indexPageHtml({ idx, origin: 'https://app-price-board.example', fetchedAt: idx.read_at });
  assert.ok(page.startsWith('<!doctype html>'));
  assert.ok(page.includes('name="viewport"'), 'mobile viewport');
  assert.ok(!/<svg[^>]*width="\d+"/.test(page), 'the chart svg carries no fixed width attribute');
  assert.ok(/<svg[^>]*viewBox="0 0 640 240"[^>]*style="display:block;width:100%;height:auto;max-width:100%"/.test(page), 'the chart scales to 100% of its container');
  assert.ok(page.includes('id="headline"') && page.includes('id="h-input"') && page.includes('id="h-output"'));
  assert.ok(page.includes('id="chart"') && page.includes('<svg') && page.includes('viewBox="0 0 640 240"'), 'the inline code-drawn SVG chart');
  assert.ok(page.includes('id="venues"') && page.includes('Models covered') && page.includes('Coverage') && page.includes('Mean input') && page.includes('Mean output'), 'the per-venue table');
  assert.ok(/Coverage-normalised cost|coverage-normalised cost/.test(page), 'the mean is explained as coverage-normalised');
  assert.ok(page.includes('id="basket"') && page.includes('gpt-6-astra') && page.includes('gemini-4-carbon'), 'the chosen basket');
  assert.ok(page.includes('href="/m/gemini-4-carbon"'), 'each basket model links to its page');
  assert.ok(page.includes('href="/api-docs"'), 'links to /api-docs');
  assert.ok(page.includes('href="/"'), 'links back to /');
  assert.ok(page.includes('id="method"') && page.includes('Posted list prices only') && page.includes('never used') && page.includes('never 0'), 'methodology');
  assert.ok(!/<script/i.test(page), 'no script');
  assert.ok(!/<link[^>]+rel="stylesheet"/.test(page), 'no external stylesheet');
  assert.ok(!/NaN|undefined/.test(page), 'no NaN or undefined');
  // a single stored day: the one point + the no-history note, never an invented change
  const one = inferenceIndex([snap('2026-12-31', basketRows(5))], { generatedAt: 'x' });
  const onePage = indexPageHtml({ idx: one });
  assert.ok(onePage.includes('no history yet'), 'the no-history note');
  assert.ok(onePage.includes('id="no-history"'), 'the change block says there is no earlier day');
  // unavailable: an error renders the unavailable panel, never a table of zeros
  const bad = indexPageHtml({ idx: { error: 'no snapshot: the stored snapshots could not be read from D1', status: 503 }, fetchedAt: 'x' });
  assert.ok(bad.includes('id="unavailable"') && bad.includes('no snapshot'));
  assert.ok(!bad.includes('id="venues"'), 'no venue table on an unavailable page');
  assert.ok(!bad.includes('id="basket"'), 'no basket on an unavailable page');
});

// ── the worker routes ──
const ORIGIN = 'https://app-price-board.example';
stubFetch();
const worker = (await import('../worker/index.js?t=v31')).default;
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
const DAY = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

await test('worker: GET /api/index is 200 JSON with the documented fields, the basket, the per-venue means and the null-not-0 change on a fresh DB', async () => {
  const r = await get('/api/index');
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'));
  assert.equal(r.res.headers.get('access-control-allow-origin'), '*');
  const b = r.body;
  for (const k of ['generated_at', 'read_at', 'snapshot_day', 'basket', 'min_venues', 'basket_size', 'basket_models', 'basket_skipped', 'basket_absent', 'basket_definition', 'headline', 'venues', 'change_1d', 'change_1d_reason', 'change_since_first', 'change_since_first_reason', 'history', 'days', 'note']) {
    assert.ok(k in b, `top-level ${k}`);
  }
  assert.equal(b.basket, 'popular');
  assert.equal(b.min_venues, 3);
  assert.equal(b.snapshot_day, new Date().toISOString().slice(0, 10));
  assert.equal(b.read_at, b.fetched_at, 'read_at is the snapshot timestamp of the same board read');
  assert.ok(b.basket_size >= 1, 'the fixture board yields a basket');
  assert.equal(b.basket_models.length, b.basket_size);
  assert.ok(b.basket_models.every((m) => Array.isArray(m.venues) && m.venues.length >= 3), 'each chosen model carries its venues (3+)');
  assert.equal(b.basket_skipped.length + b.basket_absent.length + b.basket_size, POPULAR_BASKET.length, 'every candidate is accounted for');
  assert.equal(b.venues.length, 5);
  for (const v of b.venues) {
    for (const k of ['venue', 'models_covered', 'coverage_pct', 'input_sum_usd', 'output_sum_usd', 'mean_input_usd', 'mean_output_usd']) assert.ok(k in v, `venue field ${k}`);
    if (v.models_covered === 0) assert.equal(v.mean_input_usd, null, 'a venue with no basket model is null, never 0');
  }
  assert.equal(b.days, 1, 'a fresh DB has today only');
  assert.equal(b.history.length, 1);
  assert.equal(b.change_1d, null);
  assert.ok(typeof b.change_1d_reason === 'string' && b.change_1d_reason.length > 0, 'null + a reason, never 0');
  assert.equal(b.change_since_first, null);
  // min_venues and basket arguments
  const mv2 = await get('/api/index?min_venues=2');
  assert.equal(mv2.status, 200);
  assert.equal(mv2.body.min_venues, 2);
  assert.ok(mv2.body.basket_size >= b.basket_size, 'a lower min_venues never shrinks the basket');
  const d = await get('/api/index?detail=1');
  assert.equal(d.status, 200);
  assert.ok(Array.isArray(d.body.history[0].by_model), 'detail=1 carries the per-model cheapest venue');
  const badMv = await get('/api/index?min_venues=9');
  assert.equal(badMv.status, 400);
  assert.ok(badMv.body.error);
  const badBasket = await get('/api/index?basket=cheap');
  assert.equal(badBasket.status, 400);
  assert.ok(/not supported/.test(badBasket.body.error));
});

await test('worker: with stored earlier days the index has a history and a like-for-like change; /index renders the chart with 2+ points', async () => {
  const db = fakeD1();
  const e = { DB: db };
  const [gptAstra, gem, astra] = [null, basketRows(9, [20, 80])[0], basketRows(9, [20, 80])[1]];
  const dayA = DAY(2);
  const dayB = DAY(1);
  db.rows.set(dayA, { day: dayA, json: JSON.stringify({ day: dayA, fetched_at: `${dayA}T05:00:00.000Z`, rows: [gem, astra] }), created_at: `${dayA}T05:00:00.000Z` });
  db.rows.set(dayB, { day: dayB, json: JSON.stringify({ day: dayB, fetched_at: `${dayB}T05:00:00.000Z`, rows: basketRows(7, [15, 60]) }), created_at: `${dayB}T05:00:00.000Z` });
  const r = await get('/api/index', {}, e);
  assert.equal(r.status, 200);
  const b = r.body;
  assert.ok(b.days >= 3, `today + 2 seeded days (got ${b.days})`);
  assert.deepEqual(b.history.map((x) => x.day), [dayA, dayB, new Date().toISOString().slice(0, 10)].sort());
  assert.ok(b.change_1d, 'a change against the previous stored day');
  assert.equal(b.change_1d.against_day, dayB);
  assert.ok(b.change_since_first, 'a change against the earliest stored day');
  assert.equal(b.change_since_first.against_day, dayA);
  assert.equal(typeof b.change_1d.input.delta_usd, 'number');
  assert.equal(typeof b.change_1d.output.pct, 'number');
  // the page: the chart draws polylines from the 3 points and the change is printed, not "no history yet"
  const pg = await get('/index', {}, e);
  assert.equal(pg.status, 200);
  assert.ok(pg.ct.includes('text/html'));
  assert.ok(pg.text.includes('name="viewport"'), 'mobile viewport');
  assert.ok(pg.text.includes('<svg') && pg.text.includes('<polyline'), 'the code-drawn line chart from the stored days');
  assert.ok(pg.text.includes(dayA) && pg.text.includes(dayB), 'the x-axis dates');
  assert.ok(pg.text.includes('vs 1 day ago') && pg.text.includes('vs earliest stored day'), 'both changes printed');
  assert.ok(pg.text.includes('href="/"') && pg.text.includes('href="/api-docs"'), 'links back to / and /api-docs');
  assert.ok(!/NaN|undefined/.test(pg.text), 'no NaN or undefined on the page');
  assert.ok(!/<script/i.test(pg.text), 'no script on the page');
});

await test('worker: 503 {"error": ...} when the stored snapshots cannot be read (or no basket model exists) — never a payload of zeros, and the page says unavailable', async () => {
  // a DB whose snapshot reads throw: the strict reader returns null -> 503 unavailable, never zeros
  const inner = fakeD1();
  const broken = {
    prepare(sql) {
      if (/^\s*SELECT/i.test(sql) && /snapshots/i.test(sql)) throw new Error('D1 snapshots unreadable');
      return inner.prepare(sql);
    },
    batch: (s) => inner.batch(s),
  };
  const e2 = { DB: broken };
  const r = await get('/api/index', {}, e2);
  assert.equal(r.status, 503);
  assert.ok(/no snapshot|stored snapshots/i.test(r.body.error), r.body.error);
  assert.equal(r.body.unavailable, true);
  assert.equal(r.body.headline, undefined, 'no headline on an unavailable read');
  assert.equal(r.body.history, undefined);
  assert.equal(r.body.basket_size, undefined, 'never a basket_size of 0');
  const pg = await get('/index', {}, e2);
  assert.equal(pg.status, 200);
  assert.ok(pg.text.includes('id="unavailable"'), 'the page shows the unavailable panel');
  assert.ok(!pg.text.includes('id="venues"'), 'no table of zeros');
  // every upstream failing: the live snapshot has no rows at all -> 503, never zeros
  stubFetch({ veniceFail: true, openrouterFail: true, antseedFail: true, surplusPricesFail: true, surplusMarketsFail: true, deepinfraFail: true });
  const w2 = (await import('../worker/index.js?t=v31-503')).default;
  const e3 = { DB: fakeD1() };
  const res = await w2.fetch(new Request(ORIGIN + '/api/index'), e3, ctx);
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.ok(/no snapshot|no basket model/i.test(body.error), body.error);
  assert.equal(body.headline, undefined);
  assert.equal(body.venues, undefined);
  assert.equal(body.basket_size, undefined);
  // the MCP tool answers the same failure as isError:true, never a payload of zeros
  const tool = await mcpPost(w2, e3, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'inference_index', arguments: {} } });
  assert.equal(tool.json.result.isError, true);
  const payload = JSON.parse(tool.json.result.content[0].text);
  assert.ok(typeof payload.error === 'string' && payload.error.length > 0);
  assert.equal(payload.headline, undefined);
  stubFetch();
});

await test('MCP: inference_index is registered, returns the same JSON as /api/index, and rejects bad arguments with an honest error', async () => {
  assert.ok(MCP_TOOL_NAMES.includes('inference_index'));
  const tool = MCP_TOOLS.find((x) => x.name === 'inference_index');
  assert.ok(tool.description.length > 100 && /basket/.test(tool.description));
  assert.deepEqual(tool.inputSchema.properties.basket.enum, ['popular']);
  assert.equal(tool.inputSchema.properties.min_venues.type, 'integer');
  assert.equal(tool.inputSchema.properties.min_venues.default, 3);
  const list = await mcpPost(worker, env, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.ok(list.json.result.tools.some((x) => x.name === 'inference_index'));
  const call = await mcpPost(worker, env, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'inference_index', arguments: { basket: 'popular', min_venues: 3 } } });
  assert.equal(call.json.result.isError, undefined);
  const p = JSON.parse(call.json.result.content[0].text);
  for (const k of ['generated_at', 'read_at', 'snapshot_day', 'basket', 'min_venues', 'basket_size', 'basket_models', 'headline', 'venues', 'change_1d', 'history', 'days']) assert.ok(k in p, `MCP payload ${k}`);
  const api = await get('/api/index');
  assert.deepEqual(Object.keys(p).filter((k) => k !== 'fetched_at').sort(), Object.keys(api.body).filter((k) => k !== 'fetched_at').sort());
  assert.deepEqual(p.headline, api.body.headline);
  // bad arguments
  const badMv = await mcpPost(worker, env, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'inference_index', arguments: { min_venues: 9 } } });
  assert.equal(badMv.json.result.isError, true);
  assert.ok(/min_venues/.test(JSON.parse(badMv.json.result.content[0].text).error));
  const badBasket = await mcpPost(worker, env, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'inference_index', arguments: { basket: 'cheap' } } });
  assert.equal(badBasket.json.result.isError, true);
});

await test('wiring: the version is 31.0.0 (package.json + server card), the docs, the 404 list, the sitemap, llms.txt and the install page name the index', async () => {
  assert.equal(BOARD_VERSION, '51.0.0');
  assert.equal(PKG.version, '51.0.0');
  assert.ok(MCP_TOOLS.some((t) => t.name === 'inference_index'));
  const apiDocs = await get('/api-docs');
  assert.ok(apiDocs.text.includes('/api/index'), '/api-docs documents /api/index');
  assert.ok(apiDocs.text.includes('inference_index'), '/api-docs names the MCP tool');
  assert.ok(/Twelve tools/.test(apiDocs.text), '/api-docs says twelve tools');
  const llms = await get('/llms.txt');
  for (const s of ['/api/index', '/index', 'inference_index']) assert.ok(llms.text.includes(s), `llms.txt names ${s}`);
  const nf = await get('/api/nope');
  assert.ok(nf.body.endpoints.some((e) => e.startsWith('/api/index')), 'the 404 endpoint list names /api/index');
  assert.ok(nf.body.endpoints.includes('/index'), 'the 404 endpoint list names /index');
  const sm = await get('/sitemap.xml');
  assert.ok(sm.text.includes(`<loc>${ORIGIN}/index</loc>`), 'the sitemap lists /index');
  const home = await get('/');
  assert.ok(home.text.includes('href="/index"'), 'the landing page links /index');
  const install = await get('/mcp', { headers: { accept: 'text/html' } });
  assert.ok(install.status === 200 && install.text.includes('inference_index'), 'the install page has a panel for inference_index');
  const card = await get('/.well-known/mcp.json');
  assert.ok(card.body.tools.some((t) => t.name === 'inference_index'), '/.well-known/mcp.json lists inference_index');
  const sc = await get('/mcp/server-card');
  assert.ok(sc.body.version === '51.0.0', 'the v1 server card carries the board version');
});

await test('usage: /index is a page view under its own name and /api/index keeps its own API name', () => {
  assert.deepEqual(normalizePath('/index'), { path: '/index', path_group: 'page' });
  assert.deepEqual(normalizePath('/index/'), { path: '/index', path_group: 'page' });
  assert.deepEqual(normalizePath('/api/index'), { path: '/api/index', path_group: 'api' });
  assert.deepEqual(normalizePath('/'), { path: '/', path_group: 'page' }, 'the home page is unchanged');
});

console.log(failed ? `\n${passed} passed, ${failed} failed` : `\n${passed} passed`);
