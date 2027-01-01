// test/v40.test.mjs — v40: the venue spread statistics — GET /api/spread, /spread, MCP venue_spread.
// Covers: argument parsing (defaults, bad basis/scope/snapshot/read_at/pairs, the AntSeed pair
// refused in the posted_list scope, the pair alias), the snapshot resolution (no snapshot 503,
// pinned day/read_at 404 with available, default the latest stored day), the per-pair numbers over
// synthetic stored snapshots (counts, ties, median with even and odd counts, mean, the blend
// formula 3 x input + 1 x output, top gaps named), a missing venue price never compared and never
// $0, the Surplus spot ask never used and a free listing never priced, AntSeed excluded from the
// posted_list pairs and labelled ask in ask_included / with_asks, min_venues skipping a pair with a
// reason, the previous-day change on the BOTH-days rule (a venue present on only one day never
// creates a change; no previous day / no overlap is null with a reason, never a fake 0), the
// code-drawn SVG chart, the /spread page (mobile-first, no fetch, embedded JSON), the
// /card/venue-spread.svg and .png card, the worker routes + MCP tool venue_spread + docs wiring.
import assert from 'node:assert/strict';
import {
  SPREAD_VENUES, SPREAD_POSTED_LIST_VENUES, SPREAD_BASIS_IDS, SPREAD_SCOPES, SPREAD_DEFAULT_BASIS,
  SPREAD_DEFAULT_SCOPE, SPREAD_MIN_VENUES_DEFAULT, SPREAD_VENUE_KIND, SPREAD_BLEND_RULE,
  SPREAD_GAP_DEFINITION, SPREAD_SCOPE_NOTE, SPREAD_NOTE,
  parseSpreadArgs, spreadPairKey, spreadBasisMu, resolveSpreadSnapshot, spreadModels,
  spreadComparePair, spreadStatsFromCompared, spreadTopGaps, spreadChangeVsPrevious, spreadStats,
  spreadHeadlineText, spreadChartSvg, spreadPageHtml,
} from '../worker/spread.js';
import { spreadCardDrawList, spreadCardSvg } from '../worker/cards.js';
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

// The synthetic stored days.
//   2026-12-30 (previous): no Surplus rows at all (a venue recorded on one day only), deepinfra on m2 only
//   2026-12-31 (latest):   m1 (all five venues + a spot ask), m2, m3 (new: venice, openrouter,
//                          surplus), m4 (venice only), m5 (free listing)
const PREV = snap('2026-12-30', [
  row('m1', [5, 25], [4, 20], [0.045, 0.18], null, null),
  row('m2', [10, 40], [8, 30], null, [4, 20], null),
  row('m4', [2, 8], [2, 8], null, null, null),
]);
const CUR = snap('2026-12-31', [
  row('m1', [5, 25], [4, 20], [0.045, 0.18], [4, 20], [4, 20], [0.001, 0.004]),
  row('m2', [12, 48], [8, 30], null, [4, 20], [12, 48]),
  row('m3', [2, 8], [2, 8], null, null, [1, 4]),
  row('m4', [7, 28], null, null, null, null),
  row('m5', [0, 0], [0, 0], null, null, [0, 0], null, 1),
]);
const BOTH = [PREV, CUR];
const pairOf = (payload, key) => (payload.pairs ?? []).find((p) => p.pair === key);

// ── 1. argument parsing ──
await test('parseSpreadArgs: defaults (blend, posted_list, min_venues 2, all pairs, latest stored day); the pair alias; bad values are errors', () => {
  assert.deepEqual(SPREAD_BASIS_IDS, ['input', 'output', 'blend']);
  assert.deepEqual(SPREAD_SCOPES, ['posted_list', 'with_asks']);
  assert.equal(SPREAD_DEFAULT_BASIS, 'blend');
  assert.equal(SPREAD_DEFAULT_SCOPE, 'posted_list');
  assert.equal(SPREAD_MIN_VENUES_DEFAULT, 2);
  assert.deepEqual(SPREAD_VENUES, ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus']);
  assert.deepEqual(SPREAD_POSTED_LIST_VENUES, ['venice', 'openrouter', 'deepinfra', 'surplus']);
  assert.equal(SPREAD_VENUE_KIND.antseed, 'ask');
  assert.equal(SPREAD_VENUE_KIND.venice, 'list');

  const d = parseSpreadArgs({});
  assert.equal(d.err, undefined);
  assert.deepEqual(d.ok, { snapshot: null, read_at: null, basis: 'blend', scope: 'posted_list', min_venues: 2, pairs: null });
  // the pair alias and the pairs list normalise to canonical a:b order
  assert.deepEqual(parseSpreadArgs({ pair: 'openrouter:venice' }).ok.pairs, ['venice:openrouter']);
  assert.deepEqual(parseSpreadArgs({ pairs: 'venice:openrouter, surplus:venice' }).ok.pairs, ['venice:openrouter', 'venice:surplus']);
  assert.equal(spreadPairKey('surplus', 'venice'), 'venice:surplus');
  assert.equal(parseSpreadArgs({ basis: 'input' }).ok.basis, 'input');
  assert.equal(parseSpreadArgs({ basis: 'blended' }).ok.basis, 'blend', 'alias');
  assert.equal(parseSpreadArgs({ scope: 'with_asks' }).ok.scope, 'with_asks');
  assert.equal(parseSpreadArgs({ scope: 'ask_included' }).ok.scope, 'with_asks', 'alias');
  assert.equal(parseSpreadArgs({ min_venues: '3' }).ok.min_venues, 3);
  // errors, never silent defaults
  assert.ok(/basis/.test(parseSpreadArgs({ basis: 'median' }).err));
  assert.ok(/scope/.test(parseSpreadArgs({ scope: 'all_venues' }).err));
  assert.ok(/snapshot must be/.test(parseSpreadArgs({ snapshot: '31-12-2026' }).err));
  assert.ok(/read_at must be/.test(parseSpreadArgs({ read_at: 'yesterday' }).err));
  assert.ok(/min_venues/.test(parseSpreadArgs({ min_venues: '0' }).err));
  assert.ok(/min_venues/.test(parseSpreadArgs({ min_venues: 'abc' }).err));
  assert.ok(/not a venue pair/.test(parseSpreadArgs({ pairs: 'venice' }).err));
  assert.ok(/not a venue/.test(parseSpreadArgs({ pairs: 'venice:foo' }).err));
  assert.ok(/with itself/.test(parseSpreadArgs({ pairs: 'venice:venice' }).err));
  // AntSeed is a seller ask: refused in the posted_list scope, allowed in with_asks
  const ask = parseSpreadArgs({ pair: 'venice:antseed' });
  assert.ok(ask.err && /AntSeed/.test(ask.err) && ask.extra.hint === 'scope=with_asks');
  assert.deepEqual(parseSpreadArgs({ pair: 'antseed:venice', scope: 'with_asks' }).ok.pairs, ['venice:antseed']);
});

// ── 2. snapshot resolution ──
await test('resolveSpreadSnapshot: no snapshot is an error (503), a pinned day/read_at that is not stored is 404 with available, default is the latest stored day with its previous day', () => {
  const none = resolveSpreadSnapshot([], {});
  assert.equal(none.status, 503);
  assert.ok(/no snapshot/i.test(none.error));
  const d = resolveSpreadSnapshot(BOTH, {});
  assert.equal(d.snapshot.day, '2026-12-31');
  assert.equal(d.previous.day, '2026-12-30');
  assert.equal(d.stored_days, 2);
  const pinned = resolveSpreadSnapshot(BOTH, { snapshot: '2026-12-30' });
  assert.equal(pinned.snapshot.day, '2026-12-30');
  assert.equal(pinned.previous, null, 'the first stored day has no previous day');
  const byRead = resolveSpreadSnapshot(BOTH, { read_at: '2026-12-31T05:00:00.000Z' });
  assert.equal(byRead.snapshot.day, '2026-12-31');
  const miss = resolveSpreadSnapshot(BOTH, { snapshot: '2026-12-01' });
  assert.equal(miss.status, 404);
  assert.ok(/no stored snapshot for day 2026-12-01/.test(miss.error));
  assert.equal(miss.extra.available.length, 2);
  const missRead = resolveSpreadSnapshot(BOTH, { read_at: '2026-12-01T00:00:00.000Z' });
  assert.equal(missRead.status, 404);
});

// ── 3. the compared matrix: missing price never 0, free rows never priced, the spot ask never used ──
await test('spreadModels: a venue quotes a model only with both input and output priced; a free listing and the Surplus spot ask are never priced; venue counts are per priced row', () => {
  const { models, venueCounts } = spreadModels(CUR.rows, 'input');
  assert.deepEqual(venueCounts, { venice: 4, openrouter: 3, antseed: 1, deepinfra: 2, surplus: 3 });
  assert.deepEqual([...models.keys()].sort(), ['m1', 'm2', 'm3', 'm4']);
  assert.equal(models.get('m4').openrouter, undefined, 'a venue that does not quote the model has no price (never 0)');
  assert.equal(models.get('m1').surplus, 4000000, 'Surplus is priced from p (surplus.lowest falling back to reference), never the spot ask x');
  assert.equal(models.has('m5'), false, 'a free listing is never priced');
  assert.equal(spreadBasisMu({ input_mu: 1000000, output_mu: 2000000 }, 'blend'), 5000000, 'blend = 3 x input + 1 x output');
  assert.equal(spreadBasisMu({ input_mu: null, output_mu: 2000000 }, 'input'), null);
  assert.equal(spreadBasisMu(null, 'input'), null);
});

// ── 4. the pair numbers on the input basis: counts, ties, median (odd and even), mean, top gaps ──
await test('spreadStats (basis=input): per-pair counts, ties, median (odd and even counts), mean and the named top gaps; a model one venue does not quote is not compared; pairs without enough shared models are skipped with a reason', () => {
  const out = spreadStats(BOTH, { basis: 'input' });
  assert.equal(out.error, undefined);
  const p = out.spread;
  assert.equal(p.params.basis, 'input');
  assert.equal(p.params.scope, 'posted_list');
  assert.equal(p.snapshot.day, '2026-12-31');
  assert.equal(p.snapshot.read_at, '2026-12-31T05:00:00.000Z');
  assert.equal(p.snapshot.stored, true);
  assert.ok(p.snapshot.snapshot_url.includes('/api/prices?snapshot=2026-12-31'));
  // every posted-list pair of the snapshot is reported (no AntSeed pair)
  assert.deepEqual(p.pairs.map((x) => x.pair).sort(), ['deepinfra:surplus', 'openrouter:deepinfra', 'openrouter:surplus', 'venice:deepinfra', 'venice:openrouter', 'venice:surplus']);
  assert.ok(p.pairs.every((x) => x.includes_ask === false && x.kind_a === 'list' && x.kind_b === 'list'));

  // venice:openrouter, input: m1 5 vs 4 (-20%), m2 12 vs 8 (-33.3%), m3 2 vs 2 (tie) — odd count
  const vo = pairOf(p, 'venice:openrouter');
  assert.equal(vo.n_models, 3);
  assert.equal(vo.cheaper_a, 0);
  assert.equal(vo.cheaper_b, 2);
  assert.equal(vo.ties, 1);
  assert.equal(vo.cheaper_b_pct, 66.7);
  assert.equal(vo.ties_pct, 33.3);
  assert.equal(vo.median_gap_pct, -20, 'median of [-20, -33.333, 0] is -20');
  assert.equal(vo.mean_gap_pct, -17.8, 'mean of [-20, -33.333, 0]');
  assert.deepEqual(vo.top_gaps.map((g) => g.slug), ['m2', 'm1', 'm3'], 'largest |gap| first');
  assert.deepEqual(vo.top_gaps[0], {
    slug: 'm2', model_url: '/m/m2', a: 'venice', b: 'openrouter',
    a_usd_per_1m: 12, b_usd_per_1m: 8, gap_pct: -33.3, cheaper: 'b', cheaper_venue: 'openrouter',
  });

  // venice:deepinfra, input: m1 5 vs 4 (-20%), m2 12 vs 4 (-66.7%) — m3 is not quoted by DeepInfra,
  // so it is NOT compared; m4 is quoted by Venice only and is not compared either. Even count.
  const vd = pairOf(p, 'venice:deepinfra');
  assert.equal(vd.n_models, 2, 'only the models both venues quote');
  assert.equal(vd.cheaper_a, 0);
  assert.equal(vd.cheaper_b, 2);
  assert.equal(vd.ties, 0);
  assert.equal(vd.median_gap_pct, -43.3, 'median of [-20, -66.667] is their mean, rounded to 1 decimal');
  assert.equal(vd.mean_gap_pct, -43.3);
  assert.ok(vd.top_gaps.every((g) => g.slug === 'm1' || g.slug === 'm2'));
  assert.ok(vd.top_gaps.every((g) => typeof g.a_usd_per_1m === 'number' && typeof g.b_usd_per_1m === 'number'), 'no null price in a compared row');

  // venice:surplus, input: m1 5 vs 4 (-20), m2 12 vs 12 (tie), m3 2 vs 1 (-50)
  const vs = pairOf(p, 'venice:surplus');
  assert.equal(vs.n_models, 3);
  assert.equal(vs.cheaper_a, 0);
  assert.equal(vs.cheaper_b, 2);
  assert.equal(vs.ties, 1);
  assert.equal(vs.median_gap_pct, -20);
  assert.equal(vs.mean_gap_pct, -23.3);

  // openrouter:surplus: m1 tie 0, m2 8 vs 12 (+50: a cheaper), m3 2 vs 1 (-50: b cheaper)
  const os = pairOf(p, 'openrouter:surplus');
  assert.equal(os.cheaper_a, 1);
  assert.equal(os.cheaper_b, 1);
  assert.equal(os.ties, 1);
  assert.equal(os.median_gap_pct, 0, 'median of [-50, 0, 50] is 0');
  assert.equal(os.mean_gap_pct, 0);

  // deepinfra:surplus: m1 tie 0, m2 4 vs 12 (+200)
  const ds = pairOf(p, 'deepinfra:surplus');
  assert.equal(ds.cheaper_a, 1);
  assert.equal(ds.ties, 1);
  assert.equal(ds.median_gap_pct, 100, 'median of [0, 200] is 100');
  assert.equal(ds.mean_gap_pct, 100);

  // sorted by n_models desc, then |median_gap_pct| desc: the headline pair is venice:openrouter
  assert.equal(p.headline_pair.pair, 'venice:openrouter');
  assert.ok(typeof p.headline === 'string' && p.headline.length <= 280);
  assert.ok(/OpenRouter costs less than Venice on 2 of 3 shared models/.test(p.headline), p.headline);
  assert.ok(/median gap 20%/.test(p.headline), p.headline);
  assert.ok(/stored snapshot 2026-12-31/.test(p.headline));
  assert.equal(p.reason, null);

  // coverage block
  assert.equal(p.coverage.snapshot_day, '2026-12-31');
  assert.equal(p.coverage.read_at, '2026-12-31T05:00:00.000Z');
  assert.equal(p.coverage.stored_days, 2);
  assert.equal(p.coverage.previous_stored_day, '2026-12-30');
  assert.equal(p.coverage.priced_rows_in_snapshot, 4);
  assert.equal(p.coverage.free_rows_excluded, 1);
  assert.deepEqual(p.coverage.venues.venice, { models_in_snapshot: 4, kind: 'list' });
  assert.deepEqual(p.coverage.venues.antseed, { models_in_snapshot: 1, kind: 'ask' });
  assert.equal(p.source.fresh_read, false);

  // min_venues: a pair with fewer shared models than min_venues is skipped with a reason, never zeros
  const mv = spreadStats(BOTH, { basis: 'input', min_venues: 3 });
  assert.equal(mv.error, undefined);
  assert.ok(mv.spread.pairs.every((x) => x.n_models >= 3));
  const skipped = mv.spread.pairs_skipped.find((s) => s.pair === 'venice:deepinfra');
  assert.ok(skipped && skipped.n_models === 2 && /min_venues \(3\)/.test(skipped.reason));
  assert.equal(mv.spread.pairs.length, 3);
});

// ── 5. the blend basis: 3 x input + 1 x output, documented ──
await test('spreadStats (default basis=blend): blend = 3 x input + 1 x output; the blend numbers differ from input where the output price differs', () => {
  assert.ok(/3 x input \+ 1 x output/.test(SPREAD_BLEND_RULE));
  const out = spreadStats(BOTH, {});
  assert.equal(out.error, undefined);
  const p = out.spread;
  assert.equal(p.params.basis, 'blend');
  assert.equal(p.basis.id, 'blend');
  assert.equal(p.basis.blend_rule, SPREAD_BLEND_RULE);
  assert.equal(p.basis.gap_definition, SPREAD_GAP_DEFINITION);
  const vo = pairOf(p, 'venice:openrouter');
  // m1: v 40 vs o 32 (-20%), m2: v 84 vs o 54 (-35.714%), m3: 14 vs 14 (tie)
  assert.equal(vo.n_models, 3);
  assert.equal(vo.cheaper_b, 2);
  assert.equal(vo.ties, 1);
  assert.equal(vo.median_gap_pct, -20);
  assert.equal(vo.mean_gap_pct, -18.6);
  assert.deepEqual(vo.top_gaps[0], {
    slug: 'm2', model_url: '/m/m2', a: 'venice', b: 'openrouter',
    a_usd_per_1m: 84, b_usd_per_1m: 54, gap_pct: -35.7, cheaper: 'b', cheaper_venue: 'openrouter',
  });
  // the output basis differs from the input basis
  const o = spreadStats(BOTH, { basis: 'output' });
  const voOut = pairOf(o.spread, 'venice:openrouter');
  // m1: 25 vs 20 (-20), m2: 48 vs 30 (-37.5), m3: 8 vs 8 (tie)
  assert.equal(voOut.median_gap_pct, -20);
  assert.equal(voOut.mean_gap_pct, -19.2);
});

// ── 6. AntSeed: never a posted list price; excluded from the posted_list pairs, labelled ask in ask_included and with_asks ──
await test('AntSeed: excluded from pairs[] in the posted_list scope and labelled kind "ask" in ask_included; scope=with_asks puts AntSeed pairs in pairs[] labelled includes_ask; skipped with a reason below min_venues', () => {
  const posted = spreadStats(BOTH, { basis: 'input' }).spread;
  assert.ok(posted.pairs.every((x) => !x.pair.split(':').includes('antseed')), 'no AntSeed pair in pairs[] of the posted_list scope');
  assert.ok(posted.ask_included && posted.ask_included.scope === 'with_asks');
  assert.ok(/ONE SELLER'S ASK/.test(posted.ask_included.note));
  // min_venues 2 (default): every AntSeed pair has 1 shared model (m1) -> skipped with a reason
  assert.equal(posted.ask_included.pairs.length, 0);
  assert.equal(posted.ask_included.pairs_skipped.length, 4);
  assert.ok(posted.ask_included.pairs_skipped.every((s) => s.n_models === 1 && /min_venues/.test(s.reason)));

  // min_venues 1: the AntSeed pairs are computed and labelled ask, never a list price
  const a1 = spreadStats(BOTH, { basis: 'input', min_venues: 1 }).spread;
  const asks = a1.ask_included.pairs;
  // canonical pair order is the board venue order, so AntSeed is the a of antseed:deepinfra /
  // antseed:surplus and the b of venice:antseed / openrouter:antseed
  assert.deepEqual(asks.map((x) => x.pair).sort(), ['antseed:deepinfra', 'antseed:surplus', 'openrouter:antseed', 'venice:antseed']);
  for (const x of asks) {
    assert.equal(x.includes_ask, true);
    const askSide = x.a === 'antseed' ? 'kind_a' : 'kind_b';
    const listSide = x.a === 'antseed' ? 'kind_b' : 'kind_a';
    assert.equal(x[askSide], 'ask', 'the AntSeed side of the pair is labelled ask');
    assert.equal(x[listSide], 'list');
    assert.equal(x.scope, 'with_asks');
    assert.equal(x.n_models, 1);
  }
  const va = asks.find((x) => x.pair === 'venice:antseed');
  // venice 5 vs antseed ask 0.045: gap = (0.045 - 5) / 5 * 100 = -99.1
  assert.equal(va.median_gap_pct, -99.1);
  assert.equal(va.top_gaps[0].cheaper_venue, 'antseed');
  assert.equal(va.top_gaps[0].a_usd_per_1m, 5);
  assert.equal(va.top_gaps[0].b_usd_per_1m, 0.045);

  // scope=with_asks: the AntSeed pairs are in pairs[] (labelled ask), the posted-list pairs stay list/list
  const w = spreadStats(BOTH, { basis: 'input', scope: 'with_asks', min_venues: 1 }).spread;
  assert.equal(w.params.scope, 'with_asks');
  assert.equal(w.ask_included, null, 'the AntSeed pairs are already in pairs[]');
  assert.equal(w.pairs.filter((x) => x.includes_ask).length, 4);
  assert.ok(w.pairs.filter((x) => !x.includes_ask).every((x) => x.kind_a === 'list' && x.kind_b === 'list'));
  assert.deepEqual(w.scope.venues, SPREAD_VENUES);
  // the default pairs list in with_asks still omits AntSeed pairs below min_venues (default 2)
  const w2 = spreadStats(BOTH, { basis: 'input', scope: 'with_asks' }).spread;
  assert.ok(w2.pairs.every((x) => !x.includes_ask));
  assert.equal(w2.pairs_skipped.filter((s) => s.pair.includes('antseed')).length, 4);
  // an explicit AntSeed pair in with_asks
  const one = spreadStats(BOTH, { basis: 'input', scope: 'with_asks', pairs: 'venice:antseed', min_venues: 1 }).spread;
  assert.equal(one.pairs.length, 1);
  assert.equal(one.pairs[0].pair, 'venice:antseed');
  assert.equal(one.pairs[0].includes_ask, true);
});

// ── 7. the previous-day change: the both-days rule ──
await test('change_vs_previous_day: only models compared for the pair on BOTH stored days count; a venue recorded on one day only never creates a change (null with a reason); deltas are computed on the overlap', () => {
  const p = spreadStats(BOTH, { basis: 'input' }).spread;
  // venice:openrouter: both days quote m1 and m2; m3 is today only, m4 previous only
  const vo = pairOf(p, 'venice:openrouter');
  const c = vo.change_vs_previous_day;
  assert.equal(c.previous_day, '2026-12-30');
  assert.equal(c.previous_read_at, '2026-12-30T05:00:00.000Z');
  assert.equal(c.overlap_models, 2);
  assert.equal(c.models_only_today, 1, 'm3 is compared today only');
  assert.equal(c.models_only_previous, 1, 'm4 is compared on the previous day only');
  // current on the overlap (m1 -20, m2 -33.333): median -26.7, mean -26.7
  assert.deepEqual(c.current, { cheaper_a: 0, cheaper_b: 2, ties: 0, median_gap_pct: -26.7, mean_gap_pct: -26.7 });
  // previous on the overlap (m1 -20, m2 -20): median -20
  assert.deepEqual(c.previous, { cheaper_a: 0, cheaper_b: 2, ties: 0, median_gap_pct: -20, mean_gap_pct: -20 });
  assert.deepEqual(c.delta, { cheaper_a: 0, cheaper_b: 0, ties: 0, median_gap_pct: -6.7, mean_gap_pct: -6.7 });
  assert.ok(/both-days rule/.test(c.note));

  // venice:deepinfra: DeepInfra quotes only m2 on the previous day, so the overlap is m2 alone
  const vd = pairOf(p, 'venice:deepinfra');
  const cd = vd.change_vs_previous_day;
  assert.equal(cd.overlap_models, 1);
  assert.equal(cd.models_only_today, 1, 'm1 is compared today only (DeepInfra had no price for it on 12-30)');
  assert.equal(cd.models_only_previous, 0);
  assert.equal(cd.previous.median_gap_pct, -60, '12-30 m2: venice 10 vs deepinfra 4');
  assert.equal(cd.current.median_gap_pct, -66.7, '12-31 m2: venice 12 vs deepinfra 4');
  assert.equal(cd.delta.median_gap_pct, -6.7);

  // venice:surplus: Surplus has NO rows on the previous day -> no overlap, null with a reason, never a fake 0
  const vs = pairOf(p, 'venice:surplus');
  const cs = vs.change_vs_previous_day;
  assert.equal(cs.previous_day, '2026-12-30');
  assert.equal(cs.overlap_models, 0);
  assert.equal(cs.current, undefined, 'no current block when there is no overlap');
  assert.equal(cs.previous, undefined);
  assert.equal(cs.delta, undefined);
  assert.ok(typeof cs.reason === 'string' && /both stored days/.test(cs.reason), cs.reason);
  assert.equal(cs.models_only_today, 3);

  // the first stored day has no previous day -> null with a reason, never zeros
  const first = spreadStats([PREV], { basis: 'input' }).spread;
  const cf = pairOf(first, 'venice:openrouter').change_vs_previous_day;
  assert.equal(cf.previous_day, null);
  assert.equal(cf.delta, undefined);
  assert.ok(/no earlier stored day/.test(cf.reason));
  assert.equal(first.coverage.previous_stored_day, null);

  // a pinned previous day: the change compares 12-30 against the day before it (none stored)
  const pinned = spreadStats(BOTH, { basis: 'input', snapshot: '2026-12-30' }).spread;
  assert.equal(pinned.snapshot.day, '2026-12-30');
  assert.equal(pairOf(pinned, 'venice:openrouter').change_vs_previous_day.previous_day, null);
});

// ── 8. median: even and odd counts, empty ──
await test('spreadStatsFromCompared: median with an odd count, an even count (mean of the two middle values), ties and null for an empty set', () => {
  const cmp = (gaps) => gaps.map((g, i) => ({ slug: `m${i}`, a_mu: 1000000, b_mu: 1000000 * (1 + g / 100), gap: g, cheaper: g < 0 ? 'b' : g > 0 ? 'a' : 'tie' }));
  assert.equal(spreadStatsFromCompared(cmp([0, 10, 100])).median_gap_pct, 10, 'odd count: the middle value');
  assert.equal(spreadStatsFromCompared(cmp([0, 10, 20, 30])).median_gap_pct, 15, 'even count: the mean of the two middle values');
  assert.equal(spreadStatsFromCompared(cmp([-10, -30, -20, -40])).median_gap_pct, -25);
  assert.equal(spreadStatsFromCompared(cmp([-5, 5])).median_gap_pct, 0);
  assert.equal(spreadStatsFromCompared(cmp([7])).median_gap_pct, 7);
  const e = spreadStatsFromCompared([]);
  assert.equal(e.n_models, 0);
  assert.equal(e.median_gap_pct, null, 'never 0 for an empty set');
  assert.equal(e.mean_gap_pct, null);
  assert.equal(e.cheaper_a_pct, null);
  assert.equal(e.ties, 0);
  // top gaps: at most 5, largest |gap| first, ties broken by slug
  const many = Array.from({ length: 8 }, (_, i) => ({ slug: `s${7 - i}`, a_mu: 1000000, b_mu: 2000000, gap: i * 10, cheaper: 'a' }));
  const top = spreadTopGaps(many, 'venice', 'openrouter');
  assert.equal(top.length, 5);
  assert.deepEqual(top.map((g) => g.gap_pct), [70, 60, 50, 40, 30]);
  assert.equal(top[0].cheaper_venue, 'venice');
  const tied = spreadTopGaps([{ slug: 'b', a_mu: 1000000, b_mu: 1000000, gap: 0, cheaper: 'tie' }, { slug: 'a', a_mu: 1000000, b_mu: 1000000, gap: 0, cheaper: 'tie' }], 'venice', 'openrouter');
  assert.deepEqual(tied.map((g) => g.slug), ['a', 'b']);
  assert.equal(tied[0].cheaper_venue, null);
});

// ── 9. errors: no snapshot 503, bad argument 400, empty rows 503 — never zeros ──
await test('spreadStats errors: no stored snapshot is 503, a bad argument 400, a snapshot with no rows 503, an unknown day 404 — never a payload of zeros', () => {
  const none = spreadStats([], {});
  assert.equal(none.status, 503);
  assert.ok(/no snapshot/.test(none.error));
  assert.equal(none.spread, undefined);
  const bad = spreadStats(BOTH, { basis: 'nope' });
  assert.equal(bad.status, 400);
  const empty = spreadStats([{ day: '2026-12-31', fetched_at: '2026-12-31T05:00:00.000Z', rows: [] }], {});
  assert.equal(empty.status, 503);
  assert.ok(/no rows/.test(empty.error));
  const unk = spreadStats(BOTH, { snapshot: '2020-01-01' });
  assert.equal(unk.status, 404);
  // a snapshot with a single venue: no pair, an honest reason, never a zero pair
  const oneVenue = spreadStats([snap('2026-12-31', [row('m1', [5, 25], null, null, null, null)])], {});
  assert.equal(oneVenue.error, undefined);
  assert.deepEqual(oneVenue.spread.pairs, []);
  assert.equal(oneVenue.spread.headline_pair, null);
  assert.equal(oneVenue.spread.headline, null);
  assert.ok(/no pair/.test(oneVenue.spread.reason));
});

// ── 10. headline text ──
await test('spreadHeadlineText: names the cheaper venue, the counts, the median gap and the scope; a tie-only pair says the prices match; never longer than 280 chars', () => {
  const p = spreadStats(BOTH, { basis: 'input' }).spread;
  const t = spreadHeadlineText(pairOf(p, 'venice:openrouter'), { basis: 'input', scope: 'posted_list', day: '2026-12-31' });
  assert.ok(t.startsWith('OpenRouter costs less than Venice on 2 of 3 shared models'), t);
  assert.ok(t.includes('1 tied'));
  assert.ok(t.includes('median gap 20%'));
  assert.ok(t.includes('posted list prices'));
  const same = spreadHeadlineText({ a: 'venice', b: 'openrouter', a_label: 'Venice', b_label: 'OpenRouter', n_models: 4, cheaper_a: 0, cheaper_b: 0, ties: 4, median_gap_pct: 0 }, { basis: 'blend', scope: 'with_asks', day: '2026-12-31' });
  assert.ok(/post the same price on all 4 shared models/.test(same), same);
  assert.ok(/AntSeed ask included/.test(same));
  const split = spreadHeadlineText({ a: 'venice', b: 'openrouter', a_label: 'Venice', b_label: 'OpenRouter', n_models: 6, cheaper_a: 2, cheaper_b: 2, ties: 2, median_gap_pct: 5 }, {});
  assert.ok(/each cost less on 2 of 6 shared models/.test(split), split);
  assert.ok(split.length <= 280);
  assert.equal(spreadHeadlineText(null, {}), null);
});

// ── 11. the code-drawn chart ──
await test('spreadChartSvg: one diverging bar per pair in the cheaper venue colour, the signed median printed, an empty list returns "" (never a zero bar)', () => {
  const p = spreadStats(BOTH, { basis: 'input' }).spread;
  const svg = spreadChartSvg(p.pairs);
  assert.ok(svg.startsWith('<svg') && svg.includes('viewBox="0 0 640 '), 'inline svg with a viewBox');
  assert.ok(svg.includes('Venice / OpenRouter') && svg.includes('DeepInfra / Surplus'));
  assert.ok(svg.includes('-20%') && svg.includes('+100%'), 'the signed median of each pair is printed');
  assert.ok(svg.includes('#ec4899'), 'the deepinfra colour on the positive side of deepinfra:surplus (deepinfra cheaper)');
  assert.ok(svg.includes('#3b82f6'), 'the openrouter colour where openrouter is cheaper');
  assert.ok(!/NaN|undefined/.test(svg));
  assert.equal(spreadChartSvg([]), '');
  assert.equal(spreadChartSvg(null), '');
  assert.equal(spreadChartSvg([{ pair: 'venice:openrouter', a: 'venice', b: 'openrouter', n_models: 0, median_gap_pct: null }]), '', 'no compared model -> no bar, never 0');
});

// ── 12. the /spread page ──
await test('spreadPageHtml: mobile-first, self-contained (no fetch, no external script), the headline, the chart, the pair table, the top gaps, the AntSeed ask section, the how-to-read block and the embedded JSON', () => {
  const p = spreadStats(BOTH, { basis: 'input', min_venues: 1 }, { origin: 'https://x.example', generatedAt: '2026-12-31T06:00:00.000Z' }).spread;
  const html = spreadPageHtml({ payload: p, origin: 'https://x.example', fetchedAt: '2026-12-31T06:00:00.000Z' });
  assert.ok(html.startsWith('<!doctype html>'));
  for (const s of ['name="viewport"', 'id="spread-summary"', 'id="spread-headline"', 'id="spread-chart"', 'id="spread-table"', 'id="spread-top-gaps"', 'id="spread-asks"', 'id="spread-how"', 'id="spread-docs"', 'id="spread-data"', 'id="spread-api-link"', '/card/venue-spread.svg', 'venue_spread', 'AntSeed', 'ask_included', 'blend = 3 × input + 1 × output', 'How to read this', 'posted list prices only']) {
    assert.ok(html.includes(s), `page has ${s}`);
  }
  assert.ok(html.includes('<svg'), 'the inline code-drawn chart');
  assert.ok(html.includes('OpenRouter costs less than Venice on 2 of 3 shared models'), 'the headline is printed');
  // the embedded blob is valid JSON and is the same payload
  const m = /<script type="application\/json" id="spread-data">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m, 'embedded JSON blob');
  const parsed = JSON.parse(m[1]);
  assert.equal(parsed.headline_pair.pair, p.headline_pair.pair);
  assert.equal(parsed.pairs.length, p.pairs.length);
  assert.ok(!/\bfetch\s*\(/.test(html), 'no fetch in the page');
  assert.ok(!/<script[^>]+src=/.test(html), 'no external script');
  assert.ok(!/<link[^>]+rel="stylesheet"/.test(html), 'no external stylesheet');
  assert.ok(!/NaN|undefined/.test(html), 'prints no NaN or undefined');
  // the unavailable panel, never a table of zeros
  const errHtml = spreadPageHtml({ payload: null, error: { error: 'no snapshot: none stored', status: 503 }, origin: 'https://x.example' });
  assert.ok(errHtml.includes('id="unavailable"'));
  assert.ok(errHtml.includes('no snapshot: none stored'));
  assert.ok(!errHtml.includes('id="spread-table"'));
});

// ── 13. the card ──
await test('spreadCardDrawList / spreadCardSvg: the headline pair\'s number in one line, the next pairs, and an honest "no pair" card (never a made-up 0)', () => {
  const p = spreadStats(BOTH, { basis: 'input' }).spread;
  const list = spreadCardDrawList(p, { at: '2026-12-31T05:00:00.000Z' });
  assert.equal(list.width, 1200);
  assert.equal(list.height, 630);
  const texts = list.items.filter((i) => i.t === 'text').map((i) => i.text).join(' | ');
  assert.ok(texts.includes('OpenRouter cheaper on 2 of 3 shared models'), texts);
  assert.ok(/median gap 20%/.test(texts), texts);
  assert.ok(/Venice is a, OpenRouter is b/.test(texts), texts);
  assert.ok(/gap = \(b - a\) \/ a/.test(texts), texts);
  assert.ok(texts.includes('Venice vs DeepInfra'), 'the next pairs are listed');
  const svg = spreadCardSvg(p, { at: '2026-12-31T05:00:00.000Z' });
  assert.ok(svg.startsWith('<svg') && svg.includes('Venue spread'));
  assert.ok(!/NaN|undefined/.test(svg));
  const none = spreadCardDrawList({ headline_pair: null, reason: 'no venue pair on this snapshot', params: { basis: 'blend', scope: 'posted_list' } });
  const noneText = none.items.filter((i) => i.t === 'text').map((i) => i.text).join(' | ');
  assert.ok(noneText.includes('no venue pair on this snapshot'), noneText);
  assert.ok(!noneText.includes('costs less on'), 'never a made-up headline');
});

// ── 14. the worker routes ──
const ORIGIN = 'https://app-price-board.example';
const calls = stubFetch();
const worker = (await import('../worker/index.js?t=v40')).default;
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const get = async (p, opts = {}, e = { DB: fakeD1() }) => {
  const res = await worker.fetch(new Request(ORIGIN + p, opts), e, ctx);
  const buf = await res.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const text = (res.headers.get('content-type') ?? '').includes('image/png') ? '' : new TextDecoder().decode(bytes);
  let body = null;
  try { body = JSON.parse(text); } catch { /* html or png */ }
  return { status: res.status, ct: res.headers.get('content-type') ?? '', text, body, bytes, res };
};
const seed = (db) => {
  for (const s of BOTH) db.rows.set(s.day, { day: s.day, json: JSON.stringify(s), created_at: s.fetched_at });
  return db;
};
const env = { DB: seed(fakeD1()) };
const mcpPost = async (body, e = env) => {
  const res = await worker.fetch(new Request(ORIGIN + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), e, ctx);
  return { status: res.status, json: await res.json() };
};

await test('worker: GET /api/spread returns the v40 payload from the stored snapshots and makes NO upstream source call; args work; 503 with no snapshot; 404 for an unknown day; 400 for a bad argument', async () => {
  const before = calls.length;
  const r = await get('/api/spread?basis=input', {}, env);
  assert.equal(r.status, 200);
  assert.equal(calls.length, before, 'the spread read made no upstream source call');
  const b = r.body;
  for (const k of ['fetched_at', 'params', 'basis', 'scope', 'pricing_rule', 'snapshot', 'coverage', 'pairs', 'pairs_skipped', 'ask_included', 'headline_pair', 'headline', 'reason', 'source', 'note']) {
    assert.ok(k in b, `top-level ${k}`);
  }
  assert.equal(b.params.basis, 'input');
  assert.equal(b.params.scope, 'posted_list');
  assert.equal(b.params.min_venues, 2);
  assert.equal(b.snapshot.day, '2026-12-31');
  assert.equal(b.headline_pair.pair, 'venice:openrouter');
  assert.equal(b.pairs.length, 6);
  assert.equal(b.source.fresh_read, false);
  assert.ok(/spread_pairs/.test(JSON.stringify(Object.keys(b.pricing_rule))));
  // default: basis blend, scope posted_list, the latest stored day
  const dflt = await get('/api/spread', {}, env);
  assert.equal(dflt.status, 200);
  assert.equal(dflt.body.params.basis, 'blend');
  assert.equal(dflt.body.snapshot.day, '2026-12-31');
  // a pair filter and a pinned day
  const one = await get('/api/spread?basis=input&pairs=venice:openrouter', {}, env);
  assert.equal(one.body.pairs.length, 1);
  assert.equal(one.body.pairs[0].pair, 'venice:openrouter');
  const pin = await get('/api/spread?basis=input&snapshot=2026-12-30', {}, env);
  assert.equal(pin.status, 200);
  assert.equal(pin.body.snapshot.day, '2026-12-30');
  assert.equal(pin.body.coverage.previous_stored_day, null);
  // scope=with_asks + min_venues=1: the AntSeed pairs are in pairs[] labelled ask
  const asks = await get('/api/spread?basis=input&scope=with_asks&min_venues=1', {}, env);
  assert.equal(asks.status, 200);
  assert.ok(asks.body.pairs.some((x) => x.includes_ask && x.kind_b === 'ask'));
  // errors, never zeros
  const bad = await get('/api/spread?basis=nope', {}, env);
  assert.equal(bad.status, 400);
  assert.ok(/basis/.test(bad.body.error));
  assert.equal(bad.body.pairs, undefined);
  const askPair = await get('/api/spread?pair=venice:antseed', {}, env);
  assert.equal(askPair.status, 400);
  assert.ok(/AntSeed/.test(askPair.body.error));
  const miss = await get('/api/spread?snapshot=2020-01-01', {}, env);
  assert.equal(miss.status, 404);
  assert.ok(Array.isArray(miss.body.available));
  const empty = await get('/api/spread', {}, { DB: fakeD1() });
  assert.equal(empty.status, 503);
  assert.equal(empty.body.unavailable, true);
  assert.ok(/no snapshot/i.test(empty.body.error));
  assert.equal(empty.body.pairs, undefined);
  assert.equal(calls.length, before, 'still no upstream source call');
});

await test('worker: GET /spread renders the page from the stored snapshot; with no snapshot it renders the unavailable panel; /card/venue-spread.svg is an SVG and .png a PNG', async () => {
  const pg = await get('/spread?basis=input', { headers: { accept: 'text/html' } }, env);
  assert.equal(pg.status, 200);
  assert.ok(pg.ct.includes('text/html'));
  for (const s of ['id="spread-headline"', 'id="spread-table"', 'id="spread-data"', '<svg', 'venue_spread', '/api/spread?']) {
    assert.ok(pg.text.includes(s), `page has ${s}`);
  }
  const empty = await get('/spread', { headers: { accept: 'text/html' } }, { DB: fakeD1() });
  assert.equal(empty.status, 200);
  assert.ok(empty.ct.includes('text/html'));
  assert.ok(empty.text.includes('id="unavailable"'));
  assert.ok(!empty.text.includes('id="spread-table"'));
  const svg = await get('/card/venue-spread.svg?basis=input', {}, env);
  assert.equal(svg.status, 200);
  assert.ok(svg.ct.includes('image/svg+xml'));
  assert.ok(svg.text.startsWith('<svg') && svg.text.includes('Venue spread'));
  assert.ok(svg.text.includes('OpenRouter cheaper on 2 of 3 shared models'), 'the card carries the headline number');
  const png = await get('/card/venue-spread.png?basis=input', {}, env);
  assert.equal(png.status, 200);
  assert.ok(png.ct.includes('image/png'));
  assert.deepEqual(Array.from(png.bytes.slice(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10], 'PNG signature');
  const noSnap = await get('/card/venue-spread.svg', {}, { DB: fakeD1() });
  assert.equal(noSnap.status, 503);
});

// ── 15. MCP ──
await test('MCP: tools/list lists venue_spread (11 tools) with pair, pairs, basis, scope, snapshot, read_at and min_venues; tools/call venue_spread answers the v40 payload; a bad argument is an honest tool error', async () => {
  const list = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tools = list.json.result.tools;
  assert.equal(tools.length, 11);
  const tool = tools.find((t) => t.name === 'venue_spread');
  assert.ok(tool, 'venue_spread is listed');
  for (const k of ['pair', 'pairs', 'basis', 'scope', 'snapshot', 'read_at', 'min_venues']) {
    assert.ok(k in tool.inputSchema.properties, `venue_spread has ${k}`);
  }
  assert.deepEqual(tool.inputSchema.properties.basis.enum, ['input', 'output', 'blend']);
  assert.deepEqual(tool.inputSchema.properties.scope.enum, ['posted_list', 'with_asks']);
  assert.ok(/ask_included/.test(tool.description) && /both-days rule/.test(tool.description), 'the description names ask_included and the both-days rule');
  const before = calls.length;
  // v41: pinned to the fixture's stored day so the answer does not depend on today's date
  const call = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'venue_spread', arguments: { pair: 'venice:openrouter', basis: 'input', snapshot: '2026-12-31' } } });
  assert.equal(call.json.result.isError, undefined);
  const p = JSON.parse(call.json.result.content[0].text);
  assert.equal(p.params.basis, 'input');
  assert.equal(p.params.pairs[0], 'venice:openrouter');
  assert.equal(p.pairs.length, 1);
  assert.equal(p.pairs[0].n_models, 3);
  assert.equal(p.pairs[0].median_gap_pct, -20);
  assert.equal(p.snapshot.day, '2026-12-31');
  assert.equal(p.source.fresh_read, false);
  assert.equal(calls.length, before, 'the MCP spread tool made no upstream source call');
  // a bad argument is a tool error, never zeros
  const bad = await mcpPost({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'venue_spread', arguments: { basis: 'nope' } } });
  assert.equal(bad.json.result.isError, true);
  assert.ok(/basis/.test(bad.json.result.content[0].text));
  // a day that is not stored is a tool error, never zeros (the /mcp route stores today's snapshot
  // first, like every other route, so an empty D1 is not the no-snapshot case here)
  const none = await mcpPost({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'venue_spread', arguments: { snapshot: '2020-01-01' } } }, env);
  assert.equal(none.json.result.isError, true);
  assert.ok(/no stored snapshot for day 2020-01-01/.test(none.json.result.content[0].text));
});

// ── 16. docs wiring ──
await test('docs wiring: version 42.0.0 in package.json / BOARD_VERSION / the server card; nav, /api-docs, /llms.txt, /sitemap.xml, /mcp and the 404 endpoint list name /api/spread, /spread, venue_spread and the card', async () => {
  assert.equal(PKG.version, '42.0.0');
  assert.equal(BOARD_VERSION, '42.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '42.0.0');
  assert.ok(MCP_TOOLS.some((t) => t.name === 'venue_spread'));
  const docs = await get('/api-docs', { headers: { accept: 'text/html' } }, env);
  assert.equal(docs.status, 200);
  for (const s of ['/api/spread', '/spread', 'venue_spread', 'ask_included', 'change_vs_previous_day', 'blend = 3 × input + 1 × output', 'min_venues', '/card/venue-spread.svg']) {
    assert.ok(docs.text.includes(s), `/api-docs has ${s}`);
  }
  const llms = await get('/llms.txt', {}, env);
  assert.equal(llms.status, 200);
  for (const s of ['/api/spread?', '/spread?', 'venue_spread {pair?, pairs?, basis?, scope?, snapshot?, read_at?, min_venues?}', 'ask_included', '/card/venue-spread.png']) {
    assert.ok(llms.text.includes(s), `llms.txt has ${s}`);
  }
  const map = await get('/sitemap.xml', {}, env);
  assert.equal(map.status, 200);
  assert.ok(/\/spread<\/loc>/.test(map.text), 'sitemap lists /spread');
  const home = await get('/', { headers: { accept: 'text/html' } }, env);
  assert.equal(home.status, 200);
  assert.ok(home.text.includes('href="/spread"'), 'the nav links /spread');
  assert.ok(home.text.includes('11 tools') && home.text.includes('venue_spread'), 'the landing page names 11 tools including venue_spread');
  const mcpPage = await get('/mcp', { headers: { accept: 'text/html' } }, env);
  assert.equal(mcpPage.status, 200);
  assert.ok(mcpPage.text.includes('venue_spread'));
  assert.ok(mcpPage.text.includes('Tools (11)'));
  const nf = await get('/api/nope-nope', {}, env);
  assert.equal(nf.status, 404);
  assert.ok(nf.body.endpoints.includes('/spread'));
  assert.ok(nf.body.endpoints.some((e) => e.startsWith('/api/spread')));
  assert.ok(nf.body.endpoints.includes('/card/venue-spread.png'));
  assert.ok(SPREAD_SCOPE_NOTE.posted_list.includes('ONE SELLER\'S ASK'));
  assert.ok(SPREAD_NOTE.includes('ask_included'));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
