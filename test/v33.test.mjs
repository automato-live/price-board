// node test/v33.test.mjs — v33: the day's named finding (GET /api/finding, GET /finding, MCP tool
// daily_finding).
//
// Checks the pure builder directly (the deterministic picker, the ties rule, the missing-venue
// rule, the change detection and its null-with-reason cases, the headline length and blocked
// words, the error-not-zero paths, the pinned day) and the worker routes (200 JSON with the
// documented fields, no upstream source read, ?day pin, 400/404/503 errors, the MCP tool, the
// page, the docs wiring, the usage grouping).

import assert from 'node:assert/strict';
import {
  FINDING_BASIS, FINDING_PICK_RULE, FINDING_MIN_VENUES, FINDING_RUNNERS, FINDING_HEADLINE_MAX,
  parseFindingDay, findingVenues, findingPrices, findingChange, findingHeadline, headlineSafe,
  compareCandidates, dailyFinding, findingPageHtml,
} from '../worker/finding.js';
import { POPULAR_BASKET } from '../worker/basket-index.js';
import { MCP_TOOLS, BOARD_VERSION, mcpServerCardV1 } from '../worker/mcp.js';
import { normalizePath } from '../worker/usage.js';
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

const row = (slug, v = null, o = null, a = null, d = null, p = null, x = null, f = 0) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x, f,
});
const snap = (day, rows, fetched_at = `${day}T05:00:00.000Z`) => ({ day, fetched_at, rows });

// ── 1. the pure helpers: venues, ties, missing ──
await test('findingVenues: all five venues in board order; a venue that does not list the model is listed:false with null prices and note "not listed" — never $0', () => {
  const r = row('m', [5, 25], [4, 20], null, [3, 10], null);
  const v = findingVenues(r);
  assert.deepEqual(v.map((x) => x.venue), ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus']);
  assert.deepEqual(v.map((x) => x.listed), [true, true, false, true, false]);
  assert.deepEqual(v[0], { venue: 'venice', label: 'Venice', listed: true, posted_list: true, kind: 'posted_list', input_usd: 5, output_usd: 25 });
  const ant = v.find((x) => x.venue === 'antseed');
  assert.equal(ant.listed, false);
  assert.equal(ant.input_usd, null, 'a missing venue is null, never 0');
  assert.equal(ant.output_usd, null);
  assert.equal(ant.note, 'not listed');
  assert.equal(ant.posted_list, false);
  // a free ($0) row lists no venue at all; a zero/negative price is not a price
  assert.deepEqual(findingVenues(row('free', [0, 0], null, null, null, null, null, 1)).filter((x) => x.listed), []);
  assert.deepEqual(findingVenues(row('zero', [0, 1], [-1, 2], [3, 0], null, null)).filter((x) => x.listed), []);
  // the Surplus live spot ask (x) is never a venue price
  assert.deepEqual(findingVenues(row('spot', null, null, null, null, null, [1, 2])).filter((x) => x.listed), []);
});

await test('ties rule: an exact tie at the lowest posted input price counts for every tied venue (first in board order named, tied_with the rest); the next cheapest is the next DISTINCT price', () => {
  const tie = findingPrices(row('tie', [1, 5], [1, 6], null, [4, 20], null));
  assert.equal(tie.cheapest.venue, 'venice', 'the first tied venue in board order');
  assert.equal(tie.cheapest.input_usd, 1);
  assert.equal(tie.cheapest.tied, true);
  assert.deepEqual(tie.cheapest.tied_with, ['openrouter']);
  assert.deepEqual(tie.cheapest_venues, ['venice', 'openrouter']);
  // next cheapest is the next distinct price above 1 (deepinfra at 4), not the tied venue
  assert.equal(tie.next_cheapest.venue, 'deepinfra');
  assert.equal(tie.next_cheapest.input_usd, 4);
  assert.equal(tie.spread_pct, 300, 'cheapest vs next cheapest distinct: (4/1 - 1) * 100');
  assert.equal(tie.spread_max_pct, 300);
  assert.equal(tie.priciest.venue, 'deepinfra');
  // micro-dollar comparison: 0.1 + 0.2 vs 0.3 style float noise cannot break an exact tie
  const f = findingPrices(row('f', [0.1, 1], [0.1, 1], [0.3, 1]));
  assert.equal(f.cheapest.tied, true);
  assert.deepEqual(f.cheapest.tied_with, ['openrouter']);
  // every listing venue posts the same input price -> no next distinct price, spread 0
  const flat = findingPrices(row('flat', [2, 4], [2, 4], [2, 4]));
  assert.equal(flat.cheapest.tied, true);
  assert.deepEqual(flat.cheapest.tied_with, ['openrouter', 'antseed']);
  assert.equal(flat.next_cheapest, null);
  assert.equal(flat.spread_pct, 0);
  assert.equal(flat.spread_max_pct, 0);
});

// ── 2. change detection ──
await test('findingChange: detects a changed cheapest venue set, lists input/output moves, and is null with a reason when it cannot compare', () => {
  const prev = row('m', [1, 5], [2, 8], null, [4, 20], null);
  const cur = row('m', [3, 5], [2, 8], null, [4, 20], null); // venice rose 1 -> 3, openrouter now cheapest
  const p = findingPrices(cur);
  const ch = findingChange(p, prev, '2026-12-30');
  assert.equal(ch.vs_day, '2026-12-30');
  assert.equal(ch.cheapest_venue_changed, true);
  assert.equal(ch.previous_cheapest.venue, 'venice');
  assert.equal(ch.previous_cheapest.input_usd, 1);
  assert.deepEqual(ch.moves, [{ venue: 'venice', label: 'Venice', field: 'input', from: 1, to: 3 }]);
  assert.equal(ch.reason, null);
  // unchanged: same cheapest venue set, output move only
  const cur2 = row('m', [1, 5], [2, 9], null, [4, 20], null);
  const ch2 = findingChange(findingPrices(cur2), prev, '2026-12-30');
  assert.equal(ch2.cheapest_venue_changed, false);
  assert.deepEqual(ch2.moves, [{ venue: 'openrouter', label: 'OpenRouter', field: 'output', from: 8, to: 9 }]);
  // a tie appearing changes the cheapest venue SET (ties counted)
  const cur3 = row('m', [1, 5], [1, 5], null, [4, 20], null);
  const ch3 = findingChange(findingPrices(cur3), prev, '2026-12-30');
  assert.equal(ch3.cheapest_venue_changed, false, 'v39: venice alone -> venice tied with openrouter at the SAME price is not a price change');
  assert.equal(ch3.cheapest_venue_change_kind, 'tie_added', 'v39: a growing tie is labelled tie_added');
  assert.equal(ch3.cheapest_posted_list_change_kind, 'tie_added');
  assert.deepEqual(ch3.cheapest_posted_list_move.added_venues, ['openrouter']);
  // no earlier stored day: null + a reason, never a made-up false
  const chNone = findingChange(findingPrices(cur), null, null);
  assert.equal(chNone.vs_day, null);
  assert.equal(chNone.cheapest_venue_changed, null);
  assert.ok(/no earlier stored day/.test(chNone.reason), chNone.reason);
  assert.deepEqual(chNone.moves, []);
  // the model was not listed on the previous day
  const chNew = findingChange(findingPrices(cur), row('m'), '2026-12-30');
  assert.equal(chNew.cheapest_venue_changed, null);
  assert.ok(/not listed on 2026-12-30/.test(chNew.reason), chNew.reason);
  assert.deepEqual(chNew.venues_added, ['venice', 'openrouter', 'deepinfra']);
  // a venue added/removed is recorded
  const chVen = findingChange(findingPrices(cur), row('m', [1, 5], [2, 8], null, null, null), '2026-12-30');
  assert.deepEqual(chVen.venues_added, ['deepinfra']);
  assert.deepEqual(chVen.venues_removed, []);
});

// ── 3. the deterministic picker ──
const twoDays = () => ([
  // 2026-12-30: gpt-4o-mini cheapest venice 1; gpt-4o cheapest venice 1; gemini-4-carbon cheapest venice 5
  snap('2026-12-30', [
    row('gpt-4o-mini', [1, 2], [2, 4], null, [4, 8], null),
    row('gpt-4o', [1, 2], [3, 6], null, [2, 4], null),
    row('gemini-4-carbon', [5, 25], [2, 20], null, [4, 15], null),
    row('gpt-5', [10, 40], [10, 40], null, [10, 40], null),
  ]),
  // 2026-12-31: gemini-4-carbon's cheapest venue CHANGED (venice 5 -> openrouter 2);
  // gpt-4o-mini unchanged with the largest max spread (1..4 = 300%); gpt-4o unchanged (1..2 = 100%);
  // gpt-5 flat (all 10 -> spread 0)
  snap('2026-12-31', [
    row('gpt-4o-mini', [1, 2], [2, 4], null, [4, 8], null),
    row('gpt-4o', [1, 2], [3, 6], null, [2, 4], null),
    row('gemini-4-carbon', [5, 25], [2, 20], null, [4, 15], null),
    row('gpt-5', [10, 40], [10, 40], null, [10, 40], null),
  ]),
]);

// v39: twoDays() with one genuine both-day move (venice cuts gemini-4-carbon 5 -> 1 on 12-31)
const movedTwoDays = () => {
  const days = twoDays();
  days[0].rows[2] = row('gemini-4-carbon', [5, 25], [4, 20], null, [4, 15], null);
  days[1].rows[2] = row('gemini-4-carbon', [1, 25], [4, 20], null, [4, 15], null);
  return days;
};

await test('picker (v39): no genuine both-day posted-list price move -> pick null with reasons and the headline null; a genuine both-day move is picked even against a larger spread', () => {
  const out = dailyFinding(twoDays(), { origin: 'https://x.example', generatedAt: 't' });
  assert.equal(out.error, undefined, out.error);
  // the day is the latest stored day and the baseline is the stored day before it
  assert.equal(out.day, '2026-12-31');
  assert.equal(out.baseline_day, '2026-12-30');
  // both stored days hold the same prices: no change pick (v39 — never a fabricated change).
  // v56: the quiet-day fallback still names a model — the widest both-day posted-list spread —
  // with pick_kind quiet_day_spread, change null and reasons carrying quiet_day_fallback.
  assert.equal(out.pick_kind, 'quiet_day_spread');
  assert.equal(out.pick_reason, 'no_price_moved_widest_gap');
  assert.equal(out.model.slug, 'gpt-4o-mini', 'gpt-4o-mini: Venice $1 -> OpenRouter $2 in, 100% (first in the basket at that spread)');
  assert.equal(out.pick.slug, 'gpt-4o-mini');
  assert.ok(typeof out.headline === 'string' && out.headline.startsWith('No posted-list price moved today. Widest gap: gpt-4o-mini'), out.headline);
  assert.equal(out.change, null, 'v39/v56: change stays null — a quiet day is never a price change');
  assert.ok(out.reasons.includes('no_both_day_venue_cheapest_move'), JSON.stringify(out.reasons));
  assert.ok(out.reasons.includes('unchanged'), JSON.stringify(out.reasons));
  assert.ok(out.reasons.includes('quiet_day_fallback'), JSON.stringify(out.reasons));
  assert.equal(out.spread_pct, 100);
  assert.equal(out.cheapest_posted_list.venue, 'venice');
  assert.equal(out.next_cheapest.venue, 'openrouter');
  // the runners are still ranked (largest max spread first, then basket order) but they are not a pick
  assert.deepEqual(out.runners.map((r) => r.name), ['gpt-4o-mini', 'gpt-4o', 'gemini-4-carbon', 'gpt-5']);
  assert.equal(out.runners[0].rank, 1);
  assert.equal(out.models_ranked, 4);
  assert.ok(out.runners.length <= FINDING_RUNNERS, 'at most 5 runners');
  assert.equal(out.runners[0].spread_max_pct, 300);
  // a venue moving at the same cheapest price (set change, same price) is not a price move either
  const samePrice = twoDays();
  samePrice[0].rows[2] = row('gemini-4-carbon', [2, 25], [4, 20], null, [4, 15], null);
  samePrice[1].rows[2] = row('gemini-4-carbon', [5, 25], [2, 20], null, [4, 15], null);
  const outSame = dailyFinding(samePrice, { origin: 'https://x.example', generatedAt: 't' });
  // v58: the cheapest posted-list price stayed $2 while two posted-list venues repriced their own
  // input (Venice 2 -> 5, OpenRouter 4 -> 2): the cheapest-price claim did not move (set_changed_
  // same_price) but a posted-list venue's own price did, so it IS a change pick now — named with
  // the venue, field and from -> to — never the quiet-day fallback.
  assert.equal(outSame.pick_kind, 'posted_list_venue_price_move');
  assert.equal(outSame.pick_reason, 'posted_list_venue_price_moved_on_both_day_venues');
  assert.equal(outSame.model.name, 'gemini-4-carbon');
  assert.equal(outSame.change.cheapest_posted_list_change_kind, 'set_changed_same_price', 'the cheapest price itself did not move');
  assert.equal(outSame.change.cheapest_posted_list_changed, false);
  assert.equal(outSame.change.moved_venue.venue, 'venice', 'v39: moved_venue names the venue that was cheapest on one of the two days and moved itself');
  assert.equal(outSame.change.moved_venue.cheapest_set_change, true);
  assert.ok(outSame.named_move, 'v58: named_move names the posted-list venue move');
  assert.equal(outSame.named_move.venue, 'venice');
  assert.equal(outSame.named_move.field, 'input');
  assert.equal(outSame.named_move.from, 2);
  assert.equal(outSame.named_move.to, 5);
  assert.ok(/Venice raised gemini-4-carbon input from \$2\.00 to \$5\.00/.test(outSame.headline), outSame.headline);
  assert.deepEqual(outSame.reasons, []);
  // now a genuine both-day move: venice cuts gemini-4-carbon 5 -> 1 on the last day (posted-list, both days)
  const days = twoDays();
  days[0].rows[2] = row('gemini-4-carbon', [5, 25], [4, 20], null, [4, 15], null);
  days[1].rows[2] = row('gemini-4-carbon', [1, 25], [4, 20], null, [4, 15], null);
  const out2 = dailyFinding(days, { origin: 'https://x.example', generatedAt: 't' });
  assert.equal(out2.model.name, 'gemini-4-carbon', 'a genuine both-day move beats a larger spread');
  assert.equal(out2.pick.slug, 'gemini-4-carbon');
  assert.equal(out2.pick_kind, 'both_day_venue_cheapest_move');
  assert.deepEqual(out2.reasons, []);
  assert.equal(out2.change.vs_day, '2026-12-30');
  assert.equal(out2.change.cheapest_posted_list_change_kind, 'moved');
  assert.equal(out2.change.cheapest_posted_list_changed, true);
  assert.equal(out2.cheapest.venue, 'venice');
  assert.equal(out2.change.previous_cheapest_posted_list.venue, 'openrouter');
  assert.equal(out2.change.previous_cheapest_posted_list.input_usd, 4);
  assert.deepEqual(out2.change.moved_venues.map((m) => m.venue), ['venice']);
  assert.equal(out2.change.moved_venue.venue, 'venice');
  assert.equal(out2.change.moved_venue.input.direction, 'cut');
  assert.ok(out2.headline.includes('Venice cut gemini-4-carbon'), out2.headline);
  assert.ok(out2.runners.some((r) => r.name === 'gpt-4o-mini'), 'the largest-spread model is a runner now');
});

await test('picker (v39): the fixed basket order is the deterministic tie-break; a model listed on fewer than 3 venues is never picked', () => {
  // a genuine both-day move on claude-haiku-4-5 (venice 0.03 -> 0.01); its spread is huge
  const days = [snap('2026-12-30', [
    row('gpt-4o', [1, 2], [2, 4], null, [2, 4], null),
    row('gpt-4o-mini', [1, 2], [2, 4], null, [2, 4], null),
    row('claude-sonnet-4-5', [0.01, 0.01], [100, 100], null, null), // 2 venues only -> excluded
    row('claude-haiku-4-5', [0.03, 0.01], [100, 100], [1, 1], null), // 3 venues, venice moved -> wins
  ]), snap('2026-12-31', [
    row('gpt-4o', [1, 2], [2, 4], null, [2, 4], null),
    row('gpt-4o-mini', [1, 2], [2, 4], null, [2, 4], null),
    row('claude-sonnet-4-5', [0.01, 0.01], [100, 100], null, null),
    row('claude-haiku-4-5', [0.01, 0.01], [100, 100], [1, 1], null),
  ])];
  const out = dailyFinding(days, { origin: 'https://x.example', generatedAt: 't' });
  assert.equal(out.model.name, 'claude-haiku-4-5');
  assert.equal(out.venues_listed, 3);
  assert.equal(out.venues.find((v) => v.venue === 'deepinfra').listed, false);
  assert.equal(out.venues.find((v) => v.venue === 'deepinfra').input_usd, null, 'never $0');
  // identical both-day moves -> v59 breaks the tie by model slug A to Z ('gpt-4o' before 'gpt-4o-mini')
  const tieDays = [snap('2026-12-30', [
    row('gpt-4o-mini', [3, 2], [2, 4], null, [2, 4], null),
    row('gpt-4o', [3, 2], [2, 4], null, [2, 4], null),
  ]), snap('2026-12-31', [
    row('gpt-4o-mini', [1, 2], [2, 4], null, [2, 4], null),
    row('gpt-4o', [1, 2], [2, 4], null, [2, 4], null),
  ])];
  const out2 = dailyFinding(tieDays, { origin: 'https://x.example', generatedAt: 't' });
  assert.equal(out2.model.name, 'gpt-4o', 'v59: equal |pct| and |USD delta| -> the model slug (A to Z) decides');
  assert.ok('gpt-4o' < 'gpt-4o-mini');
  assert.ok(POPULAR_BASKET.findIndex((b) => b.name === 'gpt-4o-mini') < POPULAR_BASKET.findIndex((b) => b.name === 'gpt-4o'));
  // compareCandidates directly: a both-day price move first, then the spread, then the basket order
  const cand = (order, moved, spread) => ({ order, spread_max_pct: spread, change: { cheapest_posted_list_change_kind: moved ? 'moved' : 'unchanged' } });
  const sorted = [cand(0, false, 500), cand(1, true, 10), cand(2, false, 900), cand(3, false, 900)].sort(compareCandidates);
  assert.deepEqual(sorted.map((c) => c.order), [1, 2, 3, 0]);
});

await test('the basket is the same fixed popular basket as /api/index (FINDING_MIN_VENUES = 3)', () => {
  assert.equal(FINDING_MIN_VENUES, 3);
  assert.equal(FINDING_BASIS.source.includes('stored day snapshots'), true);
  assert.ok(/posted list price/i.test(FINDING_BASIS.prices));
  assert.ok(/tie/i.test(FINDING_BASIS.ties));
  assert.ok(/spot ask/i.test(FINDING_BASIS.spot_ask) && /excluded/.test(FINDING_BASIS.spot_ask));
  assert.ok(/never \$0/.test(FINDING_BASIS.missing));
  // v58: the rank list gained the posted-list venue input/output move key (key 2)
  assert.ok(FINDING_PICK_RULE.rank.length === 4);
  assert.ok(/cheapest posted-list price moved/i.test(FINDING_PICK_RULE.rank[0]), 'v39: key 1 is a genuine both-day posted-list price move');
  assert.ok(/posted-list venue stored on BOTH days/i.test(FINDING_PICK_RULE.rank[1]), 'v58: key 2 is a posted-list venue repricing the model on input or output');
  assert.ok(/most expensive/i.test(FINDING_PICK_RULE.rank[2]));
});

// ── 4. the headline ──
await test('headline: one line, under 280 chars, voice-safe (no "going up", "buy", "10x", no "!"), and it names the model and the cheapest venue', () => {
  const days = twoDays();
  days[0].rows[2] = row('gemini-4-carbon', [5, 25], [4, 20], null, [4, 15], null);
  days[1].rows[2] = row('gemini-4-carbon', [1, 25], [4, 20], null, [4, 15], null);
  const out = dailyFinding(days, { origin: 'https://x.example', generatedAt: 't' });
  const h = out.headline;
  assert.equal(typeof h, 'string');
  assert.ok(h.length > 0 && h.length < FINDING_HEADLINE_MAX, `length ${h.length}`);
  assert.ok(!/[\r\n]/.test(h), 'one line');
  assert.ok(headlineSafe(h), 'headlineSafe accepts it');
  assert.ok(h.includes('gemini-4-carbon'), 'names the model');
  assert.ok(h.includes('Venice'), 'names the cheapest venue');
  for (const bad of [/going up/i, /\bbuy\b/i, /10x/i, /\d+x\b/i, /!/]) assert.ok(!bad.test(h), `no ${bad}`);
  // the no-earlier-day case, the tied case, the flat case and a long model name all stay safe
  const cases = [
    // a tie that grows at the same price (venice + openrouter both cut to 1)
    dailyFinding([snap('2026-12-30', [row('gemini-4-carbon', [3, 3], [3, 3], null, [12, 12], null)]), snap('2026-12-31', [row('gemini-4-carbon', [1, 1], [1, 1], null, [4, 4], null)])], { origin: 'https://x.example', generatedAt: 't' }),
    // every listing venue posts the same input price
    dailyFinding([snap('2026-12-30', [row('gemini-4-carbon', [6, 12], [6, 12], null, [6, 12], null)]), snap('2026-12-31', [row('gemini-4-carbon', [2, 4], [2, 4], null, [2, 4], null)])], { origin: 'https://x.example', generatedAt: 't' }),
    // a long model name and a sub-cent price
    dailyFinding([snap('2026-12-30', [row('deepseek-v4-1-flash-1214', [0.000381, 0.0012], [0.1575, 0.5], null, [0.3, 0.9], null)]), snap('2026-12-31', [row('deepseek-v4-1-flash-1214', [0.000127, 0.0004], [0.1575, 0.5], null, [0.3, 0.9], null)])], { origin: 'https://x.example', generatedAt: 't' }),
  ];
  for (const c of cases) {
    assert.ok(c.headline.length < FINDING_HEADLINE_MAX, `length ${c.headline.length}: ${c.headline}`);
    assert.ok(headlineSafe(c.headline), `safe: ${c.headline}`);
  }
  assert.ok(/tied with OpenRouter/.test(cases[0].headline), cases[0].headline);
  assert.ok(/tied with OpenRouter, DeepInfra/.test(cases[1].headline), cases[1].headline);
  // a single stored day has no earlier day to compare: nothing is picked and the headline is null
  const oneDay = dailyFinding([snap('2026-12-31', [row('gemini-4-carbon', [1, 1], [1, 1], null, [4, 4], null)])], { origin: 'https://x.example', generatedAt: 't' });
  assert.equal(oneDay.pick, null);
  assert.equal(oneDay.headline, null);
  assert.deepEqual(oneDay.reasons, ['no_earlier_stored_day']);
  // headlineSafe rejects the blocked words and over-long strings
  for (const bad of ['Prices going up today', 'Buy this model', '10x cheaper now', 'Great deal!', 'a'.repeat(281), 'line one\nline two']) {
    assert.equal(headlineSafe(bad), false, bad.slice(0, 30));
  }
  // findingHeadline directly on a minimal payload never throws
  assert.equal(typeof findingHeadline({ model: { name: 'x' }, day: '2026-12-31' }), 'string');
});

// ── 5. errors, never zeros ──
await test('dailyFinding: no snapshot, no rows or no basket model is { error, status: 503 } with no model and no headline; a pinned day that is not stored is 404; a malformed day is 400', () => {
  for (const bad of [null, undefined, [], {}, [{ day: '2026-12-31', rows: [] }], [{ day: '2026-12-31' }]]) {
    const out = dailyFinding(bad);
    assert.ok(typeof out.error === 'string' && out.error.length > 0, JSON.stringify(bad));
    assert.equal(out.status, 503);
    assert.equal(out.model, undefined);
    assert.equal(out.headline, undefined);
    assert.equal(out.cheapest, undefined);
  }
  // rows exist but no popular model is listed on 3 venues
  const thin = dailyFinding([snap('2026-12-31', [row('gemini-4-carbon', [5, 25], [4, 20])])]);
  assert.ok(/no basket model/i.test(thin.error), thin.error);
  assert.equal(thin.status, 503);
  // pinned day that is not stored: 404 with the stored days
  const days = twoDays();
  const miss = dailyFinding(days, { day: '1999-01-01' });
  assert.equal(miss.status, 404);
  assert.ok(/no stored snapshot for day 1999-01-01/.test(miss.error));
  assert.ok(Array.isArray(miss.extra.available) && miss.extra.available.length === 2);
  assert.equal(miss.model, undefined);
  // malformed day: 400
  const badDay = dailyFinding(days, { day: '2026/12/31' });
  assert.equal(badDay.status, 400);
  assert.ok(/day must be a UTC day as YYYY-MM-DD/.test(badDay.error));
  assert.deepEqual(parseFindingDay(''), { day: null });
  assert.deepEqual(parseFindingDay(null), { day: null });
  assert.deepEqual(parseFindingDay('2026-12-31'), { day: '2026-12-31' });
  assert.ok(parseFindingDay('x').err);
});

await test('dailyFinding: ?day pins a stored day and the stored day before IT is the change baseline', () => {
  const days = [
    snap('2026-12-29', [row('gpt-4o-mini', [9, 9], [9, 9], null, [9, 9], null)]),
    snap('2026-12-30', [row('gpt-4o-mini', [1, 2], [2, 4], null, [4, 8], null)]),
    snap('2026-12-31', [row('gpt-4o-mini', [1, 2], [2, 4], null, [4, 8], null)]),
  ];
  const pin = dailyFinding(days, { day: '2026-12-30', origin: 'https://x.example' });
  assert.equal(pin.day, '2026-12-30');
  assert.equal(pin.pinned, true);
  assert.equal(pin.change.vs_day, '2026-12-29');
  assert.equal(pin.change.cheapest_venue_changed, true, '12-29 was a three-way tie at 9; 12-30 is venice alone at 1');
  assert.equal(pin.change.previous_cheapest.tied, true);
  assert.equal(pin.change.moves.length, 6, 'venice, openrouter and deepinfra moved on both input and output');
  assert.equal(pin.change.moves.filter((m) => m.field === 'input').length, 3);
  assert.ok(pin.change.moves.every((m) => m.from === 9 && m.to !== 9));
  const latest = dailyFinding(days, { origin: 'https://x.example' });
  assert.equal(latest.day, '2026-12-31');
  assert.equal(latest.pinned, false);
  assert.equal(latest.baseline_day, '2026-12-30');
  // v39: 12-31 is identical to 12-30 on every venue, so there is no change pick and change is null.
  // v56: the quiet-day fallback names the widest both-day posted-list spread: gpt-4o-mini, Venice $1
  // in vs OpenRouter $2 in (100%, 2 times more)
  assert.equal(latest.pick_kind, 'quiet_day_spread');
  assert.equal(latest.model.slug, 'gpt-4o-mini');
  assert.ok(typeof latest.headline === 'string' && latest.headline.startsWith('No posted-list price moved'), latest.headline);
  assert.equal(latest.change, null);
  assert.ok(latest.reasons.includes('no_both_day_venue_cheapest_move'), JSON.stringify(latest.reasons));
  assert.ok(latest.reasons.includes('unchanged'), JSON.stringify(latest.reasons));
  assert.ok(latest.reasons.includes('quiet_day_fallback'), JSON.stringify(latest.reasons));
  assert.equal(latest.spread_pct, 100);
  assert.equal(latest.next_cheapest.venue, 'openrouter');
  // snapshot_url is the pinned read of the exact rows used
  const u = new URL(latest.snapshot_url);
  assert.equal(u.origin, 'https://x.example');
  assert.equal(u.searchParams.get('snapshot'), '2026-12-31');
  assert.equal(u.searchParams.get('read_at'), latest.read_at);
  assert.equal(pin.model.card_url, 'https://x.example/card/model/gpt-4o-mini.png');
});

await test('dailyFinding: the payload carries the documented shape (model, venues, cheapest, spread_pct, change, headline, basis, runners, snapshot_url)', () => {
  const days = movedTwoDays();
  const out = dailyFinding(days, { origin: 'https://x.example', generatedAt: '2026-12-31T12:00:00.000Z' });
  for (const k of ['day', 'read_at', 'snapshot_url', 'model', 'venues', 'cheapest', 'next_cheapest', 'priciest', 'spread_pct', 'spread_max_pct', 'change', 'headline', 'basis', 'pick_rule', 'runners', 'basket', 'min_venues', 'models_ranked', 'note']) {
    assert.ok(k in out, `field ${k}`);
  }
  assert.deepEqual(Object.keys(out.model).sort(), ['card_svg_url', 'card_url', 'model_page_url', 'name', 'slug']);
  assert.equal(out.venues.length, 5, 'all five venues, listed or not');
  for (const v of out.venues) {
    for (const k of ['venue', 'label', 'listed', 'posted_list', 'input_usd', 'output_usd']) assert.ok(k in v, `venue field ${k}`);
    if (!v.listed) {
      assert.equal(v.input_usd, null);
      assert.equal(v.output_usd, null);
      assert.equal(v.note, 'not listed');
    }
  }
  for (const k of ['vs_day', 'cheapest_venue_changed', 'moves']) assert.ok(k in out.change, `change field ${k}`);
  for (const r of out.runners) {
    for (const k of ['rank', 'name', 'slug', 'cheapest', 'spread_pct', 'spread_max_pct', 'cheapest_venue_changed', 'card_url']) assert.ok(k in r, `runner field ${k}`);
  }
  assert.deepEqual(out.basis, FINDING_BASIS);
  assert.deepEqual(out.pick_rule, FINDING_PICK_RULE);
});

await test('findingPageHtml: renders the finding, its venues, the change, the runners and the picking rule; an error renders the unavailable panel, never zeros', () => {
  const out = dailyFinding(movedTwoDays(), { origin: 'https://x.example', generatedAt: 't' });
  const html = findingPageHtml({ f: out, origin: 'https://x.example' });
  for (const s of ['id="finding"', 'id="fd-headline"', 'id="venues"', 'id="change"', 'id="runners"', 'id="rule"', 'not listed', 'card/model/', 'Cheapest posted list', 'How the day\'s finding is picked', 'Ties:', 'spot ask']) {
    assert.ok(html.includes(s), `page has ${s}`);
  }
  assert.ok(html.includes(out.headline.slice(0, 40).replace(/&/g, '&amp;')), 'page shows the headline');
  const bad = findingPageHtml({ f: { error: 'no snapshot: nothing stored', status: 503 } });
  assert.ok(bad.includes('id="unavailable"') && bad.includes('no snapshot'));
  assert.ok(!bad.includes('id="venues"') && !bad.includes('id="runners"'), 'no tables on an unavailable page');
});

// ── 6. the worker routes ──
const ORIGIN = 'https://app-price-board.example';
const calls = stubFetch();
const worker = (await import('../worker/index.js?t=v33')).default;
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const get = async (p, opts = {}, e = { DB: fakeD1() }) => {
  const res = await worker.fetch(new Request(ORIGIN + p, opts), e, ctx);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, ct: res.headers.get('content-type') ?? '', text, body, res };
};
const mcpPost = async (body) => {
  const res = await worker.fetch(new Request(ORIGIN + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), { DB: db }, ctx);
  return { status: res.status, json: await res.json() };
};

const db = fakeD1();
const env = { DB: db };
const today = new Date().toISOString().slice(0, 10);
const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

await test('worker: GET /api/finding with no stored snapshot is 503 {"error"} and makes NO upstream source call', async () => {
  const before = calls.length;
  const r = await get('/api/finding', {}, { DB: fakeD1() });
  assert.equal(r.status, 503);
  assert.ok(r.ct.includes('application/json'));
  assert.equal(r.res.headers.get('access-control-allow-origin'), '*');
  assert.ok(/no snapshot/i.test(r.body.error), r.body.error);
  assert.equal(r.body.unavailable, true);
  assert.equal(r.body.model, undefined, 'no model on an error');
  assert.equal(r.body.venues, undefined, 'no venues on an error');
  assert.equal(calls.length, before, 'the finding route made no upstream source call');
});

await test('worker: GET /api/finding is 200 JSON with the documented fields from the stored snapshot; ?day pins; a bad day is 400; a missing day is 404', async () => {
  // store today's snapshot the normal way (the first /api/ request of the day stores it)
  const seed = await get('/api/leaderboard', {}, env);
  assert.equal(seed.status, 200);
  // v39: seed a previous stored day whose posted-list venue prices are 3x today's (3x is not a power
  // of ten), so a popular model has a genuine both-day cheapest posted-list price move to pick
  const todaySnap = JSON.parse(db.rows.get(today).json);
  const scale3 = (pair) => (Array.isArray(pair) ? [pair[0] * 3, pair[1] * 3] : pair);
  const yRows = todaySnap.rows.map((rw) => ({ ...rw, v: scale3(rw.v), o: scale3(rw.o), d: scale3(rw.d), p: scale3(rw.p) }));
  db.rows.set(yesterday, { day: yesterday, json: JSON.stringify({ day: yesterday, fetched_at: `${yesterday}T05:00:00.000Z`, rows: yRows }), created_at: `${yesterday}T05:00:00.000Z` });
  const before = calls.length;
  const r = await get('/api/finding', {}, env);
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'));
  assert.equal(calls.length, before, 'the finding read made no upstream source call');
  const b = r.body;
  for (const k of ['fetched_at', 'generated_at', 'day', 'read_at', 'snapshot_url', 'pinned', 'model', 'venues', 'cheapest', 'next_cheapest', 'priciest', 'spread_pct', 'spread_max_pct', 'venues_listed', 'change', 'headline', 'basis', 'pick_rule', 'basket', 'min_venues', 'models_ranked', 'runners', 'note']) {
    assert.ok(k in b, `top-level ${k}`);
  }
  assert.equal(b.day, today);
  assert.equal(b.pinned, false);
  assert.equal(b.read_at, b.snapshot_url ? new URL(b.snapshot_url).searchParams.get('read_at') : null);
  assert.ok(b.model && typeof b.model.name === 'string' && typeof b.model.slug === 'string');
  assert.ok(b.model.card_url.startsWith(ORIGIN + '/card/model/') && b.model.card_url.endsWith('.png'));
  assert.equal(b.venues.length, 5);
  assert.equal(b.venues.filter((v) => v.listed).length, b.venues_listed);
  assert.ok(b.venues_listed >= 3);
  assert.ok(b.cheapest && b.cheapest.input_usd > 0);
  assert.ok(b.venues.every((v) => v.listed || (v.input_usd === null && v.output_usd === null)), 'a missing venue is null, never 0');
  assert.equal(b.baseline_day, yesterday, 'v39: the stored day before today is the change baseline');
  assert.equal(b.change.vs_day, yesterday);
  assert.equal(b.change.cheapest_posted_list_change_kind, 'moved', 'the seeded 3x previous stored day is a genuine both-day move');
  assert.ok(typeof b.headline === 'string' && b.headline.length < FINDING_HEADLINE_MAX && headlineSafe(b.headline), b.headline);
  assert.ok(b.basis && /never \$0/.test(b.basis.missing));
  assert.ok(Array.isArray(b.runners));
  // the stored snapshot the finding used is the same matrix the pinned read serves
  const u = new URL(b.snapshot_url);
  const pin = await get(u.pathname + u.search, {}, env);
  assert.equal(pin.status, 200);
  assert.equal(pin.body.snapshot_day, b.day);
  assert.equal(pin.body.read_at, b.read_at);
  // ?day pin: today is stored, so the pinned read answers the same finding
  const pinDay = await get(`/api/finding?day=${today}`, {}, env);
  assert.equal(pinDay.status, 200);
  assert.equal(pinDay.body.pinned, true);
  assert.equal(pinDay.body.day, today);
  assert.equal(pinDay.body.model.slug, b.model.slug);
  // a day that is not stored is 404 with the stored days, never a fresh read
  const beforeMiss = calls.length;
  const miss = await get('/api/finding?day=1999-01-01', {}, env);
  assert.equal(miss.status, 404);
  assert.equal(calls.length, beforeMiss, 'no upstream call for a missing day');
  assert.ok(/no stored snapshot for day 1999-01-01/.test(miss.body.error), miss.body.error);
  assert.equal(miss.body.model, undefined);
  assert.ok(Array.isArray(miss.body.available) && miss.body.available.some((a) => a.day === today));
  // a malformed day is 400
  const bad = await get('/api/finding?day=nope', {}, env);
  assert.equal(bad.status, 400);
  assert.ok(/day must be a UTC day as YYYY-MM-DD/.test(bad.body.error));
  assert.equal(bad.body.unavailable, true);
});

await test('worker: two stored days give a real change; a cheapest venue that changed is named; the finding is the stored rows, not a live read', async () => {
  // seed yesterday's stored day with the model's prices the other way round: whatever model today's
  // finding names, make sure yesterday's stored rows are what the change is computed from
  const cur = (await get('/api/finding', {}, env)).body;
  const slug = cur.model.slug;
  const stored = JSON.parse(db.rows.get(today).json);
  const curRow = stored.rows.find((r) => r.s === slug);
  assert.ok(curRow, 'the finding model is in the stored snapshot');
  // yesterday: venice cheapest and nothing else listed (so the cheapest venue set differs if today's
  // cheapest is not venice; and if today's cheapest IS venice, make yesterday's cheapest another venue)
  const other = cur.cheapest.venue === 'venice' ? 'openrouter' : 'venice';
  const prevRow = { k: curRow.k, s: curRow.s, v: null, o: null, a: null, d: null, p: null, x: null, f: 0 };
  const key = { venice: 'v', openrouter: 'o', antseed: 'a', deepinfra: 'd', surplus: 'p' }[other];
  prevRow[key] = [0.000001, 0.000002];
  // keep two other venues so yesterday's basket has 3 venues for the model too
  const keep = ['v', 'o', 'a', 'd', 'p'].filter((k2) => k2 !== key).slice(0, 2);
  for (const k2 of keep) prevRow[k2] = [999, 999];
  const prevSnap = { day: yesterday, fetched_at: `${yesterday}T05:00:00.000Z`, rows: [prevRow] };
  db.rows.set(yesterday, { day: yesterday, json: JSON.stringify(prevSnap), created_at: prevSnap.fetched_at });
  const r = await get('/api/finding', {}, env);
  assert.equal(r.status, 200);
  const b = r.body;
  assert.equal(b.change.vs_day, yesterday);
  assert.equal(b.change.cheapest_venue_changed, true, `yesterday ${other} at 0.000001, today ${b.cheapest.venue} at ${b.cheapest.input_usd}`);
  assert.equal(b.change.previous_cheapest.venue, other);
  assert.ok(b.change.previous_cheapest.input_usd === 0.000001);
  assert.ok(b.change.moved_venue && b.change.moved_venue.label, 'v36: the venue that moved is named');
  assert.ok(b.headline.includes(b.change.moved_venue.label), `v36: the headline names the venue that moved (${b.change.moved_venue.label}): ${b.headline}`);
  assert.ok(headlineSafe(b.headline), b.headline);
  assert.ok(b.change.moves.length >= 1, 'the repricing is listed as a move');
  // the pinned read of yesterday has no earlier stored day to compare under v39, and v56's quiet-day
  // fallback needs both stored days too: nothing is picked, headline null
  const pin = await get(`/api/finding?day=${yesterday}`, {}, env);
  assert.equal(pin.status, 200);
  assert.equal(pin.body.day, yesterday);
  assert.equal(pin.body.change, null);
  assert.equal(pin.body.pick, null);
  assert.equal(pin.body.pick_kind, null);
  assert.equal(pin.body.headline, null);
  assert.equal(pin.body.quiet_day, undefined);
  assert.deepEqual(pin.body.reasons, ['no_earlier_stored_day']);
});

await test('worker: an unreadable snapshots table is 503 {"error"}, never zeros', async () => {
  const inner = fakeD1();
  const broken = {
    prepare(sql) {
      if (/^\s*SELECT/i.test(sql) && /snapshots/i.test(sql)) throw new Error('D1 snapshots unreadable');
      return inner.prepare(sql);
    },
  };
  const r = await get('/api/finding', {}, { DB: broken });
  assert.equal(r.status, 503);
  assert.ok(/stored snapshots could not be read/i.test(r.body.error), r.body.error);
  assert.equal(r.body.model, undefined);
  assert.equal(r.body.venues, undefined);
});

await test('worker: GET /finding renders the page from the stored snapshot; with no snapshot it renders the unavailable panel, never zeros', async () => {
  const r = await get('/finding', {}, env);
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('text/html'));
  assert.ok(r.text.includes('id="finding"') && r.text.includes('id="rule"'));
  assert.ok(r.text.includes('How the day\'s finding is picked'));
  const empty = await get('/finding', {}, { DB: fakeD1() });
  assert.equal(empty.status, 200);
  assert.ok(empty.text.includes('id="unavailable"'));
  assert.ok(!empty.text.includes('id="venues"'));
});

await test('MCP: daily_finding is registered, answers the same JSON as /api/finding, pins a day and rejects a bad day honestly', async () => {
  assert.ok(MCP_TOOLS.some((t) => t.name === 'daily_finding'));
  const tool = MCP_TOOLS.find((t) => t.name === 'daily_finding');
  assert.equal(tool.inputSchema.properties.day.type, 'string');
  assert.equal(tool.inputSchema.properties.day.pattern, '^\\d{4}-\\d{2}-\\d{2}$');
  assert.ok(/stored day snapshots/.test(tool.description));
  assert.ok(/never \$0/.test(tool.description));
  const list = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.ok(list.json.result.tools.some((x) => x.name === 'daily_finding'));
  const call = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'daily_finding', arguments: {} } });
  assert.equal(call.json.result.isError, undefined);
  const p = JSON.parse(call.json.result.content[0].text);
  for (const k of ['fetched_at', 'day', 'read_at', 'snapshot_url', 'model', 'venues', 'cheapest', 'spread_pct', 'change', 'headline', 'basis', 'pick_rule', 'runners']) {
    assert.ok(k in p, `MCP payload ${k}`);
  }
  const api = await get('/api/finding', {}, env);
  assert.deepEqual(Object.keys(p).filter((k) => k !== 'fetched_at').sort(), Object.keys(api.body).filter((k) => k !== 'fetched_at').sort());
  assert.equal(p.headline, api.body.headline);
  assert.deepEqual(p.venues, api.body.venues);
  assert.deepEqual(p.cheapest, api.body.cheapest);
  assert.equal(p.model.slug, api.body.model.slug);
  // a pinned day
  const pin = await mcpPost({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'daily_finding', arguments: { day: today } } });
  assert.equal(pin.json.result.isError, undefined);
  assert.equal(JSON.parse(pin.json.result.content[0].text).pinned, true);
  // a bad day is an honest tool error
  const bad = await mcpPost({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'daily_finding', arguments: { day: 'nope' } } });
  assert.equal(bad.json.result.isError, true);
  assert.ok(/day must be a UTC day as YYYY-MM-DD/.test(JSON.parse(bad.json.result.content[0].text).error));
  // a pinned day that is not stored is an honest tool error too
  const miss = await mcpPost({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'daily_finding', arguments: { day: '1999-01-01' } } });
  assert.equal(miss.json.result.isError, true);
  assert.ok(/no stored snapshot for day 1999-01-01/.test(JSON.parse(miss.json.result.content[0].text).error));
});

await test('wiring: version 33.0.0, /api-docs, /llms.txt, the 404 endpoint list, the sitemap, the install page and the usage grouping name the finding', async () => {
  assert.equal(BOARD_VERSION, '60.0.0');
  assert.equal(PKG.version, '60.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '60.0.0');
  assert.ok(MCP_TOOLS.some((t) => t.name === 'daily_finding'));
  const docs = await get('/api-docs', {}, env);
  for (const s of ['/api/finding', 'daily_finding', 'Twelve tools', 'Picking rule', 'largest input spread', 'cheapest venue changed']) {
    assert.ok(docs.text.includes(s), `/api-docs names ${s}`);
  }
  const llms = await get('/llms.txt', {}, env);
  for (const s of ['/api/finding', '/finding', 'daily_finding', 'PICKING RULE']) assert.ok(llms.text.includes(s), `llms.txt names ${s}`);
  const nf = await get('/api/nope', {}, env);
  assert.ok(nf.body.endpoints.some((e) => e.startsWith('/api/finding')), 'the 404 endpoint list names /api/finding');
  assert.ok(nf.body.endpoints.includes('/finding'), 'the 404 endpoint list names /finding');
  const sm = await get('/sitemap.xml', {}, env);
  assert.ok(sm.text.includes(`<loc>${ORIGIN}/finding</loc>`), 'the sitemap lists /finding');
  const install = await get('/mcp', { headers: { accept: 'text/html' } }, env);
  assert.equal(install.status, 200);
  assert.ok(install.text.includes('daily_finding'), 'the install page has a panel for daily_finding');
  const card = await get('/.well-known/mcp.json', {}, env);
  assert.ok(card.body.tools.some((t) => t.name === 'daily_finding'), '/.well-known/mcp.json lists daily_finding');
});

await test('usage: /finding is a page view under its own name and /api/finding keeps its own API name', () => {
  assert.deepEqual(normalizePath('/finding'), { path: '/finding', path_group: 'page' });
  assert.deepEqual(normalizePath('/finding/'), { path: '/finding', path_group: 'page' });
  assert.deepEqual(normalizePath('/api/finding'), { path: '/api/finding', path_group: 'api' });
});

console.log(failed ? `\n${passed} passed, ${failed} failed` : `\n${passed} passed`);
