// node test/v58.test.mjs — v58: the daily named finding sees the SAME posted-list price changes
// /api/daily-brief counts.
//
// The bug (2027-01-02 live): /api/daily-brief (posted-list only) said "OpenRouter doubled
// gemini-3-8-flash output 4.125 -> 8.25 (+100%): 42 price changes across 18 models" while
// /api/finding said quiet day (pick_kind quiet_day_spread, reasons no_both_day_venue_cheapest_move +
// unchanged, 0 basket models changed of 202 compared). Two causes, both in worker/finding.js:
//   1. the picker only picked a basket model whose CHEAPEST posted-list INPUT moved; an OUTPUT
//      repricing, or an input move on a venue that is not the cheapest one, was invisible to it;
//   2. it only looked at the fixed popular basket (POPULAR_BASKET), and gemini-3-8-flash is not in
//      it (and the AntSeed moves on kimi-k3 are seller asks, never a posted-list price).
//
// What this file holds:
//   1. an OUTPUT-only doubling on a basket model's non-cheapest posted-list venue is a change pick
//      (pick_kind posted_list_venue_price_move, named_move {venue, field output, from, to, +100%});
//   2. an input move on a non-cheapest posted-list venue is picked too;
//   3. (v59) the largest |%| posted-list move wins across the pool; a cheapest move that is the biggest keeps pick_kind both_day_venue_cheapest_move;
//   4. AntSeed ask moves and Surplus spot moves are never a pick (nulls never 0);
//   5. the power-of-ten guard still skips a venue that moved 10^k on BOTH sides, and does not skip
//      an output-only 10^k move (same rule as before);
//   6. when no basket model moved, a posted-list move on a NON-basket model is the pick
//      (pick_scope outside_basket); (v59) outside moves now rank in the same pool as basket moves;
//   7. a truly quiet day still names the v56 quiet-day gap (pick_scope absent, no named_move);
//   8. /api/finding and /api/daily-brief agree on the same stored pair (worker routes);
//   9. the page and card name the venue, field and from -> to; docs wiring and version 60.0.0.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  dailyFinding, findingPageHtml, postedListNamedMove, postedListVenueMoves, compareCandidates,
  FINDING_PL_MOVE_PICK_KIND, FINDING_PL_MOVE_PICK_REASON, FINDING_PICK_RULE, FINDING_QUIET_DAY_KIND,
  findingChange, findingPrices,
} from '../worker/finding.js';
import { dailyBrief, checkTextAgainstBrief } from '../worker/brief.js';
import { findingCardChange } from '../worker/cards.js';
import { BOARD_VERSION, mcpServerCardV1, MCP_TOOLS } from '../worker/mcp.js';
import { REGISTRY_SERVER_JSON } from '../worker/registry.js';
import { PREMIUM_VERSION } from '../worker/premium.js';
import { llmsTxt } from '../worker/lib.js';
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
const row = (slug, v = null, o = null, a = null, d = null, p = null, x = null, f = 0) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x, f,
});
const VENUES = ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus'];
const readEntry = (day) => ({
  read_at: `${day}T05:00:00.000Z`, read_date: day, stale: false, carried: false, carried_from_day: null, last_fresh_day: day,
});
const meta = (day) => ({
  counts: { venice_text_priced: 5, openrouter_priced: 5, deepinfra_priced: 5, antseed_models: 5, surplus_markets: 10 },
  antseed: { sellers: 5, settled_24h_usd: 10 },
  surplus: { spot_ok: true, markets: 10 },
  venue_reads: Object.fromEntries(VENUES.map((v) => [v, readEntry(day)])),
});
const snap = (day, rows) => ({ day, fetched_at: `${day}T05:00:00.000Z`, rows, ...meta(day) });
const D1 = '2027-01-01';
const D2 = '2027-01-02';
const findingFor = (prev, cur, opts = {}) => dailyFinding([prev, cur], { origin: ORIGIN, generatedAt: '2027-01-02T09:00:00.000Z', ...opts });

// Basket models (names the basket knows): every posted-list price is identical on both days in BASE.
//   gpt-4o-mini  all four posted-list venues tie at $2/$8
//   gpt-4o       Venice $1/$4 (cheapest), OpenRouter $2/$8, DeepInfra $2/$8, Surplus $2/$8
//   gpt-5        Venice $1/$4, OpenRouter $5/$20, AntSeed ask $0.05/$0.2, DeepInfra $3/$12, Surplus $4/$16
const BASE = [
  row('gpt-4o-mini', [2, 8], [2, 8], null, [2, 8], [2, 8]),
  row('gpt-4o', [1, 4], [2, 8], null, [2, 8], [2, 8]),
  row('gpt-5', [1, 4], [5, 20], [0.05, 0.2], [3, 12], [4, 16]),
];
const mapRow = (rows, slug, fn) => rows.map((r) => (r.s === slug ? fn(r) : r));

// ── 1. output-only doubling on a non-cheapest posted-list venue ──
await test('v58 a basket model whose non-cheapest posted-list venue DOUBLED its OUTPUT (input and the cheapest price unchanged) is a change pick, named with venue, field and from -> to', () => {
  const prev = snap(D1, BASE);
  // OpenRouter gpt-4o: input $2 unchanged, output $8 -> $16 (+100%); Venice stays the cheapest at $1
  const cur = snap(D2, mapRow(BASE, 'gpt-4o', (r) => ({ ...r, o: [2, 16] })));
  const f = findingFor(prev, cur);
  assert.equal(f.pick_kind, FINDING_PL_MOVE_PICK_KIND);
  assert.equal(f.pick_kind, 'posted_list_venue_price_move');
  assert.equal(f.pick_reason, FINDING_PL_MOVE_PICK_REASON);
  assert.equal(f.pick_reason, 'posted_list_venue_price_moved_on_both_day_venues');
  assert.equal(f.pick_scope, 'basket');
  assert.equal(f.pick.slug, 'gpt-4o');
  assert.deepEqual(f.reasons, [], 'a posted-list move is a real pick: no reasons');
  assert.equal(f.quiet_day, undefined, 'no quiet-day block when a posted-list price moved');
  // the cheapest claim itself did not move: the pick is NOT a cheapest-price move
  assert.equal(f.change.cheapest_posted_list_change_kind, 'unchanged');
  assert.equal(f.change.cheapest_posted_list_changed, false);
  // the named move is the OpenRouter output doubling
  assert.ok(f.named_move, 'named_move is carried top level');
  assert.equal(f.named_move.venue, 'openrouter');
  assert.equal(f.named_move.label, 'OpenRouter');
  assert.equal(f.named_move.field, 'output');
  assert.equal(f.named_move.from, 8);
  assert.equal(f.named_move.to, 16);
  assert.equal(f.named_move.pct, 100);
  assert.equal(f.named_move.direction, 'raised');
  assert.equal(f.named_move.input, null);
  assert.deepEqual(f.named_move.output, { from: 8, to: 16, pct: 100, direction: 'raised' });
  assert.deepEqual(f.change.named_move, f.named_move, 'change.named_move mirrors the top-level named_move');
  assert.equal(f.change.posted_list_moves.length, 1);
  assert.equal(f.change.posted_list_moves[0].venue, 'openrouter');
  assert.equal(f.change.moves.length, 1, 'the existing moves list is unchanged: one output move');
  assert.equal(f.change.moves[0].field, 'output');
  // the headline names venue, field and from -> to
  assert.ok(/OpenRouter raised gpt-4o output from \$8\.00 to \$16\.00 per 1M tokens/.test(f.headline), f.headline);
  assert.ok(f.headline.length <= 280);
  // counts: 1 basket model changed of the compared rows; v51 fields all still present
  assert.equal(f.rows_compared, 3);
  assert.equal(f.change_counts.basket_models_with_posted_list_move, 1);
  assert.equal(f.change_counts.basket_models_with_cheapest_posted_list_move, 0);
  assert.equal(f.change_counts.wording, `1 basket model(s) changed of 3 models compared between ${D1} and ${D2}`);
  assert.equal(f.change.rows_compared, 3);
  assert.equal(f.change.moved_venues_count, 1);
  for (const k of ['coverage', 'skipped', 'power_of_10_guard', 'power_of_10_scan', 'runners', 'pick_rule', 'both_day_rule', 'pricing_rule', 'rows_compared_note', 'card_url']) {
    assert.ok(k in f, `still carries ${k}`);
  }
  assert.ok(f.coverage.sole_source, 'coverage.sole_source (v51) still present');
});

// ── 2. input move on a non-cheapest venue ──
await test('v58 an INPUT move on a posted-list venue that is not the cheapest one (DeepInfra $2 -> $3) is a change pick', () => {
  const prev = snap(D1, BASE);
  const cur = snap(D2, mapRow(BASE, 'gpt-4o', (r) => ({ ...r, d: [3, 8] })));
  const f = findingFor(prev, cur);
  assert.equal(f.pick_kind, 'posted_list_venue_price_move');
  assert.equal(f.pick.slug, 'gpt-4o');
  assert.equal(f.named_move.venue, 'deepinfra');
  assert.equal(f.named_move.field, 'input');
  assert.equal(f.named_move.from, 2);
  assert.equal(f.named_move.to, 3);
  assert.equal(f.named_move.pct, 50);
  assert.ok(/DeepInfra raised gpt-4o input from \$2\.00 to \$3\.00/.test(f.headline), f.headline);
  assert.equal(f.change.cheapest_posted_list_change_kind, 'unchanged');
});

// ── 3. ranking ──
await test('v58 ranking (v59 pool): the largest |pct| posted-list move wins — gpt-4o +100% beats gpt-5 cheapest cut -50%; a cheapest move that IS the biggest keeps pick_kind both_day_venue_cheapest_move', () => {
  const prev = snap(D1, BASE);
  // gpt-4o: OpenRouter output doubled (+100%). gpt-5: Venice (the cheapest) input cut 1 -> 0.5.
  const cur = snap(D2, mapRow(mapRow(BASE, 'gpt-4o', (r) => ({ ...r, o: [2, 16] })), 'gpt-5', (r) => ({ ...r, v: [0.5, 4] })));
  const f = findingFor(prev, cur);
  // v59: one pool across all models, ranked largest |%| first — +100% beats -50%
  assert.equal(f.pick_kind, 'posted_list_venue_price_move', 'v59: the biggest posted-list move is the pick');
  assert.equal(f.pick.slug, 'gpt-4o');
  assert.equal(f.pick_reason, 'posted_list_venue_price_moved_on_both_day_venues');
  assert.equal(f.change_counts.basket_models_with_posted_list_move, 2, 'both changed models count');
  assert.equal(f.change_counts.basket_models_with_cheapest_posted_list_move, 1);
  assert.ok(f.named_move, 'the pick carries named_move');
  assert.equal(f.named_move.venue, 'openrouter');
  assert.equal(f.named_move.field, 'output');
  assert.ok(f.headline.includes('OpenRouter raised gpt-4o output from $8.00 to $16.00'), f.headline);
  // the cheapest move alone (no bigger move elsewhere): pick_kind stays both_day_venue_cheapest_move
  const alone = findingFor(prev, snap(D2, mapRow(BASE, 'gpt-5', (r) => ({ ...r, v: [0.5, 4] }))));
  assert.equal(alone.pick_kind, 'both_day_venue_cheapest_move');
  assert.equal(alone.pick.slug, 'gpt-5');
  assert.equal(alone.pick_reason, 'posted_list_cheapest_price_moved_on_both_day_venues');
  assert.equal(alone.change.moved_venue.venue, 'venice', 'v39 moved_venue is unchanged');
  assert.ok(alone.headline.includes('Venice cut gpt-5 input from $1.00 to $0.50'), alone.headline);

  // two venue-move candidates: the larger |pct| wins (gpt-4o +100% vs gpt-5 OpenRouter input +20%)
  const cur2 = snap(D2, mapRow(mapRow(BASE, 'gpt-4o', (r) => ({ ...r, o: [2, 16] })), 'gpt-5', (r) => ({ ...r, o: [6, 20] })));
  const f2 = findingFor(prev, cur2);
  assert.equal(f2.pick_kind, 'posted_list_venue_price_move');
  assert.equal(f2.pick.slug, 'gpt-4o', '+100% beats +20%');
  // equal pct: the wider input spread, then the basket order
  const candA = { order: 0, spread_max_pct: 10, change: { cheapest_posted_list_change_kind: 'unchanged', moved_venues: [{ venue: 'venice', label: 'Venice', input: { from: 1, to: 2, pct: 100, direction: 'raised' }, output: null }] } };
  const candB = { order: 1, spread_max_pct: 900, change: { cheapest_posted_list_change_kind: 'unchanged', moved_venues: [{ venue: 'openrouter', label: 'OpenRouter', input: { from: 1, to: 2, pct: 100, direction: 'raised' }, output: null }] } };
  const candC = { order: 2, spread_max_pct: 5000, change: { cheapest_posted_list_change_kind: 'unchanged', moved_venues: [] } };
  assert.deepEqual([candC, candA, candB].sort(compareCandidates).map((c) => c.order), [1, 0, 2], 'equal pct: spread first; a model with no move is last whatever its spread');
  // the basket-order tie-break still decides equal keys
  const candD = { order: 0, spread_max_pct: 10, change: { cheapest_posted_list_change_kind: 'unchanged', moved_venues: [] } };
  const candE = { order: 1, spread_max_pct: 10, change: { cheapest_posted_list_change_kind: 'unchanged', moved_venues: [] } };
  assert.deepEqual([candE, candD].sort(compareCandidates).map((c) => c.order), [0, 1]);
});

// ── 4. AntSeed asks and Surplus spot are never a posted-list move ──
await test('v58 an AntSeed seller-ask move and a Surplus SPOT move are never a pick: the day stays quiet (nulls never 0)', () => {
  const prev = snap(D1, BASE.map((r) => (r.s === 'gpt-5' ? { ...r, x: [0.01, 0.02] } : r)));
  // gpt-5: AntSeed ask 0.05 -> 0.025 and Surplus spot 0.01 -> 0.005 move; nothing posted moves
  const cur = snap(D2, BASE.map((r) => (r.s === 'gpt-5' ? { ...r, a: [0.025, 0.2], x: [0.005, 0.02] } : r)));
  const f = findingFor(prev, cur);
  assert.equal(f.pick_kind, FINDING_QUIET_DAY_KIND, 'no posted-list move: the v56 quiet-day gap');
  assert.equal(f.named_move, undefined, 'no named_move on a quiet day');
  assert.equal(f.change, null);
  assert.equal(f.change_counts.basket_models_with_posted_list_move, 0);
  assert.equal(f.change_counts.outside_basket_models_with_posted_list_move, 0);
  // the lower-level helpers agree
  const fp = findingPrices(cur.rows[2]);
  const ch = findingChange(fp, prev.rows[2], D1);
  assert.ok(ch.moved_venues.some((m) => m.venue === 'antseed'), 'the AntSeed ask move is in the raw moved_venues');
  assert.deepEqual(postedListVenueMoves(ch), [], 'but never in the posted-list moves');
  assert.equal(postedListNamedMove(ch), null);
  // a null side is never 0: a venue not listed today is not a move
  const gone = findingChange(findingPrices(row('gpt-5', [1, 4], [5, 20], null, null, [4, 16])), prev.rows[2], D1);
  assert.deepEqual(postedListVenueMoves(gone), [], 'DeepInfra dropped off today: a removed venue is not a posted-list price move');
  assert.deepEqual(gone.venues_removed, ['antseed', 'deepinfra']);
});

// ── 5. the power-of-ten guard ──
await test('v58 the power-of-ten guard: a venue that moved 10^k on BOTH sides is skipped; an output-only 10x move is not guarded and is a pick', () => {
  const prev = snap(D1, BASE);
  const both = snap(D2, mapRow(BASE, 'gpt-4o', (r) => ({ ...r, o: [20, 80] })));
  const fb = findingFor(prev, both);
  assert.equal(fb.power_of_10_guard.skipped_entries, 1);
  assert.ok(fb.skipped.some((s) => s.slug === 'gpt-4o' && s.venue === 'openrouter'));
  assert.notEqual(fb.pick?.slug, 'gpt-4o', 'the guarded candidate is never the pick');
  assert.equal(fb.pick_kind, FINDING_QUIET_DAY_KIND, 'the only posted-list move was guard-skipped: quiet day');
  assert.ok(fb.reasons.includes('all_candidates_skipped_by_power_of_10_guard'), JSON.stringify(fb.reasons));
  // output-only 10x: only one side moved, so the guard (both sides) does not apply
  const outOnly = snap(D2, mapRow(BASE, 'gpt-4o', (r) => ({ ...r, o: [2, 80] })));
  const fo = findingFor(prev, outOnly);
  assert.equal(fo.power_of_10_guard.skipped_entries, 0);
  assert.equal(fo.pick_kind, 'posted_list_venue_price_move');
  assert.equal(fo.named_move.field, 'output');
  assert.equal(fo.named_move.to, 80);
});

// ── 6. outside the basket: the 01-02 live case ──
// gemini-3-8-flash is NOT in POPULAR_BASKET (gemini-3-5-flash and gemini-3-flash-preview are). Its
// OpenRouter OUTPUT doubled 4.125 -> 8.25; kimi-k3 (a basket model) only moved on AntSeed (an ask).
const LIVE_BASE = [
  row('gpt-4o-mini', [2, 8], [2, 8], null, [2, 8], [2, 8]),
  row('kimi-k3', [3.75, 18.75], [0.192, 15.9], [1.2, 6], [2.85, 14.25], [1.5, 7.5]),
  row('gemini-3-8-flash', [1.875, 9.375], [1.65, 4.125], null, null, [1.5, 7.5]),
  row('other-flash', [1, 4], [1.2, 5], null, null, [0.9, 3.6]),
];
await test('v58 the 01-02 live case: no basket model moved, but OpenRouter doubled gemini-3-8-flash output 4.125 -> 8.25 (a NON-basket model) and kimi-k3 moved only on AntSeed: the finding names the OpenRouter doubling, never a quiet day', () => {
  const prev = snap(D1, LIVE_BASE);
  const cur = snap(D2, LIVE_BASE.map((r) => {
    if (r.s === 'gemini-3-8-flash') return { ...r, o: [1.65, 8.25] };
    if (r.s === 'kimi-k3') return { ...r, a: [1.2, 12] }; // AntSeed ask output doubled: NOT a posted-list move
    return r;
  }));
  const f = findingFor(prev, cur);
  assert.equal(f.pick_kind, 'posted_list_venue_price_move', `pick_kind ${f.pick_kind}`);
  assert.equal(f.pick_scope, 'outside_basket');
  assert.equal(f.pick.slug, 'gemini-3-8-flash');
  assert.equal(f.pick.name, 'gemini-3-8-flash');
  assert.deepEqual(f.reasons, []);
  assert.equal(f.quiet_day, undefined);
  assert.equal(f.named_move.venue, 'openrouter');
  assert.equal(f.named_move.field, 'output');
  assert.equal(f.named_move.from, 4.125);
  assert.equal(f.named_move.to, 8.25);
  assert.equal(f.named_move.pct, 100);
  assert.ok(/OpenRouter raised gemini-3-8-flash output from \$4\.13 to \$8\.25|OpenRouter raised gemini-3-8-flash output from \$4\.125 to \$8\.25/.test(f.headline), f.headline);
  // AntSeed is in venues as a seller ask and never named as the move
  assert.notEqual(f.named_move.venue, 'antseed');
  assert.equal(f.venues.find((v) => v.venue === 'antseed').listed, false, 'gemini-3-8-flash is not listed on AntSeed: null, never $0');
  // counts: no basket model moved; one non-basket model did
  assert.equal(f.change_counts.basket_models_with_posted_list_move, 0);
  assert.equal(f.change_counts.outside_basket_models_with_posted_list_move, 1);
  assert.equal(f.change_counts.picked_model_venues_changed, 1);
  assert.equal(f.rows_compared, 4);
  assert.equal(f.change.cheapest_posted_list_change_kind, 'unchanged');
  // the brief on the same pair reports the same model as its biggest posted-list move
  const b = dailyBrief({ cur, prev, finding: f, origin: ORIGIN });
  // the brief also lists AntSeed's seller-ask moves as a venue (kimi-k3 on AntSeed): the finding
  // never names an ask as a posted-list move, that is the one intended difference
  assert.equal(b.counts.changes, 2, 'the brief counts the OpenRouter change and the AntSeed ask change');
  assert.equal(b.by_venue.openrouter, 1);
  assert.equal(b.by_venue.antseed, 1);
  assert.equal(b.top_movers.some((m) => m.slug === 'gemini-3-8-flash' && m.source === 'openrouter' && m.field === 'output'), true, 'the finding pick is a top mover of the brief');
  assert.equal(b.top_movers.some((m) => m.slug === 'kimi-k3' && m.source === 'antseed'), true, 'the AntSeed ask move is a brief mover, not a finding pick');
  assert.equal(b.named_finding.pick.slug, f.pick.slug, 'brief named_finding == finding pick');
  assert.equal(b.named_finding.pick_kind, f.pick_kind);
  assert.deepEqual(b.named_finding.named_move, f.named_move);
  assert.equal(b.quiet_day.used, false);
  assert.equal(/No posted-list price moved/.test(b.headline), false);
  // the brief headline names the day's largest |USD| move over all five sources: here AntSeed's seller-ask
  // doubling on kimi-k3 (+6.00) outranks OpenRouter's (+4.125). That is existing brief behaviour, not a
  // quiet day; the finding names the posted-list one.
  assert.ok(/price changes across 2 models/.test(b.headline), b.headline);
  assert.equal(checkTextAgainstBrief(b, b.text).ok, true);
});

await test('v58 outside the basket: the guard applies, and (v59) the biggest posted-list move wins whichever side of the basket it is on', () => {
  const prev = snap(D1, LIVE_BASE);
  // two non-basket moves: gemini-3-8-flash output +4.125 USD (+100%), other-flash input 1.2 -> 1.56 (+30%, +0.36 USD)
  const two = snap(D2, LIVE_BASE.map((r) => {
    if (r.s === 'gemini-3-8-flash') return { ...r, o: [1.65, 8.25] };
    if (r.s === 'other-flash') return { ...r, o: [1.56, 5] };
    return r;
  }));
  const f2 = findingFor(prev, two);
  assert.equal(f2.pick.slug, 'gemini-3-8-flash', 'the biggest |USD| move leads, as in the brief');
  assert.equal(f2.change_counts.outside_basket_models_with_posted_list_move, 2);
  // a non-basket model that moved 10^k on BOTH sides is guard-skipped and never the pick
  const pow = snap(D2, LIVE_BASE.map((r) => (r.s === 'gemini-3-8-flash' ? { ...r, o: [16.5, 41.25] } : r)));
  const fp = findingFor(prev, pow);
  assert.notEqual(fp.pick?.slug, 'gemini-3-8-flash');
  assert.equal(fp.pick_kind, FINDING_QUIET_DAY_KIND, 'the only posted-list move is a guarded suspect: quiet day');
  assert.equal(fp.change_counts.outside_basket_skipped_by_power_of_10_guard, 1);
  // v59: the bigger outside-basket move (+100%) now wins over the smaller basket move (+12.5%)
  const both = snap(D2, LIVE_BASE.map((r) => {
    if (r.s === 'gemini-3-8-flash') return { ...r, o: [1.65, 8.25] };
    if (r.s === 'gpt-4o-mini') return { ...r, o: [2, 9] };
    return r;
  }));
  const fb = findingFor(prev, both);
  assert.equal(fb.pick.slug, 'gemini-3-8-flash', 'v59: the biggest posted-list move wins, basket or not');
  assert.equal(fb.pick_scope, 'outside_basket');
  assert.equal(fb.named_move.field, 'output');
  // ...and the basket move still wins when it is the bigger one (+12.5% vs a +5% outside move)
  const basketBigger = snap(D2, LIVE_BASE.map((r) => {
    if (r.s === 'other-flash') return { ...r, o: [1.26, 5] };
    if (r.s === 'gpt-4o-mini') return { ...r, o: [2, 9] };
    return r;
  }));
  const fbb = findingFor(prev, basketBigger);
  assert.equal(fbb.pick.slug, 'gpt-4o-mini');
  assert.equal(fbb.pick_scope, 'basket');
  // a model present on one stored day only is never a move
  const added = snap(D2, [...LIVE_BASE, row('brand-new-model', [1, 2], [1, 2])]);
  const fa = findingFor(prev, added);
  assert.equal(fa.pick_kind, FINDING_QUIET_DAY_KIND);
  assert.equal(fa.change_counts.outside_basket_models_with_posted_list_move, 0);
});

// ── 7. a truly quiet day is still quiet ──
await test('v58 a truly quiet day (no posted-list move anywhere, basket or not) still names the v56 quiet-day gap and keeps every v56 field', () => {
  const prev = snap(D1, LIVE_BASE);
  const cur = snap(D2, LIVE_BASE);
  const f = findingFor(prev, cur);
  assert.equal(f.pick_kind, FINDING_QUIET_DAY_KIND);
  assert.equal(f.pick_reason, 'no_price_moved_widest_gap');
  assert.equal(f.pick.slug, 'kimi-k3', 'Kimi K3: OpenRouter $0.192 vs Surplus $1.50 is the widest both-day posted-list gap');
  assert.equal(f.change, null);
  assert.equal(f.pick_scope, undefined);
  assert.equal(f.named_move, undefined);
  assert.ok(f.reasons.includes('quiet_day_fallback'));
  assert.ok(f.reasons.includes('no_both_day_venue_cheapest_move'));
  assert.ok(f.reasons.includes('unchanged'));
  assert.equal(f.change_counts.basket_models_with_posted_list_move, 0);
  assert.equal(f.change_counts.outside_basket_models_with_posted_list_move, 0);
  assert.equal(f.change_counts.wording, `0 basket model(s) changed of 4 models compared between ${D1} and ${D2}`);
  assert.ok(f.headline.startsWith('No posted-list price moved today. Widest gap: kimi-k3'));
  // no earlier stored day: nothing to compare, null never 0
  const alone = dailyFinding([snap(D2, LIVE_BASE)], { origin: ORIGIN });
  assert.equal(alone.pick, null);
  assert.equal(alone.change_counts.outside_basket_models_with_posted_list_move, null);
  assert.deepEqual(alone.reasons, ['no_earlier_stored_day']);
});

// ── 8. worker routes: /api/finding == /api/daily-brief ──
let seq = 0;
const freshWorker = async () => (await import(`../worker/index.js?v58=${++seq}`)).default;
const call = async (worker, env, p) => {
  const waits = [];
  const res = await worker.fetch(new Request('https://app-price-board.example' + p), env, { waitUntil: (x) => { waits.push(x); } });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html/svg/png */ }
  await Promise.all(waits);
  return { res, text, body };
};
const seedPair = (prev, cur) => {
  const db = fakeD1();
  db.rows.set(prev.day, { day: prev.day, json: JSON.stringify(prev), created_at: `${prev.day}T05:00:00.000Z` });
  db.rows.set(cur.day, { day: cur.day, json: JSON.stringify(cur), created_at: `${cur.day}T05:00:00.000Z` });
  return db;
};

await test('v58 worker: GET /api/finding and GET /api/daily-brief on the same stored pair agree on the posted-list change (no quiet-day finding beside a brief that counts changes); /finding and the card name the venue, field and from -> to', async () => {
  stubFetch();
  const worker = await freshWorker();
  const prev = snap(D1, LIVE_BASE);
  const cur = snap(D2, LIVE_BASE.map((r) => (r.s === 'gemini-3-8-flash' ? { ...r, o: [1.65, 8.25] } : r)));
  const env = { DB: seedPair(prev, cur) };
  const find = await call(worker, env, '/api/finding');
  const brief = await call(worker, env, '/api/daily-brief?fresh=1');
  assert.equal(find.res.status, 200);
  assert.equal(brief.res.status, 200);
  const f = find.body;
  const b = brief.body;
  assert.equal(f.pick_kind, 'posted_list_venue_price_move');
  assert.equal(f.pick_scope, 'outside_basket');
  assert.equal(f.pick.slug, 'gemini-3-8-flash');
  assert.equal(f.named_move.venue, 'openrouter');
  assert.ok(b.counts.changes >= 1, 'the brief counts the posted-list change');
  assert.equal(b.top_movers.some((m) => m.slug === f.pick.slug && m.source === f.named_move.venue && m.field === f.named_move.field), true, 'the finding pick is a top mover of the brief');
  assert.equal(b.named_finding.pick_kind, f.pick_kind);
  assert.equal(b.named_finding.pick.slug, f.pick.slug);
  assert.deepEqual(b.named_finding.named_move, f.named_move);
  assert.equal(b.quiet_day.used, false);
  assert.equal(/No posted-list price moved/.test(f.headline), false, 'the finding is not a quiet-day headline beside a brief that moved');
  // the page prints the venue that moved, and the card's change line names it
  const page = await call(worker, env, '/finding');
  assert.equal(page.res.status, 200);
  assert.ok(page.text.includes('OpenRouter'), 'the page names the venue');
  assert.ok(/raised/.test(page.text) && page.text.includes('output'), 'the page names the direction and the field');
  assert.ok(page.text.includes('$8.25'), 'the page prints the new price');
  const chg = findingCardChange(f);
  assert.ok(/^moved vs 2027-01-01: OpenRouter output \$4\.1[23]5? -> \$8\.25/.test(chg.text), chg.text);
  assert.ok(!/undefined|NaN/.test(chg.text));
  const svg = await call(worker, env, '/card/finding.svg');
  assert.equal(svg.res.status, 200);
  assert.ok(svg.text.includes('gemini-3-8-flash'), 'the card titles the picked model');
  assert.ok(!/undefined|NaN/.test(svg.text));
  // MCP daily_finding answers the same JSON
  assert.ok(MCP_TOOLS.find((t) => t.name === 'daily_finding').description.includes('posted_list_venue_price_move'), 'the MCP tool note names the v58 pick kind');
});

await test('v58 findingPageHtml: a venue-move pick prints the venue that moved (even when it was not in the cheapest set) and the heading names it', () => {
  const prev = snap(D1, BASE);
  const cur = snap(D2, mapRow(BASE, 'gpt-4o', (r) => ({ ...r, o: [2, 16] })));
  const f = findingFor(prev, cur);
  const html = findingPageHtml({ f, origin: ORIGIN });
  assert.ok(html.includes('id="change"'));
  assert.ok(html.includes('<b>OpenRouter</b> raised output from $8.00 to $16.00 per 1M tokens'), 'the mover line');
  assert.ok(html.includes('gpt-4o — OpenRouter output price moved'), 'the page title names the move');
  assert.equal(html.includes('no venue moved'), false, 'never "no venue moved" beside a named move');
  assert.ok(!/NaN|undefined/.test(html.replace(/undefined<\/?[^>]*>/g, '')));
});

// ── 9. docs + version wiring ──
await test('v58 wiring: version 60.0.0 everywhere; pick rule names the posted-list venue move key; docs name posted_list_venue_price_move and named_move; npm test runs this file after v57', () => {
  assert.equal(PKG.version, '60.0.0');
  assert.equal(BOARD_VERSION, '60.0.0');
  assert.equal(PREMIUM_VERSION, '60.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '60.0.0');
  assert.equal(REGISTRY_SERVER_JSON.version, '60.0.0');
  assert.ok(PKG.description.startsWith('v60'));
  assert.equal(FINDING_PICK_RULE.rank.length, 4);
  assert.ok(/posted-list venue stored on BOTH days/.test(FINDING_PICK_RULE.rank[1]));
  assert.ok(/posted_list_venue_price_move/.test(FINDING_PICK_RULE.pick));
  const llms = llmsTxt(ORIGIN);
  assert.ok(/posted_list_venue_price_move/.test(llms), 'llms.txt names the v58 pick kind');
  assert.ok(/named_move/.test(llms), 'llms.txt names named_move');
  assert.ok(/posted_list_venue_price_move/.test(SITE_PAGES_SRC) && /named_move/.test(SITE_PAGES_SRC), '/api-docs names the v58 pick kind and named_move');
  assert.ok(/node test\/v57\.test\.mjs && node test\/v58\.test\.mjs/.test(PKG.scripts.test), 'v58 runs right after v57');
});

console.log(`\nv58: ${passed} passed${failed ? `, ${failed} failed` : ''}`);
if (failed) process.exitCode = 1;
