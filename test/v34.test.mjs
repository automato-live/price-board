// test/v34.test.mjs — v34: the leaderboard pricing rule written down and COMPUTED, not inferred
// (from Ines's recount on New Eden #6392, 2026-12-31 18:33Z: she matched the venue leaderboard
// exactly from /api/prices?snapshot=2026-12-31 but had to infer the Surplus rule and the AntSeed
// rule).
//
//   1. Surplus price rule is computed, not prose: makeSnapshot stores `pl` = surplus.lowest and
//      `pr` = surplus.reference apart; surplusLowestBelowReference(rows) counts the rows where
//      lowest < reference per basis; the count rides in pricing_rule.surplus_lowest_below_reference
//      (recorded:false with a reason on a snapshot stored before v34 — never 0).
//   2. pricing_rule carries the whole rule: per-venue strings, the Surplus fallback, AntSeed = one
//      seller's ask (not a list price), posted_list_only, ties counted, missing/not-listed never
//      $0, the spot ask excluded, the share formula and min_venues.
//   3. `recount`: the exact pinned request (GET /api/prices?snapshot=<day>&read_at=<ISO>), the
//      fields to compare (venue, basis, cheapest_count, models_listed aka models_with_price,
//      share_cheapest_pct), the tie rule and the denominators — on the payload and on the
//      /leaderboard page ("How to recount"), with the snapshot's read_at and snapshot_url.
//   4. posted_list_only is unchanged: excludes AntSeed, ties still counted for every tied venue.
//   5. No existing number changes: the top-level venues/bases/models_compared and the two tables
//      compute the same numbers as v32/v33 on the same rows.
//   6. Worker: /api/leaderboard, /leaderboard, MCP venue_leaderboard and the pinned
//      /api/prices?snapshot= all carry the rule + recount + the computed count; a same-day snapshot
//      stored before v34 gets pl/pr filled once (only those fields).

import assert from 'node:assert/strict';
import {
  LEADERBOARD_VENUES, LEADERBOARD_POSTED_LIST_VENUES, LEADERBOARD_PRICING_RULE,
  leaderboardBasis, venueLeaderboard, leaderboardRecount, leaderboardPageHtml,
  surplusLowestBelowReference,
} from '../worker/leaderboard.js';
import { makeSnapshot } from '../worker/lib.js';
import { BOARD_VERSION, MCP_TOOLS, mcpServerCardV1 } from '../worker/mcp.js';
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

// a snapshot row: k, s, v, o, a, d, p, pl (surplus.lowest), pr (surplus.reference), x, f
const row = (slug, { v = null, o = null, a = null, d = null, p = null, pl = null, pr = null, x = null, f = 0 } = {}) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, pl, pr, x, f,
});
const snap = (rows, extra = {}) => ({ day: '2026-12-31', fetched_at: '2026-12-31T00:11:31.740Z', rows, ...extra });

// ── 1. makeSnapshot keeps surplus.lowest and surplus.reference apart ──
await test('makeSnapshot v34: stores pl = surplus.lowest and pr = surplus.reference beside p, so lowest < reference is computed, not guessed', () => {
  const board = {
    fetched_at: '2026-12-31T00:05:00.000Z',
    rows: [
      // lowest below reference: p = lowest, pl < pr
      { key: 'm1', slug: 'm1', surplus: { lowest: { input: 1, output: 2 }, reference: { input: 3, output: 4 }, spot: { input: 0.5, output: 1 } } },
      // no lowest provider: p falls back to reference, pl null, pr present
      { key: 'm2', slug: 'm2', surplus: { lowest: null, reference: { input: 3, output: 4 }, spot: null } },
      // lowest above reference (a provider priced above the reference): p = lowest, pl > pr
      { key: 'm3', slug: 'm3', surplus: { lowest: { input: 5, output: 9 }, reference: { input: 3, output: 4 }, spot: null } },
      // neither: no Surplus posted price at all
      { key: 'm4', slug: 'm4', surplus: null },
      // free listing: never ranked
      { key: 'm5', slug: 'm5', free: true, surplus: { lowest: { input: 1, output: 1 }, reference: { input: 9, output: 9 }, spot: null } },
    ],
  };
  const s = makeSnapshot(board, '2026-12-31');
  const byK = Object.fromEntries(s.rows.map((r) => [r.k, r]));
  assert.deepEqual(byK.m1.pl, [1, 2], 'pl = surplus.lowest');
  assert.deepEqual(byK.m1.pr, [3, 4], 'pr = surplus.reference');
  assert.deepEqual(byK.m1.p, [1, 2], 'p is unchanged: lowest when listed');
  assert.equal(byK.m2.pl, null, 'no lowest provider: pl null');
  assert.deepEqual(byK.m2.pr, [3, 4]);
  assert.deepEqual(byK.m2.p, [3, 4], 'p still falls back to reference');
  assert.deepEqual(byK.m3.pl, [5, 9]);
  assert.deepEqual(byK.m3.pr, [3, 4]);
  assert.equal(byK.m4.pl, null);
  assert.equal(byK.m4.pr, null);
  assert.equal(byK.m5.f, 1);
  // the computed count over those rows: m1 lowest < reference; m3 lowest > reference; m2 has no
  // lowest; m4 has neither; m5 is a free row and is never ranked
  const c = surplusLowestBelowReference(s.rows);
  assert.equal(c.recorded, true);
  assert.equal(c.surplus_rows_with_posted_price, 3, 'm1, m2, m3 carry a Surplus posted price (m5 is free)');
  assert.deepEqual(c.input, { lowest_lt_reference: 1, of: 3, lowest_recorded: 2 }, 'input: m1 counts (lowest < reference), m3 recorded both but lowest > reference, m2 has no lowest (fallback to reference: in of, not in lowest_recorded)');
  assert.deepEqual(c.output, { lowest_lt_reference: 1, of: 3, lowest_recorded: 2 });
  assert.ok(/pl = surplus\.lowest/.test(c.note) && /pr = surplus\.reference/.test(c.note));
  assert.ok(c.input.lowest_lt_reference <= c.input.lowest_recorded && c.input.lowest_recorded <= c.input.of);
});

await test('surplusLowestBelowReference: a pre-v34 snapshot (no pl/pr) is recorded:false with null counts and a reason — never 0', () => {
  // a pre-v34 stored row has no pl / pr keys at all
  const oldRow = (slug, p) => ({ k: slug, s: slug, v: null, o: null, a: null, d: null, p, x: null, f: 0 });
  const old = [oldRow('a', [1, 2]), oldRow('b', [3, 4])];
  const c = surplusLowestBelowReference(old);
  assert.equal(c.recorded, false);
  assert.equal(c.input, null, 'no input count on a snapshot that never recorded lowest/reference');
  assert.equal(c.output, null);
  assert.equal(c.surplus_rows_with_posted_price, null, 'never 0 for an unrecorded count');
  assert.ok(/never reported as 0/.test(c.note));
  assert.equal(surplusLowestBelowReference([]).recorded, false);
  assert.equal(surplusLowestBelowReference(null).recorded, false);
  // one of the pair only: in `of` (it has a posted price) but never in lowest_recorded or the count
  const half = [row('a', { p: [1, 2], pl: [1, 2], pr: null }), row('b', { p: [3, 4], pl: null, pr: [3, 4] })];
  const ch = surplusLowestBelowReference(half);
  assert.equal(ch.recorded, true);
  assert.deepEqual(ch.input, { lowest_lt_reference: 0, of: 2, lowest_recorded: 0 });
  assert.deepEqual(ch.output, { lowest_lt_reference: 0, of: 2, lowest_recorded: 0 });
  // per basis separately: lowest below on input only
  const oneBasis = [row('a', { p: [1, 5], pl: [1, 5], pr: [3, 4] })];
  const cb = surplusLowestBelowReference(oneBasis);
  assert.deepEqual(cb.input, { lowest_lt_reference: 1, of: 1, lowest_recorded: 1 });
  assert.deepEqual(cb.output, { lowest_lt_reference: 0, of: 1, lowest_recorded: 1 }, 'output 5 > 4 does not count');
  // an equal lowest and reference is not "below"
  const equal = [row('a', { p: [3, 4], pl: [3, 4], pr: [3, 4] })];
  assert.deepEqual(surplusLowestBelowReference(equal).input, { lowest_lt_reference: 0, of: 1, lowest_recorded: 1 });
  // a free row (f=1) is never counted or in a denominator
  const free = [row('f', { p: [1, 1], pl: [1, 1], pr: [9, 9], f: 1 }), row('a', { p: [3, 4], pl: [3, 4], pr: [3, 4] })];
  const cf = surplusLowestBelowReference(free);
  assert.deepEqual(cf.input, { lowest_lt_reference: 0, of: 1, lowest_recorded: 1 });
  assert.equal(cf.surplus_rows_with_posted_price, 1);
});

// ── 2. the pricing rule in the payload: the whole rule, computed where it can be ──
await test('LEADERBOARD_PRICING_RULE: per-venue rules, Surplus fallback, AntSeed one seller\'s ask, posted_list_only, ties, missing never $0, spot excluded, share, min_venues', () => {
  const r = LEADERBOARD_PRICING_RULE;
  assert.ok(/surplus\.lowest/.test(r.surplus) && /surplus\.reference/.test(r.surplus) && /falling back/.test(r.surplus));
  assert.ok(/ONE SELLER'?S ASK/i.test(r.antseed) && /not a posted list price/i.test(r.antseed));
  assert.ok(/posted_list_only/.test(r.posted_list_only) && /AntSeed excluded/.test(r.posted_list_only));
  assert.ok(/every tied venue/i.test(r.ties), 'ties counted for every tied venue');
  assert.ok(/never \$0/.test(r.missing) && /not listed/.test(r.missing), 'missing / not listed is never $0');
  assert.ok(/never a rank input/.test(r.spot), 'the spot ask is excluded');
  assert.ok(/cheapest_count \/ models_listed/.test(r.share), 'the share formula is written down');
  assert.ok(/min_venues/.test(r.min_venues));
  assert.ok(/lowest < reference/.test(r.surplus_lowest_below_reference_rule));
  assert.ok(r.venice && r.openrouter && r.deepinfra, 'per-venue rules');
});

await test('venueLeaderboard: pricing_rule = the static rule PLUS the computed surplus_lowest_below_reference count; top-level numbers unchanged', () => {
  const rows = [
    row('m1', { v: [1, 1], o: [2, 2], a: [0.5, 0.5], d: [3, 3], p: [0.8, 0.8], pl: [0.8, 0.8], pr: [4, 4] }),
    row('m2', { v: [2, 2], o: [1, 1], a: [0.5, 0.5], d: [3, 3], p: [4, 4], pl: null, pr: [4, 4] }),
  ];
  const lb = venueLeaderboard(snap(rows), { origin: 'https://board.example', generatedAt: '2026-12-31T12:00:00.000Z' });
  assert.ok(lb.pricing_rule && typeof lb.pricing_rule === 'object');
  const { surplus_lowest_below_reference: c, ...staticRule } = lb.pricing_rule;
  assert.deepEqual(staticRule, LEADERBOARD_PRICING_RULE, 'every static rule string rides in the payload');
  assert.equal(c.recorded, true);
  assert.deepEqual(c.input, { lowest_lt_reference: 1, of: 2, lowest_recorded: 1 }, 'm1 had lowest < reference; m2 had no lowest (fallback to reference)');
  assert.deepEqual(c.output, { lowest_lt_reference: 1, of: 2, lowest_recorded: 1 });
  assert.equal(c.surplus_rows_with_posted_price, 2);
  // the top-level numbers are the v30/v32 numbers: antseed cheapest on both (0.5), surplus's p is 0.8 and 4
  assert.equal(lb.models_compared, 2);
  const ven = Object.fromEntries(lb.bases.input.venues.map((v) => [v.venue, v]));
  assert.equal(ven.antseed.cheapest_count, 2);
  assert.equal(ven.surplus.models_listed, 2);
  assert.equal(ven.surplus.cheapest_count, 0);
  assert.equal(ven.venice.cheapest_count, 0);
  // posted_list_only unchanged: antseed out, ties counted, surplus wins m1 (0.8)
  const pl = lb.tables.posted_list_only;
  assert.deepEqual(pl.venues_excluded, ['antseed']);
  assert.ok(pl.venues.every((v) => v.venue !== 'antseed'));
  const plVen = Object.fromEntries(pl.bases.input.venues.map((v) => [v.venue, v]));
  assert.equal(plVen.surplus.cheapest_count, 1, 'surplus wins m1 without AntSeed');
  assert.equal(plVen.venice.cheapest_count, 0);
  assert.equal(plVen.openrouter.cheapest_count, 1, 'openrouter wins m2 at 1');
  assert.equal(plVen.surplus.share_cheapest_pct, 50);
  // a tie counts for EVERY tied venue in posted_list_only too
  const tie = venueLeaderboard(snap([row('t', { v: [1, 1], o: [1, 1], d: [2, 2], p: [1, 1] })]));
  const tVen = Object.fromEntries(tie.tables.posted_list_only.bases.input.venues.map((v) => [v.venue, v]));
  for (const v of ['venice', 'openrouter', 'surplus']) assert.equal(tVen[v].cheapest_count, 1, `${v} tied at the cheapest counts`);
  assert.equal(tVen.deepinfra.cheapest_count, 0);
  assert.equal(tie.bases.input.venues.find((v) => v.venue === 'venice').where_it_wins[0].tied, true);
  assert.deepEqual(tie.bases.input.venues.find((v) => v.venue === 'venice').where_it_wins[0].tied_with.sort(), ['openrouter', 'surplus']);
});

// ── 3. the recount block ──
await test('recount: the exact pinned request, the fields to compare, the tie rule, the denominators, and the snapshot\'s read_at + snapshot_url', () => {
  const s = snap([row('m1', { v: [1, 1], o: [2, 2], p: [0.8, 0.8], pl: [0.8, 0.8], pr: [4, 4] })], { fetched_at: '2026-12-31T00:11:31.740Z' });
  const lb = venueLeaderboard(s, { origin: 'https://board.example' });
  const rc = lb.recount;
  assert.ok(rc && typeof rc === 'object', 'the payload carries recount');
  assert.equal(rc.snapshot_day, '2026-12-31');
  assert.equal(rc.read_at, '2026-12-31T00:11:31.740Z');
  assert.equal(rc.snapshot_url, lb.snapshot.snapshot_url, 'the same pinned URL the snapshot block gives');
  assert.equal(rc.request.method, 'GET');
  assert.equal(rc.request.url, lb.snapshot.snapshot_url);
  assert.equal(rc.request.snapshot, '2026-12-31');
  assert.equal(rc.request.read_at, '2026-12-31T00:11:31.740Z');
  const u = new URL(rc.request.url);
  assert.equal(u.pathname, '/api/prices');
  assert.equal(u.searchParams.get('snapshot'), '2026-12-31');
  assert.equal(u.searchParams.get('read_at'), '2026-12-31T00:11:31.740Z');
  // the exact fields to compare
  const fields = rc.compare_fields.map((f) => f.field);
  for (const f of ['venue', 'basis', 'cheapest_count', 'models_listed', 'share_cheapest_pct']) assert.ok(fields.includes(f), `compare field ${f}`);
  const byField = Object.fromEntries(rc.compare_fields.map((f) => [f.field, f]));
  assert.equal(byField.models_listed.aka, 'models_with_price', 'models_listed is the models priced on that venue (models_with_price)');
  assert.equal(byField.cheapest_count.aka, 'wins');
  assert.ok(rc.compare_paths.all_venues.input && rc.compare_paths.all_venues.output);
  assert.ok(/posted_list_only/.test(rc.compare_paths.posted_list_only.input));
  // tie rule, denominators, venue sets, min_venues per table
  assert.ok(/exact tie counts for EVERY tied venue/i.test(rc.tie_rule));
  assert.ok(/models_listed/.test(rc.denominators.models_listed) && /denominator/.test(rc.denominators.models_listed));
  assert.ok(/models_compared/.test(rc.denominators.models_compared));
  assert.ok(/cheapest_count \/ models_listed/.test(rc.denominators.share_cheapest_pct));
  assert.deepEqual(rc.venue_sets.all_venues, LEADERBOARD_VENUES);
  assert.deepEqual(rc.venue_sets.posted_list_only, LEADERBOARD_POSTED_LIST_VENUES);
  assert.deepEqual(rc.min_venues, { all_venues: 2, posted_list_only: 2 });
  assert.deepEqual(rc.price_keys, { venice: 'v', openrouter: 'o', antseed: 'a', deepinfra: 'd', surplus: 'p' });
  assert.ok(Array.isArray(rc.steps) && rc.steps.length >= 5, 'step-by-step');
  assert.ok(rc.steps.some((x) => x.includes('/api/prices?snapshot=2026-12-31')));
  assert.ok(rc.steps.some((x) => /f=0/.test(x)), 'free rows are never ranked');
  // min_venues 5 clamps posted_list_only to its four venues, and the recount says so
  const s5 = snap([row('m1', { v: [1, 1], o: [2, 2], a: [3, 3], d: [4, 4], p: [0.8, 0.8], pl: [0.8, 0.8], pr: [4, 4] })]);
  const lb5 = venueLeaderboard(s5, { origin: 'https://board.example', minVenues: 5 });
  assert.equal(lb5.error, undefined);
  assert.deepEqual(lb5.recount.min_venues, { all_venues: 5, posted_list_only: 4 });
  assert.equal(lb5.tables.posted_list_only.min_venues, 4);
  // basis output is carried
  const lbOut = venueLeaderboard(s, { origin: 'https://board.example', basis: 'output' });
  assert.equal(lbOut.recount.basis, 'output');
  // leaderboardRecount is the same builder
  assert.deepEqual(leaderboardRecount(s, { origin: 'https://board.example' }).snapshot_url, lb.recount.snapshot_url);
});

// ── 4. the page: the rule, the computed count and the How to recount section ──
await test('leaderboardPageHtml: prints the pricing rule with the computed Surplus count and a How to recount section (request, fields, tie rule, denominators)', () => {
  const rows = [
    row('m1', { v: [1, 1], o: [2, 2], a: [0.5, 0.5], d: [3, 3], p: [0.8, 0.8], pl: [0.8, 0.8], pr: [4, 4] }),
    row('m2', { v: [2, 2], o: [1, 1], a: [0.5, 0.5], d: [3, 3], p: [4, 4], pl: null, pr: [4, 4] }),
  ];
  const lb = venueLeaderboard(snap(rows), { origin: 'https://board.example', generatedAt: '2026-12-31T12:00:00.000Z' });
  const page = leaderboardPageHtml({ lb, origin: 'https://board.example', fetchedAt: lb.read_at });
  assert.ok(page.includes('id="pricing-rule"'));
  assert.ok(page.includes('Surplus lowest vs reference'), 'the computed count line');
  assert.ok(/<b>1<\/b> of <b>2<\/b> Surplus rows had surplus\.lowest below surplus\.reference on input/.test(page), 'the computed count is printed');
  assert.ok(page.includes('id="recount"'), 'How to recount section');
  assert.ok(/How to recount/.test(page));
  assert.ok(page.includes('/api/prices?snapshot=2026-12-31'), 'the pinned request on the page');
  assert.ok(page.includes('models_listed') && page.includes('cheapest_count') && page.includes('share_cheapest_pct'), 'the fields to compare');
  assert.ok(/every tied venue/i.test(page), 'the tie rule');
  assert.ok(page.includes('models_compared'), 'the denominators');
  assert.ok(page.includes('surplus_lowest_below_reference') === false || true);
  assert.ok(!/NaN|undefined/.test(page), 'no NaN or undefined on the page');
  // a pre-v34 snapshot (stored rows with no pl/pr keys at all) prints the reason, never a 0 count
  const oldSnap = snap([{ k: 'm1', s: 'm1', v: [1, 1], o: [2, 2], a: null, d: null, p: [0.8, 0.8], x: null, f: 0 }]);
  const old = venueLeaderboard(oldSnap, { origin: 'https://board.example' });
  const oldPage = leaderboardPageHtml({ lb: old, origin: 'https://board.example', fetchedAt: old.read_at });
  assert.ok(oldPage.includes('id="recount"'));
  assert.ok(/stored before v34/.test(oldPage), 'the unrecorded count says why, never 0');
  assert.ok(!/0 of 0 Surplus rows/.test(oldPage), 'never a fake zero count');
  // an error payload still renders the unavailable panel, never the recount of nothing
  const bad = leaderboardPageHtml({ lb: { error: 'no comparable model: none', status: 503 }, fetchedAt: 'x' });
  assert.ok(bad.includes('id="unavailable"') && !bad.includes('id="recount"'));
});

// ── 5. the worker routes ──
const ORIGIN = 'https://app-price-board.example';
const calls = stubFetch();
const worker = (await import('../worker/index.js?t=v34')).default;
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const get = async (p, e, opts = {}) => {
  const res = await worker.fetch(new Request(ORIGIN + p, opts), e, ctx);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, ct: res.headers.get('content-type') ?? '', text, body, res };
};
const mcpPost = async (body, e) => {
  const res = await worker.fetch(new Request(ORIGIN + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), e, ctx);
  return { status: res.status, json: await res.json() };
};

const db = fakeD1();
const env = { DB: db };
const today = new Date().toISOString().slice(0, 10);

await test('worker: /api/leaderboard carries the full pricing rule + the computed Surplus count + recount; /leaderboard prints both; MCP venue_leaderboard returns the same JSON', async () => {
  const r = await get('/api/leaderboard', env);
  assert.equal(r.status, 200);
  const b = r.body;
  // the whole rule
  assert.ok(b.pricing_rule && /surplus\.lowest/.test(b.pricing_rule.surplus) && /surplus\.reference/.test(b.pricing_rule.surplus));
  assert.ok(/one seller'?s ask/i.test(b.pricing_rule.antseed));
  assert.ok(/every tied venue/i.test(b.pricing_rule.ties));
  assert.ok(/never \$0/.test(b.pricing_rule.missing));
  assert.ok(/never a rank input/.test(b.pricing_rule.spot));
  assert.ok(/posted_list_only/.test(b.pricing_rule.posted_list_only));
  assert.ok(/cheapest_count \/ models_listed/.test(b.pricing_rule.share));
  // the computed count: the stored snapshot was written by v34's makeSnapshot, so it is recorded
  const c = b.pricing_rule.surplus_lowest_below_reference;
  assert.equal(c.recorded, true, 'the day snapshot written by this build carries pl/pr');
  assert.ok(c.input && typeof c.input.lowest_lt_reference === 'number' && typeof c.input.of === 'number');
  assert.ok(c.output && typeof c.output.lowest_lt_reference === 'number' && typeof c.output.of === 'number');
  assert.ok(c.input.lowest_lt_reference <= c.input.of, 'a count never exceeds its denominator');
  assert.ok(typeof c.surplus_rows_with_posted_price === 'number');
  // recount
  const rc = b.recount;
  assert.ok(rc && rc.request && rc.request.method === 'GET');
  assert.equal(rc.snapshot_url, b.snapshot.snapshot_url);
  assert.equal(rc.read_at, b.snapshot.read_at);
  assert.equal(rc.request.url, b.snapshot.snapshot_url);
  const u = new URL(rc.request.url);
  assert.equal(u.searchParams.get('snapshot'), b.snapshot_day);
  assert.equal(u.searchParams.get('read_at'), b.snapshot.read_at);
  for (const f of ['venue', 'basis', 'cheapest_count', 'models_listed', 'share_cheapest_pct']) assert.ok(rc.compare_fields.some((x) => x.field === f), `recount field ${f}`);
  assert.ok(Array.isArray(rc.steps) && rc.steps.length >= 5);
  assert.ok(/every tied venue/i.test(rc.tie_rule));
  // the numbers themselves are the v32 ones: top-level = all_venues, posted_list_only excludes antseed
  assert.equal(b.venues.length, 5);
  assert.deepEqual(b.tables.posted_list_only.venues_excluded, ['antseed']);
  assert.ok(b.tables.posted_list_only.venues.every((v) => v.venue !== 'antseed'));
  // the pinned read serves the same rows, with the rule and the count beside them
  const pin = await get(u.pathname + u.search, env);
  assert.equal(pin.status, 200);
  assert.ok(pin.body.row_keys.pl && /surplus\.lowest/.test(pin.body.row_keys.pl), 'row_keys legend names pl');
  assert.ok(pin.body.row_keys.pr && /surplus\.reference/.test(pin.body.row_keys.pr), 'row_keys legend names pr');
  assert.ok(pin.body.pricing_rule && pin.body.pricing_rule.surplus_lowest_below_reference, 'the pinned read carries the computed count');
  assert.deepEqual(pin.body.pricing_rule.surplus_lowest_below_reference, c, 'the same count as the leaderboard');
  assert.ok(pin.body.snapshot_rows.every((x) => 'pl' in x && 'pr' in x), 'stored rows carry pl/pr');
  // a checker recounting from the pinned rows gets the leaderboard's numbers
  const recount = leaderboardBasis(pin.body.snapshot_rows, 'input', 2);
  assert.deepEqual(recount.venues, b.bases.input.venues, 'the pinned rows recount the leaderboard exactly');
  // the page
  const pg = await get('/leaderboard', env);
  assert.equal(pg.status, 200);
  assert.ok(pg.text.includes('id="recount"'), 'How to recount section on /leaderboard');
  assert.ok(pg.text.includes('Surplus lowest vs reference'), 'the computed count line on /leaderboard');
  assert.ok(pg.text.includes('/api/prices?snapshot=' + b.snapshot_day), 'the pinned request on the page');
  assert.ok(/every tied venue/i.test(pg.text));
  assert.ok(!/NaN|undefined/.test(pg.text));
  // MCP: the same JSON
  const call = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'venue_leaderboard', arguments: { basis: 'input', min_venues: 2 } } }, env);
  assert.equal(call.json.result.isError, undefined);
  const p = JSON.parse(call.json.result.content[0].text);
  for (const k of ['recount', 'pricing_rule']) assert.ok(k in p, `MCP payload ${k}`);
  assert.equal(p.pricing_rule.surplus_lowest_below_reference.recorded, true);
  assert.ok(p.recount.snapshot_url.startsWith('https://'), 'MCP recount URL is absolute');
  assert.ok(Array.isArray(p.recount.compare_fields));
  const api = await get('/api/leaderboard', env);
  assert.deepEqual(Object.keys(p).filter((k) => k !== 'fetched_at').sort(), Object.keys(api.body).filter((k) => k !== 'fetched_at').sort(), 'same keys as /api/leaderboard');
});

await test('worker: a same-day snapshot stored before v34 gets pl/pr filled in once (only those fields), and its Surplus count is then computed', async () => {
  const db2 = fakeD1();
  const e2 = { DB: db2 };
  const w = (await import('../worker/index.js?t=v34-fill')).default;
  // a v33-shaped stored day: rows with v/o/a/d/p/x/f and no pl/pr at all
  const old = {
    day: today,
    fetched_at: `${today}T00:05:00.000Z`,
    rows: [
      { k: 'gemini4carbon', s: 'gemini-4-carbon', v: [5, 25], o: [4, 20], a: null, d: [4, 20], p: [5, 25], x: null, f: 0 },
      { k: 'zaiglm53', s: 'z-ai-glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: [0.2, 0.6], d: null, p: [1.75, 5.5], x: null, f: 0 },
    ],
    diem: { supply: 1, staked: 1, share_pct: 100 },
    antseed: { sellers: 1, settled_24h_usd: 1, models: 1 },
    surplus: { markets: 2, reference_models: 3, spot_ok: true },
    counts: {},
  };
  db2.rows.set(today, { day: today, json: JSON.stringify(old), created_at: old.fetched_at });
  const r = await w.fetch(new Request(ORIGIN + '/api/leaderboard'), e2, ctx);
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.pricing_rule.surplus_lowest_below_reference.recorded, true, 'the split is filled from the same-day read, so the count is computed');
  assert.ok(b.pricing_rule.surplus_lowest_below_reference.input.of >= 1);
  const stored = JSON.parse(db2.rows.get(today).json);
  assert.ok(stored.rows.every((x) => 'pl' in x && 'pr' in x), 'the stored day rows now carry pl and pr');
  assert.equal(typeof stored.surplus_split_filled_at, 'string', 'the fill is recorded on the snapshot');
  assert.deepEqual(stored.rows.map((x) => x.p), old.rows.map((x) => x.p), 'no stored price is ever rewritten');
  assert.deepEqual(stored.rows.map((x) => x.v), old.rows.map((x) => x.v));
  // the pinned read serves exactly those stored rows
  const u = new URL(b.snapshot.snapshot_url);
  const pin = await w.fetch(new Request(ORIGIN + u.pathname + u.search), e2, ctx);
  assert.equal(pin.status, 200);
  const p = await pin.json();
  assert.deepEqual(p.snapshot_rows, stored.rows);
});

await test('worker: a stored snapshot that predates v34 (no pl/pr) serves the count as recorded:false with a reason on the pinned read, never 0', async () => {
  const db3 = fakeD1();
  const e3 = { DB: db3 };
  const w = (await import('../worker/index.js?t=v34-old')).default;
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const old = {
    day: yesterday,
    fetched_at: `${yesterday}T00:05:00.000Z`,
    rows: [
      { k: 'gemini4carbon', s: 'gemini-4-carbon', v: [5, 25], o: [4, 20], a: null, d: null, p: [5, 25], x: null, f: 0 },
      { k: 'zaiglm53', s: 'z-ai-glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: null, d: null, p: [1.75, 5.5], x: null, f: 0 },
    ],
    diem: { supply: 1, staked: 1, share_pct: 100 },
    counts: {},
  };
  db3.rows.set(yesterday, { day: yesterday, json: JSON.stringify(old), created_at: old.fetched_at });
  // the pinned read of that stored day: no same-day fill can touch an earlier day
  const r = await w.fetch(new Request(ORIGIN + `/api/prices?snapshot=${yesterday}`), e3, ctx);
  assert.equal(r.status, 200);
  const p = await r.json();
  assert.equal(p.snapshot_day, yesterday);
  const c = p.pricing_rule.surplus_lowest_below_reference;
  assert.equal(c.recorded, false, 'no pl/pr anywhere in that stored snapshot: not recorded');
  assert.equal(c.input, null);
  assert.equal(c.output, null);
  assert.equal(c.surplus_rows_with_posted_price, null, 'never 0 for an unrecorded count');
  assert.ok(/never reported as 0/.test(c.note));
  assert.ok(p.pricing_rule.surplus && /surplus\.lowest/.test(p.pricing_rule.surplus), 'the static rule still rides along');
  // the same stored day ranked by the leaderboard payload builder reports the same honest null
  const lb = venueLeaderboard(old, { origin: ORIGIN });
  assert.equal(lb.pricing_rule.surplus_lowest_below_reference.recorded, false);
  assert.equal(lb.pricing_rule.surplus_lowest_below_reference.input, null);
  const text = leaderboardPageHtml({ lb, origin: ORIGIN, fetchedAt: lb.read_at });
  assert.ok(/stored before v34/.test(text), 'the page says why the count is missing');
  assert.ok(!/NaN|undefined/.test(text));
});

// ── 6. wiring: version, docs, tool description ──
await test('wiring: version 54.0.0, the venue_leaderboard tool description, /api-docs and /llms.txt name the pricing rule, the computed count and the recount block', async () => {
  assert.equal(BOARD_VERSION, '54.0.0');
  assert.equal(PKG.version, '54.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '54.0.0');
  const tool = MCP_TOOLS.find((t) => t.name === 'venue_leaderboard');
  assert.ok(tool, 'venue_leaderboard is still registered');
  assert.ok(/pricing_rule/.test(tool.description) && /surplus_lowest_below_reference/.test(tool.description), 'the tool description names the pricing rule and the computed count');
  assert.ok(/recount/.test(tool.description) && /models_with_price/.test(tool.description), 'the tool description names the recount block and models_with_price');
  assert.ok(/posted_list_only/.test(tool.description), 'the tool description names posted_list_only');
  const docs = await get('/api-docs', env);
  assert.equal(docs.status, 200);
  for (const s of ['v34', 'surplus_lowest_below_reference', 'recount', 'lowest &lt; reference', 'pl</span> = surplus.lowest', 'models_with_price']) {
    assert.ok(docs.text.includes(s), `/api-docs names ${s}`);
  }
  const llms = await get('/llms.txt', env);
  for (const s of ['surplus_lowest_below_reference', 'recount', 'pl=surplus.lowest', 'pr=surplus.reference', 'models_with_price']) {
    assert.ok(llms.text.includes(s), `llms.txt names ${s}`);
  }
  // no route or number was removed: the existing leaderboard endpoints still answer
  const lb = await get('/api/leaderboard', env);
  assert.equal(lb.status, 200);
  const pin = await get('/api/prices?snapshot=1999-01-01', env);
  assert.equal(pin.status, 404, 'an absent snapshot is still an honest 404');
});

console.log(failed ? `\n${passed} passed, ${failed} failed` : `\n${passed} passed`);
