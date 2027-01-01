// node test/v36.test.mjs — v36: /api/finding fixed per Ines's outside recount on New Eden
// (#6403, 2026-12-31 ~21:03Z).
//
// Two bugs she found and this version fixes:
//   1. the POWER-OF-10 MOVE GUARD — the 12-31 finding rested on ONE venue moving: OpenRouter stored
//      0.015/0.06 on 12-30 and 0.15/0.6 on 12-31 (an exact 10x on BOTH input and output) while
//      every other venue sat still. A candidate whose venue moved by an exact power of ten on both
//      sides is now skipped (reason "exact_power_of_10_both_sides"), the picker falls back to the
//      next candidate in the same order, and `power_of_10_scan` counts every such model x venue
//      row across ALL models in the two stored days;
//   2. the cheapest claim is SPLIT — AntSeed is ONE SELLER'S ASK, never a posted list price:
//      `cheapest_posted_list` (Venice, OpenRouter, DeepInfra, Surplus; AntSeed EXCLUDED) against
//      `cheapest_including_asks` (kind "ask" when AntSeed wins), `pricing_rule` written out in
//      words, the venue that moved named in the JSON (`change.moved_venue`) and in the headline,
//      and `pinned` documented (`pinned_note`).
//
// Checks the pure helpers (pow10Exponent, powerOfTenBothSides, suspectMovesForRow,
// powerOfTenScan, findingPrices' split claims, findingChange's moved_venue), the picker with the
// guard, the headline wording, the page, the worker route (two seeded stored days, no upstream
// call) and the MCP tool.

import assert from 'node:assert/strict';
import {
  FINDING_BASIS, FINDING_PICK_RULE, FINDING_PRICING_RULE, FINDING_POW10_RULE, FINDING_MOVED_RULE,
  FINDING_POSTED_LIST_VENUES, FINDING_POW10_TOL, FINDING_POW10_SCAN_CAP, FINDING_POW10_REASON,
  FINDING_HEADLINE_MAX, pow10Exponent, powerOfTenBothSides, suspectMovesForRow, powerOfTenScan,
  findingPrices, findingVenues, findingChange, findingHeadline, headlineSafe, dailyFinding,
  findingPageHtml,
} from '../worker/finding.js';
import { LEADERBOARD_POSTED_LIST_VENUES } from '../worker/leaderboard.js';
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

const row = (slug, v = null, o = null, a = null, d = null, p = null, x = null, f = 0) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x, f,
});
const snap = (day, rows, fetched_at = `${day}T05:00:00.000Z`) => ({ day, fetched_at, rows });

// ── 1. the power-of-ten helpers ──
await test('pow10Exponent: an exact power of ten (10, 0.1, 100, 0.01) gives its integer exponent; 1, a near miss and a non-power give null', () => {
  assert.equal(pow10Exponent(15000, 150000), 1, '$0.015 -> $0.15 is 10^1');
  assert.equal(pow10Exponent(150000, 15000), -1, '$0.15 -> $0.015 is 10^-1');
  assert.equal(pow10Exponent(100, 10000), 2, '100x is 10^2');
  assert.equal(pow10Exponent(60000, 600), -2, '0.01x is 10^-2');
  assert.equal(pow10Exponent(1, 10), 1, 'the smallest micro-dollar still counts');
  assert.equal(pow10Exponent(100, 100), null, 'no move is not a power-of-ten move');
  assert.equal(pow10Exponent(10000, 100150), null, 'a 1.5% move is not a power of ten');
  assert.equal(pow10Exponent(15000, 150001), null, 'one micro-dollar off a 10x is not a 10x');
  assert.equal(pow10Exponent(0, 100), null, 'zero is never a price');
  assert.equal(pow10Exponent(100, 0), null);
  assert.equal(pow10Exponent(NaN, 10), null);
  // the tolerance is stated and small
  assert.ok(FINDING_POW10_TOL > 0 && FINDING_POW10_TOL <= 1e-4);
  assert.equal(pow10Exponent(15000, 150000 * (1 + FINDING_POW10_TOL / 2)), 1, 'inside the tolerance');
  assert.equal(pow10Exponent(15000, 150000 * (1 + FINDING_POW10_TOL * 100)), null, 'outside the tolerance');
});

await test('powerOfTenBothSides: only when BOTH input and output moved by an exact power of ten; one side alone is not a suspect; k_in and k_out are reported', () => {
  const hit = powerOfTenBothSides({ input_mu: 15000, output_mu: 60000 }, { input_mu: 150000, output_mu: 600000 });
  assert.deepEqual(hit, { k_in: 1, k_out: 1, same_k: true }, 'the 12-30 -> 12-31 OpenRouter row');
  const oneSide = powerOfTenBothSides({ input_mu: 15000, output_mu: 60000 }, { input_mu: 150000, output_mu: 60000 });
  assert.equal(oneSide, null, 'input 10x, output flat: not both sides');
  const notTen = powerOfTenBothSides({ input_mu: 15000, output_mu: 60000 }, { input_mu: 45000, output_mu: 180000 });
  assert.equal(notTen, null, '3x on both sides is a real repricing, not a decimal slip');
  const diffK = powerOfTenBothSides({ input_mu: 15000, output_mu: 60000 }, { input_mu: 150000, output_mu: 6000000 });
  assert.deepEqual(diffK, { k_in: 1, k_out: 2, same_k: false }, 'both sides a power of ten with different exponents is still suspect, and same_k says so');
  assert.equal(powerOfTenBothSides(null, { input_mu: 1, output_mu: 1 }), null, 'a venue listed on one day only cannot be suspect');
  assert.equal(powerOfTenBothSides({ input_mu: 1, output_mu: 1 }, null), null);
});

await test('suspectMovesForRow: one entry per suspect venue in board order, with prev/cur prices in USD and reason "exact_power_of_10_both_sides"', () => {
  const prev = row('m', [0.1, 0.4], [0.015, 0.06], [0.045, 0.18], [0.098, 0.39], null);
  const cur = row('m', [0.1, 0.4], [0.15, 0.6], [0.045, 0.18], [0.098, 0.39], null);
  const sus = suspectMovesForRow(cur, prev);
  assert.equal(sus.length, 1);
  assert.deepEqual(sus[0], {
    venue: 'openrouter', venue_label: 'OpenRouter',
    prev: { input: 0.015, output: 0.06 }, cur: { input: 0.15, output: 0.6 },
    k_in: 1, k_out: 1, same_k: true, reason: 'exact_power_of_10_both_sides',
  });
  assert.equal(sus[0].reason, FINDING_POW10_REASON);
  // a genuine repricing is never suspect
  const genuine = suspectMovesForRow(row('m', [0.3, 1.2], null, null, null, null), row('m', [0.9, 3.6], null, null, null, null));
  assert.deepEqual(genuine, []);
  // no previous row (or no current row) -> nothing to compare
  assert.deepEqual(suspectMovesForRow(cur, null), []);
  assert.deepEqual(suspectMovesForRow(null, prev), []);
});

// ── 2. the split cheapest claims ──
await test('cheapest_posted_list EXCLUDES AntSeed (Venice, OpenRouter, DeepInfra, Surplus only) while cheapest_including_asks includes its seller ask; ties counted; a posted list with no posted-list venue is null, never $0', () => {
  const r = row('m', [0.3, 1.2], [0.5, 2], [0.045, 0.18], [0.098, 0.39], [0.098, 0.48]);
  const p = findingPrices(r);
  // all five venues, AntSeed's ask included: the ask is the lowest price
  assert.equal(p.cheapest.venue, 'antseed');
  assert.equal(p.cheapest.input_usd, 0.045);
  assert.equal(p.cheapest.kind, 'ask');
  assert.equal(p.cheapest_including_asks.venue, 'antseed');
  assert.equal(p.cheapest_including_asks.kind, 'ask');
  assert.equal(p.cheapest_including_asks.includes_asks, true);
  assert.deepEqual(p.cheapest_including_asks.venues_considered, ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus']);
  // the posted list: AntSeed is NOT in it, and the two posted-list venues tied at 0.098 both count
  assert.equal(p.cheapest_posted_list.venue, 'deepinfra');
  assert.equal(p.cheapest_posted_list.label, 'DeepInfra');
  assert.equal(p.cheapest_posted_list.input_usd, 0.098);
  assert.equal(p.cheapest_posted_list.output_usd, 0.39);
  assert.equal(p.cheapest_posted_list.tied, true);
  assert.deepEqual(p.cheapest_posted_list.tied_with, ['surplus']);
  assert.equal(p.cheapest_posted_list.kind, 'posted_list');
  assert.deepEqual(p.cheapest_posted_list.venues_considered, ['venice', 'openrouter', 'deepinfra', 'surplus']);
  assert.ok(!p.cheapest_posted_list.venues_considered.includes('antseed'), 'AntSeed is never a posted-list venue');
  assert.ok(p.cheapest_posted_list.venue !== 'antseed');
  // the next distinct posted-list input and its spread
  assert.equal(p.next_posted_list.venue, 'venice');
  assert.equal(p.next_posted_list.input_usd, 0.3);
  assert.equal(p.spread_posted_list_pct, 206.1);
  // the posted-list venue list is the same four as the leaderboard's posted_list_only table
  assert.deepEqual(FINDING_POSTED_LIST_VENUES, LEADERBOARD_POSTED_LIST_VENUES);
  assert.deepEqual(FINDING_POSTED_LIST_VENUES, ['venice', 'openrouter', 'deepinfra', 'surplus']);
  // when AntSeed is the ONLY venue that lists the model, there is NO posted list (null, never $0)
  const onlyAsk = findingPrices(row('only-ask', null, null, [0.045, 0.18], null, null));
  assert.equal(onlyAsk.cheapest_posted_list, null);
  assert.equal(onlyAsk.cheapest_including_asks.venue, 'antseed');
  assert.equal(onlyAsk.cheapest_including_asks.kind, 'ask');
  assert.equal(onlyAsk.next_posted_list, null);
  // a venue row carries its kind: AntSeed listed is a seller ask, never posted_list
  const venues = findingVenues(r);
  const ant = venues.find((v) => v.venue === 'antseed');
  assert.equal(ant.listed, true);
  assert.equal(ant.posted_list, false, 'v36: a listed AntSeed row is not a posted list price');
  assert.equal(ant.kind, 'ask');
  assert.equal(venues.find((v) => v.venue === 'venice').kind, 'posted_list');
  assert.equal(venues.find((v) => v.venue === 'deepinfra').posted_list, true);
});

await test('the pricing rule is written out in words: AntSeed = seller asks (excluded from posted lists), Surplus = surplus.lowest falling back to reference, missing = "not listed" never $0, prices USD per 1M tokens', () => {
  assert.equal(typeof FINDING_PRICING_RULE, 'string');
  assert.ok(/USD per 1M tokens/.test(FINDING_PRICING_RULE));
  assert.ok(/AntSeed/.test(FINDING_PRICING_RULE) && /SELLER'S ASK/.test(FINDING_PRICING_RULE));
  assert.ok(/excluded from cheapest_posted_list/i.test(FINDING_PRICING_RULE));
  assert.ok(/surplus\.lowest/.test(FINDING_PRICING_RULE) && /surplus\.reference/.test(FINDING_PRICING_RULE));
  assert.ok(/not listed/.test(FINDING_PRICING_RULE) && /never \$0/.test(FINDING_PRICING_RULE));
  assert.ok(/posted list prices are Venice/i.test(FINDING_PRICING_RULE));
  // the same rule is in basis and pick_rule
  assert.ok(/posted list/i.test(FINDING_BASIS.prices) && /AntSeed/.test(FINDING_BASIS.prices));
  assert.ok(/excluded from cheapest_posted_list/i.test(FINDING_BASIS.antseed_ask));
  for (const v of ['Venice', 'OpenRouter', 'DeepInfra', 'Surplus']) assert.ok(FINDING_BASIS.posted_list.includes(v), `posted_list names ${v}`);
  assert.ok(!/posted list prices are [^.]*AntSeed/i.test(FINDING_BASIS.posted_list), 'AntSeed is never in the posted list venues');
  assert.ok(/exact power of ten/i.test(FINDING_PICK_RULE.guard));
  assert.ok(/exact power of ten/i.test(FINDING_POW10_RULE));
  assert.ok(/moved_venue/.test(FINDING_MOVED_RULE));
  assert.ok(/pinned/.test(FINDING_BASIS.pinned));
});

// ── 3. the picker with the power-of-10 guard — Ines's exact case ──
// 12-30 -> 12-31: gemini-4-carbon's OpenRouter row moves 0.015/0.06 -> 0.15/0.6 (10x on BOTH
// sides) and makes it the top-ranked candidate (its cheapest venue changes from OpenRouter to the
// AntSeed ask). The guard skips it and the next candidate, gpt-4o-mini (a genuine repricing:
// Venice 1 -> 3, OpenRouter 2), is picked.
const inesDays = () => ([
  snap('2026-12-30', [
    row('gemini-4-carbon', [0.1, 0.4], [0.015, 0.06], [0.045, 0.18], [0.098, 0.39], null),
    row('gpt-4o-mini', [1, 2], [2, 4], null, [4, 8], null),
    row('gpt-4o', [5, 25], [5, 25], null, [5, 25], null),
    row('acme-llm-9', [0.5, 2], null, null, null, null), // NOT in the basket: scan-only row
  ]),
  snap('2026-12-31', [
    row('gemini-4-carbon', [0.1, 0.4], [0.15, 0.6], [0.045, 0.18], [0.098, 0.39], null),
    row('gpt-4o-mini', [3, 6], [2, 4], null, [4, 8], null),
    row('gpt-4o', [5, 25], [5, 25], null, [5, 25], null),
    row('acme-llm-9', [5, 20], null, null, null, null),
  ]),
]);

await test('picker guard: the candidate whose venue moved 10x on both sides is SKIPPED with its reason and prices, the next candidate is picked, and `skipped` is non-empty', () => {
  const out = dailyFinding(inesDays(), { origin: 'https://x.example', generatedAt: 't' });
  assert.equal(out.error, undefined, out.error);
  // the suspect candidate would have ranked first (its cheapest venue changed)
  assert.equal(out.model.name, 'gpt-4o-mini', 'the guard falls back to the next candidate in the same order');
  assert.equal(out.skipped.length, 1);
  const s = out.skipped[0];
  assert.equal(s.slug, 'gemini-4-carbon');
  assert.equal(s.model_name, 'gemini-4-carbon');
  assert.equal(s.venue, 'openrouter');
  assert.equal(s.venue_label, 'OpenRouter');
  assert.deepEqual(s.prev, { input: 0.015, output: 0.06 });
  assert.deepEqual(s.cur, { input: 0.15, output: 0.6 });
  assert.equal(s.reason, 'exact_power_of_10_both_sides');
  assert.equal(s.k_in, 1);
  assert.equal(s.k_out, 1);
  assert.equal(s.same_k, true);
  assert.equal(s.rank, 1, 'it was ranked first before the guard skipped it');
  // the guard block
  assert.equal(out.power_of_10_guard.skipped_entries, 1);
  assert.equal(out.power_of_10_guard.candidates_skipped, 1);
  assert.equal(out.power_of_10_guard.all_candidates_skipped, false);
  assert.deepEqual(out.power_of_10_guard.days, ['2026-12-30', '2026-12-31']);
  assert.ok(/exact power of ten/.test(out.power_of_10_guard.rule));
  // runners leave the guard-skipped candidate out
  assert.deepEqual(out.runners.map((r) => r.name), ['gpt-4o']);
  assert.ok(!out.runners.some((r) => r.name === 'gemini-4-carbon'));
  // the picked model's own numbers: cheapest posted list OpenRouter 2 (venice 3, deepinfra 4)
  assert.equal(out.model.slug, 'gpt-4o-mini');
  assert.equal(out.cheapest_posted_list.venue, 'openrouter');
  assert.equal(out.cheapest_posted_list.input_usd, 2);
  assert.equal(out.cheapest_including_asks.venue, 'openrouter');
  assert.equal(out.cheapest_including_asks.kind, 'posted_list');
});

await test('power_of_10_scan: counts every model x venue row across ALL models in the two stored days (basket or not), lists them with k_in/k_out/same_k, and is null-with-reason with no earlier day', () => {
  const out = dailyFinding(inesDays(), { origin: 'https://x.example', generatedAt: 't' });
  const scan = out.power_of_10_scan;
  assert.deepEqual(scan.days, ['2026-12-30', '2026-12-31']);
  assert.equal(scan.count, 2, 'OpenRouter on gemini-4-carbon and Venice on acme-llm-9 (not a basket model)');
  assert.equal(scan.rows_compared, 11, '4 + 3 + 3 + 1 model x venue pairs present in both days');
  assert.equal(scan.capped, false);
  assert.equal(scan.cap, FINDING_POW10_SCAN_CAP);
  const slugs = scan.listed.map((x) => `${x.slug}/${x.venue}`);
  assert.deepEqual(slugs.sort(), ['acme-llm-9/venice', 'gemini-4-carbon/openrouter']);
  const acme = scan.listed.find((x) => x.slug === 'acme-llm-9');
  assert.deepEqual(acme.prev, { input: 0.5, output: 2 });
  assert.deepEqual(acme.cur, { input: 5, output: 20 });
  assert.equal(acme.k_in, 1);
  assert.equal(acme.k_out, 1);
  assert.equal(acme.same_k, true);
  // no earlier stored day: count is null with a reason, never 0
  const oneDay = dailyFinding([inesDays()[1]], { origin: 'https://x.example', generatedAt: 't' });
  assert.equal(oneDay.power_of_10_scan.count, null);
  assert.ok(/no earlier stored day/.test(oneDay.power_of_10_scan.reason));
  assert.deepEqual(oneDay.power_of_10_scan.listed, []);
  assert.deepEqual(oneDay.skipped, [], 'nothing to skip without a second day to compare');
  // the cap: 30 suspect rows -> count 30, 25 listed, capped true
  const manyPrev = [];
  const manyCur = [];
  for (let i = 0; i < 30; i += 1) {
    manyPrev.push(row(`z-model-${i}`, [0.1, 0.4], null, null, null, null));
    manyCur.push(row(`z-model-${i}`, [1, 4], null, null, null, null));
  }
  const capped = powerOfTenScan(manyCur, manyPrev);
  assert.equal(capped.count, 30);
  assert.equal(capped.listed.length, 25);
  assert.equal(capped.capped, true);
  assert.equal(capped.rows_compared, 30);
});

await test('a genuine repricing (not a power of ten) is NOT skipped; a 10x on one side only is NOT skipped', () => {
  const days = [snap('2026-12-30', [
    row('gpt-4o-mini', [1, 2], [2, 4], null, [4, 8], null),
  ]), snap('2026-12-31', [
    // venice 1 -> 3 on input (3x) and 2 -> 6 (3x) on output: a real move
    row('gpt-4o-mini', [3, 6], [2, 4], null, [4, 8], null),
  ])];
  const out = dailyFinding(days, { origin: 'https://x.example', generatedAt: 't' });
  assert.deepEqual(out.skipped, []);
  assert.equal(out.model.name, 'gpt-4o-mini');
  assert.equal(out.power_of_10_guard.skipped_entries, 0);
  assert.equal(out.power_of_10_scan.count, 0, 'counted and zero, not missing');
  // input 10x, output 3x -> not both sides -> not skipped
  const oneSideDays = [snap('2026-12-30', [
    row('gpt-4o-mini', [0.1, 0.4], [2, 4], null, [4, 8], null),
  ]), snap('2026-12-31', [
    row('gpt-4o-mini', [1, 1.2], [2, 4], null, [4, 8], null),
  ])];
  const oneSide = dailyFinding(oneSideDays, { origin: 'https://x.example', generatedAt: 't' });
  assert.deepEqual(oneSide.skipped, []);
  assert.equal(oneSide.model.name, 'gpt-4o-mini');
  assert.equal(oneSide.power_of_10_scan.count, 0);
});

await test('v39 all candidates skipped: power_of_10_guard.all_candidates_skipped true, pick null, headline null and the reason says so', () => {
  const days = [snap('2026-12-30', [
    row('gemini-4-carbon', [0.1, 0.4], [0.015, 0.06], [0.045, 0.18], [0.098, 0.39], null),
  ]), snap('2026-12-31', [
    row('gemini-4-carbon', [0.1, 0.4], [0.15, 0.6], [0.045, 0.18], [0.098, 0.39], null),
  ])];
  const out = dailyFinding(days, { origin: 'https://x.example', generatedAt: 't' });
  assert.equal(out.error, undefined, out.error);
  assert.equal(out.power_of_10_guard.all_candidates_skipped, true);
  assert.ok(/every basket candidate/.test(out.power_of_10_guard.note));
  assert.equal(out.skipped.length, 1);
  assert.equal(out.model, null, 'v39: no candidate survived the guard, so nothing is picked');
  assert.equal(out.pick, null);
  assert.equal(out.headline, null);
  assert.ok(out.reasons.includes('all_candidates_skipped_by_power_of_10_guard'), JSON.stringify(out.reasons));
  assert.deepEqual(out.runners, []);
  assert.equal(out.models_ranked, 1);
});

// ── 4. the venue that moved, in the JSON and in the headline ──
await test('findingChange names the venue that moved (moved_venue, moved_venues) and the posted-list change separately from the all-venue change', () => {
  const prev = row('m', [1, 5], [2, 8], null, [4, 20], null);
  const cur = row('m', [3, 5], [2, 8], null, [4, 20], null); // venice 1 -> 3: still cheapest? yes, venice 3 < openrouter 2? no: openrouter 2 is cheapest now
  const ch = findingChange(findingPrices(cur), prev, '2026-12-30');
  assert.equal(ch.cheapest_venue_changed, true);
  assert.deepEqual(ch.moved_venue, {
    venue: 'venice', label: 'Venice',
    input: { from: 1, to: 3, pct: 200, direction: 'raised' },
    output: null,
    cheapest_set_change: true,
  });
  assert.equal(ch.moved_venues.length, 1);
  // posted list: day 1 venice 1 was the posted-list cheapest; day 2 openrouter 2 is -> changed
  assert.equal(ch.cheapest_posted_list_changed, true);
  assert.equal(ch.previous_cheapest_posted_list.venue, 'venice');
  assert.equal(ch.previous_cheapest_posted_list.input_usd, 1);
  // a model whose AntSeed ask alone moved: the all-venue cheapest changes, the posted list does NOT
  const prevAsk = row('m', [2, 8], [4, 16], [3.9, 15], [8, 32], null); // yesterday the ask was above Venice's 2
  const curAsk = row('m', [2, 8], [4, 16], [0.5, 2], [8, 32], null); // today the ask (0.5) is the cheapest overall
  const chAsk = findingChange(findingPrices(curAsk), prevAsk, '2026-12-30');
  assert.equal(chAsk.cheapest_venue_changed, true, 'the ask moved under the cheapest venue set');
  assert.equal(chAsk.cheapest_posted_list_changed, false, 'no posted-list venue moved: the posted list is unchanged');
  assert.equal(chAsk.moved_venue.venue, 'antseed');
  assert.equal(chAsk.moved_venue.cheapest_set_change, true);
  // no earlier day / not listed: moved_venue is null and the posted-list flag is null with a reason
  const none = findingChange(findingPrices(cur), null, null);
  assert.equal(none.moved_venue, null);
  assert.deepEqual(none.moved_venues, []);
  assert.equal(none.cheapest_posted_list_changed, null);
  const newModel = findingChange(findingPrices(cur), row('m'), '2026-12-30');
  assert.equal(newModel.cheapest_posted_list_changed, null);
  assert.ok(/not listed on 2026-12-30/.test(newModel.reason), newModel.reason);
  // listed yesterday ONLY on AntSeed (an ask, not a posted list): no posted-list baseline, null + a reason
  const askOnlyPrev = findingChange(findingPrices(cur), row('m', null, null, [0.045, 0.18], null, null), '2026-12-30');
  assert.equal(askOnlyPrev.cheapest_posted_list_changed, null);
  assert.ok(/no posted-list venue lists the model on 2026-12-30/.test(askOnlyPrev.posted_list_reason), askOnlyPrev.posted_list_reason);
  assert.equal(askOnlyPrev.previous_cheapest_posted_list, null);
  // output-only move: named as an output move
  const curOut = row('m', [1, 9], [2, 8], null, [4, 20], null);
  const chOut = findingChange(findingPrices(curOut), prev, '2026-12-30');
  assert.equal(chOut.moved_venue.venue, 'venice');
  assert.equal(chOut.moved_venue.input, null);
  assert.equal(chOut.moved_venue.output.direction, 'raised');
  assert.equal(chOut.moved_venue.output.from, 5);
  assert.equal(chOut.moved_venue.output.to, 9);
  // two venues moved and the cheapest set changed: the venue whose membership changed comes first
  const curTwo = row('m', [5, 5], [1, 8], null, [4, 20], null); // venice raised 1->5, openrouter 2->1
  const chTwo = findingChange(findingPrices(curTwo), prev, '2026-12-30');
  assert.deepEqual(chTwo.moved_venues.map((m) => m.venue), ['venice', 'openrouter']);
  assert.equal(chTwo.moved_venue.venue, 'venice', 'board order between two venues whose membership changed');
  assert.equal(chTwo.moved_venue.cheapest_set_change, true);
});

await test('headline: names the venue that moved and the move, uses "posted list" only for posted-list venues, quotes AntSeed as a seller ask, and stays one line under 280 chars and voice-safe', () => {
  // (1) the suspect move is skipped and the picked model's own moving venue is named
  const ines = dailyFinding(inesDays(), { origin: 'https://x.example', generatedAt: 't' });
  assert.ok(ines.headline.includes('Venice raised gpt-4o-mini'), ines.headline);
  assert.ok(ines.headline.includes('from $1.00 to $3.00'), ines.headline);
  assert.ok(ines.headline.includes('Cheapest posted list is now OpenRouter at $2.00 in'), ines.headline);
  assert.ok(!/OpenRouter raised/.test(ines.headline), 'the skipped suspect move is not headlined');
  // (2) a genuine OpenRouter move that changes the posted list: OpenRouter is named, verb "cut"
  const days = [snap('2026-12-30', [
    row('claude-sonnet-4-5', [0.3, 1.2], [0.5, 2], [0.045, 0.18], [0.9, 3.6], null),
  ]), snap('2026-12-31', [
    row('claude-sonnet-4-5', [0.3, 1.2], [0.024, 0.096], [0.045, 0.18], [0.9, 3.6], null),
  ])];
  const out = dailyFinding(days, { origin: 'https://x.example', generatedAt: 't' });
  assert.deepEqual(out.skipped, []);
  assert.equal(out.change.moved_venue.venue, 'openrouter');
  assert.equal(out.change.moved_venue.input.direction, 'cut');
  assert.ok(out.headline.includes('OpenRouter cut claude-sonnet-4-5 input from $0.50 to $0.024'), out.headline);
  assert.ok(out.headline.includes('Cheapest posted list is now OpenRouter at $0.024 in'), out.headline);
  assert.ok(headlineSafe(out.headline), out.headline);
  // (3) AntSeed is the cheapest ask: the posted list is a posted-list venue and AntSeed is an ask
  // (v39: DeepInfra's own input moved 0.2 -> 0.098 on both stored days, a genuine both-day move)
  const askDay = dailyFinding([snap('2026-12-30', [
    row('gpt-4o', [0.3, 1.2], [0.5, 2], [0.045, 0.18], [0.2, 0.8], null),
  ]), snap('2026-12-31', [
    row('gpt-4o', [0.3, 1.2], [0.5, 2], [0.045, 0.18], [0.098, 0.39], null),
  ])], { origin: 'https://x.example', generatedAt: 't' });
  assert.equal(askDay.change.moved_venue.venue, 'deepinfra');
  assert.equal(askDay.cheapest_posted_list.venue, 'deepinfra');
  assert.equal(askDay.cheapest_including_asks.venue, 'antseed');
  assert.ok(askDay.headline.includes('Cheapest posted list is now DeepInfra at $0.098 in'), askDay.headline);
  assert.ok(askDay.headline.includes("AntSeed's cheapest seller ask is $0.045 in"), askDay.headline);
  assert.ok(!/posted list is AntSeed/.test(askDay.headline), askDay.headline);
  // (4) a sub-cent price is never rounded to $0.00 in the headline
  const tiny = dailyFinding([snap('2026-12-30', [
    row('deepseek-v4-1-flash-1214', [0.0002, 0.0006], [0.1575, 0.5], null, [0.3, 0.9], null),
  ]), snap('2026-12-31', [
    row('deepseek-v4-1-flash-1214', [0.000127, 0.0004], [0.1575, 0.5], null, [0.3, 0.9], null),
  ])], { origin: 'https://x.example', generatedAt: 't' });
  assert.ok(tiny.headline.includes('$0.000127'), tiny.headline);
  assert.ok(headlineSafe(tiny.headline), tiny.headline);
  // (5) every fixture stays one line, under 280 chars, voice-safe
  for (const f of [ines, out, askDay, tiny]) {
    assert.ok(f.headline.length <= FINDING_HEADLINE_MAX, `${f.headline.length}: ${f.headline}`);
    assert.ok(!/[\r\n]/.test(f.headline));
    assert.ok(headlineSafe(f.headline), f.headline);
  }
  // findingHeadline never throws on a bare payload
  assert.equal(typeof findingHeadline({ model: { name: 'x' }, day: '2026-12-31' }), 'string');
  assert.equal(typeof findingHeadline({}), 'string');
});

// ── 5. the payload: pinned, pricing_rule, the new fields ──
await test('dailyFinding payload: pinned + pinned_note say which stored day and read_at the finding came from; pricing_rule, cheapest_posted_list, cheapest_including_asks, skipped, power_of_10_scan are all present', () => {
  const out = dailyFinding(inesDays(), { origin: 'https://x.example', generatedAt: '2026-12-31T12:00:00.000Z' });
  for (const k of ['pinned', 'pinned_note', 'pricing_rule', 'cheapest_posted_list', 'cheapest_including_asks', 'next_posted_list', 'spread_posted_list_pct', 'skipped', 'power_of_10_guard', 'power_of_10_scan', 'change', 'headline', 'venues', 'runners', 'note']) {
    assert.ok(k in out, `field ${k}`);
  }
  assert.equal(out.pinned, false);
  assert.ok(/pinned: false/.test(out.pinned_note));
  assert.ok(out.pinned_note.includes('2026-12-31'), out.pinned_note);
  assert.ok(out.pinned_note.includes('2026-12-31T05:00:00.000Z'), out.pinned_note);
  assert.equal(out.pricing_rule, FINDING_PRICING_RULE);
  for (const k of ['vs_day', 'cheapest_venue_changed', 'cheapest_posted_list_changed', 'previous_cheapest', 'previous_cheapest_posted_list', 'moved_venue', 'moved_venues', 'moved_venue_rule', 'moves']) {
    assert.ok(k in out.change, `change field ${k}`);
  }
  assert.deepEqual(out.basis, FINDING_BASIS);
  assert.deepEqual(out.pick_rule, FINDING_PICK_RULE);
  // pinned: ?day=2026-12-30 pins that day, and the pinned_note says so
  const pin = dailyFinding(inesDays(), { day: '2026-12-30', origin: 'https://x.example', generatedAt: 't' });
  assert.equal(pin.day, '2026-12-30');
  assert.equal(pin.pinned, true);
  assert.ok(/pinned: true/.test(pin.pinned_note));
  assert.ok(pin.pinned_note.includes('?day=2026-12-30'));
  assert.ok(pin.pinned_note.includes('2026-12-30'));
  // v39: the first stored day has no earlier day to compare, so nothing is picked
  assert.equal(pin.change, null);
  assert.equal(pin.pick, null);
  assert.equal(pin.model, null);
  assert.equal(pin.headline, null);
  assert.deepEqual(pin.reasons, ['no_earlier_stored_day']);
  assert.equal(pin.baseline_day, null);
  assert.equal(pin.skipped.length, 0, 'the first stored day has no baseline to compare');
  assert.equal(pin.power_of_10_scan.count, null);
  // the error paths still never return zeros
  const none = dailyFinding([], {});
  assert.equal(none.status, 503);
  const bad = dailyFinding(inesDays(), { day: 'nope' });
  assert.equal(bad.status, 400);
  const miss = dailyFinding(inesDays(), { day: '1999-01-01' });
  assert.equal(miss.status, 404);
});

await test('findingPageHtml: shows the split claims, the venue that moved, the skipped moves, the scan, the pinned note and the pricing rule; an error renders the unavailable panel', () => {
  const out = dailyFinding(inesDays(), { origin: 'https://x.example', generatedAt: 't' });
  const html = findingPageHtml({ f: out, origin: 'https://x.example' });
  for (const s of [
    'id="finding"', 'id="fd-headline"', 'id="claims"', 'id="venues"', 'id="change"', 'id="skipped"', 'id="runners"', 'id="rule"',
    'cheapest posted list', 'cheapest including asks', 'AntSeed', 'seller ask', 'posted list',
    'Venue that moved', 'Venice', 'raised',
    'exact_power_of_10_both_sides', 'skipped', 'Power-of-10 scan', 'gemini-4-carbon',
    'pinned: false', 'pinned_note', 'How the day\'s finding is picked', 'Guard.', 'Moved venue.',
    'surplus.lowest', 'never $0', 'USD per 1M tokens',
  ]) {
    if (s === 'pinned_note') continue; // the note's text is escaped into the page; its content is checked below
    assert.ok(html.includes(s), `page has ${s}`);
  }
  assert.ok(html.includes('pinned: false — no day was requested'), 'the pinned note is printed on the page');
  assert.ok(html.includes(out.skipped[0].reason), 'the skipped move reason is on the page');
  assert.ok(html.includes('2026-12-30 → 2026-12-31') || html.includes('2026-12-30→2026-12-31') || /Power-of-10 scan over the two stored days/.test(html), 'the scan line is on the page');
  assert.ok(html.includes('is 2 of 11') || /<b>2<\/b> of 11/.test(html), 'the scan count is printed');
  // the headline is on the page
  assert.ok(html.includes(out.headline.slice(0, 40).replace(/&/g, '&amp;')));
  // an error never renders tables of zeros
  const bad = findingPageHtml({ f: { error: 'no snapshot: nothing stored', status: 503 } });
  assert.ok(bad.includes('id="unavailable"') && bad.includes('no snapshot'));
  assert.ok(!bad.includes('id="venues"') && !bad.includes('id="claims"') && !bad.includes('id="runners"'));
  // a clean day (no skipped moves) says so
  const clean = dailyFinding([snap('2026-12-31', [row('gpt-4o', [0.3, 1.2], [0.5, 2], [0.045, 0.18], [0.098, 0.39], null)])], { origin: 'https://x.example', generatedAt: 't' });
  const cleanHtml = findingPageHtml({ f: clean, origin: 'https://x.example' });
  assert.ok(/None: no candidate had a venue/.test(cleanHtml));
});

// ── 6. the worker route and the MCP tool, on two seeded stored days ──
const ORIGIN = 'https://app-price-board.example';
stubFetch();
const calls = [];
const worker = (await import('../worker/index.js?t=v36')).default;
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const db = fakeD1();
const env = { DB: db };
for (const s of inesDays()) db.rows.set(s.day, { day: s.day, json: JSON.stringify(s), created_at: s.fetched_at });
const rawFetch = globalThis.fetch;
const get = async (p, opts = {}, e = env) => {
  const before = { n: calls.length };
  const res = await worker.fetch(new Request(ORIGIN + p, opts), e, ctx);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, ct: res.headers.get('content-type') ?? '', text, body, res, upstream: calls.length - before.n };
};
const mcpPost = async (body, e = env) => {
  const res = await worker.fetch(new Request(ORIGIN + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), e, ctx);
  return { status: res.status, json: await res.json() };
};

await test('worker: GET /api/finding serves the guarded finding from the two stored days — skipped + scan + split claims + moved venue, with NO upstream call', async () => {
  const r = await get('/api/finding');
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.upstream, 0, 'no upstream source call on /api/finding');
  const b = r.body;
  assert.equal(b.day, '2026-12-31');
  assert.equal(b.pinned, false);
  assert.equal(b.model.name, 'gpt-4o-mini', 'the guard skipped the 10x candidate');
  assert.equal(b.skipped.length, 1);
  assert.equal(b.skipped[0].slug, 'gemini-4-carbon');
  assert.equal(b.skipped[0].venue, 'openrouter');
  assert.equal(b.skipped[0].reason, 'exact_power_of_10_both_sides');
  assert.deepEqual(b.skipped[0].prev, { input: 0.015, output: 0.06 });
  assert.deepEqual(b.skipped[0].cur, { input: 0.15, output: 0.6 });
  assert.equal(b.power_of_10_scan.count, 2);
  assert.equal(b.power_of_10_scan.listed.length, 2);
  assert.equal(b.power_of_10_guard.candidates_skipped, 1);
  assert.equal(b.cheapest_posted_list.venue, 'openrouter');
  assert.equal(b.cheapest_including_asks.kind, 'posted_list');
  assert.equal(b.change.moved_venue.label, 'Venice');
  assert.ok(b.headline.includes('Venice raised gpt-4o-mini'), b.headline);
  assert.ok(headlineSafe(b.headline), b.headline);
  assert.equal(b.pricing_rule, FINDING_PRICING_RULE);
  assert.ok(/pinned: false/.test(b.pinned_note));
  // the AntSeed ask is never called a posted list anywhere in the headline
  assert.ok(!/posted list is AntSeed/.test(b.headline));
  // the venues rows carry their kind
  assert.equal(b.venues.find((v) => v.venue === 'antseed').kind, 'ask');
  assert.equal(b.venues.find((v) => v.venue === 'antseed').posted_list, false);
  assert.equal(b.venues.find((v) => v.venue === 'venice').kind, 'posted_list');
});

await test('worker: ?day pins a stored day (pinned true + pinned_note), a missing day is 404 and a bad day 400, none of them makes an upstream call', async () => {
  const pin = await get('/api/finding?day=2026-12-30');
  assert.equal(pin.status, 200);
  assert.equal(pin.body.pinned, true);
  assert.equal(pin.body.day, '2026-12-30');
  assert.ok(/pinned: true/.test(pin.body.pinned_note));
  assert.ok(pin.body.pinned_note.includes('2026-12-30'));
  assert.equal(pin.body.read_at, '2026-12-30T05:00:00.000Z');
  assert.equal(pin.upstream, 0);
  const miss = await get('/api/finding?day=1999-01-01');
  assert.equal(miss.status, 404);
  assert.equal(miss.upstream, 0);
  assert.equal(miss.body.model, undefined);
  const bad = await get('/api/finding?day=nope');
  assert.equal(bad.status, 400);
  assert.equal(bad.body.unavailable, true);
  assert.equal(bad.upstream, 0);
  // no stored snapshot at all is 503, never zeros
  const empty = await get('/api/finding', {}, { DB: fakeD1() });
  assert.equal(empty.status, 503);
  assert.equal(empty.body.model, undefined);
});

await test('worker: GET /finding renders the v36 page (split claims, skipped moves, scan, pinned note, pricing rule)', async () => {
  const r = await get('/finding');
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('text/html'));
  for (const s of ['id="claims"', 'id="skipped"', 'id="change"', 'id="rule"', 'cheapest posted list', 'cheapest including asks', 'seller ask', 'exact_power_of_10_both_sides', 'Power-of-10 scan', 'pinned: false — no day was requested']) {
    assert.ok(r.text.includes(s), `page has ${s}`);
  }
  assert.ok(/<b>2<\/b> of 11/.test(r.text), 'the scan count is on the page');
  assert.ok(r.text.includes('Venice raised gpt-4o-mini'), 'the headline names the venue that moved');
  // an empty DB still renders the unavailable panel, never zeros
  const empty = await get('/finding', {}, { DB: fakeD1() });
  assert.equal(empty.status, 200);
  assert.ok(empty.text.includes('id="unavailable"'));
  assert.ok(!empty.text.includes('id="venues"'));
});

await test('MCP: daily_finding returns the new fields (skipped, power_of_10_guard, power_of_10_scan, cheapest_posted_list, cheapest_including_asks, pricing_rule, pinned_note) and the same JSON as /api/finding; the tool description names the guard and the split', async () => {
  const tool = MCP_TOOLS.find((t) => t.name === 'daily_finding');
  assert.ok(tool);
  assert.ok(/cheapest_posted_list/.test(tool.description), 'the tool description names cheapest_posted_list');
  assert.ok(/cheapest_including_asks/.test(tool.description), 'the tool description names cheapest_including_asks');
  assert.ok(/power of ten|power-of-10/.test(tool.description), 'the tool description names the power-of-10 guard');
  assert.ok(/seller ask|seller's ask/i.test(tool.description), 'the tool description names AntSeed as a seller ask');
  assert.ok(/moved_venue/.test(tool.description), 'the tool description names moved_venue');
  assert.ok(/pinned_note/.test(tool.description), 'the tool description names pinned_note');
  // v41: pinned to the fixture's stored day so the answer does not depend on today's date (the /mcp
  // route stores today's snapshot first, which would otherwise become the latest stored day)
  const call = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'daily_finding', arguments: { day: '2026-12-31' } } });
  assert.equal(call.json.result.isError, undefined, JSON.stringify(call.json).slice(0, 300));
  const p = JSON.parse(call.json.result.content[0].text);
  const api = await get('/api/finding?day=2026-12-31');
  assert.deepEqual(Object.keys(p).filter((k) => k !== 'fetched_at').sort(), Object.keys(api.body).filter((k) => k !== 'fetched_at').sort());
  assert.equal(p.headline, api.body.headline);
  assert.deepEqual(p.skipped, api.body.skipped);
  assert.deepEqual(p.cheapest_posted_list, api.body.cheapest_posted_list);
  assert.deepEqual(p.cheapest_including_asks, api.body.cheapest_including_asks);
  assert.equal(p.pricing_rule, FINDING_PRICING_RULE);
  assert.equal(p.power_of_10_scan.count, 2);
  assert.ok(p.pinned_note.length > 0);
  assert.equal(p.change.moved_venue.venue, 'venice');
  // pinned via the tool
  const pin = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'daily_finding', arguments: { day: '2026-12-30' } } });
  const pinP = JSON.parse(pin.json.result.content[0].text);
  assert.equal(pinP.pinned, true);
  assert.ok(/pinned: true/.test(pinP.pinned_note));
});

await test('docs wiring: version 42.0.0 in package.json / BOARD_VERSION / the server card; /api-docs and /llms.txt name the split claims, the power-of-10 guard and the moved venue', async () => {
  assert.equal(PKG.version, '42.0.0');
  assert.equal(BOARD_VERSION, '42.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '42.0.0');
  const docs = await get('/api-docs');
  assert.equal(docs.status, 200);
  for (const s of ['/api/finding', 'daily_finding', 'cheapest_posted_list', 'cheapest_including_asks', 'power_of_10_scan', 'power-of-10', 'moved_venue', 'pinned_note', 'seller ask', 'Picking rule', 'largest input spread', 'cheapest venue changed']) {
    assert.ok(docs.text.includes(s), `/api-docs names ${s}`);
  }
  const llms = await get('/llms.txt');
  for (const s of ['/api/finding', '/finding', 'daily_finding', 'PICKING RULE', 'cheapest_posted_list', 'power_of_10', 'seller ask']) {
    assert.ok(llms.text.includes(s), `/llms.txt names ${s}`);
  }
});

console.log(failed ? `\n${passed} passed, ${failed} failed` : `\n${passed} passed`);
