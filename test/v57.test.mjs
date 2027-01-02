// node test/v57.test.mjs — v57: /api/daily-brief is POSTED-LIST ONLY and aligned with /api/finding.
//
// What this file holds (the contract the operator asked for):
//   1. the Surplus LIVE SPOT best ask (snapshot key x, the row the brief used to count as `surplus`
//      with spot:true) is never counted: it is excluded from counts, by_venue, dominant, biggest,
//      top_movers, headline and text, and reported apart in spot_moves {changes, models, biggest,
//      note: "spot is the live best ask, not a posted list price", excluded_from}. The Surplus
//      venue is its POSTED list price (snapshot key p), the same pair the leaderboard, /api/index
//      and /api/finding use. A day with no posted-list move has biggest: null and top_movers: [].
//   2. a posted-list biggest is preferred over a larger spot move (the spot move may be bigger in
//      |USD| and still never be the day's biggest).
//   3. named_finding is the SAME pick /api/finding computes from the same two stored snapshots
//      (worker/finding.js dailyFinding, passed in — never reimplemented): pick_kind, pick_reason,
//      pick/model name+slug, change or null, venues with input_usd/output_usd/listed,
//      cheapest_posted_list, gap_pct (the quiet-day spread), rows_compared, card_url,
//      model_page_url. Its pick_kind and pick equal /api/finding's.
//   4. on a quiet day (no posted-list price moved between the two stored days AND the finding
//      picked its quiet-day gap) the headline and text are the named gap sentence with the pick's
//      POSTED-LIST venue prices, under 230 characters, never calling a spot price a posted list
//      price (the spot ask and AntSeed's seller ask are never in it); the text still passes
//      checkTextAgainstBrief. A day that did move keeps its change headline (never "no posted-list
//      price moved" beside a day total above zero).
//   5. worker: GET /api/daily-brief keeps every v56 field (backwards compatible), adds spot_moves,
//      named_finding and quiet_day, and its named_finding matches GET /api/finding.
//   6. docs wiring: version 59.0.0 in package.json / BOARD_VERSION / PREMIUM_VERSION / the server
//      card / registry/server.json; llms.txt and /api-docs name spot_moves, named_finding and the
//      quiet-day headline; npm test runs this file.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  dailyBrief, briefNamedFinding, quietDayBriefLine, checkTextAgainstBrief, snapshotPairs,
  briefChanges, briefSpotChanges, briefSpotMoves,
  BRIEF_QUIET_TEXT_MAX, BRIEF_SPOT_MOVES_NOTE, BRIEF_SPOT_MOVES_EXCLUDED_FROM, BRIEF_DEFINITIONS,
  BRIEF_TEXT_MAX, BRIEF_BOARD_URL, fmtPrice,
} from '../worker/brief.js';
import { dailyFinding, FINDING_QUIET_DAY_KIND, FINDING_QUIET_DAY_PICK_REASON } from '../worker/finding.js';
import { BOARD_VERSION, mcpServerCardV1 } from '../worker/mcp.js';
import { REGISTRY_SERVER_JSON } from '../worker/registry.js';
import { PREMIUM_VERSION } from '../worker/premium.js';
import { llmsTxt } from '../worker/lib.js';
import { cardDrawList } from '../worker/cards.js';
import { fakeD1, stubFetch } from './verify-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const SITE_PAGES_SRC = fs.readFileSync(path.join(root, 'worker/site-pages.js'), 'utf8');
const ORIGIN = 'https://x.example';

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// ── fixtures ──
// A stored snapshot row: k, s, v (venice), o (openrouter), a (antseed ask), d (deepinfra),
// p (surplus POSTED list), x (surplus LIVE SPOT best ask — never a posted list price), f (free).
const row = (slug, v = null, o = null, a = null, d = null, p = null, x = null, f = 0) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x, f,
});
const VENUES = ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus'];
const readEntry = (day) => ({
  read_at: `${day}T05:00:00.000Z`, read_date: day, stale: false, carried: false, carried_from_day: null, last_fresh_day: day,
});
const readsFor = (day) => Object.fromEntries(VENUES.map((v) => [v, readEntry(day)]));
const meta = (day) => ({
  counts: { venice_text_priced: 5, openrouter_priced: 5, deepinfra_priced: 5, antseed_models: 5, surplus_markets: 10 },
  antseed: { sellers: 5, settled_24h_usd: 10 },
  surplus: { spot_ok: true, markets: 10 },
  venue_reads: readsFor(day),
});
const snap = (day, rows) => ({ day, fetched_at: `${day}T05:00:00.000Z`, rows, ...meta(day) });
const D1 = '2027-01-01';
const D2 = '2027-01-02';
const findingFor = (prev, cur, opts = {}) => dailyFinding([prev, cur], { origin: ORIGIN, generatedAt: '2027-01-02T06:00:00.000Z', ...opts });

// A quiet pair of BASKET models: every posted-list price is identical on both stored days (no
// posted-list move at all), and gpt-5's Surplus SPOT ask halves 0.01 -> 0.005 (a spot move, which
// the brief must report apart and never count). The widest posted-list gap is gpt-5:
//   gpt-4o-mini  all four posted-list venues tie at $2 in   -> no next-cheapest venue
//   gpt-4o       venice $1 vs openrouter $2 in              -> 100%
//   gpt-5        venice $1, deepinfra $3, surplus $4, openrouter $5 (AntSeed ask $0.05 and the
//                Surplus spot $0.01 excluded)               -> 200%, the widest
//   claude-sonnet-4-5  all four posted-list venues tie at $10 -> no next-cheapest venue
const QUIET_ROWS = [
  row('gpt-4o-mini', [2, 8], [2, 8], null, [2, 8], [2, 8]),
  row('gpt-4o', [1, 4], [2, 8], null, [2, 8], [2, 8]),
  row('gpt-5', [1, 4], [5, 20], [0.05, 0.2], [3, 12], [4, 16]),
  row('claude-sonnet-4-5', [10, 50], [10, 50], null, [10, 50], [10, 50]),
];
const QUIET_PREV = snap(D1, QUIET_ROWS.map((r) => (r.s === 'gpt-5' ? { ...r, x: [0.01, 0.02] } : r)));
const QUIET_CUR = snap(D2, QUIET_ROWS.map((r) => (r.s === 'gpt-5' ? { ...r, x: [0.005, 0.02] } : r)));

// ── 1. spot rows are never counted ──
await test('v57 snapshotPairs: surplus is the POSTED list price (p); the live spot ask (x) is returned apart and is never the surplus pair', () => {
  const p = snapshotPairs({ v: [1, 2], o: null, a: null, d: null, p: [0.5, 2], x: [0.25, 1], f: 0 });
  assert.deepEqual(p.surplus, { input: 0.5, output: 2 }, 'surplus = the posted list pair (p)');
  assert.deepEqual(p.surplus_spot, { input: 0.25, output: 1 }, 'the spot ask (x) is kept apart');
  const spotOnly = snapshotPairs({ v: [1, 2], x: [0.25, 1] });
  assert.equal(spotOnly.surplus, null, 'a row with a spot ask and no posted list has NO surplus posted-list price');
  assert.deepEqual(spotOnly.surplus_spot, { input: 0.25, output: 1 });
});

await test('v57 spot rows never appear in counts, by_venue, dominant, biggest, top_movers or the headline', () => {
  // alpha: ONLY its surplus spot ask moves (0.5 -> 0.25, a halving). beta: its venice posted list
  // price is cut 2 -> 1.5. Both are non-basket models, so no finding is passed: the brief is the
  // posted-list diff alone.
  const prev = snap(D1, [row('alpha-model', [1, 2], null, null, null, null, [0.5, 1]), row('beta-model', [2, 4], null, null, null, null, null)]);
  const cur = snap(D2, [row('alpha-model', [1, 2], null, null, null, null, [0.25, 1]), row('beta-model', [1.5, 4], null, null, null, null, null)]);
  const { changes } = briefChanges(prev, cur);
  assert.equal(changes.length, 1, 'only the posted-list move is a change');
  assert.equal(changes.some((c) => c.slug === 'alpha-model'), false, 'the spot-only model is not a change');
  const spot = briefSpotChanges(prev, cur);
  assert.equal(spot.changes.length, 1, 'the spot move is reported apart');
  assert.equal(spot.changes[0].slug, 'alpha-model');
  assert.equal(spot.changes[0].spot, true, 'flagged spot: true in the spot list');

  const b = dailyBrief({ cur, prev });
  assert.equal(b.counts.changes, 1, 'one posted-list change');
  assert.equal(b.counts.models, 1);
  assert.equal(b.by_venue.surplus, 0, 'the surplus spot ask never counts in by_venue');
  assert.equal(b.by_venue.venice, 1);
  assert.equal(b.dominant.venue, 'venice', 'the dominant venue is a posted-list venue');
  assert.equal(b.biggest.slug, 'beta-model');
  assert.equal(b.biggest.source, 'venice');
  assert.equal(b.biggest.spot, undefined, 'a posted-list biggest carries no spot flag');
  assert.equal(b.top_movers.some((m) => m.spot === true), false, 'no spot move in top_movers');
  assert.equal(b.top_movers.some((m) => m.slug === 'alpha-model'), false, 'the spot-only model is not a top mover');
  assert.equal(b.directions_from.some((d) => d.slug === 'alpha-model'), false, 'no direction from a spot move');
  assert.equal(/alpha-model/.test(b.headline), false, 'the headline never names the spot-only model');
  assert.equal(/spot/i.test(b.headline), false, 'the headline never calls a spot price a price move');
  assert.equal(/alpha-model/.test(b.text), false, 'the text never names the spot-only model');
  // the spot move is reported apart, with its own shape and note
  assert.equal(b.spot_moves.changes, 1);
  assert.equal(b.spot_moves.models, 1);
  assert.equal(b.spot_moves.note, BRIEF_SPOT_MOVES_NOTE);
  assert.equal(b.spot_moves.note, 'spot is the live best ask, not a posted list price');
  assert.deepEqual(b.spot_moves.excluded_from, BRIEF_SPOT_MOVES_EXCLUDED_FROM);
  assert.equal(b.spot_moves.biggest.slug, 'alpha-model');
  assert.equal(b.spot_moves.biggest.source, 'surplus');
  assert.equal(b.spot_moves.biggest.spot, true);
  assert.equal(b.spot_moves.biggest.from, 0.5);
  assert.equal(b.spot_moves.biggest.to, 0.25);
  // and the definitions say what the new blocks are
  assert.ok(/spot is the live best ask, not a posted list price/.test(BRIEF_DEFINITIONS.spot_moves));
  assert.ok(/pick_kind/.test(BRIEF_DEFINITIONS.named_finding));
  assert.ok(/quiet-day/.test(BRIEF_DEFINITIONS.quiet_day));
});

await test('v57 a day whose ONLY move is a spot ask has no posted-list change: biggest null, top_movers [], counts 0', () => {
  const prev = snap(D1, [row('alpha-model', [1, 2], null, null, null, null, [0.5, 1])]);
  const cur = snap(D2, [row('alpha-model', [1, 2], null, null, null, null, [0.25, 1])]);
  const b = dailyBrief({ cur, prev });
  assert.equal(b.counts.changes, 0, 'a spot move is not a posted-list change');
  assert.equal(b.counts.models, 0);
  assert.deepEqual(b.by_venue, { venice: 0, openrouter: 0, antseed: 0, deepinfra: 0, surplus: 0 });
  assert.equal(b.dominant, null, 'no dominant venue when no posted-list price moved');
  assert.equal(b.biggest, null, 'biggest is null, never the spot move');
  assert.deepEqual(b.top_movers, [], 'top_movers is [], never the spot move');
  assert.equal(b.top_movers_n, 0);
  assert.deepEqual(b.directions_from, []);
  assert.equal(b.spot_moves.changes, 1, 'the spot move is still reported apart');
  assert.equal(b.spot_moves.biggest.spot, true);
  assert.equal(/alpha-model/.test(b.headline), false);
  assert.equal(/\bcut\b|\bhalved\b|\braised\b|\bdoubled\b/.test(b.headline), false, 'no direction word when no posted-list price moved');
  assert.equal(/\bcut\b|\bhalved\b|\braised\b|\bdoubled\b/.test(b.text), false);
});

// ── 2. a posted-list biggest beats a larger spot move ──
await test('v57 a posted-list biggest is preferred over a larger spot move', () => {
  // alpha's spot ask falls 5 -> 0.5 (|delta| 4.5, a 10x drop, far bigger than anything else);
  // beta's venice posted list price is cut 2 -> 1.5 (|delta| 0.5). The brief's biggest must be the
  // posted-list move; the spot move is bigger in |USD| and still only spot_moves.biggest.
  const prev = snap(D1, [row('alpha-model', [1, 2], null, null, null, null, [5, 10]), row('beta-model', [2, 4], null, null, null, null, null)]);
  const cur = snap(D2, [row('alpha-model', [1, 2], null, null, null, null, [0.5, 10]), row('beta-model', [1.5, 4], null, null, null, null, null)]);
  const b = dailyBrief({ cur, prev });
  assert.equal(b.biggest.slug, 'beta-model', 'the posted-list move is the biggest');
  assert.equal(b.biggest.source, 'venice');
  assert.equal(Math.abs(b.biggest.delta), 0.5);
  assert.equal(b.spot_moves.biggest.slug, 'alpha-model');
  assert.equal(Math.abs(b.spot_moves.biggest.delta), 4.5);
  assert.ok(Math.abs(b.spot_moves.biggest.delta) > Math.abs(b.biggest.delta), 'the spot move is larger in |USD| and still not the biggest');
  assert.equal(b.top_movers.length, 1, 'only the posted-list move is a top mover');
  assert.equal(b.top_movers[0].slug, 'beta-model');
  assert.equal(b.counts.changes, 1);
  assert.equal(/alpha-model/.test(b.headline), false);
  assert.equal(/alpha-model/.test(b.text), false);
});

// ── 3 + 4. named_finding and the quiet-day headline ──
await test('v57 quiet day: the headline and text name the named_finding pick and its posted-list venue prices (<= 230 chars)', () => {
  const f = findingFor(QUIET_PREV, QUIET_CUR);
  assert.equal(f.pick_kind, FINDING_QUIET_DAY_KIND, 'fixture: /api/finding is on its quiet-day gap pick');
  assert.equal(f.pick_reason, FINDING_QUIET_DAY_PICK_REASON);
  assert.equal(f.pick.slug, 'gpt-5', 'fixture: gpt-5 has the widest posted-list gap');
  const b = dailyBrief({ cur: QUIET_CUR, prev: QUIET_PREV, finding: f, origin: ORIGIN });
  assert.equal(b.counts.changes, 0, 'no posted-list price moved');
  assert.equal(b.spot_moves.changes, 1, 'the spot move is reported apart');
  assert.equal(b.quiet_day.used, true, 'the quiet-day named-gap sentence built the headline');
  assert.equal(b.quiet_day.headline, b.headline);
  assert.equal(b.quiet_day.text, b.text);
  assert.equal(b.quiet_day.max_chars, BRIEF_QUIET_TEXT_MAX);
  assert.equal(BRIEF_QUIET_TEXT_MAX, 230);
  // the headline names the pick and its posted-list venue prices
  assert.ok(b.headline.startsWith('No posted-list price moved today. Widest gap: gpt-5 — '), `headline: ${b.headline}`);
  assert.ok(b.headline.includes('Venice $1.00 / $4.00'), `headline has Venice: ${b.headline}`);
  assert.ok(b.headline.includes('DeepInfra $3.00 / $12.00'), `headline has DeepInfra: ${b.headline}`);
  assert.ok(b.headline.includes('Surplus list from $4.00 / $16.00'), `headline has the Surplus posted list: ${b.headline}`);
  assert.ok(b.headline.includes('OpenRouter $5.00 / $20.00'), `headline has OpenRouter: ${b.headline}`);
  assert.ok(b.headline.includes('per 1M in/out'), 'the unit is stated once');
  assert.ok(b.headline.length <= 230, `headline ${b.headline.length} <= 230`);
  assert.ok(b.text.length <= 230, `text ${b.text.length} <= 230`);
  assert.ok(b.text.startsWith(b.headline), 'the text is the headline sentence');
  assert.ok(b.text.includes(BRIEF_BOARD_URL), 'the text carries the board link when it fits');
  // never a spot price or the AntSeed seller ask called a posted list price
  assert.equal(/0\.01|0\.005|0\.05/.test(b.headline), false, 'no spot price and no AntSeed ask in the headline');
  assert.equal(/0\.01|0\.005|0\.05/.test(b.text), false, 'no spot price and no AntSeed ask in the text');
  assert.equal(/spot/i.test(b.headline), false, 'the headline never calls anything a spot price');
  assert.equal(/AntSeed/.test(b.headline), false, 'the headline never quotes the AntSeed seller ask as a posted list price');
  // the quiet-day text passes the same diff check every other post text passes
  const chk = checkTextAgainstBrief(b, b.text);
  assert.equal(chk.ok, true, `checkTextAgainstBrief: ${chk.problems.join('; ')}`);
  // every venue named is a posted-list venue of the finding (listed: true, no antseed, no spot)
  const namedVenues = b.named_finding.venues.map((v) => v.venue);
  assert.deepEqual(namedVenues.slice().sort(), ['deepinfra', 'openrouter', 'surplus', 'venice'], 'the gap venues are the four posted-list venues');
  assert.ok(b.named_finding.venues.every((v) => v.listed === true && typeof v.input_usd === 'number' && typeof v.output_usd === 'number'));
  // the named_models gate: the slug the quiet-day headline names is a row present in both days
  assert.deepEqual(b.named_models, ['gpt-5'], 'the gap pick is the model the headline names');
});

await test('v57 named_finding is the same pick /api/finding computes (quiet-day gap pick and change pick), never a second computation', () => {
  // quiet day
  const fq = findingFor(QUIET_PREV, QUIET_CUR);
  const bq = dailyBrief({ cur: QUIET_CUR, prev: QUIET_PREV, finding: fq, origin: ORIGIN });
  const nf = bq.named_finding;
  assert.equal(nf.pick_kind, fq.pick_kind);
  assert.equal(nf.pick_reason, fq.pick_reason);
  assert.deepEqual(nf.pick, { name: fq.pick.name, slug: fq.pick.slug });
  assert.equal(nf.pick.slug, fq.pick.slug);
  assert.equal(nf.model.slug, fq.model.slug);
  assert.equal(nf.model.model_page_url, fq.model.model_page_url);
  assert.equal(nf.model_page_url, fq.model.model_page_url);
  assert.equal(nf.card_url, fq.card_url, 'card_url is the finding card /api/finding carries');
  assert.equal(nf.change, null, 'a quiet-day gap pick has no change');
  assert.equal(nf.gap_pct, fq.spread_pct, 'gap_pct is the quiet-day spread');
  assert.equal(nf.gap_pct, 200);
  assert.equal(nf.rows_compared, fq.rows_compared);
  assert.equal(nf.day, fq.day);
  assert.equal(nf.baseline_day, fq.baseline_day);
  assert.deepEqual(nf.cheapest_posted_list, fq.cheapest_posted_list);
  assert.equal(nf.venues.length, fq.venues.length);
  for (let i = 0; i < nf.venues.length; i++) {
    assert.equal(nf.venues[i].venue, fq.venues[i].venue);
    assert.equal(nf.venues[i].input_usd, fq.venues[i].input_usd);
    assert.equal(nf.venues[i].output_usd, fq.venues[i].output_usd);
    assert.equal(nf.venues[i].listed, true);
  }
  assert.deepEqual(nf.quiet_day, fq.quiet_day);

  // a change pick: gpt-4o's cheapest posted-list price (Venice $1) drops to $0.5 on the second day
  const CHG_PREV = snap(D1, [row('gpt-4o', [1, 4], [2, 8], null, [2, 8], [2, 8]), row('gpt-4o-mini', [2, 8], [2, 8], null, [2, 8], [2, 8]), row('gpt-5', [1, 4], [5, 20], null, [3, 12], [4, 16])]);
  const CHG_CUR = snap(D2, [row('gpt-4o', [0.5, 4], [2, 8], null, [2, 8], [2, 8]), row('gpt-4o-mini', [2, 8], [2, 8], null, [2, 8], [2, 8]), row('gpt-5', [1, 4], [5, 20], null, [3, 12], [4, 16])]);
  const fc = findingFor(CHG_PREV, CHG_CUR);
  assert.equal(fc.pick_kind, 'both_day_venue_cheapest_move', 'fixture: a posted-list cheapest move is picked');
  assert.equal(fc.pick.slug, 'gpt-4o');
  const bc = dailyBrief({ cur: CHG_CUR, prev: CHG_PREV, finding: fc, origin: ORIGIN });
  const nfc = bc.named_finding;
  assert.equal(nfc.pick_kind, fc.pick_kind);
  assert.equal(nfc.pick_reason, fc.pick_reason);
  assert.equal(nfc.pick.slug, fc.pick.slug);
  assert.equal(nfc.gap_pct, null, 'gap_pct is null on a change pick (it is the quiet-day spread)');
  assert.ok(nfc.change && nfc.change.cheapest_posted_list_change_kind === 'moved', 'the change block is carried');
  assert.equal(nfc.change.moved_venue.venue, 'venice');
  assert.equal(nfc.rows_compared, fc.rows_compared);
  assert.equal(nfc.venues.length, 5, 'a change pick lists all five venues with listed true/false');
  assert.ok(nfc.venues.every((v) => typeof v.listed === 'boolean'));
  assert.equal(bc.quiet_day.used, false, 'a day that moved keeps its change headline');
  assert.equal(bc.counts.changes >= 1, true);
  assert.ok(/gpt-4o/.test(bc.headline) && /halved|cut/.test(bc.headline), `headline: ${bc.headline}`);
  assert.equal(/No posted-list price moved/.test(bc.headline), false, 'never "no posted-list price moved" beside a real move');
  assert.equal(checkTextAgainstBrief(bc, bc.text).ok, true);
});

await test('v57 a day that moved keeps the change headline, and (v58) the finding names the same non-basket move instead of a quiet-day gap (never a false "no posted-list price moved")', () => {
  // the basket is quiet (as in QUIET_*), and a NON-basket model's posted list price moved
  const prev = snap(D1, [...QUIET_PREV.rows, row('other-model', [2, 4])]);
  const cur = snap(D2, [...QUIET_CUR.rows, row('other-model', [1, 4])]);
  const f = findingFor(prev, cur);
  // v58: before v58 the finding called this a quiet day (pick_kind quiet_day_spread, the basket only)
  // while the brief counted the move; now the finding names the non-basket posted-list move too
  assert.equal(f.pick_kind, 'posted_list_venue_price_move', 'v58: the finding sees the non-basket posted-list move');
  assert.equal(f.pick_scope, 'outside_basket');
  assert.equal(f.pick.slug, 'other-model');
  const b = dailyBrief({ cur, prev, finding: f, origin: ORIGIN });
  assert.equal(b.counts.changes, 1, 'one posted-list change (the non-basket model)');
  assert.equal(b.quiet_day.used, false, 'the quiet-day sentence is NOT used on a day with a posted-list move');
  assert.equal(b.quiet_day.reason, 'posted_list_changes: posted-list prices moved between the two stored days');
  assert.equal(/No posted-list price moved/.test(b.headline), false, 'never a false "no posted-list price moved"');
  assert.ok(/other-model/.test(b.headline), `headline names the model that moved: ${b.headline}`);
  assert.equal(b.named_finding.pick_kind, 'posted_list_venue_price_move', 'named_finding carries the same pick as /api/finding');
  assert.equal(b.named_finding.pick.slug, 'other-model');
  assert.equal(b.named_finding.named_move.venue, 'venice');
  assert.equal(b.named_finding.gap_pct, null, 'gap_pct is the quiet-day spread: null on a change pick');
  assert.equal(checkTextAgainstBrief(b, b.text).ok, true);
});

await test('v57 quietDayBriefLine: under 230 chars by dropping the longest venue list, never a spot price, null off a quiet day', () => {
  const nf = (venues, name = 'Kimi K3') => ({ pick_kind: 'quiet_day_spread', pick: { name, slug: 'kimi-k3' }, venues });
  const v = (venue, label, i, o) => ({ venue, label, input_usd: i, output_usd: o, listed: true, posted_list: true, kind: 'posted_list' });
  const many = [
    v('surplus', 'Surplus', 1.5, 7.5),
    v('venice', 'Venice', 3.75, 18.75),
    v('openrouter', 'OpenRouter', 0.192, 15.9),
    v('deepinfra', 'DeepInfra', 2.85, 14.25),
    v('a-very-long-venue-name', 'A Very Long Venue Name Indeed', 9.99, 99.99),
  ];
  const q = quietDayBriefLine(nf(many));
  assert.ok(q, 'a quiet-day line is built');
  assert.ok(q.headline.length <= 230 && q.text.length <= 230, `lengths ${q.headline.length}/${q.text.length}`);
  assert.ok(q.headline.startsWith('No posted-list price moved today. Widest gap: Kimi K3 — OpenRouter $0.192 / $15.90 per 1M in/out'), `cheapest first: ${q.headline}`);
  assert.ok(q.venues_named >= 2 && q.venues_named <= many.length);
  assert.ok(q.text.includes(BRIEF_BOARD_URL));
  // the venue order is by input price: cheapest first, then the next cheapest (the gap itself)
  assert.ok(q.headline.indexOf('OpenRouter') < q.headline.indexOf('Surplus list from'));
  // a spot venue is never accepted as a posted-list venue: the line only reads `venues` as given, and
  // a finding's quiet-day venues are posted-list venues only (checked on the real finding above)
  assert.equal(quietDayBriefLine({ pick_kind: 'both_day_venue_cheapest_move', pick: { name: 'x' }, venues: many }), null, 'never off a quiet day');
  assert.equal(quietDayBriefLine(nf([v('venice', 'Venice', 1, 2)])), null, 'fewer than two priced venues: no gap sentence');
  assert.equal(quietDayBriefLine(null), null);
  // the longest model name still yields a sentence under 230, or null when it cannot fit
  const long = quietDayBriefLine(nf([v('venice', 'Venice', 1, 4), v('openrouter', 'OpenRouter', 2, 8)], 'a-very-long-model-name-that-goes-on-and-on-and-on-for-a-while'));
  assert.ok(long && long.headline.length <= 230 && long.text.length <= 230);
  // a venue that is not listed (listed: false) or has no price is never named
  const withMissing = quietDayBriefLine(nf([v('venice', 'Venice', 1, 4), v('openrouter', 'OpenRouter', 2, 8), { venue: 'deepinfra', label: 'DeepInfra', listed: false, input_usd: null, output_usd: null }]));
  assert.equal(/DeepInfra/.test(withMissing.headline), false, 'an unlisted venue is not named');
  assert.ok(withMissing.headline.includes('Venice $1.00 / $4.00') && withMissing.headline.includes('OpenRouter $2.00 / $8.00'));
});

await test('v57 briefNamedFinding: null when no finding was passed or the finding is an error; a quiet-day finding carries gap_pct and posted-list venues only', () => {
  const prev = snap(D1, [row('alpha-model', [1, 2])]);
  const cur = snap(D2, [row('alpha-model', [1, 2])]);
  const noFinding = dailyBrief({ cur, prev });
  assert.equal(noFinding.counts.changes, 0, 'fixture: no posted-list price moved');
  assert.equal(noFinding.named_finding, null, 'no finding passed: named_finding is null');
  assert.equal(noFinding.quiet_day.used, false);
  assert.equal(noFinding.quiet_day.reason, 'no_named_finding: the caller passed no finding for this pair');
  assert.equal(briefNamedFinding({ error: 'no snapshot', status: 503 }), null, 'an error payload is never a named finding');
  assert.equal(briefNamedFinding(null), null);
  const fq = findingFor(QUIET_PREV, QUIET_CUR);
  const nf = briefNamedFinding(fq, { base: ORIGIN });
  assert.equal(nf.pick_kind, FINDING_QUIET_DAY_KIND);
  assert.equal(nf.gap_pct, 200);
  assert.ok(nf.venues.every((v) => v.venue !== 'antseed'), 'the quiet-day venues never include the AntSeed seller ask');
  assert.ok(nf.venues.every((v) => v.posted_list === true), 'every venue in the gap is a posted list price');
  assert.ok(nf.card_url.startsWith(ORIGIN), 'card_url is built from the origin the finding used');
  assert.ok(nf.model_page_url.startsWith(ORIGIN));
});

// ── 5. the worker route: backwards-compatible shape, named_finding == /api/finding ──
let seq = 0;
const freshWorker = async () => (await import(`../worker/index.js?v57=${++seq}`)).default;
const call = async (worker, env, p, init = {}) => {
  const waits = [];
  const res = await worker.fetch(new Request('https://app-price-board.example' + p, init), env, { waitUntil: (x) => { waits.push(x); } });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* svg/png */ }
  await Promise.all(waits);
  return { res, text, body };
};
const seedPair = (prev, cur) => {
  const db = fakeD1();
  db.rows.set(prev.day, { day: prev.day, json: JSON.stringify(prev), created_at: `${prev.day}T05:00:00.000Z` });
  db.rows.set(cur.day, { day: cur.day, json: JSON.stringify(cur), created_at: `${cur.day}T05:00:00.000Z` });
  return db;
};

await test('v57 worker: GET /api/daily-brief keeps every v56 field, adds spot_moves + named_finding + quiet_day, and its named_finding is /api/finding\'s pick', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: seedPair(QUIET_PREV, QUIET_CUR) };
  const brief = await call(worker, env, '/api/daily-brief?fresh=1');
  assert.equal(brief.res.status, 200);
  const b = brief.body;
  // every v56 field is still there (backwards compatible: additive keys only)
  for (const k of ['fetched_at', 'source', 'cache_seconds', 'cached', 'day', 'prev_day', 'coverage', 'gates', 'low_coverage', 'headline', 'counts', 'by_venue', 'compared_sources', 'dominant', 'skipped', 'biggest', 'top_movers', 'top_movers_n', 'gaps', 'spot_note', 'definitions', 'diff_checked', 'directions_from', 'named_models', 'nameable_models', 'text', 'text_chars', 'board_url', 'note', 'post', 'snapshot_days']) {
    assert.ok(k in b, `/api/daily-brief still carries ${k}`);
  }
  // the new v57 blocks
  assert.ok(b.spot_moves && typeof b.spot_moves === 'object', 'spot_moves is on the wire');
  assert.equal(b.spot_moves.changes, 1, 'the spot move is reported apart');
  assert.equal(b.spot_moves.models, 1);
  assert.equal(b.spot_moves.note, 'spot is the live best ask, not a posted list price');
  assert.equal(b.spot_moves.biggest.spot, true);
  assert.equal(b.spot_moves.biggest.slug, 'gpt-5');
  assert.equal(b.counts.changes, 0, 'no posted-list price moved');
  assert.equal(b.biggest, null);
  assert.deepEqual(b.top_movers, []);
  assert.ok(b.named_finding, 'named_finding is on the wire');
  assert.equal(b.named_finding.pick_kind, FINDING_QUIET_DAY_KIND);
  assert.equal(b.named_finding.pick.slug, 'gpt-5');
  assert.equal(b.named_finding.gap_pct, 200);
  assert.ok(b.named_finding.venues.every((v) => 'input_usd' in v && 'output_usd' in v && 'listed' in v));
  assert.equal(b.quiet_day.used, true);
  assert.ok(b.headline.startsWith('No posted-list price moved today. Widest gap: gpt-5 — '), `headline: ${b.headline}`);
  assert.ok(b.headline.length <= 230 && b.text.length <= 230, `headline/text ${b.headline.length}/${b.text.length}`);
  assert.equal(b.post.checked, true, 'post.checked passes on the quiet-day text');
  assert.equal(b.post.text, b.text, 'post.text is the quiet-day text');
  assert.ok(b.post.text.length <= BRIEF_TEXT_MAX, `post text ${b.post.text.length} <= 250`);
  assert.deepEqual(b.post.direction_words, [], 'no direction word on a quiet day');
  // the SAME pick as GET /api/finding on the same two stored snapshots
  const find = await call(worker, env, '/api/finding');
  assert.equal(find.res.status, 200);
  assert.equal(b.named_finding.pick_kind, find.body.pick_kind, 'named_finding.pick_kind == /api/finding.pick_kind');
  assert.equal(b.named_finding.pick.slug, find.body.pick.slug, 'named_finding.pick == /api/finding.pick');
  assert.equal(b.named_finding.pick_reason, find.body.pick_reason);
  assert.equal(b.named_finding.rows_compared, find.body.rows_compared);
  assert.equal(b.named_finding.card_url, find.body.card_url);
  assert.equal(b.named_finding.model_page_url, find.body.model.model_page_url);
  assert.equal(b.named_finding.gap_pct, find.body.spread_pct);
  assert.equal(b.named_finding.day, find.body.day);
});

await test('v57 worker: a change day\'s /api/daily-brief named_finding matches /api/finding\'s change pick and keeps the change headline', async () => {
  stubFetch();
  const worker = await freshWorker();
  const CHG_PREV = snap(D1, [row('gpt-4o', [1, 4], [2, 8], null, [2, 8], [2, 8], [0.9, 3]), row('gpt-4o-mini', [2, 8], [2, 8], null, [2, 8], [2, 8]), row('gpt-5', [1, 4], [5, 20], null, [3, 12], [4, 16])]);
  const CHG_CUR = snap(D2, [row('gpt-4o', [0.5, 4], [2, 8], null, [2, 8], [2, 8], [0.45, 3]), row('gpt-4o-mini', [2, 8], [2, 8], null, [2, 8], [2, 8]), row('gpt-5', [1, 4], [5, 20], null, [3, 12], [4, 16])]);
  const env = { DB: seedPair(CHG_PREV, CHG_CUR) };
  const brief = await call(worker, env, '/api/daily-brief?fresh=1');
  assert.equal(brief.res.status, 200);
  const b = brief.body;
  assert.equal(b.counts.changes, 1, 'only the posted-list change is counted (the gpt-4o spot ask halving is reported apart)');
  assert.equal(b.spot_moves.changes, 1);
  assert.equal(b.spot_moves.biggest.slug, 'gpt-4o');
  assert.equal(b.biggest.slug, 'gpt-4o');
  assert.equal(b.biggest.source, 'venice');
  assert.equal(b.quiet_day.used, false);
  assert.equal(b.named_finding.pick_kind, 'both_day_venue_cheapest_move');
  assert.equal(b.named_finding.pick.slug, 'gpt-4o');
  assert.equal(b.named_finding.gap_pct, null);
  assert.ok(b.named_finding.change && b.named_finding.change.cheapest_posted_list_change_kind === 'moved');
  const find = await call(worker, env, '/api/finding');
  assert.equal(find.res.status, 200);
  assert.equal(b.named_finding.pick_kind, find.body.pick_kind);
  assert.equal(b.named_finding.pick.slug, find.body.pick.slug);
  assert.equal(b.named_finding.change.moved_venue.venue, find.body.change.moved_venue.venue);
  assert.equal(checkTextAgainstBrief(b, b.post.text).ok, true, 'the posted text still passes the diff check');
});

await test('v57 brief card: a quiet day draws the named gap pick and its posted-list prices, never the spot move', () => {
  const fq = findingFor(QUIET_PREV, QUIET_CUR);
  const b = dailyBrief({ cur: QUIET_CUR, prev: QUIET_PREV, finding: fq, origin: ORIGIN });
  const at = '2027-01-02T06:00:00Z';
  const list = cardDrawList('brief', { fetched_at: at, brief: b }, { at });
  const txt = list.items.filter((i) => i.t === 'text').map((i) => i.text).join(' | ');
  assert.ok(txt.includes('WIDEST GAP'), 'the card names the gap instead of "no price change"');
  assert.ok(txt.includes('gpt-5'), 'and the model /api/finding picked');
  assert.ok(txt.includes('Venice $1.00 / $4.00'), 'with the cheapest posted-list venue price');
  assert.ok(txt.includes('vs DeepInfra $3.00 / $12.00'), 'and the next-cheapest posted-list venue');
  assert.ok(txt.includes('no posted-list price moved today'), 'and says no posted-list price moved');
  assert.equal(/0\.01|0\.005|0\.05/.test(txt), false, 'the spot ask and the AntSeed ask are never drawn as posted list prices');
  assert.equal(/NaN|undefined|Infinity/.test(txt), false, 'no NaN/undefined on the card');
});

// ── 6. docs + version wiring ──
await test('v57 wiring: version 59.0.0 in package.json / BOARD_VERSION / PREMIUM_VERSION / the server card / registry manifest; llms.txt and /api-docs name spot_moves, named_finding and the quiet-day headline; npm test runs this file', () => {
  assert.equal(PKG.version, '59.0.0');
  assert.equal(BOARD_VERSION, '59.0.0');
  assert.equal(PREMIUM_VERSION, '59.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '59.0.0');
  assert.equal(REGISTRY_SERVER_JSON.version, '59.0.0');
  const llms = llmsTxt(ORIGIN);
  assert.ok(/spot_moves/.test(llms), 'llms.txt names spot_moves');
  assert.ok(/named_finding/.test(llms), 'llms.txt names named_finding');
  assert.ok(/No posted-list price moved today/.test(llms), 'llms.txt states the quiet-day headline');
  assert.ok(/spot is the live best ask, not a posted list price/.test(llms), 'llms.txt states the spot_moves note');
  assert.ok(/v57/.test(llms), 'llms.txt marks the v57 brief');
  assert.ok(/spot_moves/.test(SITE_PAGES_SRC) && /named_finding/.test(SITE_PAGES_SRC), '/api-docs names spot_moves and named_finding');
  assert.ok(/No posted-list price moved today/.test(SITE_PAGES_SRC), '/api-docs states the quiet-day headline');
  const pkgTest = PKG.scripts.test;
  assert.ok(/test\/v57\.test\.mjs/.test(pkgTest), 'npm test runs test/v57.test.mjs');
  assert.ok(/node test\/v56\.test\.mjs && node test\/v57\.test\.mjs/.test(pkgTest), 'v57 runs right after v56');
  // the brief's own exports the tests above read are all there
  assert.equal(typeof briefNamedFinding, 'function');
  assert.equal(typeof quietDayBriefLine, 'function');
  assert.equal(typeof briefSpotMoves, 'function');
});

console.log(`\nv57: ${passed} passed${failed ? `, ${failed} failed` : ''}`);
if (failed) process.exitCode = 1;
