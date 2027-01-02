// v56: the QUIET-DAY named finding — a fallback so a day with no price move still names a model.
//
// The problem: on 2027-01-02 no posted-list price moved between the two stored days, so
// /api/finding returned pick: null (reasons no_both_day_venue_cheapest_move + unchanged) and the
// daily post and its card had nothing to name.
//
// What v56 adds (additive keys only; the change-count logic, rows_compared, sole_source and the
// power-of-ten guard are untouched):
//   1. when there is no change pick, dailyFinding still names one basket model: the model with the
//      WIDEST both-day posted-list spread between its cheapest and its next-cheapest posted-list
//      venue — posted-list venues ONLY (Venice, OpenRouter, DeepInfra, Surplus; AntSeed's seller
//      ask and Surplus's live spot ask excluded, a free row is not a price) and only venues listed
//      on BOTH stored days; nulls are never 0;
//   2. the additive keys: pick_kind 'quiet_day_spread', pick_reason 'no_price_moved_widest_gap',
//      pick (the model), model, venues (the both-day posted-list venues with in/out prices),
//      cheapest, cheapest_posted_list, next_cheapest, next_posted_list, spread_pct, change null,
//      reasons carries quiet_day_fallback (with a plain meaning in reasons_detail), quiet_day
//      (the rule, multiple, vs_day, counts, fresh / stale_venues);
//   3. the ranking: fresh venue reads first (a spread resting on a carried/stale venue read ranks
//      behind a fresh one), then the widest spread_pct, then the fixed basket order; a model whose
//      both-day posted-list venues all tie (no next-cheapest venue) or that has fewer than two
//      both-day posted-list venues is never named;
//   4. pick_venue_stale / pick_stale flag a carried/stale cheapest venue in the fallback exactly
//      as on a change pick (reasons_detail carries pick_venue_price_carried);
//   5. a genuine both-day move still wins: pick_kind stays 'both_day_venue_cheapest_move', no
//      quiet_day block; with no earlier stored day or no qualifying model, pick stays null;
//   6. the /finding page prints the quiet-day line (id="quiet-day-line"):
//      "No posted-list price moved today. Widest gap: <model> — <venue> $X in/$Y out vs <venue>
//       $A/$B, N times more." (and "on <day>" when pinned);
//   7. /card/finding.svg and /card/finding.png draw that model, its venues and those numbers
//      (short words only: no posted-list price moved · widest gap ... times more);
//   8. docs wiring: version 57.0.0 in package.json / BOARD_VERSION / PREMIUM_VERSION / the server
//      card / registry/server.json; llms.txt, /api-docs and the MCP daily_finding note name
//      quiet_day_spread, no_price_moved_widest_gap, quiet_day_fallback and quiet_day; npm test
//      runs this file.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FINDING_REASONS, FINDING_QUIET_DAY_KIND, FINDING_QUIET_DAY_PICK_REASON, FINDING_QUIET_DAY_CODE,
  FINDING_QUIET_DAY_RULE, FINDING_PICK_STALE_REASON, quietDaySpreadFor, quietDayLine, dailyFinding,
  findingPageHtml, findingVenues, findingPrices, findingChange, headlineSafe,
} from '../worker/finding.js';
import {
  findingCardDrawList, findingCardSvg, findingCardPng, findingCardChange,
} from '../worker/cards.js';
import { llmsTxt } from '../worker/lib.js';
import { MCP_TOOLS, MCP_TOOL_NAMES, BOARD_VERSION, mcpServerCardV1 } from '../worker/mcp.js';
import { REGISTRY_SERVER_JSON } from '../worker/registry.js';
import { PREMIUM_VERSION } from '../worker/premium.js';
import { fakeD1, stubFetch } from './verify-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const SITE_PAGES_SRC = fs.readFileSync(path.join(root, 'worker/site-pages.js'), 'utf8');
const WORKER_SRC = fs.readFileSync(path.join(root, 'worker/index.js'), 'utf8');

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// ── fixtures ──
// A stored snapshot row: k, s, v (venice), o (openrouter), a (antseed ask), d (deepinfra),
// p (surplus posted list), x (surplus live spot ask — never used), f (free listing flag).
const row = (slug, v = null, o = null, a = null, d = null, p = null, x = null, f = 0) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x, f,
});
const VENUES = ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus'];
const readEntry = (day, o = {}) => ({
  read_at: `${day}T05:00:00.000Z`, read_date: day, stale: false, carried: false, carried_from_day: null, last_fresh_day: day, ...o,
});
const readsFor = (day, over = {}) => Object.fromEntries(VENUES.map((v) => [v, over[v] ?? readEntry(day)]));
const meta = (day, over = {}) => ({
  counts: { venice_text_priced: 5, openrouter_priced: 5, deepinfra_priced: 5, antseed_models: 5, surplus_markets: 10 },
  antseed: { sellers: 5, settled_24h_usd: 10 },
  surplus: { spot_ok: true, markets: 10 },
  venue_reads: readsFor(day, over),
});
const snap = (day, rows, over = {}) => ({ day, fetched_at: `${day}T05:00:00.000Z`, rows, ...meta(day, over) });

const D1 = '2027-01-01';
const D2 = '2027-01-02';
const ORIGIN = 'https://x.example';

// A quiet pair: every posted-list price is identical on both stored days, so no change pick.
//   gpt-4o-mini       all four posted-list venues tie at $2 in       -> no next-cheapest venue
//   gpt-4o            $1 -> $2 in                                    -> 100%, 2 times
//   gpt-5             $1 -> $3 in, AntSeed ask $0.05 (excluded)      -> 200%, 3 times  <- widest
//   claude-sonnet-4-5 all four posted-list venues tie at $10 in      -> no next-cheapest venue
//   gpt-5-4           $1 -> $2 in                                    -> 100%, 2 times
const QUIET_ROWS = [
  row('gpt-4o-mini', [2, 8], [2, 8], null, [2, 8], [2, 8]),
  row('gpt-4o', [1, 4], [2, 8], null, [2, 8], [2, 8]),
  row('gpt-5', [1, 4], [5, 20], [0.05, 0.2], [3, 12], [4, 16]),
  row('claude-sonnet-4-5', [10, 50], [10, 50], null, [10, 50], [10, 50]),
  row('gpt-5-4', [1, 5], [2, 9], null, [2, 9], null),
];
const PREV = snap(D1, QUIET_ROWS);
const CUR = snap(D2, QUIET_ROWS);
const quietFor = (snaps, opts = {}) => dailyFinding(snaps, { origin: ORIGIN, generatedAt: '2027-01-02T06:00:00.000Z', ...opts });
const textsOf = (list) => list.items.filter((i) => i.t === 'text').map((i) => i.text).join(' | ');

// ── 1. the pure spread helper ──
await test('quietDaySpreadFor: cheapest and next-cheapest posted-list venue, spread_pct and the times-more multiple; ties carried; AntSeed ask, Surplus spot and a free row are never in it', () => {
  const cand = (r) => {
    const fp = findingPrices(r);
    return { prices: fp.prices, change: findingChange(fp, r, D1) };
  };
  const c = cand(row('m', [1, 4], [5, 20], [0.05, 0.2], [3, 12], [4, 16], [0.01, 0.02]));
  const q = quietDaySpreadFor(c);
  assert.ok(q, 'the model has a both-day posted-list spread');
  assert.equal(q.cheapest.venue, 'venice');
  assert.equal(q.cheapest.input_usd, 1);
  assert.equal(q.cheapest.output_usd, 4);
  assert.equal(q.cheapest.kind, 'posted_list');
  assert.equal(q.cheapest.tied, false);
  assert.equal(q.next_cheapest.venue, 'deepinfra');
  assert.equal(q.next_cheapest.input_usd, 3);
  assert.equal(q.next_cheapest.output_usd, 12);
  assert.equal(q.spread_pct, 200);
  assert.equal(q.multiple, 3);
  assert.deepEqual(q.both_day_posted_list_venues, ['venice', 'openrouter', 'deepinfra', 'surplus']);
  assert.deepEqual(q.venues.map((v) => v.venue), ['venice', 'openrouter', 'deepinfra', 'surplus']);
  assert.ok(!q.venues.some((v) => v.venue === 'antseed'), 'AntSeed is a seller ask: never in the posted-list comparison');
  assert.ok(q.venues.every((v) => v.kind === 'posted_list' && v.posted_list === true && v.listed === true));
  assert.ok(!q.venues.some((v) => v.input_usd === 0.05), 'the AntSeed ask is not quoted as a posted-list price');
  assert.ok(!q.venues.some((v) => v.input_usd === 0.01), 'the Surplus live spot ask is never an input');
  assert.equal(q.fresh, true);
  assert.deepEqual(q.stale_venues, []);

  // an exact tie at the cheapest input: both venues are in tied_with, the next-cheapest is the next price up
  const t = cand(row('m', [1, 4], [1, 4], null, [2, 8], [4, 16]));
  const qt = quietDaySpreadFor(t);
  assert.equal(qt.cheapest.venue, 'venice');
  assert.equal(qt.cheapest.tied, true);
  assert.deepEqual(qt.cheapest.tied_with, ['openrouter']);
  assert.equal(qt.next_cheapest.venue, 'deepinfra');
  assert.equal(qt.spread_pct, 100);
  assert.equal(qt.multiple, 2);

  // every both-day posted-list venue ties -> no next-cheapest venue -> null (never a 0 spread)
  assert.equal(quietDaySpreadFor(cand(row('m', [2, 8], [2, 8], null, [2, 8], [2, 8]))), null);
  // fewer than two both-day posted-list venues -> null
  assert.equal(quietDaySpreadFor(cand(row('m', [1, 4], null, [0.5, 1], null, null))), null);
  // a free row is not a price: the free venue is not listed at all, so no spread from it
  assert.equal(quietDaySpreadFor(cand(row('m', [1, 4], null, null, null, null, null, 1))), null);
  // a missing price is null, never $0: the venue not listed today is simply not in venues
  const added = cand(row('m', [1, 4], [2, 8], null, [2, 8], null));
  // simulate a venue listed only today (not on the baseline day)
  added.change.both_day_venues = ['venice', 'openrouter'];
  const qa = quietDaySpreadFor(added);
  assert.deepEqual(qa.venues.map((v) => v.venue), ['venice', 'openrouter']);
  assert.ok(qa.venues.every((v) => typeof v.input_usd === 'number' && v.input_usd > 0));
});

await test('quietDaySpreadFor: a carried/stale venue in the spread is flagged (fresh false, stale_venues) — the freshness key the ranking uses', () => {
  const r = row('m', [1, 4], [5, 20], null, [3, 12], [4, 16]);
  const fp = findingPrices(r);
  const cand = { prices: fp.prices, change: findingChange(fp, r, D1) };
  const fresh = quietDaySpreadFor(cand, { staleVenues: [] });
  assert.equal(fresh.fresh, true);
  const staleCheapest = quietDaySpreadFor(cand, { staleVenues: ['venice'] });
  assert.equal(staleCheapest.fresh, false);
  assert.deepEqual(staleCheapest.stale_venues, ['venice']);
  const staleNext = quietDaySpreadFor(cand, { staleVenues: ['deepinfra'] });
  assert.equal(staleNext.fresh, false);
  assert.deepEqual(staleNext.stale_venues, ['deepinfra']);
  const staleElsewhere = quietDaySpreadFor(cand, { staleVenues: ['surplus'] });
  assert.equal(staleElsewhere.fresh, true, 'surplus is neither the cheapest nor the next-cheapest venue here, so a stale surplus read does not touch the spread');
});

// ── 2. dailyFinding: the quiet-day fallback ──
await test('dailyFinding (v56): on a quiet day the widest both-day posted-list spread is named — pick_kind quiet_day_spread, pick_reason no_price_moved_widest_gap, change null, reasons carries quiet_day_fallback', () => {
  const f = quietFor([PREV, CUR]);
  assert.equal(f.pick_kind, FINDING_QUIET_DAY_KIND);
  assert.equal(f.pick_kind, 'quiet_day_spread');
  assert.equal(f.pick_reason, FINDING_QUIET_DAY_PICK_REASON);
  assert.equal(f.pick_reason, 'no_price_moved_widest_gap');
  assert.equal(f.pick.slug, 'gpt-5');
  assert.equal(f.model.slug, 'gpt-5');
  assert.equal(f.model.name, 'gpt-5');
  assert.equal(f.model.card_url, `${ORIGIN}/card/model/gpt-5.png`);
  assert.equal(f.model.card_svg_url, `${ORIGIN}/card/model/gpt-5.svg`);
  assert.equal(f.model.model_page_url, `${ORIGIN}/m/gpt-5`);
  assert.equal(f.change, null, 'a quiet day is never a price change');
  assert.equal(f.baseline_day, D1);

  // the gap itself
  assert.equal(f.cheapest.venue, 'venice');
  assert.equal(f.cheapest.input_usd, 1);
  assert.equal(f.cheapest.output_usd, 4);
  assert.equal(f.cheapest_posted_list.venue, 'venice');
  assert.equal(f.cheapest_posted_list.kind, 'posted_list');
  assert.deepEqual(f.cheapest_posted_list.venues_considered, ['venice', 'openrouter', 'deepinfra', 'surplus']);
  assert.equal(f.next_cheapest.venue, 'deepinfra');
  assert.equal(f.next_cheapest.input_usd, 3);
  assert.equal(f.next_cheapest.output_usd, 12);
  assert.equal(f.next_posted_list.venue, 'deepinfra');
  assert.equal(f.next_posted_list.input_usd, 3);
  assert.equal(f.spread_pct, 200);

  // venues: the both-day posted-list venues only, with in/out prices (no AntSeed ask, never a $0)
  assert.deepEqual(f.venues.map((v) => v.venue), ['venice', 'openrouter', 'deepinfra', 'surplus']);
  assert.equal(f.venues_listed, 4);
  assert.ok(f.venues.every((v) => v.listed === true && v.kind === 'posted_list' && v.input_usd > 0 && v.output_usd > 0));
  assert.equal(f.venues.find((v) => v.venue === 'deepinfra').input_usd, 3);

  // reasons: the change reasons stay, plus the fallback code with a plain meaning
  assert.ok(f.reasons.includes('no_both_day_venue_cheapest_move'), JSON.stringify(f.reasons));
  assert.ok(f.reasons.includes('unchanged'), JSON.stringify(f.reasons));
  assert.ok(f.reasons.includes(FINDING_QUIET_DAY_CODE), JSON.stringify(f.reasons));
  const detail = f.reasons_detail.find((d) => d.code === 'quiet_day_fallback');
  assert.ok(detail, 'reasons_detail carries quiet_day_fallback');
  assert.equal(detail.meaning, FINDING_REASONS.quiet_day_fallback);
  assert.ok(/named GAP, not a price move/.test(detail.meaning), detail.meaning);

  // the quiet_day block
  assert.equal(f.quiet_day.pick_kind, 'quiet_day_spread');
  assert.equal(f.quiet_day.pick_reason, 'no_price_moved_widest_gap');
  assert.equal(f.quiet_day.reason_code, 'quiet_day_fallback');
  assert.equal(f.quiet_day.rule, FINDING_QUIET_DAY_RULE);
  assert.equal(f.quiet_day.vs_day, D1);
  assert.equal(f.quiet_day.multiple, 3);
  assert.equal(f.quiet_day.spread_pct, 200);
  assert.equal(f.quiet_day.cheapest_venue, 'venice');
  assert.equal(f.quiet_day.next_venue, 'deepinfra');
  assert.equal(f.quiet_day.fresh, true);
  assert.deepEqual(f.quiet_day.stale_venues, []);
  assert.equal(f.quiet_day.change, null);
  assert.equal(f.quiet_day.basket_models, 5);
  assert.equal(f.quiet_day.basket_models_eligible, 5);
  assert.equal(f.quiet_day.basket_models_with_spread, 3, 'gpt-4o, gpt-5 and gpt-5-4 have a both-day posted-list spread');

  // fresh claim, no stale flag
  assert.equal(f.pick_venue_stale, false);
  assert.equal(f.pick_stale, null);

  // the headline is the quiet-day line, safe to post
  assert.ok(f.headline, 'a quiet day still has a headline');
  assert.ok(f.headline.startsWith('No posted-list price moved today. Widest gap: gpt-5 — Venice $1.00 in/$4.00 out vs DeepInfra $3.00 in/$12.00 out'), f.headline);
  assert.ok(f.headline.includes('3 times more.'), f.headline);
  assert.equal(headlineSafe(f.headline), true, f.headline);
  assert.equal(f.headline, quietDayLine(f));
});

await test('dailyFinding (v56): the change-count logic, rows_compared, sole_source and the power-of-ten guard are untouched — the same numbers as a no-pick day, with the fallback keys added on top', () => {
  const f = quietFor([PREV, CUR]);
  assert.equal(f.rows_compared, 5, 'the both-days priced-model intersection is unchanged');
  assert.equal(f.rows_compared, f.coverage.models.rows_both_days);
  assert.equal(f.change_counts.rows_compared, 5);
  assert.equal(f.change_counts.basket_models, 5);
  assert.equal(f.change_counts.basket_models_compared, 5);
  assert.equal(f.change_counts.basket_models_with_posted_list_move, 0);
  assert.equal(f.change_counts.wording, '0 basket model(s) changed of 5 models compared between 2027-01-01 and 2027-01-02');
  assert.equal(f.change_counts.picked_model_venues_changed, null);
  assert.equal(f.power_of_10_guard.rows_compared, 5);
  assert.equal(f.power_of_10_guard.skipped_entries, 0);
  assert.equal(f.power_of_10_guard.candidates_compared, 5);
  assert.equal(f.coverage.sole_source.total_models, 0);
  assert.ok(f.coverage.sole_source.venues && typeof f.coverage.sole_source.venues.venice.count === 'number');
  assert.equal(f.runners.length, 5, 'the runners still list the eligible basket models');
  assert.ok(f.runners.every((r) => r.rows_compared === 5));
});

await test('dailyFinding (v56): a genuine both-day move still wins — pick_kind stays both_day_venue_cheapest_move and there is no quiet_day block', () => {
  const moved = QUIET_ROWS.map((r) => (r.s === 'gpt-4o-mini' ? { ...r, v: [1.5, 8] } : r));
  const f = quietFor([PREV, snap(D2, moved)]);
  assert.equal(f.pick_kind, 'both_day_venue_cheapest_move');
  assert.equal(f.pick.slug, 'gpt-4o-mini');
  assert.equal(f.quiet_day, undefined, 'no quiet-day block on a change pick');
  assert.ok(f.change && f.change.vs_day === D1);
  assert.deepEqual(f.reasons, []);
  assert.equal(f.venues.length, 5, 'a change pick still lists all five venues');
  assert.ok(!f.headline.startsWith('No posted-list price moved'));
});

await test('dailyFinding (v56): with no earlier stored day the fallback cannot compute a both-day spread — pick, model and headline stay null', () => {
  const f = quietFor([CUR]);
  assert.equal(f.pick, null);
  assert.equal(f.model, null);
  assert.equal(f.headline, null);
  assert.equal(f.quiet_day, undefined);
  assert.equal(f.pick_kind, null);
  assert.deepEqual(f.reasons, ['no_earlier_stored_day']);
  assert.equal(f.reasons_detail.some((d) => d.code === 'quiet_day_fallback'), false);
});

await test('dailyFinding (v56): when every both-day posted-list venue ties for every basket model there is no next-cheapest venue, so pick stays null and quiet_day_fallback is not carried', () => {
  const tieRows = [
    row('gpt-4o-mini', [2, 8], [2, 8], null, [2, 8], [2, 8]),
    row('gpt-4o', [3, 12], [3, 12], null, [3, 12], [3, 12]),
  ];
  const f = quietFor([snap(D1, tieRows), snap(D2, tieRows)]);
  assert.equal(f.pick, null);
  assert.equal(f.model, null);
  assert.equal(f.headline, null);
  assert.equal(f.quiet_day, undefined);
  assert.equal(f.reasons.includes('quiet_day_fallback'), false);
  assert.ok(f.reasons.includes('unchanged'), JSON.stringify(f.reasons));
});

await test('dailyFinding (v56): a model with fewer than two both-day posted-list venues is never named by the fallback', () => {
  // on the baseline day gpt-4o-mini is listed on Venice only; today on three venues
  const prevRows = [row('gpt-4o-mini', [1, 4], null, null, null, null)];
  const curRows = [row('gpt-4o-mini', [1, 4], [2, 8], null, [2, 8], null)];
  const f = quietFor([snap(D1, prevRows), snap(D2, curRows)]);
  assert.equal(f.pick, null);
  assert.equal(f.model, null);
  assert.equal(f.headline, null);
  assert.ok(f.reasons.includes('no_both_day_venue_cheapest_move'), JSON.stringify(f.reasons));
  assert.equal(f.reasons.includes('quiet_day_fallback'), false);
});

await test('dailyFinding (v56): a candidate skipped by the power-of-ten guard is not named by the fallback — the next widest fresh gap is', () => {
  // gpt-5 is the widest gap, but its Venice row moves by an exact power of ten on both sides
  const pow10 = QUIET_ROWS.map((r) => (r.s === 'gpt-5' ? { ...r, v: [10, 40] } : r));
  const f = quietFor([PREV, snap(D2, pow10)]);
  assert.equal(f.power_of_10_guard.skipped_entries, 1);
  assert.ok(f.skipped.some((s) => s.slug === 'gpt-5' && s.venue === 'venice'), JSON.stringify(f.skipped));
  assert.ok(f.reasons.includes('all_candidates_skipped_by_power_of_10_guard'), JSON.stringify(f.reasons));
  assert.equal(f.pick_kind, 'quiet_day_spread');
  assert.equal(f.pick.slug, 'gpt-4o', 'gpt-5 is out (guard), gpt-4o is the next widest (100%, earlier in the basket than gpt-5-4)');
  assert.equal(f.spread_pct, 100);
  assert.equal(f.quiet_day.basket_models_eligible, 4);
  assert.equal(f.change_counts.rows_compared, 5);
  assert.equal(f.power_of_10_guard.rows_compared, 5);
});

// ── 3. fresh reads preferred, and a stale cheapest venue flagged ──
await test('dailyFinding (v56): a fresh spread ranks ahead of a wider one that rests on a carried/stale venue read', () => {
  // Venice (the cheapest venue of the two widest gaps) is carried from the baseline day; the
  // claude-sonnet-4-5 gap rests on OpenRouter and DeepInfra, which are fresh today
  const rows = [
    row('gpt-5', [1, 4], [5, 20], null, [3, 12], [4, 16]), // 200%, cheapest Venice (stale)
    row('claude-sonnet-4-5', [30, 50], [10, 50], null, [10, 50], [12, 50]), // 20%, cheapest OpenRouter+DeepInfra, next Surplus (all fresh)
  ];
  const staleVenice = { venice: readEntry(D1, { carried: true, carried_from_day: D1, last_fresh_day: D1 }) };
  const f = quietFor([snap(D1, rows), snap(D2, rows, staleVenice)]);
  assert.equal(f.coverage.venues_stale.venues.includes('venice'), true);
  assert.equal(f.pick_kind, 'quiet_day_spread');
  assert.equal(f.pick.slug, 'claude-sonnet-4-5', 'fresh first, then the widest spread');
  assert.equal(f.spread_pct, 20);
  assert.equal(f.quiet_day.fresh, true);
  assert.deepEqual(f.quiet_day.stale_venues, []);
  assert.equal(f.pick_venue_stale, false);
  assert.equal(f.pick_stale, null);
  assert.equal(f.quiet_day.basket_models_with_spread, 2);
});

await test('dailyFinding (v56): when the only spread rests on a carried/stale cheapest venue it is still named, and pick_venue_stale / pick_stale flag it with pick_venue_price_carried', () => {
  const rows = [row('gpt-5', [1, 4], [5, 20], null, [3, 12], [4, 16])];
  const staleVenice = { venice: readEntry(D1, { carried: true, carried_from_day: D1, last_fresh_day: D1 }) };
  const f = quietFor([snap(D1, rows), snap(D2, rows, staleVenice)]);
  assert.equal(f.pick_kind, 'quiet_day_spread');
  assert.equal(f.pick.slug, 'gpt-5');
  assert.equal(f.quiet_day.fresh, false);
  assert.deepEqual(f.quiet_day.stale_venues, ['venice']);
  assert.equal(f.pick_venue_stale, true);
  assert.ok(f.pick_stale, 'the carried venue is named, never hidden');
  assert.equal(f.pick_stale.venue, 'venice');
  assert.equal(f.pick_stale.label, 'Venice');
  assert.equal(f.pick_stale.read_date, D1);
  assert.ok(typeof f.pick_stale.age_days === 'number' && f.pick_stale.age_days >= 0);
  const detail = f.reasons_detail.find((d) => d.code === FINDING_PICK_STALE_REASON);
  assert.ok(detail, 'reasons_detail carries pick_venue_price_carried');
  assert.equal(detail.code, 'pick_venue_price_carried');
  assert.ok(f.reasons.includes('stale_venue_carried_rows'), JSON.stringify(f.reasons));
  assert.ok(f.reasons.includes('quiet_day_fallback'), JSON.stringify(f.reasons));
  const html = findingPageHtml({ f, origin: ORIGIN });
  assert.ok(html.includes('id="pick-stale"'), 'the page prints the carried-price line');
  assert.ok(html.includes('2027-01-01'), 'the page names the date the price was read');
});

// ── 4. the /finding page ──
await test('findingPageHtml (v56): the quiet-day line names the model and the widest gap; the page shows the both-day posted-list venues and the reasons, never a picked-model change line', () => {
  const f = quietFor([PREV, CUR]);
  const html = findingPageHtml({ f, origin: ORIGIN });
  assert.ok(html.includes('id="quiet-day-line"'), 'the quiet-day line is on the page');
  const want = 'No posted-list price moved today. Widest gap: gpt-5 — Venice $1.00 in/$4.00 out vs DeepInfra $3.00 in/$12.00 out, 3 times more.';
  assert.ok(html.includes(want), `the page carries the quiet-day line: ${want}`);
  assert.ok(html.includes('id="quiet-day"'));
  assert.ok(html.includes('gpt-5'));
  assert.ok(html.includes('Venice') && html.includes('$1.00') && html.includes('$4.00'));
  assert.ok(html.includes('DeepInfra') && html.includes('$3.00') && html.includes('$12.00'));
  assert.ok(html.includes('200% more on input'));
  assert.ok(html.includes('quiet_day_fallback'), 'the reasons list names the fallback code');
  assert.ok(html.includes('named GAP, not a price move'), 'and its plain meaning');
  assert.ok(html.includes('id="rows-compared"'), 'the coverage rows-compared line is unchanged');
  assert.ok(html.includes('id="sole-source"'), 'the sole-source block is unchanged');
  assert.ok(html.includes('id="coverage"'));
  assert.equal(html.includes('no named finding'), false, 'a quiet day is not a no-pick page');
  assert.equal(html.includes('id="change-rows-compared"'), false, 'no picked-model change line on a quiet day');
  assert.ok(!/NaN|undefined/.test(html.replace(/undefined<\/?[^>]*>/g, '')), 'no NaN or undefined rendered');
  assert.ok(html.includes(`${ORIGIN}/card/finding.png`) || html.includes('/card/finding.png'));
});

await test('findingPageHtml (v56): a pinned day says "on <day>" in the quiet-day line, never "today"', () => {
  const f = quietFor([PREV, CUR], { day: D2, pin: `day=${D2}` });
  assert.equal(f.pinned, true);
  const html = findingPageHtml({ f, origin: ORIGIN });
  assert.ok(html.includes(`No posted-list price moved on ${D2}. Widest gap: gpt-5 — Venice $1.00 in/$4.00 out vs DeepInfra $3.00 in/$12.00 out, 3 times more.`), html.match(/No posted-list price moved[^<]*/)?.[0]);
  assert.equal(f.headline.startsWith(`No posted-list price moved on ${D2}.`), true, f.headline);
});

await test('quietDayLine: null when there is no quiet_day block (a change pick or a no-pick day)', () => {
  assert.equal(quietDayLine({ model: { name: 'x' }, cheapest_posted_list: null, quiet_day: null }), null);
  assert.equal(quietDayLine(null), null);
});

// ── 5. the card ──
await test('findingCardDrawList / findingCardChange (v56): the quiet-day card draws the model, its both-day venues and the gap numbers — short words only, no fabricated change', () => {
  const f = quietFor([PREV, CUR]);
  const chg = findingCardChange(f);
  assert.ok(/^no posted-list price moved vs 2027-01-01 · widest gap: Venice \$1\.00 in vs DeepInfra \$3\.00 in, 3 times more$/.test(chg.text), chg.text);
  const chgCompact = findingCardChange(f, { compact: true });
  assert.equal(chgCompact.text, 'no price moved vs 2027-01-01 · Venice $1.00 vs DeepInfra $3.00');
  assert.ok(!chg.text.includes('undefined'), chg.text);
  const list = findingCardDrawList(f);
  const t = textsOf(list);
  assert.ok(t.includes('gpt-5'), 'the model is the card title');
  assert.ok(t.includes('cheapest posted list: Venice $1.00 in / $4.00 out'), t);
  assert.ok(t.includes('next cheapest posted list: DeepInfra $3.00 in / $12.00 out - 3 times more'), t);
  assert.ok(t.includes('$5.00 in / $20.00 out'), 'every both-day posted-list venue is drawn with its in/out price');
  assert.ok(t.includes('$4.00 in / $16.00 out'));
  assert.ok(t.includes('quiet day - widest posted-list gap - USD per 1M tokens - stored snapshot 2027-01-02'), 'the subtitle says quiet day');
  assert.ok(!t.includes('AntSeed |'), 'AntSeed is not in the quiet-day posted-list comparison, so no AntSeed venue row is drawn (only the footer note names it)');
  assert.ok(!t.includes('(ask'), 'no seller-ask line on a quiet-day card');
  assert.ok(!/\$0\.00|NaN|undefined/.test(t), t);
  const tags = list.items.filter((i) => i.t === 'text' && ['cheapest', 'next', 'ask'].includes(i.text)).map((i) => i.text).sort();
  assert.deepEqual(tags, ['cheapest', 'next'], 'cheapest and next tags, no ask tag on a quiet-day card');
});

await test('findingCardSvg / findingCardPng (v56): the quiet-day card as SVG text and as a real 1200x630 PNG, with no NaN or undefined', async () => {
  const f = quietFor([PREV, CUR]);
  const svg = findingCardSvg(f);
  assert.ok(svg.startsWith('<svg') && svg.includes('viewBox="0 0 1200 630"'));
  assert.ok(svg.includes('gpt-5'));
  assert.ok(svg.includes('cheapest posted list: Venice $1.00 in / $4.00 out'));
  assert.ok(svg.includes('next cheapest posted list: DeepInfra $3.00 in / $12.00 out - 3 times more'));
  assert.ok(/no (posted-list )?price moved vs 2027-01-01/.test(svg), 'the change line says no price moved');
  assert.ok(!/NaN|undefined/.test(svg), 'no NaN or undefined in the SVG');
  const out = await findingCardPng(f);
  assert.equal(out.width, 1200);
  assert.equal(out.height, 630);
  assert.equal(out.title, 'gpt-5');
  const png = Buffer.from(out.png);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG signature');
  assert.equal(png.readUInt32BE(16), 1200, 'PNG IHDR width');
  assert.equal(png.readUInt32BE(20), 630, 'PNG IHDR height');
  assert.ok(png.length > 2000, 'a real image, not an empty canvas');
});

// ── 6. the worker routes: /api/finding, /finding, /card/finding.svg ──
const ORIGIN_W = 'https://app-price-board.example';
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const worker = (await import('../worker/index.js?t=v56')).default;
const seedDb = (snaps) => {
  const db = fakeD1();
  for (const s of snaps) db.rows.set(s.day, { day: s.day, json: JSON.stringify(s), created_at: s.fetched_at });
  return db;
};
const get = async (p, e) => {
  const res = await worker.fetch(new Request(ORIGIN_W + p), e, ctx);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html/svg/png */ }
  return { status: res.status, ct: res.headers.get('content-type') ?? '', text, body };
};
const envQuiet = { DB: seedDb([PREV, CUR]) };

await test('worker (v56): GET /api/finding serves the quiet-day fallback on a quiet day — pick_kind quiet_day_spread, the gap keys, change null, reasons_detail quiet_day_fallback', async () => {
  const r = await get('/api/finding', envQuiet);
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'));
  assert.equal(r.body.pick_kind, 'quiet_day_spread');
  assert.equal(r.body.pick_reason, 'no_price_moved_widest_gap');
  assert.equal(r.body.pick.slug, 'gpt-5');
  assert.equal(r.body.model.slug, 'gpt-5');
  assert.equal(r.body.change, null);
  assert.equal(r.body.cheapest_posted_list.venue, 'venice');
  assert.equal(r.body.next_cheapest.venue, 'deepinfra');
  assert.equal(r.body.spread_pct, 200);
  assert.deepEqual(r.body.venues.map((v) => v.venue), ['venice', 'openrouter', 'deepinfra', 'surplus']);
  assert.ok(r.body.reasons.includes('quiet_day_fallback'));
  assert.equal(r.body.reasons_detail.find((d) => d.code === 'quiet_day_fallback').meaning, FINDING_REASONS.quiet_day_fallback);
  assert.equal(r.body.pick_venue_stale, false);
  assert.equal(r.body.pick_stale, null);
  assert.equal(r.body.rows_compared, 5);
  assert.equal(r.body.change_counts.rows_compared, 5);
  assert.ok(r.body.headline.startsWith('No posted-list price moved today. Widest gap: gpt-5'));
});

await test('worker (v56): GET /finding renders the quiet-day line and GET /card/finding.svg draws the model and the gap numbers', async () => {
  const page = await get('/finding', envQuiet);
  assert.equal(page.status, 200);
  assert.ok(page.ct.includes('text/html'));
  assert.ok(page.text.includes('id="quiet-day-line"'));
  assert.ok(page.text.includes('Widest gap: gpt-5 — Venice $1.00 in/$4.00 out vs DeepInfra $3.00 in/$12.00 out, 3 times more.'));
  const svg = await get('/card/finding.svg', envQuiet);
  assert.equal(svg.status, 200);
  assert.ok(svg.ct.includes('svg'));
  assert.ok(svg.text.includes('gpt-5'));
  assert.ok(svg.text.includes('cheapest posted list: Venice $1.00 in / $4.00 out'));
  assert.ok(svg.text.includes('next cheapest posted list: DeepInfra $3.00 in / $12.00 out - 3 times more'));
  assert.ok(!/NaN|undefined/.test(svg.text));
  const png = await worker.fetch(new Request(ORIGIN_W + '/card/finding.png'), envQuiet, ctx);
  assert.equal(png.status, 200);
  assert.ok((png.headers.get('content-type') ?? '').includes('image/png'));
  const buf = Buffer.from(await png.arrayBuffer());
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
});

await test('worker (v56): MCP daily_finding serves the same quiet-day payload', async () => {
  const res = await worker.fetch(new Request(ORIGIN_W + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'daily_finding', arguments: {} } }),
  }), envQuiet, ctx);
  const json = await res.json();
  assert.equal(json.result.isError === true, false);
  const payload = JSON.parse(json.result.content[0].text);
  assert.equal(payload.pick_kind, 'quiet_day_spread');
  assert.equal(payload.pick.slug, 'gpt-5');
  assert.equal(payload.change, null);
  assert.equal(payload.quiet_day.multiple, 3);
  assert.ok(payload.reasons.includes('quiet_day_fallback'));
});

// ── 7. docs wiring ──
await test('docs wiring (v56): version 57.0.0 in package.json / BOARD_VERSION / PREMIUM_VERSION / the server card / registry manifest; llms.txt, /api-docs and the MCP daily_finding note name quiet_day_spread, no_price_moved_widest_gap, quiet_day_fallback and quiet_day; npm test runs this file', () => {
  assert.equal(PKG.version, '57.0.0');
  assert.equal(BOARD_VERSION, '57.0.0');
  assert.equal(PREMIUM_VERSION, '57.0.0');
  assert.equal(REGISTRY_SERVER_JSON.version, '57.0.0');
  assert.equal(mcpServerCardV1('https://app-runway.automato.workers.dev').version, '57.0.0');
  assert.equal(FINDING_QUIET_DAY_KIND, 'quiet_day_spread');
  assert.equal(FINDING_QUIET_DAY_PICK_REASON, 'no_price_moved_widest_gap');
  assert.equal(FINDING_QUIET_DAY_CODE, 'quiet_day_fallback');
  assert.ok(/WIDEST both-day posted-list spread/.test(FINDING_QUIET_DAY_RULE));
  assert.ok(/named gap, NOT a price change/.test(FINDING_QUIET_DAY_RULE));
  const llms = llmsTxt({ origin: 'https://app-runway.automato.workers.dev', fetchedAt: '2027-01-02T06:00:00.000Z' });
  assert.ok(llms.includes('v56'), 'llms.txt carries the v56 note');
  assert.ok(llms.includes('quiet_day_spread'), 'llms.txt names quiet_day_spread');
  assert.ok(llms.includes('no_price_moved_widest_gap'), 'llms.txt names no_price_moved_widest_gap');
  assert.ok(llms.includes('quiet_day_fallback'), 'llms.txt names quiet_day_fallback');
  assert.ok(llms.includes('quiet_day'), 'llms.txt names the quiet_day block');
  assert.ok(SITE_PAGES_SRC.includes('quiet_day_spread'), '/api-docs names quiet_day_spread');
  assert.ok(SITE_PAGES_SRC.includes('no_price_moved_widest_gap'), '/api-docs names no_price_moved_widest_gap');
  assert.ok(SITE_PAGES_SRC.includes('quiet_day_fallback'), '/api-docs names quiet_day_fallback');
  assert.ok(SITE_PAGES_SRC.includes('quiet-day line') || SITE_PAGES_SRC.includes('quiet_day_line') || SITE_PAGES_SRC.includes('quiet-day'), '/api-docs describes the quiet-day page line');
  const dfTool = MCP_TOOLS.find((t2) => t2.name === 'daily_finding');
  assert.ok(dfTool, 'daily_finding is still an MCP tool');
  assert.ok(MCP_TOOL_NAMES.includes('daily_finding'));
  const dfDesc = JSON.stringify(dfTool);
  assert.ok(dfDesc.includes('quiet_day_spread'), 'the MCP daily_finding note names quiet_day_spread');
  assert.ok(dfDesc.includes('no_price_moved_widest_gap'), 'the MCP daily_finding note names no_price_moved_widest_gap');
  assert.ok(dfDesc.includes('quiet_day_fallback'), 'the MCP daily_finding note names quiet_day_fallback');
  assert.ok(WORKER_SRC.includes("p === '/api/finding' || p === '/api/finding/'"), 'the /api/finding route is wired');
  assert.ok(WORKER_SRC.includes("p === '/finding' || p === '/finding/'"), 'the /finding page route is wired');
  assert.ok(WORKER_SRC.includes('/card/finding.svg'), 'the /card/finding card route is wired');
  assert.ok(PKG.scripts.test.includes('test/v56.test.mjs'), 'npm test runs this file');
});

console.log(`\nv56: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
