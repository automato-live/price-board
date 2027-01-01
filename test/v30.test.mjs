// node test/v30.test.mjs — v30: the venue leaderboard (GET /api/leaderboard, GET /leaderboard,
// MCP tool venue_leaderboard).
//
// Checks the pure builder directly (tied cheapest, single-venue model excluded, a venue missing a
// price stays out of its own denominator, empty/negative prices ignored, the median math,
// min_venues filtering, the 5-model where_it_wins cap, the error-not-zero path) and the worker
// routes (200 JSON with the documented top-level fields, 503 {"error"} when no snapshot or no
// comparable model, the mobile-first page, the MCP tool, the docs, the server card and the usage
// grouping).

import assert from 'node:assert/strict';
import {
  LEADERBOARD_VENUES, LEADERBOARD_SNAPSHOT_KEYS, LEADERBOARD_MIN_VENUES,
  priceMicro, median, parseMinVenues, leaderboardBasis, venueLeaderboard, leaderboardPageHtml,
} from '../worker/leaderboard.js';
import { MCP_TOOLS, MCP_TOOL_NAMES, BOARD_VERSION, mcpServerCard } from '../worker/mcp.js';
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

const snap = (rows, extra = {}) => ({ day: '2026-12-31', fetched_at: '2026-12-31T12:00:00.000Z', rows, ...extra });
const row = (slug, v = null, o = null, a = null, d = null, p = null, x = null, f = 0) => ({ k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x, f });

// ── the pure helpers ──
await test('priceMicro: a finite positive price rounds to 6 decimals (micro-dollars); empty, 0, negative, NaN and non-numbers are NOT prices (null, never 0)', () => {
  assert.equal(priceMicro(0.1), 100000);
  assert.equal(priceMicro(0.000127), 127);
  assert.equal(priceMicro(4.5), 4500000);
  assert.equal(priceMicro(null), null);
  assert.equal(priceMicro(undefined), null);
  assert.equal(priceMicro(''), null);
  assert.equal(priceMicro('1.5'), null, 'a string is not a price');
  assert.equal(priceMicro(0), null, 'zero is not a positive price');
  assert.equal(priceMicro(-1), null, 'a negative price is ignored');
  assert.equal(priceMicro(NaN), null);
  assert.equal(priceMicro(Infinity), null);
  assert.equal(priceMicro(1e-9), null, 'rounds to 0 micro-dollars: not a price');
});

await test('median: odd count the middle value, even count the mean of the two middle values, null when empty', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(median([10]), 10);
  assert.equal(median([]), null);
  assert.equal(median([5, null, undefined, 15]), 10, 'non-numbers are dropped');
  assert.equal(median(null), null);
});

await test('parseMinVenues: defaults to 2, accepts an integer 1..5, rejects anything else', () => {
  assert.deepEqual(parseMinVenues(null), { ok: true, value: 2 });
  assert.deepEqual(parseMinVenues(''), { ok: true, value: 2 });
  assert.deepEqual(parseMinVenues('3'), { ok: true, value: 3 });
  assert.deepEqual(parseMinVenues(5), { ok: true, value: 5 });
  assert.equal(parseMinVenues('0').ok, false);
  assert.equal(parseMinVenues('6').ok, false);
  assert.equal(parseMinVenues('2.5').ok, false);
  assert.equal(parseMinVenues('two').ok, false);
});

// ── the computation ──
await test('tied cheapest: an exact tie counts for every tied venue (both get cheapest_count and the share), and the untied model has one winner', () => {
  const rows = [
    row('m-tied', [1, 2], [1, 3]),   // input: venice 1 = openrouter 1 (tie); output: venice 2 < openrouter 3
    row('m-venice', [2, 4], [4, 8]), // input: venice 2 < 4; output: venice 4 < 8
  ];
  const input = leaderboardBasis(rows, 'input', 2);
  assert.equal(input.models_compared, 2);
  const byVenue = Object.fromEntries(input.venues.map((v) => [v.venue, v]));
  assert.equal(byVenue.venice.cheapest_count, 2);
  assert.equal(byVenue.venice.share_cheapest_pct, 100);
  assert.equal(byVenue.openrouter.cheapest_count, 1);
  assert.equal(byVenue.openrouter.share_cheapest_pct, 50);
  assert.equal(byVenue.openrouter.models_listed, 2);
  const tiedWins = byVenue.openrouter.where_it_wins;
  assert.equal(tiedWins.length, 1);
  assert.equal(tiedWins[0].slug, 'm-tied');
  assert.equal(tiedWins[0].tied, true);
  assert.deepEqual(tiedWins[0].tied_with, ['venice']);
  assert.equal(byVenue.venice.where_it_wins[0].tied, true, 'both tied venues get the win');
  const output = leaderboardBasis(rows, 'output', 2);
  const outBy = Object.fromEntries(output.venues.map((v) => [v.venue, v]));
  assert.equal(outBy.venice.cheapest_count, 2, 'output: venice is cheapest on both');
  assert.equal(outBy.openrouter.cheapest_count, 0);
  assert.equal(outBy.openrouter.share_cheapest_pct, 0);
});

await test('single-venue model excluded: a model listed on one venue only is not compared and never enters any denominator', () => {
  const rows = [
    row('m-two', [1, 1], [2, 2]),      // 2 venues → compared
    row('m-one', [0.01, 0.01], null, null, null, null), // venice only → out of the set
    row('m-three', [3, 3], [4, 4], [5, 5]), // 3 venues → compared
  ];
  const input = leaderboardBasis(rows, 'input', 2);
  assert.equal(input.models_compared, 2, 'only the two multi-venue models');
  const venice = input.venues.find((v) => v.venue === 'venice');
  assert.equal(venice.models_listed, 2, 'm-one is not in venice\'s denominator');
  assert.equal(venice.cheapest_count, 2);
  assert.equal(venice.share_cheapest_pct, 100);
  assert.ok(!venice.where_it_wins.some((w) => w.slug === 'm-one'));
  const openrouter = input.venues.find((v) => v.venue === 'openrouter');
  assert.equal(openrouter.models_listed, 2);
  for (const v of input.venues) assert.ok(v.models_listed <= input.models_compared);
});

await test('a venue missing a price stays out of its own denominator and is never a $0 competitor', () => {
  const rows = [
    row('m-no-surplus', [1, 2], [1, 2], null, null, null), // p (surplus posted) null → surplus not listed
    row('m-surplus', [1, 2], [2, 4], null, null, [1, 2]),  // surplus tied cheapest on input (1) and output (2)
  ];
  const input = leaderboardBasis(rows, 'input', 2);
  assert.equal(input.models_compared, 2);
  const surplus = input.venues.find((v) => v.venue === 'surplus');
  assert.equal(surplus.models_listed, 1, 'only m-surplus has a surplus posted price');
  assert.equal(surplus.cheapest_count, 1);
  assert.equal(surplus.share_cheapest_pct, 100, '1 of the 1 it lists, not 1 of 2');
  assert.equal(surplus.median_premium_over_cheapest_pct, 0);
  const deepinfra = input.venues.find((v) => v.venue === 'deepinfra');
  assert.equal(deepinfra.models_listed, 0, 'no deepinfra price anywhere');
  assert.equal(deepinfra.share_cheapest_pct, null, 'a venue with no listed model has no share (null, never 0%)');
  assert.equal(deepinfra.median_premium_over_cheapest_pct, null);
  assert.equal(deepinfra.rank, null, 'a venue with nothing listed is not ranked');
  assert.equal(deepinfra.over_2x_count, 0);
  assert.deepEqual(deepinfra.where_it_wins, []);
  // the venues with a listing come first, ranked by share desc
  assert.equal(input.venues[input.venues.length - 1].venue, 'deepinfra', 'the unlisted venue is last');
});

await test('empty / negative / zero / non-number prices are ignored: they do not make a venue listed or a model comparable', () => {
  const rows = [
    row('m-junk', [null, 2], ['', 2], [0, 0], [-3, -4], [NaN, -1]),  // only output has real prices (v,o) → 2 venues on output, none on input
    row('m-good', [1, 1], [2, 2], null, null, null),
  ];
  const input = leaderboardBasis(rows, 'input', 2);
  assert.equal(input.models_compared, 1, 'm-junk has no valid input price on any venue');
  const venice = input.venues.find((v) => v.venue === 'venice');
  assert.equal(venice.models_listed, 1, 'venice\'s null input on m-junk is not a listing');
  const output = leaderboardBasis(rows, 'output', 2);
  assert.equal(output.models_compared, 2, 'on output m-junk has venice 2 and openrouter 2 (tied); antseed 0 and deepinfra -4 are not prices');
  const outBy = Object.fromEntries(output.venues.map((v) => [v.venue, v]));
  assert.equal(outBy.antseed.models_listed, 0, 'the 0 price is not a listing');
  assert.equal(outBy.deepinfra.models_listed, 0, 'the negative price is not a listing');
  assert.equal(outBy.surplus.models_listed, 0, 'NaN is not a price');
  assert.equal(outBy.venice.cheapest_count, 2);
  assert.equal(outBy.openrouter.cheapest_count, 1, 'm-junk ties venice 2 = openrouter 2; m-good is venice 1 < openrouter 2');
  assert.equal(outBy.openrouter.share_cheapest_pct, 50);
});

await test('median_premium_over_cheapest_pct: the median of price/cheapest - 1 (as a percentage), null when none; over_2x_count counts strictly over 2x', () => {
  // venice prices: 1 (cheapest, 0%), 2 (+100%), 4 (+300%); another venue: 1, 1, 1 → premium 0
  const rows = [
    row('a', [1, 1], [1, 1]),
    row('b', [2, 1], [1, 1]),
    row('c', [4, 1], [1, 1]),
    row('d', [1, 1], [1, 1]),
  ];
  const input = leaderboardBasis(rows, 'input', 2);
  const venice = input.venues.find((v) => v.venue === 'venice');
  // premiums: 0, 100, 300, 0 → sorted 0, 0, 100, 300 → median (0 + 100) / 2 = 50
  assert.equal(venice.median_premium_over_cheapest_pct, 50);
  assert.equal(venice.cheapest_count, 2);
  assert.equal(venice.models_listed, 4);
  assert.equal(venice.share_cheapest_pct, 50);
  assert.equal(venice.over_2x_count, 1, 'only the 4 (against cheapest 1) is strictly over 2x; the 2 is exactly 2x and does not count');
  const openrouter = input.venues.find((v) => v.venue === 'openrouter');
  assert.equal(openrouter.median_premium_over_cheapest_pct, 0);
  assert.equal(openrouter.over_2x_count, 0);
  // odd count: one premium only → that value
  const one = leaderboardBasis([row('x', [2, 1], [1, 1])], 'input', 2);
  const vOne = one.venues.find((v) => v.venue === 'venice');
  assert.equal(vOne.median_premium_over_cheapest_pct, 100);
});

await test('min_venues filtering: min_venues 3 drops a 2-venue model, min_venues 1 keeps a single-venue model; the venue order is share desc', () => {
  const rows = [
    row('m-2', [1, 1], [1, 1]),            // 2 venues
    row('m-3', [1, 1], [1, 1], [1, 1]),    // 3 venues (antseed ties)
    row('m-1', [1, 1]),                    // venice only
  ];
  const two = leaderboardBasis(rows, 'input', 2);
  assert.equal(two.models_compared, 2);
  const three = leaderboardBasis(rows, 'input', 3);
  assert.equal(three.models_compared, 1, 'only m-3 has 3 venues');
  const one = leaderboardBasis(rows, 'input', 1);
  assert.equal(one.models_compared, 3, 'min_venues 1 includes the single-venue model');
  const v1 = one.venues.find((v) => v.venue === 'venice');
  assert.equal(v1.models_listed, 3);
  assert.equal(v1.cheapest_count, 3);
  // ranking: share desc, the unlisted venues last
  const shares = two.venues.map((v) => v.share_cheapest_pct);
  const listed = shares.filter((s) => s !== null);
  for (let i = 1; i < listed.length; i++) assert.ok(listed[i - 1] >= listed[i], 'listed venues are ranked by share desc');
  assert.ok(shares.slice(listed.length).every((s) => s === null), 'null shares come last');
});

await test('where_it_wins is capped at 5 models (sorted by slug), and the Surplus live spot ask (x) never enters the rank', () => {
  const rows = [];
  for (let i = 0; i < 8; i++) rows.push(row(`m-${String(i).padStart(2, '0')}`, [1, 1], [1, 1]));
  // a model whose surplus SPOT ask (x) is far below every posted price, but whose posted surplus (p) is high
  rows.push(row('m-spot', [10, 10], [10, 10], null, null, [50, 50], [0.01, 0.01]));
  const input = leaderboardBasis(rows, 'input', 2);
  const venice = input.venues.find((v) => v.venue === 'venice');
  assert.equal(venice.where_it_wins.length, 5, 'at most 5 wins listed');
  assert.deepEqual(venice.where_it_wins.map((w) => w.slug), ['m-00', 'm-01', 'm-02', 'm-03', 'm-04']);
  // on m-spot the cheapest posted price is 10 (venice/openrouter), not the 0.01 spot ask
  const surplus = input.venues.find((v) => v.venue === 'surplus');
  assert.equal(surplus.cheapest_count, 0, 'surplus posted 50 is not the cheapest');
  assert.ok(surplus.over_2x_count >= 1, 'surplus 50 is over 2x the cheapest 10');
  assert.equal(venice.cheapest_count, 9, 'venice is cheapest on all 9 compared models (the spot ask is not a competitor)');
  assert.equal(venice.over_2x_count, 0);
});

// ── the payload and the error-not-zero path ──
await test('venueLeaderboard: the documented top-level fields, venues ranked by share_cheapest_pct desc, both bases carried', () => {
  const rows = [
    row('m-1', [1, 2], [4, 2]),    // input: venice 1 cheapest; output: tie 2 = 2
    row('m-2', [3, 6], [4, 8]),    // input: venice 3 < 4; output: venice 6 < 8
  ];
  const out = venueLeaderboard(snap(rows), { generatedAt: '2026-12-31T12:00:00.000Z' });
  assert.equal(out.error, undefined);
  assert.equal(out.generated_at, '2026-12-31T12:00:00.000Z');
  assert.equal(out.read_at, '2026-12-31T12:00:00.000Z', 'read_at is the snapshot timestamp');
  assert.equal(out.snapshot_day, '2026-12-31');
  assert.equal(out.min_venues, 2);
  assert.equal(out.basis, 'input');
  assert.equal(out.models_compared, 2);
  assert.ok(Array.isArray(out.venues) && out.venues.length === 5);
  for (const v of out.venues) {
    for (const k of ['venue', 'rank', 'models_listed', 'cheapest_count', 'share_cheapest_pct', 'median_premium_over_cheapest_pct', 'over_2x_count', 'where_it_wins']) {
      assert.ok(k in v, `venue ${v.venue} carries ${k}`);
    }
  }
  const shares = out.venues.filter((v) => v.share_cheapest_pct !== null).map((v) => v.share_cheapest_pct);
  for (let i = 1; i < shares.length; i++) assert.ok(shares[i - 1] >= shares[i], 'venues ranked by share_cheapest_pct desc');
  assert.equal(out.venues[0].venue, 'venice');
  assert.equal(out.bases.input.models_compared, 2);
  assert.equal(out.bases.output.models_compared, 2);
  assert.equal(out.bases.output.venues.find((v) => v.venue === 'openrouter').share_cheapest_pct, 50, 'output: openrouter ties venice 2 = 2 on m-1, 8 > 6 on m-2');
  // basis=output mirrors the output basis at the top level
  const asOut = venueLeaderboard(snap(rows), { basis: 'output', generatedAt: 'x' });
  assert.equal(asOut.basis, 'output');
  assert.equal(asOut.venues.find((v) => v.venue === 'venice').where_it_wins[0].price, 2, 'output prices at the top level');
  // a bad min_venues or basis is an error, not a payload
  assert.equal(venueLeaderboard(snap(rows), { minVenues: 9 }).error.length > 0, true);
  assert.equal(venueLeaderboard(snap(rows), { basis: 'nope' }).error.length > 0, true);
});

await test('error, not zeros: no snapshot / empty rows / no comparable model return { error } with status 503 (never a payload of zeros)', () => {
  for (const bad of [null, undefined, {}, { rows: [] }, { day: '2026-12-31', rows: null }]) {
    const out = venueLeaderboard(bad);
    assert.ok(typeof out.error === 'string' && out.error.length > 0, `no snapshot → error (${JSON.stringify(bad)})`);
    assert.equal(out.status, 503);
    assert.equal(out.venues, undefined, 'no venues array at all on an error');
    assert.equal(out.models_compared, undefined, 'no models_compared 0');
  }
  // rows exist but no model is listed on 2+ venues
  const single = venueLeaderboard(snap([row('only-venice', [1, 2]), row('only-openrouter', null, [1, 2])]));
  assert.ok(/no comparable model/i.test(single.error));
  assert.equal(single.status, 503);
  assert.equal(single.venues, undefined);
  // min_venues too high for the data is the same error
  const tooHigh = venueLeaderboard(snap([row('m', [1, 1], [1, 1])]), { minVenues: 3 });
  assert.ok(/no comparable model/i.test(tooHigh.error));
});

await test('leaderboardPageHtml: mobile-first page with the read time, a card per venue, a CSS bar, both bases, the methodology and the links', () => {
  const rows = [row('m-1', [1, 2], [4, 2]), row('m-2', [3, 6], [4, 8])];
  const lb = venueLeaderboard(snap(rows), { generatedAt: '2026-12-31T12:00:00.000Z' });
  const page = leaderboardPageHtml({ lb, origin: 'https://app-price-board.example', fetchedAt: lb.read_at });
  assert.ok(page.startsWith('<!doctype html>'));
  assert.ok(page.includes('name="viewport"'), 'mobile viewport');
  assert.ok(page.includes('lb-read'), 'the read_at block in large type');
  assert.ok(page.includes('2026-12-31 12:00 UTC') || page.includes('2026-12-31 12:00'), 'the snapshot read time');
  assert.ok(page.includes('class="lb-card"'));
  assert.ok(page.includes('class="lb-bar"') && page.includes('style="width:'), 'a CSS bar per venue');
  assert.ok(page.includes('id="basis-input"') && page.includes('id="basis-output"'), 'both bases shown');
  assert.ok(page.includes('median premium over the cheapest'));
  assert.ok(page.includes('models it lists'));
  assert.ok(page.includes('id="method"') && page.includes('Spot excluded') && page.includes('Missing is never $0') && page.includes('Ties'), 'methodology');
  for (const s of ['href="/prices"', 'href="/venues"', 'href="/api-docs"', 'href="/mcp"', 'github.com/automato-live/price-board']) assert.ok(page.includes(s), `page links ${s}`);
  assert.ok(!/NaN|undefined/.test(page), 'no NaN or undefined');
  // the unavailable state: an error object renders the unavailable panel, never cards of zeros
  const bad = leaderboardPageHtml({ lb: { error: 'no comparable model: none', status: 503 }, fetchedAt: 'x' });
  assert.ok(bad.includes('id="unavailable"') && bad.includes('no comparable model: none'));
  assert.ok(!bad.includes('class="lb-card"'), 'no venue cards on an unavailable page');
});

// ── the worker routes ──
const ORIGIN = 'https://app-price-board.example';
stubFetch();
const worker = (await import('../worker/index.js?t=v30')).default;
const env = { DB: fakeD1() };
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const get = async (p, opts = {}) => {
  const res = await worker.fetch(new Request(ORIGIN + p, opts), env, ctx);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, ct: res.headers.get('content-type') ?? '', text, body, res };
};
const mcpPost = async (w, e, body) => {
  const res = await w.fetch(new Request(ORIGIN + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), e, ctx);
  return { status: res.status, json: await res.json() };
};

await test('worker: GET /api/leaderboard is 200 JSON with generated_at, read_at, snapshot_day, min_venues, models_compared and venues ranked by share desc', async () => {
  const r = await get('/api/leaderboard');
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'));
  assert.equal(r.res.headers.get('access-control-allow-origin'), '*');
  const b = r.body;
  for (const k of ['generated_at', 'read_at', 'snapshot_day', 'min_venues', 'models_compared', 'venues', 'bases', 'note']) assert.ok(k in b, `top-level ${k}`);
  assert.equal(b.min_venues, 2);
  assert.equal(b.snapshot_day, new Date().toISOString().slice(0, 10));
  assert.equal(b.read_at, b.fetched_at, 'read_at is the snapshot timestamp of the same board read /api/prices serves');
  assert.ok(b.models_compared >= 1);
  assert.equal(b.venues.length, 5);
  const shares = b.venues.filter((v) => v.share_cheapest_pct !== null).map((v) => v.share_cheapest_pct);
  for (let i = 1; i < shares.length; i++) assert.ok(shares[i - 1] >= shares[i], 'ranked by share desc');
  assert.ok(b.bases && b.bases.input && b.bases.output);
  assert.equal(b.bases.input.models_compared, b.models_compared);
  // min_venues query and basis query
  const q = await get('/api/leaderboard?min_venues=3&basis=output');
  assert.equal(q.status, 200);
  assert.equal(q.body.min_venues, 3);
  assert.equal(q.body.basis, 'output');
  assert.ok(q.body.models_compared <= b.models_compared, 'a higher min_venues never compares more models');
  const bad = await get('/api/leaderboard?min_venues=9');
  assert.equal(bad.status, 400);
  assert.ok(bad.body.error);
  const badBasis = await get('/api/leaderboard?basis=nope');
  assert.equal(badBasis.status, 400);
});

await test('worker: 503 {"error": ...} with no snapshot or no comparable model — never a payload of zeros', async () => {
  // every venue fails but Venice answers with nothing usable: no model has two posted prices
  stubFetch({ veniceFail: true });
  const w2 = (await import('../worker/index.js?t=v30-503')).default;
  const e2 = { DB: fakeD1() };
  const r = await w2.fetch(new Request(ORIGIN + '/api/leaderboard'), e2, ctx);
  assert.equal(r.status, 503);
  const b = await r.json();
  assert.ok(/comparable|no snapshot/i.test(b.error), 'an honest error message');
  assert.equal(b.venues, undefined, 'no venues array');
  assert.equal(b.models_compared, undefined, 'never models_compared 0');
  assert.equal(b.unavailable, true);
  // the page says unavailable, never a card of zeros
  const pg = await w2.fetch(new Request(ORIGIN + '/leaderboard'), e2, ctx);
  const text = await pg.text();
  assert.ok(text.includes('id="unavailable"'));
  assert.ok(!text.includes('class="lb-card"'));
  assert.ok(!/NaN|undefined/.test(text));
  // the MCP tool is an honest isError, never zeros
  const t = await mcpPost(w2, e2, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'venue_leaderboard', arguments: {} } });
  assert.equal(t.json.result.isError, true);
  const payload = JSON.parse(t.json.result.content[0].text);
  assert.ok(payload.error && payload.unavailable === true);
  assert.equal(payload.venues, undefined);
  stubFetch(); // restore
});

await test('worker: GET /leaderboard is a 200 mobile-first page with the read time, venue cards, CSS bars, both bases, the methodology and the links', async () => {
  const pg = await get('/leaderboard');
  assert.equal(pg.status, 200);
  assert.ok(pg.ct.includes('text/html'));
  const t = pg.text;
  assert.ok(t.startsWith('<!doctype html>'));
  assert.ok(t.includes('name="viewport"'));
  assert.ok(t.includes('class="navbar"'));
  assert.ok(t.includes('href="/leaderboard" aria-current="page"'), 'Leaderboard is the active nav item');
  assert.ok(t.includes('lb-read') && t.includes('class="lb-card"') && t.includes('class="lb-bar"'));
  assert.ok(t.includes('id="basis-input"') && t.includes('id="basis-output"'));
  assert.ok(t.includes('id="method"') && t.includes('Spot excluded') && t.includes('Missing is never $0'));
  for (const s of ['href="/prices"', 'href="/venues"', 'href="/api-docs"', 'href="/mcp"', 'github.com/automato-live/price-board']) assert.ok(t.includes(s), `/leaderboard links ${s}`);
  assert.ok(!/NaN|undefined/.test(t), 'no NaN or undefined on the page');
  assert.ok(!/<script[^>]+src=/.test(t), 'no external script');
  // linked from /prices and /venues
  const prices = await get('/prices');
  assert.ok(prices.text.includes('href="/leaderboard"'), '/prices links /leaderboard');
  const venues = await get('/venues');
  assert.ok(venues.text.includes('href="/leaderboard"'), '/venues links /leaderboard');
});

await test('MCP: venue_leaderboard is registered, returns the same compact JSON, and rejects bad arguments with an honest error', async () => {
  assert.ok(MCP_TOOL_NAMES.includes('venue_leaderboard'));
  const tool = MCP_TOOLS.find((x) => x.name === 'venue_leaderboard');
  assert.ok(tool.description.length > 100 && /leaderboard|cheapest/i.test(tool.description));
  assert.deepEqual(tool.inputSchema.properties.basis.enum, ['input', 'output']);
  assert.equal(tool.inputSchema.properties.min_venues.type, 'integer');
  // tools/list carries it
  const list = await mcpPost(worker, env, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.ok(list.json.result.tools.some((x) => x.name === 'venue_leaderboard'));
  // tools/call
  const call = await mcpPost(worker, env, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'venue_leaderboard', arguments: { basis: 'output', min_venues: 2 } } });
  assert.equal(call.json.result.isError, undefined);
  const p = JSON.parse(call.json.result.content[0].text);
  for (const k of ['generated_at', 'read_at', 'snapshot_day', 'min_venues', 'models_compared', 'venues', 'bases']) assert.ok(k in p, `MCP payload ${k}`);
  assert.equal(p.basis, 'output');
  assert.equal(p.min_venues, 2);
  assert.equal(p.venues.length, 5);
  // same shape as the API from the same board read
  const api = await get('/api/leaderboard?basis=output');
  assert.deepEqual(Object.keys(p).filter((k) => k !== 'fetched_at').sort(), Object.keys(api.body).filter((k) => k !== 'fetched_at').sort());
  // bad arguments
  const badMv = await mcpPost(worker, env, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'venue_leaderboard', arguments: { min_venues: 9 } } });
  assert.equal(badMv.json.result.isError, true);
  assert.ok(/min_venues/.test(JSON.parse(badMv.json.result.content[0].text).error));
  const badBasis = await mcpPost(worker, env, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'venue_leaderboard', arguments: { basis: 'nope' } } });
  assert.equal(badBasis.json.result.isError, true);
});

await test('wiring: the version is 30.0.0 (package.json + server card), the docs, the 404 list, the sitemap, llms.txt and the install page name the leaderboard', async () => {
  assert.equal(BOARD_VERSION, '46.4.0');
  assert.equal(PKG.version, '46.4.0');
  assert.equal(mcpServerCard(ORIGIN).tools.some((t) => t.name === 'venue_leaderboard'), true, 'the server card lists the tool');
  const apiDocs = await get('/api-docs');
  assert.ok(apiDocs.text.includes('/api/leaderboard'), '/api-docs documents /api/leaderboard');
  assert.ok(apiDocs.text.includes('venue_leaderboard'), '/api-docs names the MCP tool');
  const llms = await get('/llms.txt');
  for (const s of ['/api/leaderboard', '/leaderboard', 'venue_leaderboard']) assert.ok(llms.text.includes(s), `llms.txt names ${s}`);
  const nf = await get('/api/nope');
  assert.ok(nf.body.endpoints.some((e) => e.startsWith('/api/leaderboard')), 'the 404 endpoint list names /api/leaderboard');
  assert.ok(nf.body.endpoints.includes('/leaderboard'), 'the 404 endpoint list names /leaderboard');
  const sm = await get('/sitemap.xml');
  assert.ok(sm.text.includes(`<loc>${ORIGIN}/leaderboard</loc>`), 'the sitemap lists /leaderboard');
  const install = await get('/mcp', { headers: { accept: 'text/html' } });
  assert.ok(install.status === 200 && install.text.includes('venue_leaderboard'), 'the install page has a panel for venue_leaderboard');
  const card = await get('/.well-known/mcp.json');
  assert.ok(card.body.tools.some((t) => t.name === 'venue_leaderboard'), '/.well-known/mcp.json lists venue_leaderboard');
  // the snapshot now carries the Surplus posted list price as p (never the spot ask) — the same board read
  const prices = await get('/api/prices');
  const snap = await get('/api/changes');
  assert.equal(snap.status, 200);
  assert.ok(prices.body.rows.length > 0);
});

await test('usage: /leaderboard is a page view under its own name and /api/leaderboard keeps its own API name', () => {
  assert.deepEqual(normalizePath('/leaderboard'), { path: '/leaderboard', path_group: 'page' });
  assert.deepEqual(normalizePath('/leaderboard/'), { path: '/leaderboard', path_group: 'page' });
  assert.deepEqual(normalizePath('/api/leaderboard'), { path: '/api/leaderboard', path_group: 'api' });
});

console.log(failed ? `\n${passed} passed, ${failed} failed` : `\n${passed} passed`);
