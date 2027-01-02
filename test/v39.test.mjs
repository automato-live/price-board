// node test/v39.test.mjs — v39: /api/finding (and GET /finding + MCP daily_finding) fixed per
// Ines's 12-31 ~22:1xZ recount on New Eden (#6425): the 12-31 pick (deepseek-v4-flash-0731) was a
// NON-EVENT because the 12-30 stored snapshot had 0 rows for DeepInfra and 0 for Surplus (vs 45
// and 123 on 12-31), so "the cheapest venue changed" was mostly two venues starting to be recorded.
//
// v39 rules checked here:
//   (1) compare ONLY venues stored on BOTH days — a venue on one day only goes to venues_added /
//       venues_removed and is never a price change;
//   (2) a tie that GROWS at the same cheapest price is "tie_added", never "changed";
//   (3) moved_venue is named only when its own price moved AND it was in the cheapest set on one of
//       the two days — never because a competitor appeared or disappeared;
//   (4) a model is picked ONLY when the cheapest posted-list price itself moved on a posted-list
//       venue stored on both days; otherwise pick is null, model null, headline null, change null
//       and reasons[] says why (coverage_growth, venues_added_unpriced, ...);
//   (5) v36's power-of-10 guard, skipped[], cheapest_posted_list vs cheapest_including_asks and the
//       named mover all stay;
//   (6) the coverage block: per venue, rows stored on the previous day, on today and the overlap.
//
// Fixtures: the 12-30 (0 DeepInfra rows, 0 Surplus rows) vs 12-31 stored-day pair, a both-day
// genuine repricing on the same pair, the tie-grow case, the disappeared-competitor case.
// Checks the pure helpers, dailyFinding, the no-pick page, the worker routes (seeded D1, no
// upstream read), the MCP tool and the docs/version wiring.

import assert from 'node:assert/strict';
import {
  FINDING_BASIS, FINDING_PICK_RULE, FINDING_PRICING_RULE, FINDING_BOTH_DAY_RULE, FINDING_MOVED_RULE,
  FINDING_REASONS, FINDING_CHANGE_KINDS, FINDING_POSTED_LIST_VENUES, FINDING_HEADLINE_MAX,
  classifyCheapestChange, findingCoverage, findingChange, findingPrices, dailyFinding,
  findingPageHtml, headlineSafe,
} from '../worker/finding.js';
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

// A stored snapshot row: k, s, v (venice), o (openrouter), a (antseed ask), d (deepinfra),
// p (surplus posted list), x (surplus live spot ask — never used), f (free listing flag).
const row = (slug, v = null, o = null, a = null, d = null, p = null, x = null, f = 0) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x, f,
});
const snap = (day, rows, fetched_at = `${day}T05:00:00.000Z`) => ({ day, fetched_at, rows });

// ── the 12-30 vs 12-31 pair, like the real stored days Ines recounted: on 12-30 DeepInfra and
// Surplus were recorded for NO model (0 rows each); on 12-31 they are recorded and cheaper.
// Every venue that IS recorded on both days posts the same price on both days.
const inesPair = () => ([
  snap('2026-12-30', [
    row('deepseek-v4-flash-0731', [0.14, 0.28], [0.14, 0.28], [0.12, 0.24]),
    row('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.1, 0.4]),
    row('gemini-4-carbon', [1.25, 5], [1.25, 5], [1.1, 4.4]),
    row('claude-sonnet-4-5', [3, 15], [3, 15], null),
  ]),
  snap('2026-12-31', [
    row('deepseek-v4-flash-0731', [0.14, 0.28], [0.14, 0.28], [0.12, 0.24], [0.098, 0.39], [0.098, 0.48]),
    row('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.1, 0.4], [0.2, 0.8], [0.13, 0.52]),
    row('gemini-4-carbon', [1.25, 5], [1.25, 5], [1.1, 4.4], [0.98, 3.9], [0.98, 4.8]),
    row('claude-sonnet-4-5', [3, 15], [3, 15], null, [2.5, 12.5], [2.5, 15]),
  ]),
]);

// ── 1. the pure change classification ──
await test('classifyCheapestChange: moved | tie_added | tie_removed | set_changed_same_price | unchanged | no_comparison', () => {
  const min = (mu, tied) => ({ minMu: mu, tied });
  assert.equal(classifyCheapestChange(null, null).kind, 'no_comparison');
  assert.equal(classifyCheapestChange(min(100, ['venice']), null).kind, 'no_comparison');
  const moved = classifyCheapestChange(min(100, ['venice']), min(50, ['openrouter']));
  assert.equal(moved.kind, 'moved');
  assert.equal(moved.direction, 'cut');
  assert.equal(moved.pct, -50);
  assert.deepEqual(moved.prev_venues, ['venice']);
  assert.deepEqual(moved.cur_venues, ['openrouter']);
  const raised = classifyCheapestChange(min(100, ['venice']), min(300, ['venice']));
  assert.equal(raised.kind, 'moved');
  assert.equal(raised.direction, 'raised');
  // a tie that grows at the SAME cheapest price is tie_added, never moved
  const tieAdded = classifyCheapestChange(min(100, ['venice']), min(100, ['venice', 'openrouter']));
  assert.equal(tieAdded.kind, 'tie_added');
  assert.ok(!FINDING_CHANGE_KINDS.includes('changed'), 'v39: "changed" is not a change kind — a growing tie is tie_added');
  assert.deepEqual(tieAdded.added_venues, ['openrouter']);
  assert.deepEqual(tieAdded.removed_venues, []);
  assert.equal(tieAdded.pct, 0);
  const tieRemoved = classifyCheapestChange(min(100, ['venice', 'openrouter']), min(100, ['venice']));
  assert.equal(tieRemoved.kind, 'tie_removed');
  assert.deepEqual(tieRemoved.removed_venues, ['openrouter']);
  // same price, one venue out and another in: not a price move either
  const swap = classifyCheapestChange(min(100, ['venice', 'openrouter']), min(100, ['openrouter', 'deepinfra']));
  assert.equal(swap.kind, 'set_changed_same_price');
  assert.deepEqual(swap.added_venues, ['deepinfra']);
  assert.deepEqual(swap.removed_venues, ['venice']);
  const same = classifyCheapestChange(min(100, ['venice']), min(100, ['venice']));
  assert.equal(same.kind, 'unchanged');
  assert.equal(same.pct, 0);
  assert.ok(FINDING_BOTH_DAY_RULE.includes('tie_added'), 'the rule in words names tie_added');
  assert.ok(/BOTH days/.test(FINDING_BOTH_DAY_RULE));
});

await test('findingChange: a venue recorded on one day only is venues_added, never a price change, and the comparison uses the both-day venues only', () => {
  // 12-30: venice, openrouter, antseed. 12-31: deepinfra 0.098 and surplus 0.098 are NEW and cheaper.
  const prev = row('deepseek-v4-flash-0731', [0.14, 0.28], [0.14, 0.28], [0.12, 0.24]);
  const cur = row('deepseek-v4-flash-0731', [0.14, 0.28], [0.14, 0.28], [0.12, 0.24], [0.098, 0.39], [0.098, 0.48]);
  const ch = findingChange(findingPrices(cur), prev, '2026-12-30');
  assert.deepEqual(ch.venues_added, ['deepinfra', 'surplus'], 'newly recorded venues are listed, not counted as a change');
  assert.deepEqual(ch.venues_removed, []);
  assert.deepEqual(ch.both_day_venues, ['venice', 'openrouter', 'antseed'], 'only the venues stored on both days are compared');
  assert.equal(ch.cheapest_posted_list_change_kind, 'unchanged', 'the posted-list cheapest among both-day venues did not move');
  assert.equal(ch.cheapest_posted_list_changed, false, 'v39: an appearing venue is not a change');
  assert.equal(ch.cheapest_venue_change_kind, 'unchanged');
  assert.equal(ch.cheapest_venue_changed, false);
  assert.deepEqual(ch.moves, [], 'no both-day venue moved');
  assert.deepEqual(ch.moved_venues, []);
  assert.equal(ch.moved_venue, null, 'no venue is named as the mover');
  assert.equal(ch.previous_cheapest_posted_list.venue, 'venice');
  assert.equal(ch.previous_cheapest_posted_list.input_usd, 0.14);
  // a tie that grows at the same cheapest price: tie_added, never changed
  const prevTie = row('m', [1, 4], [2, 8], null, [4, 16], null);
  const curTie = row('m', [1, 4], [1, 4], null, [4, 16], null);
  const chTie = findingChange(findingPrices(curTie), prevTie, '2026-12-30');
  assert.equal(chTie.cheapest_posted_list_change_kind, 'tie_added');
  assert.equal(chTie.cheapest_posted_list_changed, false);
  assert.equal(chTie.moved_venue.venue, 'openrouter', 'the venue whose own cut created the tie is named');
  assert.equal(chTie.moved_venue.input.direction, 'cut');
  // the competitor that disappeared: venice was the cheapest on 12-30 and is not listed on 12-31;
  // openrouter did not move — nothing became cheaper by its own price, so no mover
  const prevGone = row('m', [1, 4], [5, 20], null, null, null);
  const curGone = row('m', null, [5, 20], null, [4, 16], null);
  const chGone = findingChange(findingPrices(curGone), prevGone, '2026-12-30');
  assert.deepEqual(chGone.both_day_venues, ['openrouter']);
  assert.deepEqual(chGone.venues_removed, ['venice']);
  assert.deepEqual(chGone.venues_added, ['deepinfra']);
  assert.equal(chGone.cheapest_posted_list_change_kind, 'unchanged', 'openrouter 5 on both days: no price move');
  assert.equal(chGone.moved_venue, null, 'a competitor disappearing is never a mover');
  // a venue whose price moved but was never cheapest is not named either
  const prevFar = row('m', [1, 4], [8, 32], null, [4, 16], null);
  const curFar = row('m', [1, 4], [6, 24], null, [4, 16], null);
  const chFar = findingChange(findingPrices(curFar), prevFar, '2026-12-30');
  assert.equal(chFar.cheapest_posted_list_change_kind, 'unchanged');
  assert.deepEqual(chFar.moved_venues.map((m) => m.venue), ['openrouter']);
  assert.equal(chFar.moved_venue, null, 'OpenRouter moved 8 -> 6 but was never in the cheapest set');
  // no venue on both days: nothing can be compared, null with a reason (never a made-up false)
  const chNoBoth = findingChange(findingPrices(row('m', null, null, [0.045, 0.18], null, null)), row('m', [1, 4], null, null, null, null), '2026-12-30');
  assert.deepEqual(chNoBoth.both_day_venues, []);
  assert.equal(chNoBoth.cheapest_posted_list_change_kind, 'no_comparison');
  assert.equal(chNoBoth.cheapest_posted_list_changed, null);
  assert.ok(/no posted-list venue lists the model on BOTH 2026-12-30 and this stored day/.test(chNoBoth.posted_list_reason ?? ''), chNoBoth.posted_list_reason);
  const chAskOnly = findingChange(findingPrices(row('m', null, null, [0.045, 0.18], null, null)), row('m', null, null, [0.045, 0.18], null, null), '2026-12-30');
  assert.deepEqual(chAskOnly.both_day_venues, ['antseed'], 'AntSeed stored on both days is the only both-day venue');
  assert.equal(chAskOnly.cheapest_posted_list_change_kind, 'no_comparison');
  assert.ok(/no posted-list venue lists the model on 2026-12-30/.test(chAskOnly.posted_list_reason ?? ''), chAskOnly.posted_list_reason);
  assert.ok(typeof chNoBoth.reason === 'string');
  // not listed on the previous day at all
  const chNew = findingChange(findingPrices(cur), row('m'), '2026-12-30');
  assert.equal(chNew.cheapest_posted_list_change_kind, 'no_comparison');
  assert.deepEqual(chNew.venues_added, ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus']);
});

// ── 2. the coverage block ──
await test('findingCoverage: per venue the rows stored on the previous day, on today and the overlap (0 on the previous day = appeared_today, not a change); null (never 0) with no earlier stored day', () => {
  const [prev, cur] = inesPair();
  const cov = findingCoverage(prev.rows, cur.rows, prev.day, cur.day);
  assert.deepEqual(cov.days, ['2026-12-30', '2026-12-31']);
  // the 12-30 side: 0 rows for DeepInfra and 0 for Surplus (Ines's exact finding)
  assert.equal(cov.venues.deepinfra.rows_prev_day, 0);
  assert.equal(cov.venues.deepinfra.rows_today, 4);
  assert.equal(cov.venues.deepinfra.rows_both_days, 0);
  assert.equal(cov.venues.deepinfra.appeared_today, true);
  assert.equal(cov.venues.surplus.rows_prev_day, 0);
  assert.equal(cov.venues.surplus.rows_today, 4);
  assert.equal(cov.venues.surplus.rows_both_days, 0);
  assert.equal(cov.venues.surplus.appeared_today, true);
  // the venues stored on both days
  assert.equal(cov.venues.venice.rows_prev_day, 4);
  assert.equal(cov.venues.venice.rows_today, 4);
  assert.equal(cov.venues.venice.rows_both_days, 4);
  assert.equal(cov.venues.venice.appeared_today, false);
  assert.equal(cov.venues.openrouter.rows_both_days, 4);
  assert.equal(cov.venues.antseed.rows_prev_day, 3, 'claude-sonnet-4-5 has no AntSeed ask on 12-30');
  assert.equal(cov.venues.antseed.rows_today, 3);
  assert.equal(cov.venues.antseed.rows_both_days, 3);
  assert.equal(cov.models.rows_prev_day, 4);
  assert.equal(cov.models.rows_today, 4);
  assert.equal(cov.models.rows_both_days, 4);
  assert.ok(/appeared_today/.test(cov.note));
  // no earlier stored day: null, never 0
  const alone = findingCoverage(null, cur.rows, null, cur.day);
  assert.equal(alone.venues.deepinfra.rows_prev_day, null);
  assert.equal(alone.venues.deepinfra.rows_both_days, null);
  assert.equal(alone.venues.deepinfra.appeared_today, null);
  assert.equal(alone.models.rows_prev_day, null);
  assert.equal(alone.venues.deepinfra.rows_today, 4);
  // a venue that disappeared is flagged, never a price change
  const gone = findingCoverage([row('x', [1, 2], [3, 4], null, [5, 6], null)], [row('x', [1, 2], [3, 4], null, null, null)], '2026-12-30', '2026-12-31');
  assert.equal(gone.venues.deepinfra.disappeared_today, true);
  assert.equal(gone.venues.deepinfra.rows_both_days, 0);
  assert.equal(gone.venues.surplus.appeared_today, false);
});

// ── 3. dailyFinding on the 12-30 vs 12-31 pair: pick null, reasons, venues_added, coverage ──
await test('dailyFinding (12-30 vs 12-31, 0 DeepInfra / 0 Surplus rows on 12-30): pick null, model null, headline null, change null, reasons[] say why, venues_added names DeepInfra and Surplus, coverage shows the 0 rows', () => {
  const out = dailyFinding(inesPair(), { origin: 'https://x.example', generatedAt: 't' });
  assert.equal(out.error, undefined, out.error);
  assert.equal(out.day, '2026-12-31');
  assert.equal(out.baseline_day, '2026-12-30');
  assert.equal(out.pick, null, 'v39: no both-day posted-list price move, so nothing is picked');
  assert.equal(out.model, null);
  assert.equal(out.pick_kind, null);
  assert.equal(out.pick_reason, null);
  assert.equal(out.headline, null, 'v39: the headline is null when pick is null');
  assert.equal(out.change, null);
  assert.deepEqual(out.venues, []);
  assert.equal(out.cheapest, null);
  assert.equal(out.cheapest_posted_list, null);
  assert.equal(out.cheapest_including_asks, null);
  assert.equal(out.venues_listed, 0);
  for (const k of ['generated_at', 'day', 'read_at', 'snapshot_url', 'pinned', 'pinned_note', 'baseline_day', 'pick', 'pick_kind', 'pick_reason', 'reasons', 'reasons_detail', 'model', 'venues', 'cheapest', 'cheapest_posted_list', 'cheapest_including_asks', 'next_cheapest', 'next_posted_list', 'priciest', 'spread_pct', 'spread_max_pct', 'spread_posted_list_pct', 'venues_listed', 'change', 'coverage', 'skipped', 'power_of_10_guard', 'power_of_10_scan', 'headline', 'pricing_rule', 'both_day_rule', 'basis', 'pick_rule', 'basket', 'min_venues', 'models_ranked', 'runners', 'fallback_model', 'note']) {
    assert.ok(k in out, `top-level ${k}`);
  }
  // the machine-readable reasons
  assert.ok(Array.isArray(out.reasons));
  assert.ok(out.reasons.includes('no_both_day_venue_cheapest_move'), JSON.stringify(out.reasons));
  assert.ok(out.reasons.includes('venues_added_unpriced'), JSON.stringify(out.reasons));
  assert.ok(out.reasons.includes('coverage_growth'), JSON.stringify(out.reasons));
  assert.ok(!out.reasons.includes('no_earlier_stored_day'));
  assert.equal(out.reasons_detail.length, out.reasons.length);
  for (const r of out.reasons_detail) {
    assert.equal(typeof r.code, 'string');
    assert.equal(typeof r.meaning, 'string');
    assert.ok(r.meaning.length > 0);
  }
  assert.equal(out.reasons_detail[0].code, 'no_both_day_venue_cheapest_move');
  assert.equal(out.reasons_detail[0].meaning, FINDING_REASONS.no_both_day_venue_cheapest_move);
  // the coverage block shows the 0-row DeepInfra / Surplus case directly
  const cov = out.coverage;
  assert.equal(cov.venues.deepinfra.rows_prev_day, 0);
  assert.equal(cov.venues.surplus.rows_prev_day, 0);
  assert.equal(cov.venues.deepinfra.rows_both_days, 0);
  assert.equal(cov.venues.surplus.rows_both_days, 0);
  assert.equal(cov.venues.deepinfra.appeared_today, true);
  assert.equal(cov.venues.surplus.appeared_today, true);
  assert.equal(cov.venues.deepinfra.rows_today, 4);
  assert.equal(cov.venues.venice.rows_both_days, 4);
  // the runners and the fallback model are ranked but are NOT a pick
  assert.equal(out.runners.length, 4);
  assert.ok(out.runners.every((r) => r.cheapest_venue_changed === false && r.cheapest_posted_list_changed === false));
  assert.ok(out.fallback_model && out.fallback_model.slug);
  assert.ok(/NOT a pick/.test(out.fallback_model.note));
  assert.equal(out.skipped.length, 0);
  assert.equal(out.power_of_10_scan.count, 0);
});

await test('dailyFinding: a genuine both-day repricing on the same pair IS picked, the mover named, and the newly recorded venues still listed in venues_added (not called a change)', () => {
  const days = inesPair();
  // 12-31: Venice cuts deepseek-v4-flash-0731 0.14 -> 0.09 (a both-day venue, 1.55x, not a power of ten)
  days[1].rows[0] = row('deepseek-v4-flash-0731', [0.09, 0.28], [0.14, 0.28], [0.12, 0.24], [0.098, 0.39], [0.098, 0.48]);
  const out = dailyFinding(days, { origin: 'https://x.example', generatedAt: 't' });
  assert.equal(out.error, undefined, out.error);
  assert.equal(out.pick.slug, 'deepseek-v4-flash-0731');
  assert.equal(out.model.slug, 'deepseek-v4-flash-0731', 'pick mirrors model');
  assert.equal(out.pick_kind, 'both_day_venue_cheapest_move');
  assert.equal(out.pick_reason, 'posted_list_cheapest_price_moved_on_both_day_venues');
  assert.deepEqual(out.reasons, []);
  assert.deepEqual(out.reasons_detail, []);
  const ch = out.change;
  assert.equal(ch.vs_day, '2026-12-30');
  assert.equal(ch.cheapest_posted_list_change_kind, 'moved');
  assert.equal(ch.cheapest_posted_list_changed, true);
  assert.equal(ch.cheapest_posted_list_move.kind, 'moved');
  assert.equal(ch.cheapest_posted_list_move.prev_min_usd, 0.14);
  assert.equal(ch.cheapest_posted_list_move.cur_min_usd, 0.09);
  assert.equal(ch.previous_cheapest_posted_list.venue, 'venice');
  assert.equal(ch.previous_cheapest_posted_list.input_usd, 0.14);
  assert.deepEqual(ch.both_day_venues, ['venice', 'openrouter', 'antseed']);
  assert.deepEqual(ch.venues_added, ['deepinfra', 'surplus'], 'DeepInfra and Surplus are listed as newly recorded, never as the change');
  assert.deepEqual(ch.venues_removed, []);
  assert.deepEqual(ch.moved_venues.map((m) => m.venue), ['venice']);
  assert.equal(ch.moved_venue.venue, 'venice');
  assert.equal(ch.moved_venue.input.from, 0.14);
  assert.equal(ch.moved_venue.input.to, 0.09);
  assert.equal(ch.moved_venue.input.direction, 'cut');
  assert.equal(out.cheapest_posted_list.venue, 'venice', 'the payload cheapest posted list is the one for the day, over all four posted-list venues');
  // the AntSeed ask (0.12) is dearer than Venice's cut posted list (0.09), so the cheapest including asks is Venice
  assert.equal(out.cheapest_including_asks.venue, 'venice');
  assert.equal(out.cheapest_including_asks.kind, 'posted_list');
  assert.equal(ch.cheapest_posted_list_move.prev_venues.includes('venice'), true);
  assert.equal(out.coverage.venues.deepinfra.appeared_today, true);
  assert.equal(typeof out.headline, 'string');
  assert.ok(out.headline.includes('Venice cut deepseek-v4-flash-0731'), out.headline);
  assert.ok(out.headline.includes('from $0.14 to $0.09'), out.headline);
  assert.ok(out.headline.includes('Cheapest posted list is now Venice at $0.09 in'), out.headline);
  assert.ok(headlineSafe(out.headline), out.headline);
  assert.ok(out.headline.length <= FINDING_HEADLINE_MAX);
});

await test('dailyFinding: a tie that grows at the same price is tie_added (never "changed"), and v58 picks the posted-list venue that moved; a one-day board has no_earlier_stored_day (pick null, headline null)', () => {
  const days = [
    snap('2026-12-30', [row('gpt-4o-mini', [1, 4], [2, 8], null, [4, 16], null)]),
    snap('2026-12-31', [row('gpt-4o-mini', [1, 4], [1, 4], null, [4, 16], null)]),
  ];
  const out = dailyFinding(days, { origin: 'https://x.example', generatedAt: 't' });
  // v39: the cheapest-set change is a growing tie (tie_added), never "changed" — the cheapest
  // posted-list price itself stayed $1. v58: OpenRouter's own posted-list price moved (input 2 -> 1
  // and output 8 -> 4), which /api/daily-brief counts as a posted-list change, so it IS a change
  // pick now, named with the venue, field and from -> to — never the quiet-day fallback.
  assert.equal(out.pick_kind, 'posted_list_venue_price_move');
  assert.equal(out.pick_reason, 'posted_list_venue_price_moved_on_both_day_venues');
  assert.equal(out.model.slug, 'gpt-4o-mini');
  assert.equal(out.change.cheapest_posted_list_change_kind, 'tie_added', 'v39: a growing tie is never "changed"');
  assert.equal(out.change.cheapest_posted_list_changed, false);
  assert.equal(out.change.moved_venue.venue, 'openrouter', 'v39: OpenRouter joined the cheapest set by its own price move');
  assert.equal(out.change.moved_venue.cheapest_set_change, true);
  assert.equal(out.named_move.venue, 'openrouter');
  assert.equal(out.named_move.field, 'input');
  assert.equal(out.named_move.from, 2);
  assert.equal(out.named_move.to, 1);
  assert.equal(out.named_move.direction, 'cut');
  assert.equal(out.cheapest_posted_list.tied, true);
  assert.ok(/OpenRouter cut gpt-4o-mini input from \$2\.00 to \$1\.00/.test(out.headline), out.headline);
  assert.deepEqual(out.reasons, []);
  assert.equal(out.change.cheapest_venue_changed, false, 'v39: a growing tie is never "changed"');
  assert.equal(out.change.cheapest_posted_list_changed, false);
  // one stored day: no earlier day to compare
  const alone = dailyFinding([days[1]], { origin: 'https://x.example', generatedAt: 't' });
  assert.equal(alone.pick, null);
  assert.equal(alone.model, null);
  assert.equal(alone.headline, null);
  assert.equal(alone.change, null);
  assert.deepEqual(alone.reasons, ['no_earlier_stored_day']);
  assert.equal(alone.coverage.venues.venice.rows_prev_day, null, 'no earlier day: null, never 0');
  assert.equal(alone.coverage.venues.venice.rows_today, 1);
  assert.equal(alone.fallback_model.slug, 'gpt-4o-mini');
});

await test('dailyFinding: the v36 power-of-10 guard still skips a suspect move; when every candidate is skipped the pick is null with the reason (never a fabricated change)', () => {
  const days = [
    snap('2026-12-30', [row('gemini-4-carbon', [0.1, 0.4], [0.015, 0.06], [0.045, 0.18], [0.098, 0.39], null)]),
    snap('2026-12-31', [row('gemini-4-carbon', [0.1, 0.4], [0.15, 0.6], [0.045, 0.18], [0.098, 0.39], null)]),
  ];
  const out = dailyFinding(days, { origin: 'https://x.example', generatedAt: 't' });
  assert.equal(out.skipped.length, 1);
  assert.equal(out.skipped[0].venue, 'openrouter');
  assert.equal(out.skipped[0].reason, 'exact_power_of_10_both_sides');
  assert.equal(out.power_of_10_guard.all_candidates_skipped, true);
  assert.equal(out.pick, null);
  assert.equal(out.headline, null);
  assert.ok(out.reasons.includes('all_candidates_skipped_by_power_of_10_guard'), JSON.stringify(out.reasons));
});

// ── 4. the page ──
await test('findingPageHtml: the no-pick page shows the reasons, the coverage table (0 rows / appeared today) and no headline; the picked page still shows the venues, the mover and the coverage', () => {
  const none = dailyFinding(inesPair(), { origin: 'https://x.example', generatedAt: 't' });
  const html = findingPageHtml({ f: none, origin: 'https://x.example' });
  for (const s of ['id="finding"', 'id="fd-nopick"', 'id="nopick"', 'id="coverage"', 'id="skipped"', 'id="runners"', 'id="rule"', 'no_both_day_venue_cheapest_move', 'venues_added_unpriced', 'coverage_growth', 'Why nothing was picked', 'appeared today', 'rows both days', 'DeepInfra', 'Surplus', 'pick: <b>null</b>', 'headline: <b>null</b>', 'How the day\'s finding is picked']) {
    assert.ok(html.includes(s), `no-pick page has ${s}`);
  }
  assert.ok(!html.includes('id="fd-headline"'), 'no headline element when the headline is null');
  assert.ok(!html.includes('id="venues"'), 'no venues table when nothing is picked');
  assert.ok(!html.includes('id="claims"'), 'no claims panel when nothing is picked');
  assert.ok(!/undefined|NaN/.test(html));
  // the picked page
  const days = inesPair();
  days[1].rows[0] = row('deepseek-v4-flash-0731', [0.09, 0.28], [0.14, 0.28], [0.12, 0.24], [0.098, 0.39], [0.098, 0.48]);
  const picked = dailyFinding(days, { origin: 'https://x.example', generatedAt: 't' });
  const phtml = findingPageHtml({ f: picked, origin: 'https://x.example' });
  for (const s of ['id="fd-headline"', 'id="venues"', 'id="claims"', 'id="change"', 'id="coverage"', 'id="skipped"', 'id="runners"', 'id="rule"', 'Venice cut deepseek-v4-flash-0731', 'Both stored days.', 'Newly listed: DeepInfra, Surplus', 'rows both days', 'appeared today']) {
    assert.ok(phtml.includes(s), `picked page has ${s}`);
  }
  assert.ok(!phtml.includes('id="nopick"'));
  assert.ok(!/undefined|NaN/.test(phtml));
  // the error page never shows tables of zeros
  const bad = findingPageHtml({ f: { error: 'no snapshot: nothing stored', status: 503 } });
  assert.ok(bad.includes('id="unavailable"') && !bad.includes('id="coverage"'));
});

// ── 5. the worker routes ──
const ORIGIN = 'https://app-price-board.example';
const calls = stubFetch();
const worker = (await import('../worker/index.js?t=v39')).default;
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const seedDb = (snaps) => {
  const db = fakeD1();
  for (const s of snaps) db.rows.set(s.day, { day: s.day, json: JSON.stringify(s), created_at: s.fetched_at });
  return db;
};
const get = async (p, opts = {}, e) => {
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
const envNone = { DB: seedDb(inesPair()) };
const envPicked = (() => {
  const days = inesPair();
  days[1].rows[0] = row('deepseek-v4-flash-0731', [0.09, 0.28], [0.14, 0.28], [0.12, 0.24], [0.098, 0.39], [0.098, 0.48]);
  return { DB: seedDb(days) };
})();

await test('worker: GET /api/finding on the 12-30 vs 12-31 pair is 200 with pick null, headline null, reasons[] and coverage, and makes NO upstream call', async () => {
  const before = calls.length;
  const r = await get('/api/finding', {}, envNone);
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'));
  assert.equal(calls.length, before, 'no upstream source call');
  const b = r.body;
  assert.equal(b.pick, null);
  assert.equal(b.model, null);
  assert.equal(b.headline, null);
  assert.equal(b.change, null);
  assert.ok(b.reasons.includes('no_both_day_venue_cheapest_move'));
  assert.equal(b.coverage.venues.deepinfra.rows_prev_day, 0);
  assert.equal(b.coverage.venues.surplus.rows_prev_day, 0);
  assert.equal(b.coverage.venues.deepinfra.appeared_today, true);
  // pinned to the previous day: it has no earlier day at all, so no_earlier_stored_day
  const pin = await get('/api/finding?day=2026-12-30', {}, envNone);
  assert.equal(pin.status, 200);
  assert.equal(pin.body.pinned, true);
  assert.equal(pin.body.pick, null);
  assert.deepEqual(pin.body.reasons, ['no_earlier_stored_day']);
  // and on the genuine-move pair the same route picks the model and names the mover
  const r2 = await get('/api/finding', {}, envPicked);
  assert.equal(r2.status, 200);
  assert.equal(r2.body.pick.slug, 'deepseek-v4-flash-0731');
  assert.equal(r2.body.change.moved_venue.venue, 'venice');
  assert.equal(r2.body.change.cheapest_posted_list_change_kind, 'moved');
  assert.deepEqual(r2.body.change.venues_added, ['deepinfra', 'surplus']);
  assert.ok(/Venice cut deepseek-v4-flash-0731/.test(r2.body.headline), r2.body.headline);
});

await test('worker: GET /finding renders the no-pick page (reasons + coverage) and the picked page (headline + venues); the /history default still works when nothing is picked', async () => {
  const none = await get('/finding', {}, envNone);
  assert.equal(none.status, 200);
  assert.ok(none.ct.includes('text/html'));
  assert.ok(none.text.includes('id="nopick"') && none.text.includes('id="coverage"') && none.text.includes('no_both_day_venue_cheapest_move'));
  assert.ok(!none.text.includes('id="fd-headline"'));
  assert.ok(none.text.includes('no named finding on 2026-12-31'), 'the page title says nothing was picked');
  const picked = await get('/finding', {}, envPicked);
  assert.equal(picked.status, 200);
  assert.ok(picked.text.includes('id="fd-headline"') && picked.text.includes('Venice cut deepseek-v4-flash-0731'));
  // /history with no ?model= falls back to the top-ranked basket model when nothing is picked
  const hist = await get('/history', { headers: { accept: 'text/html' } }, envNone);
  assert.equal(hist.status, 200);
  assert.ok(hist.text.includes('id="history-table"'), 'the history page still renders for the fallback model');
  assert.ok(hist.text.includes('/m/deepseek-v4-flash-0731') || hist.text.includes('/m/gpt-4o-mini') || /\/m\/[a-z0-9-]+/.test(hist.text));
});

await test('MCP: daily_finding carries the v39 contract (pick null + reasons + coverage; pull of the same JSON as /api/finding) and its description names the both-day rule', async () => {
  const tool = MCP_TOOLS.find((t) => t.name === 'daily_finding');
  assert.ok(tool);
  for (const needle of ['v39', 'tie_added', 'rows_prev_day', 'rows_today', 'rows_both_days', 'appeared_today', 'no_both_day_venue_cheapest_move', 'venues_added_unpriced', 'coverage_growth', 'pick is null', 'fallback_model', 'baseline_day']) {
    assert.ok(tool.description.includes(needle), `the daily_finding description names ${needle}`);
  }
  assert.ok(/NULL when pick is null/.test(tool.description), 'the description says the headline is null when pick is null');
  // v41: pinned to the fixture's stored day so the answer does not depend on today's date
  const call = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'daily_finding', arguments: { day: '2026-12-31' } } }, envNone);
  assert.equal(call.json.result.isError, undefined, JSON.stringify(call.json).slice(0, 300));
  const p = JSON.parse(call.json.result.content[0].text);
  const api = await get('/api/finding?day=2026-12-31', {}, envNone);
  assert.deepEqual(Object.keys(p).filter((k) => k !== 'fetched_at').sort(), Object.keys(api.body).filter((k) => k !== 'fetched_at').sort());
  assert.equal(p.pick, null);
  assert.equal(p.headline, null);
  assert.equal(p.change, null);
  assert.ok(p.reasons.includes('no_both_day_venue_cheapest_move'));
  assert.equal(p.coverage.venues.deepinfra.rows_prev_day, 0);
  assert.equal(p.coverage.venues.surplus.appeared_today, true);
  assert.deepEqual(p.reasons, api.body.reasons);
  // on the genuine-move pair the same tool returns the pick
  const call2 = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'daily_finding', arguments: { day: '2026-12-31' } } }, envPicked);
  const p2 = JSON.parse(call2.json.result.content[0].text);
  assert.equal(p2.pick.slug, 'deepseek-v4-flash-0731');
  assert.equal(p2.change.moved_venue.venue, 'venice');
  assert.deepEqual(p2.reasons, []);
});

await test('docs wiring: version 60.0.0 in package.json / BOARD_VERSION / the server card; /api-docs and /llms.txt name the both-days rule, the reasons and the coverage block', async () => {
  assert.equal(PKG.version, '60.0.0');
  assert.equal(BOARD_VERSION, '60.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '60.0.0');
  const docs = await get('/api-docs', {}, envPicked);
  assert.equal(docs.status, 200);
  for (const s of ['tie_added', 'rows_both_days', 'rows_prev_day', 'appeared_today', 'no_both_day_venue_cheapest_move', 'venues_added_unpriced', 'coverage_growth', 'both_day_rule', 'baseline_day', 'fallback_model', 'pick_kind']) {
    assert.ok(docs.text.includes(s), `/api-docs names ${s}`);
  }
  const llms = await get('/llms.txt', {}, envPicked);
  for (const s of ['tie_added', 'rows_both_days', 'appeared_today', 'no_both_day_venue_cheapest_move', 'venues_added_unpriced', 'coverage_growth', 'both_day_rule', 'baseline_day', 'fallback_model', 'COVERAGE (v39)']) {
    assert.ok(llms.text.includes(s), `/llms.txt names ${s}`);
  }
  // the rule constants in words
  assert.ok(FINDING_BASIS.both_days.includes('BOTH days'));
  assert.ok(FINDING_BASIS.pick.includes('pick is null') || FINDING_BASIS.pick.includes('pick is the picked model'));
  assert.ok(FINDING_PICK_RULE.pick.includes('no_both_day_venue_cheapest_move'));
  assert.ok(FINDING_MOVED_RULE.includes('was never cheapest'));
  assert.deepEqual(FINDING_POSTED_LIST_VENUES, ['venice', 'openrouter', 'deepinfra', 'surplus']);
  assert.ok(/USD per 1M tokens/.test(FINDING_PRICING_RULE));
});

console.log(failed ? `\n${passed} passed, ${failed} failed` : `\n${passed} passed`);
