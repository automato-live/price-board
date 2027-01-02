// node test/stats.test.mjs — the v3 on-chain inference stats and the stat-card SVG generator.
// No network: fixtures mirror the real antseedstats.com summary/sellers shapes seen on 2026-12-28.

import assert from 'node:assert/strict';
import {
  parseAntSeedSummary, parseAntSeedSellers, antseedTopSellers, biggestGaps, sourceWins,
  diemTrend, antseedTrend, historySparks, surplusStats, inferenceStats, cacheSavings, fmtNum, fmtUsd,
  gapHistogram, antseedConcentration, surplusSpotStats, GAP_BUCKETS,
  priceIndex, mergePriceIndex, indexDelta, biggestMovers,
  priceChanges, sourcePresence, dayChanges, CHANGE_SOURCES,
  matchedFreshness, matchedFreshnessList,
} from '../worker/stats.js';
import {
  gapHistogramSvg, sourceWinsSvg, sellersBarSvg, diemLineSvg, indexHistorySvg,
  badgeSvg, modelBadge, siteBadge, badgeSnippets, badgePrice, truncate,
} from '../worker/charts.js';
import { sitemapXml } from '../worker/lib.js';
import { changesPageHtml } from '../worker/changes-page.js';
import { statsPageHtml } from '../worker/stats-page.js';
import { CARD_NAMES, statCardSvg, cardsIndexHtml, matchedSplit, matchedSplitLine } from '../worker/cards.js';

let passed = 0;
const test = (name, fn) => {
  try {
    fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    console.error(`FAIL ${name}\n     ${e.message}`);
    process.exitCode = 1;
  }
};

const SUMMARY = {
  data: {
    lifetime: { settled_usd: '869493.03', fees_usd: '34692.95', settles: 1328558, buyers: 2742, sellers: 375, tokens_in: 2585143461390, tokens_out: 47351414576, requests: 56386870 },
    active_users: { total: 53530, buyers: 53078, sellers: 375, diem_stakers: 77 },
    tokens_consumed: { total: 3147598404254, paid: 2632494875966, free: 515103528288 },
    run_rate: { settled_7d_usd: '157516.81', week_over_week_pct: 29.12247313751486, growth_4w: 4.497684256638787 },
    savings_vs_openrouter: { saved_usd: '468197.94', paid_usd: '342030.96', list_usd: '810228.89' },
    windows: {
      '24h': { settled_usd: '11739.19', settles: 17877, buyers: 433, sellers: 86 },
      '7d': { settled_usd: '156042.89', settles: 162275, buyers: 786, sellers: 127 },
      '30d': { settled_usd: '419627.01', settles: 477204, buyers: 1315, sellers: 172 },
    },
    paid_usage_24h: { requests: 869863, tokens: 74881081813, models: 331 },
    epoch: { number: 37, ends_ts: 1798710861 },
  },
  meta: { as_of_ts: 1798443910, as_of_block: 76267467 },
};

const SELLERS = {
  data: {
    total: 375,
    sellers: [
      { address: '0x983e9de990b9ac8d36d373db5d0b49a4d7f7d826', name: 'GesundAI', revenue_usd: '227781.38', revenue_24h_usd: '6703.33', revenue_7d_usd: '87972.57', revenue_30d_usd: '193599.83', models: 7, settles: 238262, requests: 3952392, reputation: 100, organic: true, verified: true, live: true },
      { address: '0xfc36cdd13d21335bc8e10eed79583754d2e48842', name: 'Inspectant', revenue_usd: '64439.91', revenue_24h_usd: '2328.50', revenue_7d_usd: '21460.07', revenue_30d_usd: '49295.44', models: 47, settles: 75435, requests: 2294746, reputation: 87.93526095288394, organic: false, verified: true, live: true },
      { address: '0x0', name: 'Tiny', revenue_usd: '10', revenue_24h_usd: '1', revenue_7d_usd: '5', models: 1, reputation: 50, organic: false, verified: false, live: false },
    ],
  },
  meta: { as_of_ts: 1798443910 },
};

const mkRow = (slug, source, blend, priceySource, priceyBlend, gap) => ({
  slug, key: slug.replace(/-/g, ''), name: slug.toUpperCase(), matched: true, free: false,
  cheapest: { source, blend, input: 1, output: 2 },
  priciest: { source: priceySource, blend: priceyBlend, input: 9, output: 9 },
  gap_pct: gap,
  venice: { input: 1.8, output: 5.5, cache: 0.18, blend: 2.6875 },
  openrouter: { input: 1.75, output: 5.5, cache: 0.175, blend: 2.6875 },
});
const ROWS = [
  mkRow('glm-5-3', 'antseed', 0.3, 'venice', 2.6875, 88.8),
  mkRow('carbon', 'openrouter', 8, 'venice', 10, 20),
  { slug: 'solo', key: 'solo', name: 'SOLO', matched: false, free: false, cheapest: { source: 'venice', blend: 1, input: 1, output: 1 }, priciest: null, gap_pct: null },
  { slug: 'free-one', key: 'freeone', name: 'FREE', matched: true, free: true, cheapest: null, priciest: null, gap_pct: null },
];

test('fmtNum / fmtUsd: thousands, null is an em dash, never 0', () => {
  assert.equal(fmtNum(29594.09, 2), '29,594.09');
  assert.equal(fmtNum(1328558, 0), '1,328,558');
  assert.equal(fmtNum(null), '—');
  assert.equal(fmtNum(undefined), '—');
  assert.equal(fmtNum(NaN), '—');
  assert.equal(fmtUsd(12323.8), '$12,323.80');
  assert.equal(fmtUsd(null), '—');
});

test('parseAntSeedSummary reads the network totals; a missing field is null, never 0', () => {
  const s = parseAntSeedSummary(SUMMARY);
  assert.equal(s.sellers, 375);
  assert.equal(s.diem_stakers, 77);
  assert.equal(s.buyers_24h, 433);
  assert.equal(s.sellers_24h, 86);
  assert.equal(s.settles_24h, 17877);
  assert.equal(s.settled_24h_usd, 11739.19);
  assert.equal(s.settled_7d_usd, 156042.89);
  assert.equal(s.settled_30d_usd, 419627.01);
  assert.equal(s.settled_lifetime_usd, 869493.03);
  assert.equal(s.settles_lifetime, 1328558);
  assert.equal(s.saved_vs_openrouter_usd, 468197.94);
  assert.equal(s.models_paid_24h, 331);
  assert.ok(Math.abs(s.week_over_week_pct - 29.12) < 0.1);
  assert.equal(s.as_of_block, 76267467);
  // no token price carried anywhere
  assert.ok(!JSON.stringify(s).toLowerCase().includes('"price"'), 'no token price field');
  const empty = parseAntSeedSummary({});
  assert.equal(empty.sellers, null);
  assert.equal(empty.settled_24h_usd, null);
  assert.equal(empty.settles_lifetime, null);
  assert.equal(empty.diem_stakers, null);
  assert.equal(parseAntSeedSummary(null).sellers, null);
});

test('parseAntSeedSellers: richest by 24h first, no addresses kept; empty when the list is missing', () => {
  const s = parseAntSeedSellers(SELLERS, 12);
  assert.equal(s.total, 375);
  assert.equal(s.sellers[0].name, 'GesundAI');
  assert.equal(s.sellers[0].revenue_24h_usd, 6703.33);
  assert.equal(s.sellers[0].revenue_7d_usd, 87972.57);
  assert.equal(s.sellers[0].revenue_usd, 227781.38);
  assert.equal(s.sellers[0].organic, true);
  assert.equal(s.sellers[1].name, 'Inspectant');
  assert.equal(s.sellers[2].live, false);
  for (const x of s.sellers) assert.ok(!('address' in x), 'no wallet address kept');
  assert.equal(parseAntSeedSellers({}).sellers.length, 0);
  assert.equal(parseAntSeedSellers({}).total, null, 'unknown total is null, not 0');
  assert.equal(parseAntSeedSellers(SELLERS, 1).sellers.length, 1);
});

test('antseedTopSellers adds each seller share of 24h settled; unknown volume is null', () => {
  const list = parseAntSeedSellers(SELLERS).sellers;
  const withShare = antseedTopSellers(list, 11739.19, 10);
  assert.equal(withShare[0].share_24h_pct, 57.1, 'GesundAI is 57.1% of 24h settled');
  assert.equal(withShare[1].share_24h_pct, 19.8);
  const noTotal = antseedTopSellers(list, null, 10);
  assert.equal(noTotal[0].share_24h_pct, null, 'no settled total: share is null, never 0');
});

test('biggestGaps ranks matched priced rows by gap; free and unmatched stay out; avg/median computed', () => {
  const g = biggestGaps(ROWS, 5);
  assert.equal(g.rows.length, 2, 'free and unmatched rows excluded');
  assert.equal(g.rows[0].slug, 'glm-5-3');
  assert.equal(g.rows[0].gap_pct, 88.8);
  assert.equal(g.rows[0].cheapest.source, 'antseed');
  assert.equal(g.rows[0].priciest.source, 'venice');
  assert.equal(g.rows[0].times, 9);
  assert.equal(g.rows[1].slug, 'carbon');
  assert.equal(g.compared, 2);
  assert.equal(g.avg_gap_pct, 54.4);
  assert.equal(g.median_gap_pct, 54.4);
  assert.equal(biggestGaps([], 5).rows.length, 0);
  assert.equal(biggestGaps([], 5).median_gap_pct, null);
  assert.equal(biggestGaps(ROWS, 1).rows.length, 1);
});

test('sourceWins counts who is cheapest how often, with shares; empty rows give a zero total and null shares', () => {
  const w = sourceWins(ROWS);
  assert.equal(w.total, 2, 'matched rows only: the solo and free rows stay out');
  assert.equal(w.venice, 0);
  assert.equal(w.openrouter, 1);
  assert.equal(w.antseed, 1);
  assert.equal(w.surplus, 0);
  assert.equal(w.share_pct.antseed, 50);
  assert.equal(w.share_pct.surplus, 0);
  assert.equal(w.gap_rows, 2);
  const empty = sourceWins([]);
  assert.equal(empty.total, 0);
  assert.equal(empty.share_pct.venice, null, 'no models: share is null, never 0');
});

test('diemTrend: one point per stored day, today appended once, deltas only with two points', () => {
  const snaps = [
    { day: '2026-12-26', diem: { supply: 37690, staked: 29500.5, share_pct: 78.27 } },
    { day: '2026-12-27', diem: { supply: 37694, staked: 29570.1, share_pct: 78.45 } },
    { day: '2026-12-28', diem: null },
  ];
  const t = diemTrend(snaps, { supply: 37694.51, staked: 29594.09, share_pct: 78.51, fetched_at: '2026-12-28T06:00:00.000Z' });
  assert.deepEqual(t.days.map((d) => d.day), ['2026-12-26', '2026-12-27', '2026-12-28'], 'the empty snapshot day is skipped, today appended');
  assert.equal(t.points, 3);
  assert.equal(t.from_day, '2026-12-26');
  assert.equal(t.to_day, '2026-12-28');
  assert.equal(t.staked_delta, 93.59);
  assert.equal(t.share_delta_pct, 0.24);
  // a failed read never becomes a point
  const failed = diemTrend(snaps, { unavailable: true, fetched_at: '2026-12-28T06:00:00.000Z' });
  assert.equal(failed.points, 2);
  assert.equal(failed.to_day, '2026-12-27');
  // one point: no delta
  const one = diemTrend([{ day: '2026-12-27', diem: { supply: 1, staked: 1, share_pct: 50 } }], null);
  assert.equal(one.points, 1);
  assert.equal(one.staked_delta, null);
  assert.equal(one.share_delta_pct, null);
  // today already stored: not duplicated
  const dup = diemTrend([{ day: '2026-12-28', diem: { supply: 1, staked: 2, share_pct: 66 } }], { supply: 1, staked: 2, share_pct: 66, fetched_at: '2026-12-28T07:00:00.000Z' });
  assert.equal(dup.points, 1);
});

test('antseedTrend: sellers and settled 24h by stored day, today appended when ok', () => {
  const snaps = [
    { day: '2026-12-27', antseed: { sellers: 100, settled_24h_usd: '11000.00', models: 25 } },
    { day: '2026-12-28', antseed: { sellers: null, settled_24h_usd: null, models: null } },
  ];
  const t = antseedTrend(snaps, { ok: true, sellers: 108, settled_24h_usd: '12323.80', models_matched: 30, fetched_at: '2026-12-28T06:00:00.000Z' });
  assert.deepEqual(t.days.map((d) => d.day), ['2026-12-27', '2026-12-28']);
  assert.equal(t.days[1].sellers, 108);
  assert.equal(t.days[1].settled_24h_usd, 12323.8);
  assert.equal(t.sellers_delta, 8);
  const failed = antseedTrend(snaps, { ok: false, fetched_at: '2026-12-28T06:00:00.000Z', sellers: 108 });
  assert.equal(failed.points, 1, 'a failed read is not appended');
});

test('historySparks: per-model cheapest blend per stored day, free and unmatched skipped', () => {
  const snaps = [
    { day: '2026-12-27', rows: [{ k: 'glm53', s: 'glm-5-3', v: [2, 4], o: [1.75, 5.5], a: [0.32, 0.7], x: null, f: 0 }, { k: 'carbon', s: 'carbon', v: [5, 25], o: null, a: null, x: null, f: 0 }] },
    { day: '2026-12-28', rows: [{ k: 'glm53', s: 'glm-5-3', v: [2, 4], o: null, a: [0.2, 0.6], x: null, f: 0 }] },
  ];
  const sparks = historySparks(snaps, ROWS, { days: 14 });
  assert.deepEqual(sparks.days, ['2026-12-27', '2026-12-28']);
  assert.equal(sparks.by_slug['glm-5-3'][0], 0.415); // min(2.5, 2.6875, 0.415)
  assert.equal(sparks.by_slug['glm-5-3'][1], 0.3);
  assert.equal(sparks.by_slug['carbon'][0], 10);
  assert.equal(sparks.by_slug['carbon'][1], null, 'no row stored that day: null, not 0');
  assert.ok(!('solo' in sparks.by_slug), 'unmatched row has no sparkline');
  assert.ok(!('free-one' in sparks.by_slug), 'free row has no sparkline');
});

test('surplusStats aggregates the live market; nulls stay null', () => {
  // v18: the per-model seller count is sellers_this_model (upstream num_sellers); there is no bare
  // `sellers` and no `healthy_sellers` next to it
  const markets = [
    { slug: 'a', ask: { input: 0.07, output: 0.3, blend: 0.1275, source_side: 'trusted' }, live_discount_pct: 97.7, sellers_this_model: 105, healthy_seller_count: 130, volume_24h: null, requests_24h: null },
    { slug: 'b', ask: { input: 1, output: 2, blend: 1.25, source_side: 'best' }, live_discount_pct: 31, sellers_this_model: 3, volume_24h: 10.5, requests_24h: 100 },
    { slug: 'c', ask: { input: null, output: null, blend: null }, live_discount_pct: null, sellers_this_model: null },
  ];
  const s = surplusStats(markets);
  assert.equal(s.markets, 3);
  assert.equal(s.with_ask, 2);
  assert.equal(s.median_live_discount_pct, 64.4);
  assert.equal(s.max_live_discount_pct, 97.7);
  assert.equal(s.median_sellers, 54);
  assert.equal(s.volume_24h_sum, 10.5, 'only the known volumes are summed');
  assert.equal(s.requests_24h_sum, 100);
  assert.equal(s.top_discount[0].slug, 'a');
  assert.equal(s.top_discount[0].ask.blend, 0.1275);
  assert.equal(surplusStats([]).median_live_discount_pct, null);
  assert.equal(surplusStats([]).volume_24h_sum, null, 'no volume known is null, never 0');
});

test('cacheSavings: cached input vs fresh input; null, 0, above-input and free rows stay out', () => {
  const rows = [
    { slug: 'a', name: 'A', matched: true, free: false, venice: { input: 5, output: 25, cache: 0.25, blend: 10 }, openrouter: { input: 4, output: 20, cache: 0.4, blend: 8 } },
    { slug: 'b', name: 'B', matched: true, free: false, venice: { input: 2, output: 4, cache: null, blend: 2.5 }, openrouter: { input: 2, output: 4, cache: 0, blend: 2.5 } },
    { slug: 'c', name: 'C', matched: true, free: false, venice: { input: 1, output: 2, cache: 3, blend: 1.25 }, openrouter: null },
    { slug: 'f', name: 'F', matched: true, free: true, venice: { input: 0, output: 0, cache: 0.01, blend: 0 }, openrouter: null },
  ];
  const cs = cacheSavings(rows);
  assert.equal(cs.pairs, 2, 'two cache prices: a@venice and a@openrouter');
  assert.equal(cs.models, 1);
  assert.equal(cs.by_source.venice.median_saved_pct, 95, '5 -> 0.25 is 95% saved');
  assert.equal(cs.by_source.openrouter.median_saved_pct, 90, '4 -> 0.4 is 90% saved');
  assert.equal(cs.median_saved_pct, 92.5);
  assert.equal(cs.max_saved_pct, 95);
  assert.equal(cs.top[0].source, 'venice');
  assert.equal(cs.top[0].cache, 0.25);
  assert.ok(cs.note.includes('null or 0'), 'the rule is stated');
  const none = cacheSavings([]);
  assert.equal(none.pairs, 0);
  assert.equal(none.median_saved_pct, null, 'no cache price is null, never 0');
  assert.equal(none.max_saved_pct, null);
  assert.deepEqual(none.top, []);
  assert.equal(none.by_source.venice.median_saved_pct, null);
});

test('inferenceStats: a failed read stays null/unavailable, never 0', () => {
  const board = {
    fetched_at: '2026-12-28T06:00:00.000Z',
    rows: ROWS,
    counts: { matched_any: 2 },
    diem: { supply: 37694.51, staked: 29594.09, share_pct: 78.51, fetched_at: '2026-12-28T06:00:00.000Z' },
    antseed: {
      ok: true, sellers: 375, settled_24h_usd: '11739.19',
      summary: parseAntSeedSummary(SUMMARY),
      top_sellers: parseAntSeedSellers(SELLERS),
    },
    surplus: { ok: true, markets_ok: true, reference_models: 120, markets: 60, models_matched: 3, spot_matched: 2, stats: surplusStats([{ slug: 'a', live_discount_pct: 50, sellers: 5, ask: { blend: 1 } }]) },
  };
  const s = inferenceStats(board, { snaps: [] });
  assert.equal(s.diem.unavailable, false);
  assert.equal(s.diem.staked, 29594.09);
  assert.equal(s.diem.trend.points, 1);
  assert.equal(s.pricing.biggest_gaps[0].slug, 'glm-5-3');
  assert.equal(s.pricing.source_wins.total, 2);
  assert.equal(s.pricing.cheapest.length, 2);
  assert.equal(s.antseed.ok, true);
  assert.equal(s.antseed.sellers_total, 375);
  assert.equal(s.antseed.top_sellers[0].name, 'GesundAI');
  assert.equal(s.antseed.top_sellers[0].share_24h_pct, 57.1);
  assert.equal(s.surplus.stats.median_live_discount_pct, 50);
  assert.equal(s.matched_rows, 2);
  assert.equal(s.cache_savings.pairs, 4, 'two rows x venice + openrouter cache prices');
  assert.equal(s.cache_savings.median_saved_pct, 90);
  assert.equal(s.cache_savings.models, 2);

  const failed = inferenceStats({
    fetched_at: '2026-12-28T06:00:00.000Z', rows: [],
    diem: { unavailable: true, reason: 'all 5 RPCs failed', fetched_at: '2026-12-28T06:00:00.000Z' },
    antseed: { ok: false, error: 'HTTP 503', top_sellers: null, summary: null },
    surplus: { ok: false, error: 'HTTP 503' },
  }, { snaps: [] });
  assert.equal(failed.diem.unavailable, true);
  assert.equal(failed.diem.staked, null, 'never 0 on a failed DIEM read');
  assert.equal(failed.diem.share_pct, null);
  assert.equal(failed.antseed.ok, false);
  assert.equal(failed.antseed.sellers_total, null);
  assert.equal(failed.antseed.top_sellers.length, 0);
  assert.equal(failed.antseed.sales_summary, null);
  assert.equal(failed.surplus.ok, false);
  assert.equal(failed.surplus.stats, null);
  assert.equal(failed.surplus.reference_models, null);
  assert.equal(failed.pricing.biggest_gaps.length, 0);
  assert.equal(failed.pricing.source_wins.total, 0);
  assert.equal(failed.cache_savings.pairs, 0);
  assert.equal(failed.cache_savings.median_saved_pct, null, 'no prices read is null, never 0');
});

const GOOD_STATS = inferenceStats({
  fetched_at: '2026-12-28T06:00:00.000Z',
  rows: ROWS,
  counts: { matched_any: 2, priced_rows: 3, matched_openrouter: 1, matched_antseed: 1, matched_surplus: 0 },
  diem: { supply: 37694.51, staked: 29594.09, share_pct: 78.51, fetched_at: '2026-12-28T06:00:00.000Z' },
  antseed: { ok: true, sellers: 375, settled_24h_usd: '11739.19', summary: parseAntSeedSummary(SUMMARY), top_sellers: parseAntSeedSellers(SELLERS) },
  surplus: { ok: true, markets_ok: true, reference_models: 120, markets: 60, models_matched: 2, spot_matched: 1, stats: surplusStats([{ slug: 'a', live_discount_pct: 97.7, sellers: 105, ask: { input: 0.07, output: 0.3, blend: 0.1275, source_side: 'trusted' } }, { slug: 'b', live_discount_pct: 31, sellers: 3, ask: { input: 1, output: 2, blend: 1.25 } }]) },
}, {
  snaps: [
    { day: '2026-12-27', diem: { supply: 37694, staked: 29583.9, share_pct: 78.46 }, antseed: { sellers: 100, settled_24h_usd: '11000.00', models: 25 }, rows: [{ k: 'glm53', s: 'glm-5-3', v: [2, 4], o: [1.75, 5.5], a: [0.32, 0.7], x: null, f: 0 }] },
    { day: '2026-12-28', diem: { supply: 37694.51, staked: 29594.09, share_pct: 78.51 }, antseed: { sellers: 108, settled_24h_usd: '12323.80', models: 30 }, rows: [{ k: 'glm53', s: 'glm-5-3', v: [2, 4], o: null, a: [0.2, 0.6], x: null, f: 0 }] },
  ],
});

test('statCardSvg: every card is a clean standalone SVG naming its numbers; unknown names are null', () => {
  for (const n of CARD_NAMES) {
    const svg = statCardSvg(n, GOOD_STATS, { at: '2026-12-28T06:00:00.000Z' });
    assert.ok(svg, `${n} renders`);
    assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'), `${n} is a standalone svg`);
    assert.ok(svg.endsWith('</svg>'), `${n} closes`);
    assert.ok(svg.includes('viewBox="0 0 1200 630"'), `${n} is 1200x630`);
    assert.ok(!/&(?!amp;|lt;|gt;|quot;|#39;)/.test(svg), `${n} has no bare ampersand`);
    assert.ok(!/NaN|undefined/.test(svg), `${n} has no NaN/undefined`);
    assert.ok(svg.includes('2026-12-28 06:00 UTC'), `${n} shows its read time`);
    assert.ok(!/<script|href=|xlink/.test(svg), `${n} loads nothing external`);
  }
  const gaps = statCardSvg('gaps', GOOD_STATS);
  assert.ok(gaps.includes('GLM-5-3') || gaps.includes('glm-5-3') || gaps.includes('GLM-5-3'.toUpperCase()) || gaps.includes('GLM-5-3'), 'gaps card names the model');
  assert.ok(gaps.includes('88.8%'), 'and the gap');
  assert.ok(gaps.includes('Biggest price gaps today'));
  const diem = statCardSvg('diem', GOOD_STATS);
  assert.ok(diem.includes('29,594.09') && diem.includes('78.51%'), 'diem card shows staked and share');
  assert.ok(diem.includes('<polyline'), 'diem card draws the stored-day trend');
  assert.ok(diem.includes('+10.19 DIEM since 2026-12-27'), 'and the delta since the first stored day');
  const cheapest = statCardSvg('cheapest', GOOD_STATS);
  assert.ok(cheapest.includes('Cheapest to run') && (cheapest.includes('venice') || cheapest.includes('openrouter')), 'v26: the cheapest card prints a posted venue source');
  assert.equal(cheapest.includes('antseed'), false, 'v26: an AntSeed seller offer is never the rank key on the cheapest card');
  const ants = statCardSvg('antseed', GOOD_STATS);
  assert.ok(ants.includes('$11,739.19') && ants.includes('GesundAI') && ants.includes('57.1%'), 'antseed card has settled 24h, top seller and share');
  const surplus = statCardSvg('surplus', GOOD_STATS);
  assert.ok(surplus.includes('97.7%') && surplus.includes('api.surplusintelligence.ai'));
  const sources = statCardSvg('sources', GOOD_STATS);
  assert.ok(sources.includes('Where the same model is cheapest') && sources.includes('venice'));
  const overview = statCardSvg('overview', GOOD_STATS);
  assert.ok(overview.includes('$11,739.19') && overview.includes('BUSINESS') === false);
  const cache = statCardSvg('cache', GOOD_STATS);
  assert.ok(cache.includes('Prompt-cache savings'), 'cache card title');
  assert.ok(cache.includes('90%'), 'cache card shows the median saved %');
  assert.ok(cache.includes('CARBON'), 'cache card names the deepest-discount model');
  assert.ok(cache.includes('cached $0.175 vs fresh $1.75 per 1M'), 'and the cached vs fresh price');
  assert.equal(statCardSvg('cache-savings', GOOD_STATS), cache, 'cache-savings is an alias');
  // aliases
  assert.equal(statCardSvg('top-gaps', GOOD_STATS), statCardSvg('gaps', GOOD_STATS));
  assert.ok(statCardSvg('gaps.svg', GOOD_STATS).startsWith('<svg'), '.svg suffix accepted');
  assert.equal(statCardSvg('nope', GOOD_STATS), null);
  assert.equal(statCardSvg('', GOOD_STATS), null);
  // hostile model name is escaped
  const nasty = JSON.parse(JSON.stringify({ pricing: GOOD_STATS.pricing }));
  nasty.pricing.biggest_gaps[0].name = '<script>alert(1)</script> & Co';
  const safe = statCardSvg('gaps', nasty);
  assert.ok(!safe.includes('<script>'), 'model name is escaped');
  assert.ok(safe.includes('&lt;script&gt;'), 'and shown as text');
});

test('statCardSvg on failed reads: says unavailable, never draws a zero', () => {
  const failed = inferenceStats({
    fetched_at: '2026-12-28T06:00:00.000Z', rows: [],
    diem: { unavailable: true, reason: 'all 5 RPCs failed', fetched_at: '2026-12-28T06:00:00.000Z' },
    antseed: { ok: false, error: 'HTTP 503' },
    surplus: { ok: false, error: 'HTTP 503' },
  }, { snaps: [] });
  const d = statCardSvg('diem', failed);
  assert.ok(d.includes('unavailable') && d.includes('never shown as 0'));
  assert.ok(!/>0(\.00+)?</.test(d), 'no zero drawn');
  const a = statCardSvg('antseed', failed);
  assert.ok(a.includes('unavailable') && a.includes('empty, not zero'));
  assert.ok(!/>0(\.00+)?</.test(a));
  const s = statCardSvg('surplus', failed);
  assert.ok(s.includes('unavailable') && s.includes('empty, not zero'));
  const g = statCardSvg('gaps', failed);
  assert.ok(g.includes('No matched model has two priced sources yet'));
  const src = statCardSvg('sources', failed);
  assert.ok(src.includes('No matched model has a priced source yet'));
  const o = statCardSvg('overview', failed);
  assert.ok(o.includes('unavailable'), 'overview tiles say unavailable');
  assert.ok(!/\$0(\.00)?\b/.test(o), 'no $0 for a failed read');
  const c = statCardSvg('cache', failed);
  assert.ok(c.includes('No source lists a prompt-cache price today'), 'cache card says so when there is no cache price');
  assert.ok(!/NaN|undefined|>0%</.test(c), 'no zero or NaN drawn');
});

test('cardsIndexHtml lists every card with its preview and the API pointers', () => {
  const html = cardsIndexHtml({ fetchedAt: '2026-12-28T06:00:00.000Z' });
  assert.ok(html.startsWith('<!doctype html>'));
  for (const n of CARD_NAMES) assert.ok(html.includes(`/card/${n}.svg`) && html.includes(`src="/card/${n}.svg"`), `lists ${n}`);
  assert.ok(html.includes('2026-12-28 06:00 UTC'));
  assert.ok(html.includes('/api/stats') && html.includes('/llms.txt'));
});

test('gapHistogram: five buckets, counts add up, free/unmatched/no-gap rows stay out', () => {
  assert.deepEqual(GAP_BUCKETS.map((b) => b.label), ['>=99%', '90-99%', '75-90%', '50-75%', '<50%']);
  const rows = [
    { slug: 'a', matched: true, free: false, gap_pct: 99 },
    { slug: 'b', matched: true, free: false, gap_pct: 100 },
    { slug: 'c', matched: true, free: false, gap_pct: 90 },
    { slug: 'd', matched: true, free: false, gap_pct: 89.9 },
    { slug: 'e', matched: true, free: false, gap_pct: 75 },
    { slug: 'f', matched: true, free: false, gap_pct: 50 },
    { slug: 'g', matched: true, free: false, gap_pct: 49.9 },
    { slug: 'h', matched: true, free: false, gap_pct: 0 },
    { slug: 'one-source', matched: true, free: false, gap_pct: null },
    { slug: 'free', matched: true, free: true, gap_pct: null },
    { slug: 'free-with-gap', matched: true, free: true, gap_pct: 99 },
    { slug: 'unmatched', matched: false, free: false, gap_pct: 80 },
  ];
  const h = gapHistogram(rows);
  assert.equal(h.total, 8, 'only matched priced rows with a numeric gap');
  assert.deepEqual(h.buckets.map((b) => b.count), [2, 1, 2, 1, 2]);
  assert.equal(h.buckets.reduce((a, b) => a + b.count, 0), h.total);
  assert.equal(h.buckets[0].share_pct, 25);
  const empty = gapHistogram([]);
  assert.equal(empty.total, 0);
  assert.equal(empty.buckets[0].share_pct, null, 'no total: share is null, never 0');
});

test('antseedConcentration: top1/top3/top10 share of 24h settled, organic/TEE counts, null when unknown', () => {
  const sellers = parseAntSeedSellers(SELLERS).sellers;
  const c = antseedConcentration(sellers, 11739.19, { read: 375 });
  assert.equal(c.sellers_listed, 3);
  assert.equal(c.sellers_read, 375);
  assert.equal(c.settled_24h_usd, 11739.19);
  assert.equal(c.top1_usd, 6703.33);
  assert.equal(c.top1_share_pct, 57.1);
  assert.equal(c.top3_usd, 9032.83, 'all three read');
  assert.equal(c.top10_usd, 9032.83, 'fewer than 10 read: equals the list sum');
  assert.equal(c.top3_share_pct, 76.9);
  assert.equal(c.organic_count, 1);
  assert.equal(c.tee_count, 0);
  const noVol = antseedConcentration(sellers, null, { read: 375 });
  assert.equal(noVol.top1_share_pct, null, 'unknown settled total: share null, never 0');
  assert.equal(noVol.top1_usd, 6703.33, 'the seller revenue itself is still known');
  const none = antseedConcentration([], null);
  assert.equal(none.top1_share_pct, null);
  assert.equal(none.sellers_listed, 0);
});

test('surplusSpotStats: median live discount across matched models, median sellers per spot market, markets count', () => {
  // v18: the spot rows carry sellers_this_model (upstream num_sellers), like a real board row
  const rows = [
    { slug: 'a', matched: true, free: false, surplus: { spot: { live_discount_pct: 20, sellers_this_model: 12, healthy_seller_count: 15, input: 4, output: 20 } } },
    { slug: 'b', matched: true, free: false, surplus: { spot: { live_discount_pct: 40, sellers_this_model: 4, input: 1, output: 2 } } },
    { slug: 'c', matched: true, free: false, surplus: { spot: { live_discount_pct: null, sellers_this_model: 8, input: 1, output: 2 } } },
    { slug: 'free', matched: true, free: true, surplus: { spot: { live_discount_pct: 90, sellers_this_model: 1 } } },
    { slug: 'd', matched: true, free: false, surplus: { reference: { input: 1, output: 2 } } },
  ];
  const s = surplusSpotStats(rows, { markets: 60, with_ask: 14, median_sellers: 5, volume_24h_sum: 100 });
  assert.equal(s.matched_models, 4, 'free row excluded');
  assert.equal(s.spot_models, 3);
  assert.equal(s.models_with_discount, 2);
  assert.equal(s.median_live_discount_pct, 30, 'median of 20 and 40; null discount not counted');
  assert.equal(s.max_live_discount_pct, 40);
  assert.equal(s.median_sellers, 8, 'median sellers_this_model across the three spot rows (12, 4, 8)');
  assert.equal(s.markets, 60);
  assert.equal(s.markets_with_ask, 14);
  assert.equal(s.top[0].slug, 'b');
  // v18: the per-row seller count is sellers_this_model, never a bare `sellers`
  assert.equal(s.top[0].sellers_this_model, 4);
  assert.equal(s.top[0].sellers, undefined);
  assert.ok(/sellers_this_model/.test(s.note), 'the note says which count median_sellers is');
  // no row-level surplus info: falls back to the market aggregate, never 0
  const fallback = surplusSpotStats([], { markets: 60, median_live_discount_pct: 64.4, max_live_discount_pct: 97.7, median_sellers: 54 });
  assert.equal(fallback.median_live_discount_pct, 64.4);
  assert.equal(fallback.median_sellers, 54);
  assert.equal(fallback.matched_models, 0);
  const none = surplusSpotStats([], null);
  assert.equal(none.median_live_discount_pct, null);
  assert.equal(none.markets, null, 'unknown markets null, never 0');
});

test('inferenceStats keeps old keys and adds gap_histogram, antseed.concentration, surplus.spot_stats, diem.trend', () => {
  assert.ok(GOOD_STATS.gap_histogram && GOOD_STATS.gap_histogram.total === 2);
  assert.deepEqual(GOOD_STATS.gap_histogram.buckets.map((b) => b.count), [0, 0, 1, 0, 1]);
  assert.equal(GOOD_STATS.antseed.concentration.top1_share_pct, 57.1);
  assert.equal(GOOD_STATS.antseed.concentration.organic_count, 1);
  assert.ok(GOOD_STATS.surplus.spot_stats);
  assert.equal(GOOD_STATS.surplus.spot_stats.markets, 60);
  assert.equal(GOOD_STATS.surplus.spot_stats.median_live_discount_pct, 64.4, 'falls back to the market aggregate when rows carry no spot');
  assert.ok(GOOD_STATS.diem.trend.days.length === 2);
  // existing keys still there
  for (const k of ['fetched_at', 'counts', 'pricing', 'matched_rows', 'free_rows', 'cache_savings', 'diem', 'antseed', 'surplus']) {
    assert.ok(k in GOOD_STATS, `keeps ${k}`);
  }
  assert.ok(GOOD_STATS.antseed.top_sellers[0].share_24h_pct > 50);
});

test('charts: histogram, source wins, seller bars and DIEM line are clean SVGs; missing data draws nothing', () => {
  const h = gapHistogramSvg(GOOD_STATS.gap_histogram);
  assert.ok(h.startsWith('<svg') && h.endsWith('</svg>'));
  assert.ok(h.includes('&gt;=99%') && h.includes('90-99%') && h.includes('50-75%'));
  assert.ok(!/NaN|undefined/.test(h));
  assert.equal(gapHistogramSvg({ buckets: [], total: 0 }), '', 'no buckets: no chart');
  const w = sourceWinsSvg(GOOD_STATS.pricing.source_wins);
  assert.ok(w.includes('Venice') && w.includes('AntSeed') && w.includes('OpenRouter'));
  assert.ok(!/NaN|undefined/.test(w));
  assert.equal(sourceWinsSvg({ total: 0 }), '');
  const s = sellersBarSvg(GOOD_STATS.antseed.top_sellers);
  assert.ok(s.includes('GesundAI') && s.includes('$6,703.33'));
  assert.ok(!/NaN|undefined/.test(s));
  assert.equal(sellersBarSvg([]), '', 'no sellers: no chart, not a zero bar');
  const d = diemLineSvg(GOOD_STATS.diem.trend.days);
  assert.ok(d.includes('<polyline') && d.includes('2026-12-27') && d.includes('2026-12-28'));
  assert.ok(d.includes('29,594.09'));
  assert.equal(diemLineSvg([]), '', 'no days: no chart');
  const one = diemLineSvg([{ day: '2026-12-28', staked: 29594.09 }]);
  assert.ok(one.includes('<circle') && !one.includes('<polyline'), 'one day is a point');
  assert.ok(!/NaN|undefined/.test(one));
  // hostile label is escaped in every chart
  const bad = sellersBarSvg([{ name: '<script>&"', revenue_24h_usd: 1 }]);
  assert.ok(!bad.includes('<script>') && bad.includes('&lt;script&gt;'));
});

test('badges: shields-style SVG, model value "<source> cheapest $in/$out", site value matched + median gap', () => {
  const row = { slug: 'gemini-4-carbon', matched: true, free: false, cheapest: { source: 'openrouter', input: 4, output: 20 } };
  const mb = modelBadge(row);
  assert.equal(mb.label, 'gemini-4-carbon');
  assert.equal(mb.value, 'openrouter cheapest $4/$20');
  const svg = badgeSvg(mb);
  assert.ok(svg.startsWith('<svg') && svg.endsWith('</svg>'));
  assert.ok(svg.includes('inference prices') === false && svg.includes('openrouter cheapest $4/$20'));
  assert.ok(svg.includes('width="') && svg.includes('height="20"'));
  assert.ok(!/NaN|undefined/.test(svg));
  assert.equal(badgePrice(0.001), '0.001');
  assert.equal(badgePrice(0.75), '0.75');
  assert.equal(badgePrice(5), '5');
  assert.equal(badgePrice(null), null);
  assert.equal(modelBadge({ slug: 'x', free: true }).value, 'free listing');
  assert.equal(modelBadge({ slug: 'x', matched: true, free: false, cheapest: null }).value, 'no priced source');
  // hostile names are escaped
  const nasty = badgeSvg(modelBadge({ slug: '<img onerror=x>', cheapest: { source: 'venice', input: 1, output: 2 } }));
  assert.ok(!nasty.includes('<img') && nasty.includes('&lt;img'));
  const sb = siteBadge(GOOD_STATS);
  assert.equal(sb.label, 'inference prices');
  assert.equal(sb.value, '2 matched · 54.4% median gap');
  assert.ok(badgeSvg(sb).includes('inference prices'));
  assert.equal(siteBadge({ matched_rows: null, pricing: {} }).value, 'live prices', 'no data: honest generic value, no zero');
  assert.equal(truncate('abcdefghij', 6), 'abc...');
  const snip = badgeSnippets({ origin: 'https://board.example', imgPath: '/badge/gemini-4-carbon.svg', linkPath: '/m/gemini-4-carbon', alt: 'gemini-4-carbon badge' });
  assert.equal(snip.markdown, '[![gemini-4-carbon badge](https://board.example/badge/gemini-4-carbon.svg)](https://board.example/m/gemini-4-carbon)');
  assert.ok(snip.html.includes('src="https://board.example/badge/gemini-4-carbon.svg"'));
});

test('statsPageHtml: server-rendered from stats, no script, honest on failed reads (never 0), snippets link back', () => {
  const page = statsPageHtml(GOOD_STATS, { origin: 'https://board.example', fetchedAt: '2026-12-28T06:00:00.000Z' });
  assert.ok(page.startsWith('<!doctype html>') && page.includes('name="viewport"'));
  assert.ok(!/<script|fetch\(/.test(page), 'no client script or fetch');
  for (const s of ['Gap histogram', 'AntSeed on-chain stats', 'Top 1 share of 24h', 'DIEM supply and staked', 'Surplus Intelligence spot discounts', 'What this is and isn', 'Settled seller revenue is what buyers paid', 'badge/site.svg', 'https://board.example/', '2 matched · 54.4% median gap']) {
    assert.ok(page.includes(s), `page has ${s}`);
  }
  for (const t of ['div', 'section', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'p', 'h1', 'h2', 'h3', 'ul', 'li', 'pre', 'span', 'header', 'footer']) {
    const open = (page.match(new RegExp('<' + t + '[ >]', 'g')) || []).length;
    const close = (page.match(new RegExp('</' + t + '>', 'g')) || []).length;
    assert.equal(open, close, `${t} balances`);
  }
  assert.ok(!/NaN|undefined/.test(page));
  const failed = inferenceStats({
    fetched_at: '2026-12-28T06:00:00.000Z', rows: [],
    diem: { unavailable: true, reason: 'all 5 RPCs failed', fetched_at: '2026-12-28T06:00:00.000Z' },
    antseed: { ok: false, error: 'HTTP 503' },
    surplus: { ok: false, error: 'HTTP 503' },
  }, { snaps: [] });
  const bad = statsPageHtml(failed, { origin: 'https://board.example' });
  assert.ok(bad.includes('unavailable'), 'failed reads say unavailable');
  assert.ok(bad.includes('never shown as 0') && bad.includes('empty, not zero'));
  assert.ok(!/\$0(\.00)?\b/.test(bad), 'no $0 for a failed read');
  assert.ok(!/NaN|undefined/.test(bad));
});

// ── v6: the daily inference price index, biggest movers, the sitemap and the new /stats sections ──

const IDX_BOARD = {
  fetched_at: '2026-12-28T06:00:00.000Z',
  // v7: the board's surplus block says the live spot market was read; without it the index row
  // is partial (spot_ok:false) and writes nothing
  surplus: { ok: true, prices_ok: true, markets_ok: true, markets: 2, markets_stale: false, reference_models: 2, markets_error: null },
  counts: { venice_text_priced: 3, openrouter_priced: 3, antseed_models: 2, surplus_reference_models: 2, surplus_markets: 2, matched_any: 2 },
  diem: { supply: 37694.5, staked: 29594.09, share_pct: 78.51, stale: false },
  rows: [
    { slug: 'model-a', name: 'Model A', key: 'modela', matched: true, free: false, gap_pct: 80,
      cheapest: { source: 'antseed', blend: 0.5, input: 0.4, output: 0.8 },
      venice: { input: 2, output: 10, blend: 4 }, openrouter: { input: 2, output: 10, blend: 4 }, antseed: { input: 0.4, output: 0.8, blend: 0.5 } },
    { slug: 'model-b', name: 'Model B', key: 'modelb', matched: true, free: false, gap_pct: 60,
      cheapest: { source: 'surplus', blend: 0.25, input: 0.2, output: 0.4 },
      surplus: { input: 0.2, output: 0.4, blend: 0.25, spot: true }, venice: { input: 1, output: 2, blend: 1.25 } },
    { slug: 'model-c', name: 'Model C', key: 'modelc', matched: false, free: false, gap_pct: null,
      cheapest: { source: 'venice', blend: 3, input: 2, output: 6 }, venice: { input: 2, output: 6, blend: 3 } },
    { slug: 'free-d', name: 'Free D', key: 'freed', matched: false, free: true, gap_pct: null },
  ],
};

test('priceIndex: one row per UTC day from a board read (gap, matched, free, wins, cheapest, DIEM, per-source counts)', () => {
  const idx = priceIndex(IDX_BOARD, '2026-12-28');
  assert.equal(idx.day, '2026-12-28');
  assert.equal(idx.median_gap_pct, 70);
  assert.equal(idx.avg_gap_pct, 70);
  assert.equal(idx.matched, 2);
  assert.equal(idx.free_rows, 1);
  assert.deepEqual(idx.source_wins, { venice: 0, openrouter: 0, antseed: 1, deepinfra: 0, surplus: 1, total: 2 });
  assert.equal(idx.cheapest_blend_usd, 0.25);
  assert.equal(idx.median_cheapest_usd, 0.375);
  assert.equal(idx.diem_staked, 29594.09);
  assert.deepEqual(idx.total_models, { venice: 3, openrouter: 3, antseed: 2, deepinfra: 0, surplus: 2, surplus_markets: 2, free_rows: 1 });
  // a failed DIEM read is null, never 0; no matched model leaves gaps null, never 0
  const noDiem = priceIndex({ ...IDX_BOARD, diem: { unavailable: true, reason: 'rpc down' } }, '2026-12-28');
  assert.equal(noDiem.diem_staked, null);
  const empty = priceIndex({ fetched_at: '2026-12-28T06:00:00.000Z', rows: [], diem: { unavailable: true } });
  assert.equal(empty.day, '2026-12-28');
  assert.equal(empty.median_gap_pct, null);
  assert.equal(empty.avg_gap_pct, null);
  assert.equal(empty.matched, 0);
  assert.equal(empty.cheapest_blend_usd, null);
  assert.equal(empty.median_cheapest_usd, null);
  assert.equal(empty.diem_staked, null);
});

test('mergePriceIndex: a stored day is never rewritten; a missing part is filled in once (idempotent)', () => {
  const fresh = priceIndex(IDX_BOARD, '2026-12-28');
  // nothing stored yet: insert the fresh row
  const first = mergePriceIndex(null, fresh);
  assert.equal(first.changed, true);
  assert.deepEqual(first.row, fresh);
  // the same board again: no change at all
  const again = mergePriceIndex({ ...fresh }, fresh);
  assert.equal(again.changed, false);
  assert.deepEqual(again.row, fresh);
  // a row stored before v7 (spot_ok unknown/null) that failed DIEM and had no matched rows: the
  // parts fill in once when the first read of the day that has the spot market arrives
  const partial = {
    ...fresh, spot_ok: null, surplus_markets: null, surplus_spot_matched: null,
    median_gap_pct: null, avg_gap_pct: null, matched: 0, cheapest_blend_usd: null,
    median_cheapest_usd: null, diem_staked: null,
    source_wins: { venice: 0, openrouter: 0, antseed: 0, deepinfra: 0, surplus: 0, total: 0 },
    total_models: { venice: 3, openrouter: 0, antseed: 0, deepinfra: 0, surplus: 0, surplus_markets: null, free_rows: 1 },
  };
  const filled = mergePriceIndex(partial, fresh);
  assert.equal(filled.changed, true);
  assert.equal(filled.row.median_gap_pct, 70);
  assert.equal(filled.row.matched, 2);
  assert.equal(filled.row.diem_staked, 29594.09);
  assert.equal(filled.row.cheapest_blend_usd, 0.25);
  assert.equal(filled.row.source_wins.total, 2);
  assert.equal(filled.row.total_models.openrouter, 3);
  // values already stored stay: a stored gap of 71.0 is not replaced by 70
  const stored = { ...fresh, median_gap_pct: 71 };
  const kept = mergePriceIndex(stored, fresh);
  assert.equal(kept.changed, false);
  assert.equal(kept.row.median_gap_pct, 71);
  // and after the fill-in, a second pass changes nothing
  assert.equal(mergePriceIndex({ ...filled.row }, fresh).changed, false);
});

test('indexDelta: signed day-over-day differences, null when either side is missing', () => {
  const today = priceIndex(IDX_BOARD, '2026-12-28');
  const yesterday = { ...today, day: '2026-12-27', median_gap_pct: 75.1, avg_gap_pct: 69, matched: 5, diem_staked: 29500.06, median_cheapest_usd: 0.5, cheapest_blend_usd: 0.5, source_wins: { venice: 1, openrouter: 0, antseed: 3, deepinfra: 0, surplus: 1, total: 5 } };
  const d = indexDelta(today, yesterday);
  assert.equal(d.against_day, '2026-12-27');
  assert.equal(d.median_gap_pct, -5.1);
  assert.equal(d.avg_gap_pct, 1);
  assert.equal(d.matched, -3);
  assert.equal(d.diem_staked, 94.03);
  assert.equal(d.median_cheapest_usd, -0.125);
  assert.equal(d.cheapest_blend_usd, -0.25);
  assert.deepEqual(d.source_wins, { venice: -1, openrouter: 0, antseed: -2, deepinfra: 0, surplus: 0, total: -3 });
  assert.equal(indexDelta(today, null), null);
  const gapNull = indexDelta({ ...today, median_gap_pct: null }, yesterday);
  assert.equal(gapNull.median_gap_pct, null);
});

test('biggestMovers: largest USD change per 1M tokens first, top n, with both prices and direction', () => {
  const diff = {
    against_day: '2026-12-27',
    prices: [
      { slug: 'model-a', source: 'venice', field: 'input', from: 2, to: 3, pct: 50, dir: 'up' },
      { slug: 'model-b', source: 'antseed', field: 'output', from: 4, to: 1, pct: -75, dir: 'down' },
      { slug: 'model-c', source: 'openrouter', field: 'input', from: 0.5, to: 0.55, pct: 10, dir: 'up' },
      { slug: 'model-a', source: 'surplus', field: 'output', from: 10, to: 12, pct: 20, dir: 'up', spot: true },
    ],
    added: [], removed: [],
  };
  const m = biggestMovers(diff, IDX_BOARD.rows, 12);
  assert.equal(m.count, 4);
  assert.equal(m.total_changes, 4);
  assert.equal(m.against_day, '2026-12-27');
  // ranked by |USD change| per 1M tokens: 4 -> 1 (-$3) first, then 10 -> 12 (+$2), then 2 -> 3 (+$1)
  assert.equal(m.movers[0].slug, 'model-b');
  assert.equal(m.movers[0].name, 'Model B');
  assert.equal(m.movers[0].source, 'antseed');
  assert.equal(m.movers[0].field, 'output');
  assert.equal(m.movers[0].from, 4);
  assert.equal(m.movers[0].to, 1);
  assert.equal(m.movers[0].delta_usd, -3);
  assert.equal(m.movers[0].abs_delta_usd, 3);
  assert.equal(m.movers[0].dir, 'down');
  assert.equal(m.movers[0].pct, -75);
  assert.equal(m.movers[0].url, '/m/model-b');
  assert.equal(m.movers[0].rank, 1);
  assert.equal(m.movers[1].slug, 'model-a');
  assert.equal(m.movers[1].source, 'surplus');
  assert.equal(m.movers[1].spot, true, 'surplus spot is flagged');
  assert.equal(m.movers[1].delta_usd, 2);
  assert.equal(m.movers[1].dir, 'up');
  assert.equal(m.movers[2].slug, 'model-a');
  assert.equal(m.movers[2].source, 'venice');
  assert.equal(m.movers[2].field, 'input');
  assert.equal(m.movers[2].from, 2);
  assert.equal(m.movers[2].to, 3);
  assert.equal(m.movers[2].delta_usd, 1);
  assert.equal(m.movers[2].dir, 'up');
  assert.equal(m.movers[3].slug, 'model-c');
  assert.equal(biggestMovers(diff, IDX_BOARD.rows, 2).movers.length, 2, 'n caps the list');
  // no earlier snapshot: empty, and honest about why
  const first = biggestMovers(null, IDX_BOARD.rows, 12);
  assert.equal(first.count, 0);
  assert.deepEqual(first.movers, []);
  assert.ok(first.note.includes('no earlier day snapshot'));
  const noEarlier = biggestMovers({ against_day: null, prices: [] }, IDX_BOARD.rows, 12);
  assert.equal(noEarlier.count, 0);
  assert.ok(noEarlier.note.includes('no earlier day snapshot'));
});

test('indexHistorySvg: a line per day for median gap and matched models, a single day is a point, null is a gap', () => {
  const two = indexHistorySvg([
    { day: '2026-12-27', median_gap_pct: 75.1, matched: 138 },
    { day: '2026-12-28', median_gap_pct: 74.5, matched: 141 },
  ]);
  assert.ok(two.startsWith('<svg') && two.endsWith('</svg>'));
  assert.equal((two.match(/<polyline/g) || []).length, 2, 'one line for the gap, one for matched');
  assert.ok(two.includes('2026-12-27') && two.includes('2026-12-28'));
  assert.ok(!/NaN|undefined/.test(two));
  const one = indexHistorySvg([{ day: '2026-12-28', median_gap_pct: 74.5, matched: 141 }]);
  assert.equal((one.match(/<polyline/g) || []).length, 0, 'one day draws points, not a line');
  assert.equal((one.match(/<circle/g) || []).length, 2);
  const gap = indexHistorySvg([
    { day: '2026-12-26', median_gap_pct: null, matched: 120 },
    { day: '2026-12-27', median_gap_pct: 75.1, matched: null },
    { day: '2026-12-28', median_gap_pct: 74.5, matched: 141 },
  ]);
  assert.ok(!/NaN|undefined/.test(gap));
  assert.ok(gap.includes('<circle'), 'a null value is a gap in the line, never a 0 point');
  assert.equal(indexHistorySvg([]), '');
  assert.equal(indexHistorySvg(null), '');
});

test('sitemapXml: home, /stats, /llms.txt and every /m/<slug>, absolute URLs, lastmod today', () => {
  const xml = sitemapXml({ origin: 'https://board.example/', day: '2026-12-28', slugs: ['model-a', 'model-b', 'model-a', 'a&b'] });
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.ok(xml.includes('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">') && xml.trimEnd().endsWith('</urlset>'));
  for (const loc of ['https://board.example/', 'https://board.example/stats', 'https://board.example/changes', 'https://board.example/calculator', 'https://board.example/cards', 'https://board.example/mcp', 'https://board.example/.well-known/mcp.json', 'https://board.example/llms.txt', 'https://board.example/m/model-a', 'https://board.example/m/model-b', 'https://board.example/m/a%26b']) {
    assert.ok(xml.includes(`<loc>${loc}</loc>`), `sitemap lists ${loc}`);
  }
  assert.ok(xml.includes('<loc>https://board.example/api/daily-brief</loc>'), 'the daily brief is listed (v15)');
  assert.equal((xml.match(/<loc>/g) || []).length, 24, 'duplicate slugs listed once; the MCP server card, the daily brief, the six v17 pages, /leaderboard (v30), /index (v31), /finding (v33), /history (v38), /spread (v40) and /premium (v52) are listed too');
  assert.equal((xml.match(/<lastmod>2026-12-28<\/lastmod>/g) || []).length, 24, 'every url lastmod today');
  // v17: the multi-page research site
  for (const loc of ['https://board.example/prices', 'https://board.example/venues', 'https://board.example/diem', 'https://board.example/charts', 'https://board.example/api-docs', 'https://board.example/about']) {
    assert.ok(xml.includes(`<loc>${loc}</loc>`), `sitemap lists ${loc}`);
  }
  assert.ok(!xml.includes('https://board.example//'), 'no double slash');
  // no slugs: still home, stats, changes, calculator and llms.txt
  const bare = sitemapXml({ origin: 'https://board.example', day: '2026-12-28', slugs: [] });
  assert.equal((bare.match(/<loc>/g) || []).length, 21, 'the nine pre-v17 pages, the six v17 pages (/prices, /venues, /diem, /charts, /api-docs, /about), /leaderboard (v30), /index (v31), /finding (v33), /history (v38), /spread (v40) and /premium (v52)');
  // default day is today's UTC date
  const today = new Date().toISOString().slice(0, 10);
  assert.ok(sitemapXml({ origin: 'https://board.example' }).includes(`<lastmod>${today}</lastmod>`));
});

test('v6 statsPageHtml: daily price index section (chart + delta line) and biggest movers since yesterday', () => {
  const today = {
    day: '2026-12-28', median_gap_pct: 74.5, avg_gap_pct: 71, matched: 141, free_rows: 50,
    source_wins: { venice: 0, openrouter: 1, antseed: 51, surplus: 89, total: 141 },
    cheapest_blend_usd: 0.0001, median_cheapest_usd: 0.04, diem_staked: 29594.09,
    total_models: { venice: 198, openrouter: 496, antseed: 416, surplus: 277, surplus_markets: 549, free_rows: 50 },
  };
  const yesterday = { ...today, day: '2026-12-27', median_gap_pct: 75.1, avg_gap_pct: 70.5, matched: 138, diem_staked: 29400, cheapest_blend_usd: 0.0002, median_cheapest_usd: 0.039 };
  const index = { today, yesterday, delta: indexDelta(today, yesterday), history: [yesterday, today], days: 2, from_day: '2026-12-27', to_day: '2026-12-28' };
  const movers = biggestMovers({
    against_day: '2026-12-27',
    prices: [
      { slug: 'model-a', source: 'venice', field: 'input', from: 2, to: 3, pct: 50, dir: 'up' },
      { slug: 'model-b', source: 'antseed', field: 'output', from: 4, to: 1, pct: -75, dir: 'down' },
    ],
  }, IDX_BOARD.rows, 12);
  const page = statsPageHtml(GOOD_STATS, { origin: 'https://board.example', fetchedAt: '2026-12-28T06:00:00.000Z', index, movers });
  for (const s of ['Daily price index', 'id="index"', 'id="index-delta"', 'Index vs 2026-12-27', 'median gap -0.6 pts', 'matched +3', 'median cheapest +$0.001', 'DIEM staked +194.09', 'lowest -$0.0001', 'Index history', 'Biggest movers since yesterday', 'id="movers"', 'model-a', 'Model A', 'up', 'down', '+$1.00', '-$3.00', 'spot']) {
    assert.ok(page.includes(s), `stats page has: ${s}`);
  }
  assert.equal((page.match(/<polyline/g) || []).length >= 2, true, 'the index history chart draws its lines');
  for (const t of ['div', 'section', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'p', 'h1', 'h2', 'h3', 'ul', 'li', 'pre', 'span', 'header', 'footer']) {
    const open = (page.match(new RegExp('<' + t + '[ >]', 'g')) || []).length;
    const close = (page.match(new RegExp('</' + t + '>', 'g')) || []).length;
    assert.equal(open, close, `${t} balances`);
  }
  assert.ok(!/NaN|undefined/.test(page));
  // first day of the index: no delta, and the movers section says why it is empty
  const firstDay = statsPageHtml(GOOD_STATS, { origin: 'https://board.example', index: { today, yesterday: null, delta: null, history: [today], days: 1, from_day: '2026-12-28' }, movers: biggestMovers(null, IDX_BOARD.rows, 12) });
  assert.ok(firstDay.includes('no earlier day is stored yet'));
  assert.ok(firstDay.includes('no earlier day snapshot'));
  assert.ok(!/NaN|undefined/.test(firstDay));
  // a stored day with a failed read shows an em dash, never 0
  const partial = statsPageHtml(GOOD_STATS, { index: { today: { ...today, median_gap_pct: null, diem_staked: null, median_cheapest_usd: null }, yesterday: null, delta: null, history: [{ ...today, median_gap_pct: null, diem_staked: null, median_cheapest_usd: null }], days: 1 } });
  assert.ok(partial.includes('Index: median gap') && partial.includes('—'));
  assert.ok(partial.includes('<div class="k">DIEM staked</div><div class="v">—</div>'), 'a null DIEM staked is an em dash, never 0');
  assert.ok(!/\$0\.00\b/.test(partial), 'no $0.00 for a failed read');
  assert.ok(!/NaN|undefined/.test(partial));
});

test('v6 index card: median gap and matched models, first-day note, then the delta and a sparkline once a second day is stored', () => {
  assert.ok(CARD_NAMES.includes('index'), 'index is a card name');
  const base = { fetched_at: '2026-12-28T09:46:00.000Z' };
  assert.ok(statCardSvg('index', base).includes('no index row yet'), 'no index: says so, never 0');
  const today = { day: '2026-12-28', median_gap_pct: 74.5, avg_gap_pct: 70.5, matched: 141, free_rows: 50, cheapest_blend_usd: 0.0005, median_cheapest_usd: null, diem_staked: 29594.35 };
  const first = statCardSvg('index', { ...base, index: { today, yesterday: null, delta: null, history: [today], days: 1 } }, { at: '2026-12-28T09:46:00.000Z' });
  for (const s of ['Daily inference price index', '74.5%', '141 matched models', 'avg 70.5%', 'lowest $0.0005', 'DIEM staked 29,594.35', 'FIRST DAY OF THE INDEX']) assert.ok(first.includes(s), `index card has ${s}`);
  assert.ok(!/NaN|undefined/.test(first));
  const y = { ...today, day: '2026-12-27', median_gap_pct: 75.1 };
  const withHist = statCardSvg('index', { ...base, index: { today, yesterday: y, delta: indexDelta(today, y), history: [y, today], days: 2 } }, { at: '2026-12-28T09:46:00.000Z' });
  for (const s of ['INDEX VS 2026-12-27', 'median gap -0.6 pts', 'matched models 0', 'median gap over 2 stored days']) assert.ok(withHist.includes(s), `index card with history has ${s}`);
  assert.ok(withHist.includes('<polyline'), 'a sparkline is drawn when 2+ days are stored');
  assert.ok(!/NaN|undefined/.test(withHist));
  const alias = { ...base, index: { today, yesterday: null, delta: null, history: [today] } };
  assert.equal(statCardSvg('daily-index', alias), statCardSvg('index', alias), 'daily-index is an alias');
});

test('v6 index card: source wins (a bar and the counts), the median cheapest blend, and the source whose wins moved most', () => {
  const base = { fetched_at: '2026-12-28T10:03:00.000Z' };
  const today = {
    day: '2026-12-28', median_gap_pct: 74.5, avg_gap_pct: 71.1, matched: 141, free_rows: 50,
    source_wins: { venice: 0, openrouter: 1, antseed: 58, surplus: 82, total: 141 },
    cheapest_blend_usd: 0.0004, median_cheapest_usd: 0.4423, diem_staked: 29594.36,
  };
  const first = statCardSvg('index', { ...base, index: { today, yesterday: null, delta: null, history: [today], days: 1 } }, { at: base.fetched_at });
  for (const s of ['74.5%', '141 matched models', 'lowest $0.0004', 'median cheapest $0.4423', 'DIEM staked 29,594.36', 'CHEAPEST SOURCE, 141 MATCHED MODELS', 'Surplus 82', 'AntSeed 58', 'OpenRouter 1', 'Venice 0', 'FIRST DAY OF THE INDEX']) {
    assert.ok(first.includes(s), `index card has ${s}`);
  }
  assert.ok(!first.includes('no index row yet'), 'a stored row is never drawn as the empty state');
  assert.ok(!/NaN|undefined/.test(first));
  // yesterday: surplus won 3 fewer, antseed 3 more -> the largest move is shown signed
  const y = { ...today, day: '2026-12-27', source_wins: { venice: 0, openrouter: 1, antseed: 55, surplus: 85, total: 141 } };
  const withDelta = statCardSvg('index', { ...base, index: { today, yesterday: y, delta: indexDelta(today, y), history: [y, today], days: 2 } }, { at: base.fetched_at });
  for (const s of ['INDEX VS 2026-12-27', 'Surplus cheapest -3', 'median gap 0.0 pts', 'median gap over 2 stored days']) assert.ok(withDelta.includes(s), `index card delta has ${s}`);
  assert.ok(!/NaN|undefined/.test(withDelta));
  // an index row with no recorded wins says so, never 0 Surplus / 0 AntSeed
  const noWins = statCardSvg('index', { ...base, index: { today: { ...today, source_wins: null }, yesterday: null, delta: null, history: [] } }, { at: base.fetched_at });
  assert.ok(noWins.includes('not recorded in this index row'), 'missing source wins is said, not drawn as zeros');
  assert.ok(!/Surplus 0|AntSeed 0/.test(noWins));
});

// ── v8: the day diff for /changes (priceChanges, sourcePresence, dayChanges, changesPageHtml) ──

/** A compact snapshot: rows keyed by compact key, v/o/a/x = [in, out] per source. */
const snap = (day, rows, extra = {}) => ({
  day, fetched_at: `${day}T00:05:00.000Z`, rows,
  diem: { supply: 37694.51, staked: 29594.09, share_pct: 78.51 },
  antseed: { sellers: 108, settled_24h_usd: 12323.8, models: 20 },
  surplus: { markets: 549, reference_models: 277, spot_ok: true, spot_matched: 20 },
  ...extra,
});
const r = (k, s, v, o, a, x, f = 0, d = null) => ({ k, s, v, o, a, x, f, d });

test('priceChanges: every change, both fields, direction as up/down and rose/cut, sorted by USD move', () => {
  const diff = {
    against_day: '2026-12-28',
    prices: [
      { slug: 'gemini-4-carbon', source: 'venice', field: 'input', from: 5, to: 0.45, pct: -91, dir: 'down' },
      { slug: 'gemini-4-carbon', source: 'venice', field: 'output', from: 25, to: 0.9, pct: -96.4, dir: 'down' },
      { slug: 'z-ai-glm-5-3', source: 'openrouter', field: 'input', from: 0.2, to: 0.4, pct: 100, dir: 'up' },
      { slug: 'z-ai-glm-5-3', source: 'surplus', field: 'input', from: 1, to: 0.5, pct: -50, dir: 'down', spot: true },
      { slug: 'bad', source: 'venice', field: 'input', from: null, to: 1, pct: null, dir: 'up' },
      { slug: 'same', source: 'venice', field: 'input', from: 2, to: 2, pct: 0, dir: 'up' },
    ],
  };
  const rows = [{ slug: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }, { slug: 'z-ai-glm-5-3', name: 'GLM 5.3' }];
  const out = priceChanges(diff, rows);
  assert.equal(out.length, 4, 'null and unchanged entries are dropped');
  assert.equal(out[0].slug, 'gemini-4-carbon');
  assert.equal(out[0].field, 'output', 'largest USD move first (25 -> 0.9 = -24.1)');
  assert.equal(out[0].delta_usd, -24.1);
  assert.equal(out[0].dir, 'down');
  assert.equal(out[0].move, 'cut', 'a lower price is a cut');
  assert.equal(out[0].name, 'Gemini 4 Carbon', 'the row name is used when known');
  assert.equal(out[0].url, '/m/gemini-4-carbon');
  assert.equal(out[0].pct, -96.4);
  assert.ok(out.some((c) => c.move === 'rose' && c.dir === 'up'), 'a higher price is rose/up');
  const spot = out.find((c) => c.source === 'surplus');
  assert.equal(spot.spot, true, 'a Surplus spot change is flagged');
  assert.equal(spot.name, 'GLM 5.3');
  assert.deepEqual(priceChanges(null), [], 'no diff -> no changes, never a throw');
  assert.deepEqual(priceChanges({ prices: [] }), []);
});

test('sourcePresence: which sources a snapshot actually holds prices for', () => {
  const full = snap('2026-12-29', [r('a', 'a', [1, 2], [1, 2], [1, 2], [1, 2])]);
  assert.deepEqual(sourcePresence(full), { venice: true, openrouter: true, antseed: true, deepinfra: false, surplus: true });
  const noAnt = snap('2026-12-29', [r('a', 'a', [1, 2], [1, 2], null, null)]);
  assert.deepEqual(sourcePresence(noAnt), { venice: true, openrouter: true, antseed: false, deepinfra: false, surplus: false });
  // a day whose Surplus live spot read failed holds no spot asks, so the spot column is not compared
  const noSpot = snap('2026-12-29', [r('a', 'a', [1, 2], [1, 2], [1, 2], [1, 2])], { surplus: { markets: null, spot_ok: false } });
  assert.equal(sourcePresence(noSpot).surplus, false, 'spot_ok:false means the spot column is absent');
  assert.equal(sourcePresence(null), null);
  // a row with a null price is not a price
  const nulled = snap('2026-12-29', [r('a', 'a', [null, null], [1, 2], null, null)]);
  assert.equal(sourcePresence(nulled).venice, false);
});

test('dayChanges: the day diff with per-source counts; a source not read on both days is null, never 0', () => {
  const prev = snap('2026-12-28', [
    r('carbon', 'gemini-4-carbon', [5, 25], [4, 20], [0.8, 2], [4, 20]),
    r('glm', 'z-ai-glm-5-3', [1.75, 5.5], [1.75, 5.5], [0.2, 0.6], null),
  ]);
  const cur = snap('2026-12-29', [
    r('carbon', 'gemini-4-carbon', [2.5, 12.5], [4, 20], [0.8, 2], [4, 20]),
    r('glm', 'z-ai-glm-5-3', [1.75, 5.5], [0.875, 2.75], [0.2, 0.6], null),
  ]);
  const rows = [{ slug: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }, { slug: 'z-ai-glm-5-3', name: 'GLM 5.3' }];
  const v = dayChanges({ day: '2026-12-29', prev, cur, rows });
  assert.equal(v.day, '2026-12-29');
  assert.equal(v.against_day, '2026-12-28');
  assert.equal(v.compared, true);
  // carbon venice input 5->2.5 and output 25->12.5; glm openrouter input 1.75->0.875 and output 5.5->2.75
  assert.equal(v.counts.changes, 4);
  assert.equal(v.counts.models, 2);
  assert.equal(v.counts.cut, 4);
  assert.equal(v.counts.rose, 0);
  assert.equal(v.by_source.venice.changes, 2);
  assert.equal(v.by_source.venice.compared, true);
  assert.equal(v.by_source.openrouter.changes, 2);
  assert.equal(v.by_source.antseed.changes, 0, 'a compared source with no change is a real 0');
  assert.equal(v.by_source.antseed.compared, true);
  assert.equal(v.by_source.surplus.changes, 0, 'both days hold carbon spot ask: compared, and no change');
  assert.equal(v.by_source.surplus.compared, true);
  assert.equal(v.by_source.surplus.unavailable, null);
  assert.equal(v.note, null, 'there were changes, so no "no changes" note');
  for (const c of v.changes) assert.ok(['rose', 'cut'].includes(c.move));
  // a day with no change at all says so, and every compared source reads 0
  const same = dayChanges({ day: '2026-12-29', prev, cur: prev, rows });
  assert.equal(same.counts.changes, 0);
  assert.equal(same.note, 'no changes');
  assert.equal(same.by_source.venice.changes, 0);
  // a source absent on the earlier day is not compared, never 0 changes
  const prevNoAnt = snap('2026-12-28', [r('carbon', 'gemini-4-carbon', [5, 25], [4, 20], null, [4, 20])]);
  const noAnt = dayChanges({ day: '2026-12-29', prev: prevNoAnt, cur, rows });
  assert.equal(noAnt.by_source.antseed.compared, false);
  assert.equal(noAnt.by_source.antseed.changes, null, 'AntSeed was not read on the earlier day: unavailable, not 0');
  // a day with no earlier day has nothing to compare: no day total at all (null, never 0) and the
  // note says why — v16: an unmeasurable coverage gates the aggregate off
  const first = dayChanges({ day: '2026-12-28', prev: null, cur: prev, rows });
  assert.equal(first.counts.changes, null, 'no earlier day: the day total is null, never 0');
  assert.equal(first.counts.suppressed, true);
  assert.equal(first.gates.aggregate, false);
  assert.equal(first.gates.state, 'not_measurable');
  assert.equal(first.gates.per_row, 'always', 'the per-row gate is always on');
  assert.equal(first.compared, false);
  assert.ok(first.note.includes('no earlier stored day'));
  for (const src of CHANGE_SOURCES) assert.equal(first.by_source[src].compared, false);
  // no snapshot at all
  const none = dayChanges({ day: '2026-12-29', prev: null, cur: null, rows });
  assert.equal(none.counts.changes, null, 'no snapshot: null, never 0');
  assert.equal(none.note, 'no snapshot is stored for this day');
  // v16: a low-coverage pair (85% of the smaller day) gates the aggregate off but keeps every
  // row-backed change listed, and the gap is suppressed (null, never 0)
  const thinPrev = snap('2026-12-28', [
    ...Array.from({ length: 85 }, (_, i) => r(`m${i}`, `m-${i}`, [1, 2], null, null, null)),
    ...Array.from({ length: 15 }, (_, i) => r(`old${i}`, `old-${i}`, [1, 2], null, null, null)),
  ]);
  const thinCur = snap('2026-12-29', [
    ...Array.from({ length: 85 }, (_, i) => r(`m${i}`, `m-${i}`, [0.5, 2], null, null, null)),
    ...Array.from({ length: 15 }, (_, i) => r(`new${i}`, `new-${i}`, [1, 2], null, null, null)),
  ]);
  const thin = dayChanges({ day: '2026-12-29', prev: thinPrev, cur: thinCur, rows: [] });
  assert.equal(thin.coverage.coverage, 0.85);
  assert.equal(thin.low_coverage, true);
  assert.equal(thin.gates.aggregate, false);
  assert.equal(thin.gates.state, 'low_coverage');
  assert.equal(thin.counts.changes, null, 'the day total is null on a low-coverage day, never 0');
  assert.equal(thin.counts.models, null);
  assert.equal(thin.counts.rose, null);
  assert.equal(thin.counts.cut, null);
  assert.ok(thin.counts.reason.includes('coverage 85% is below the 90% threshold'), thin.counts.reason);
  assert.equal(thin.gap.models_with_gap, null, 'the gap is null on a low-coverage day, never 0');
  assert.equal(thin.gap.suppressed, true);
  assert.equal(thin.gap.reason, 'no gap: coverage 85% is below the 90% threshold');
  assert.equal(thin.changes.length, 85, 'every row-backed change (a model in both stored days) stays listed');
  assert.equal(thin.changes.every((c) => /^m-\d+$/.test(c.slug)), true, 'and only a row present in both days is listed');
  assert.ok(thin.note.includes('the day total and the gap are not reported'), thin.note);
  // the per-source counts are aggregates too: null (never 0) on a low-coverage day, and the page
  // says "not reported" rather than printing a 0
  for (const src of CHANGE_SOURCES) {
    assert.equal(thin.by_source[src].changes, null, `${src} count is null on a low-coverage day`);
    if (src === 'venice') {
      assert.equal(thin.by_source[src].compared, true, 'venice was compared (its rows are listed)');
      assert.ok(/not reported/.test(thin.by_source[src].unavailable ?? ''), thin.by_source[src].unavailable);
    } else {
      assert.equal(thin.by_source[src].compared, false, `${src} held no price on both days in this fixture`);
    }
  }
  const thinHtml = changesPageHtml({ origin: 'https://board.example', fetchedAt: thinCur.fetched_at, day: '2026-12-29', days: ['2026-12-29', '2026-12-28'], view: thin });
  assert.ok(thinHtml.includes('id="low-coverage"'), 'the low-coverage banner is on the page');
  assert.ok(thinHtml.includes('day total not reported'), 'the tiles say the day total is not reported');
  assert.ok(thinHtml.includes('not reported'), 'and the per-source counts say so too');
  assert.ok(!/NaN|undefined/.test(thinHtml));
  assert.ok(thinHtml.includes('id="changes-table"'), 'the row-backed changes are listed');
  // tags balance on the low-coverage page too
  for (const t of ['div', 'section', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'p', 'h1', 'h2', 'h3', 'ul', 'li', 'span', 'header', 'footer']) {
    const open = (thinHtml.match(new RegExp('<' + t + '[ >]', 'g')) || []).length;
    const close = (thinHtml.match(new RegExp('</' + t + '>', 'g')) || []).length;
    assert.equal(open, close, `low-coverage /changes ${t} tags balance`);
  }
  // at 92% (above the threshold) the aggregate is shown with the dropped-row count beside it
  const okPrev = snap('2026-12-28', [
    ...Array.from({ length: 92 }, (_, i) => r(`m${i}`, `m-${i}`, [1, 2], null, null, null)),
    ...Array.from({ length: 8 }, (_, i) => r(`old${i}`, `old-${i}`, [1, 2], null, null, null)),
  ]);
  const okCur = snap('2026-12-29', [
    ...Array.from({ length: 92 }, (_, i) => r(`m${i}`, `m-${i}`, [0.5, 2], null, null, null)),
    ...Array.from({ length: 8 }, (_, i) => r(`new${i}`, `new-${i}`, [1, 2], null, null, null)),
  ]);
  const okDay = dayChanges({ day: '2026-12-29', prev: okPrev, cur: okCur, rows: [] });
  assert.equal(okDay.coverage.coverage, 0.92);
  assert.equal(okDay.low_coverage, false);
  assert.equal(okDay.gates.aggregate, true);
  assert.equal(okDay.gates.state, 'shown');
  assert.equal(okDay.counts.changes, 92, 'the day total is shown at 92%');
  assert.equal(okDay.counts.suppressed, undefined);
  assert.equal(okDay.coverage.dropped, 8, 'the dropped-row count rides beside the total');
  assert.equal(okDay.gap.suppressed, false, 'the gap is shown at 92%');
  assert.ok(!/NaN|undefined/.test(JSON.stringify(v)));
});

test('v8 changesPageHtml: date header, counts, rows with old -> new and direction, links, Atom, day selector', () => {
  // v23: DeepInfra is the fifth source, so both days carry a `d` price too: five sources compared
  const prev = snap('2026-12-28', [
    r('carbon', 'gemini-4-carbon', [5, 25], [4, 20], [0.8, 2], [4, 20], 0, [4, 20]),
    r('glm', 'z-ai-glm-5-3', [1.75, 5.5], [1.75, 5.5], [0.2, 0.6], null, 0, [1, 3]),
  ]);
  const cur = snap('2026-12-29', [
    r('carbon', 'gemini-4-carbon', [2.5, 12.5], [4, 20], [0.8, 2], [4, 20], 0, [4, 20]),
    r('glm', 'z-ai-glm-5-3', [1.75, 5.5], [0.875, 2.75], [0.2, 0.6], null, 0, [1, 3]),
  ]);
  const rows = [{ slug: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }, { slug: 'z-ai-glm-5-3', name: 'GLM 5.3' }];
  const view = dayChanges({ day: '2026-12-29', prev, cur, rows });
  const html = changesPageHtml({ origin: 'https://board.example', fetchedAt: cur.fetched_at, day: '2026-12-29', days: ['2026-12-29', '2026-12-28'], view });
  assert.ok(html.startsWith('<!doctype html>'));
  assert.ok(html.includes('viewport') && html.includes('overflow-x:auto'), 'mobile-first with scrollable tables');
  assert.ok(html.includes('Price changes — 2026-12-29'), 'the day is in the title');
  assert.ok(html.includes('against 2026-12-28'));
  for (const s of ['Every price change', 'Price changes', 'Models changed', 'Rose', 'Cut', 'Gemini 4 Carbon', 'GLM 5.3', 'Venice', 'OpenRouter', 'cut', '$5.00', '$2.50', '$25.00', '$12.50', '-50%', 'href="/m/gemini-4-carbon"', 'href="/feed.xml"', 'href="/stats"', 'href="/changes?date=2026-12-28"', 'Atom']) {
    assert.ok(html.includes(s), `/changes has ${s}`);
  }
  assert.ok(html.includes('rel="alternate"') && html.includes('application/atom+xml'), 'Atom link in the head');
  // every source was compared here: no unavailable pill, and AntSeed/Surplus read a real 0 changes
  assert.ok(!html.includes('>unavailable<'), 'all four sources had prices on both days');
  // a source absent on the earlier day says unavailable, never 0 changes
  const prevNoAnt = snap('2026-12-28', [r('carbon', 'gemini-4-carbon', [5, 25], [4, 20], null, [4, 20])]);
  const noAntView = dayChanges({ day: '2026-12-29', prev: prevNoAnt, cur, rows });
  const noAntHtml = changesPageHtml({ origin: 'https://board.example', fetchedAt: cur.fetched_at, day: '2026-12-29', days: ['2026-12-29', '2026-12-28'], view: noAntView });
  assert.ok(noAntHtml.includes('unavailable'), 'a source not read on both days says unavailable');
  assert.ok(noAntHtml.includes('not compared: the source had no prices on both days'));
  assert.ok(!/NaN|undefined/.test(html));
  // a day with no change says "no changes"
  const same = dayChanges({ day: '2026-12-29', prev, cur: prev, rows });
  const noCh = changesPageHtml({ origin: 'https://board.example', fetchedAt: cur.fetched_at, day: '2026-12-29', days: ['2026-12-29', '2026-12-28'], view: same });
  assert.ok(noCh.includes('no changes'));
  assert.ok(noCh.includes('id="no-changes"'));
  // no snapshot stored for the asked day
  const missing = changesPageHtml({ origin: 'https://board.example', fetchedAt: cur.fetched_at, day: '2026-01-01', days: ['2026-12-29'], view: null, requested: '2026-01-01' });
  assert.ok(missing.includes('No snapshot is stored for 2026-01-01'));
  assert.ok(missing.includes('href="/changes?date=2026-12-29"'), 'the stored days are still offered');
  // no snapshots at all is honest, not an empty table claiming 0 changes
  const none = changesPageHtml({ origin: 'https://board.example', fetchedAt: null, day: '2026-12-29', days: [], view: null });
  assert.ok(none.includes('No daily snapshot is stored yet'));
  // tags balance
  for (const t of ['div', 'section', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'p', 'h1', 'h2', 'h3', 'ul', 'li', 'span', 'header', 'footer']) {
    const open = (html.match(new RegExp('<' + t + '[ >]', 'g')) || []).length;
    const close = (html.match(new RegExp('</' + t + '>', 'g')) || []).length;
    assert.equal(open, close, `/changes ${t} tags balance`);
  }
});

test('v20 dayChanges: last_changed per (model, source) row from the stored snapshots, and the page prints unchanged since', () => {
  // three stored days: m-flat never moves, m-yday moved yesterday, m-today moves today, m-new is new
  const s28 = snap('2026-12-28', [
    r('flat', 'm-flat', [1, 2], null, null, null),
    r('ychg', 'm-yday', [3, 4], null, null, null),
    r('tchg', 'm-today', [5, 6], null, null, null),
  ]);
  const s29 = snap('2026-12-29', [
    r('flat', 'm-flat', [1, 2], null, null, null),
    r('ychg', 'm-yday', [3.5, 4], null, null, null),
    r('tchg', 'm-today', [5, 6], null, null, null),
  ]);
  const s30 = snap('2026-12-30', [
    r('flat', 'm-flat', [1, 2], null, null, null),
    r('ychg', 'm-yday', [3.5, 4], null, null, null),
    r('tchg', 'm-today', [5.5, 6], null, null, null),
    r('new', 'm-new', [9, 9], null, null, null),
  ]);
  const v = dayChanges({ day: '2026-12-30', prev: s29, cur: s30, rows: [], snaps: [s28, s29, s30] });
  const lc = v.last_changed;
  assert.ok(lc, 'dayChanges carries a last_changed block');
  assert.equal(lc.day, '2026-12-30');
  assert.ok(lc.rule.includes('unchanged since'));
  assert.equal(lc.note, v.last_changed_note, 'the note rides at the top level too');
  const by = (s) => lc.rows.find((r) => r.slug === s);
  assert.equal(by('m-flat').last_changed, '2026-12-28');
  assert.equal(by('m-flat').unchanged_since, '2026-12-28');
  assert.equal(by('m-flat').days_flat, 2);
  assert.equal(by('m-flat').unchanged_label, 'unchanged since 2026-12-28 (3 stored days)');
  assert.equal(by('m-yday').last_changed, '2026-12-29');
  assert.equal(by('m-yday').unchanged_since, '2026-12-29');
  assert.equal(by('m-today').last_changed, '2026-12-30');
  assert.equal(by('m-today').unchanged_since, null);
  assert.equal(by('m-today').changed_today, true);
  assert.equal(by('m-new').last_changed, null, 'no history: never a made-up date');
  assert.deepEqual(lc.counts, { rows: 4, changed_today: 1, flat: 2, no_history: 1, oldest_unchanged_since: '2026-12-28' });
  // a row in `changes` moved today: its last_changed is the day shown and unchanged_since is null
  assert.equal(v.changes.length, 1);
  assert.equal(v.changes[0].slug, 'm-today');
  assert.equal(v.changes[0].last_changed, '2026-12-30');
  assert.equal(v.changes[0].unchanged_since, null);
  assert.equal(v.changes[0].days_flat, 0);
  // without `snaps`, dayChanges falls back to the two days it was given (no crash, shorter history)
  const two = dayChanges({ day: '2026-12-30', prev: s29, cur: s30, rows: [] });
  assert.equal(two.last_changed.rows.find((r) => r.slug === 'm-flat').last_changed, '2026-12-29', 'with two days, the earliest is 12-29');
  assert.equal(two.last_changed.rows.find((r) => r.slug === 'm-new').last_changed, null);
  // no snapshot at all: no last_changed block, never a made-up date
  const none = dayChanges({ day: '2026-12-30', prev: null, cur: null, rows: [] });
  assert.equal(none.last_changed, null);
  // the page renders the flat rows as "unchanged since <day>" and says a flat row is not fresh evidence
  const html = changesPageHtml({ origin: 'https://board.example', fetchedAt: s30.fetched_at, day: '2026-12-30', days: ['2026-12-30', '2026-12-29', '2026-12-28'], view: v });
  assert.ok(html.includes('id="unchanged"'), 'the unchanged-since section is on the page');
  assert.ok(html.includes('id="unchanged-table"'));
  assert.ok(html.includes('unchanged since 2026-12-28'), 'the stalest flat row prints its last changed day');
  assert.ok(html.includes('unchanged since 2026-12-29'));
  assert.ok(html.includes('not a re-confirmed price'), 'the page says a flat row is not fresh evidence');
  assert.ok(!/NaN|undefined/.test(html), 'no NaN or undefined on the page');
  for (const t of ['div', 'section', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'p', 'h1', 'h2', 'h3', 'ul', 'li', 'span', 'header', 'footer']) {
    const open = (html.match(new RegExp('<' + t + '[ >]', 'g')) || []).length;
    const close = (html.match(new RegExp('</' + t + '>', 'g')) || []).length;
    assert.equal(open, close, `v20 /changes ${t} tags balance`);
  }
  // a view without last_changed (an older payload) renders no unchanged section at all
  const plain = changesPageHtml({ origin: 'https://board.example', fetchedAt: s30.fetched_at, day: '2026-12-30', days: ['2026-12-30'], view: { ...v, last_changed: null } });
  assert.ok(!plain.includes('id="unchanged"'));
  assert.ok(!/NaN|undefined/.test(plain));
});

// ── v9: the matched count split three ways, per-row freshness in stats, and the /stats matched list ──

test('v9 matchedFreshness: matched_total = matched_all_fresh + matched_with_stale_flagged; a stale row is never all-fresh', () => {
  const rows = [
    { slug: 'a', matched: true, cheapest: { source: 'venice', blend: 1 }, stale_sources: [] },
    { slug: 'b', matched: true, cheapest: { source: 'antseed', blend: 2 }, stale_sources: ['surplus'] },
    { slug: 'c', matched: true, cheapest: { source: 'venice', blend: 3 } },
  ];
  const f = matchedFreshness(rows);
  assert.equal(f.matched_total, 3);
  assert.equal(f.matched_with_stale_flagged, 1);
  assert.equal(f.matched_all_fresh, 2);
  assert.equal(f.matched_all_fresh + f.matched_with_stale_flagged, f.matched_total);
  assert.ok(f.note.includes('never in matched_all_fresh'));
  const empty = matchedFreshness([]);
  assert.equal(empty.matched_total, 0);
  assert.equal(empty.matched_all_fresh, 0);
  assert.equal(empty.matched_with_stale_flagged, 0);
  const none = matchedFreshness(null);
  assert.equal(none.matched_total, 0);
});

test('v9 matchedFreshnessList: one compact entry per matched row with its per-source read times, oldest age and stale flag', () => {
  const rows = [
    {
      slug: 'a', name: 'A', cheapest: { source: 'venice', blend: 1 }, gap_pct: 10,
      matched_at: '2026-12-28T10:00:00.000Z',
      matched_at_by_source: { venice: '2026-12-28T10:00:00.000Z', openrouter: '2026-12-28T09:00:00.000Z' },
      oldest_source: 'openrouter', oldest_source_read_at: '2026-12-28T09:00:00.000Z',
      oldest_source_age_at_match: 3600, oldest_source_age_at_match_hours: 1,
      stale_sources: [], stale_sources_detail: [], matched_all_fresh: true,
      freshness_label: 'fresh, oldest read 60m old',
    },
    {
      slug: 'b', name: 'B', cheapest: { source: 'surplus', blend: 0.1 }, gap_pct: 90,
      matched_at: '2026-12-28T10:00:00.000Z',
      matched_at_by_source: { venice: '2026-12-28T10:00:00.000Z', surplus: '2026-12-27T10:00:00.000Z' },
      oldest_source: 'surplus', oldest_source_read_at: '2026-12-27T10:00:00.000Z',
      oldest_source_age_at_match: 86400, oldest_source_age_at_match_hours: 24,
      stale_sources: ['surplus'],
      stale_sources_detail: [{ source: 'surplus', read_at: '2026-12-27T10:00:00.000Z', age_seconds: 86400, age_hours: 24, label: 'stale, 24h' }],
      matched_all_fresh: false, freshness_label: 'surplus stale, 24h',
    },
  ];
  const l = matchedFreshnessList(rows);
  assert.equal(l.length, 2);
  assert.equal(l[0].slug, 'a');
  assert.equal(l[0].cheapest_source, 'venice');
  assert.equal(l[0].cheapest_blend, 1);
  assert.equal(l[0].gap_pct, 10);
  assert.equal(l[0].oldest_source, 'openrouter');
  assert.equal(l[0].oldest_source_age_at_match, 3600);
  assert.equal(l[0].oldest_source_age_at_match_hours, 1);
  assert.deepEqual(l[0].stale_sources, []);
  assert.equal(l[0].matched_all_fresh, true);
  assert.equal(l[1].matched_all_fresh, false);
  assert.equal(l[1].stale_sources_detail[0].label, 'stale, 24h');
  assert.equal(l[1].freshness_label, 'surplus stale, 24h');
  // a row with nothing annotated: nulls and an empty stale list, never a 0 age
  const bare = matchedFreshnessList([{ slug: 'z', matched: true, cheapest: { source: 'venice', blend: 1 } }]);
  assert.equal(bare[0].oldest_source_age_at_match, null);
  assert.equal(bare[0].matched_at_by_source, null);
  assert.deepEqual(bare[0].stale_sources, []);
  assert.equal(bare[0].matched_all_fresh, true);
  assert.deepEqual(matchedFreshnessList(null), []);
});

test('v9 inferenceStats: matched_total/all_fresh/with_stale_flagged + matched_list on the stats object', () => {
  const rows = [
    { slug: 'a', matched: true, free: false, cheapest: { source: 'venice', blend: 1 }, gap_pct: 10, stale_sources: [] },
    { slug: 'b', matched: true, free: false, cheapest: { source: 'antseed', blend: 2 }, gap_pct: 50, stale_sources: ['surplus'], freshness_label: 'surplus stale, 24h' },
  ];
  const s = inferenceStats({ fetched_at: '2026-12-28T10:00:00.000Z', rows, counts: null, diem: {}, antseed: {}, surplus: {} }, { snaps: [] });
  assert.equal(s.matched_rows, 2);
  assert.equal(s.matched_total, 2);
  assert.equal(s.matched_all_fresh, 1);
  assert.equal(s.matched_with_stale_flagged, 1);
  assert.equal(s.matched_freshness.matched_total, 2);
  assert.equal(s.matched_list.length, 2);
  assert.equal(s.matched_list[1].matched_all_fresh, false);
  assert.equal(s.matched_list[1].freshness_label, 'surplus stale, 24h');
});

test('v9 matchedSplit: board counts -> stats top level -> index row, and never a made-up 0', () => {
  const board = { counts: { matched_total: 141, matched_all_fresh: 139, matched_with_stale_flagged: 2 } };
  assert.deepEqual(matchedSplit(board), { total: 141, fresh: 139, stale: 2 });
  assert.equal(matchedSplitLine(board), 'matched_total 141 - matched_all_fresh 139 - matched_with_stale_flagged 2');
  // stats top level (no counts) is read too
  assert.deepEqual(matchedSplit({ matched_total: 10, matched_all_fresh: 9, matched_with_stale_flagged: 1 }), { total: 10, fresh: 9, stale: 1 });
  // a read with no board counts and no index row: all null, never 0
  assert.deepEqual(matchedSplit({ counts: null }), { total: null, fresh: null, stale: null });
  assert.deepEqual(matchedSplit({}), { total: null, fresh: null, stale: null });
  assert.ok(matchedSplitLine({}).includes('—'), 'unknown prints an em dash, never 0');
  // preferRow: an index row's own split is used, and the board split only stands in when it counts the same total
  const idx = { counts: { matched_total: 141, matched_all_fresh: 139, matched_with_stale_flagged: 2 }, index: { today: { matched: 141, matched_all_fresh: 141, matched_with_stale_flagged: 0 } } };
  assert.deepEqual(matchedSplit(idx, null, { preferRow: true }), { total: 141, fresh: 141, stale: 0 }, 'the row split wins');
  const idxNoSplit = { counts: { matched_total: 141, matched_all_fresh: 139, matched_with_stale_flagged: 2 }, index: { today: { matched: 141, matched_all_fresh: null, matched_with_stale_flagged: null } } };
  assert.deepEqual(matchedSplit(idxNoSplit, null, { preferRow: true }), { total: 141, fresh: 139, stale: 2 }, 'a null row split falls back to the board split when the total matches');
  const idxOther = { counts: { matched_total: 140, matched_all_fresh: 140, matched_with_stale_flagged: 0 }, index: { today: { matched: 141 } } };
  assert.deepEqual(matchedSplit(idxOther, null, { preferRow: true }), { total: 141, fresh: null, stale: null }, 'a board split on a different total is not passed off as the row split');
});

test('v9 stat cards: every card prints the matched split line (all fresh + stale-flagged = total), and a stale-flagged read shows it', () => {
  const s = JSON.parse(JSON.stringify(GOOD_STATS));
  s.counts = { matched_total: 141, matched_all_fresh: 139, matched_with_stale_flagged: 2 };
  for (const n of CARD_NAMES) {
    const svg = statCardSvg(n, s, { at: '2026-12-28T06:00:00.000Z', row: n === 'spread' ? s.pricing.cheapest[0] : null });
    assert.ok(svg.includes('matched_total 141 - matched_all_fresh 139 - matched_with_stale_flagged 2'), `${n} carries the split line`);
    assert.ok(!/NaN|undefined/.test(svg), `${n} has no NaN/undefined`);
  }
  // a failed read (no counts, no index): the split line is absent, never a made-up 0
  const failed = statCardSvg('diem', { fetched_at: '2026-12-28T06:00:00.000Z', counts: null, diem: { unavailable: true } });
  assert.ok(!failed.includes('matched_total'), 'no matched count to print: no line, never 0');
  assert.ok(failed.includes('unavailable'), 'and the failed read still says unavailable');
});

test('v9 statsPageHtml: the matched-freshness section lists rows with the oldest source read and its age, and a stale row carries its age', () => {
  const s = JSON.parse(JSON.stringify(GOOD_STATS));
  s.matched_total = 2;
  s.matched_all_fresh = 1;
  s.matched_with_stale_flagged = 1;
  s.matched_list = [
    { slug: 'glm-5-3', name: 'GLM 5.3', cheapest_source: 'antseed', cheapest_blend: 0.3, gap_pct: 88.8, oldest_source: 'venice', oldest_source_age_at_match: 3600, oldest_source_age_at_match_hours: 1, stale_sources: [], matched_all_fresh: true, freshness_label: 'fresh, oldest read 60m old' },
    { slug: 'carbon', name: 'CARBON', cheapest_source: 'openrouter', cheapest_blend: 8, gap_pct: 20, oldest_source: 'surplus', oldest_source_age_at_match: 86400, oldest_source_age_at_match_hours: 24, stale_sources: ['surplus'], matched_all_fresh: false, freshness_label: 'surplus stale, 24h' },
  ];
  const page = statsPageHtml(s, { origin: 'https://board.example', fetchedAt: '2026-12-28T06:00:00.000Z' });
  assert.ok(page.includes('id="freshness"'), 'the matched freshness section is on the page');
  assert.ok(page.includes('Matched models: how fresh each source read is'));
  assert.ok(page.includes('glm-5-3') && page.includes('GLM 5.3'), 'the row links to its model page');
  assert.ok(page.includes('venice 60m'), 'the oldest source read and its age');
  assert.ok(page.includes('surplus 24h'), 'a stale row prints its age');
  assert.ok(page.includes('surplus stale, 24h'), 'the stale label is printed, never a bare "stale"');
  assert.ok(page.includes('<div class="k">Matched models</div><div class="v">2</div>'), 'matched_total tile');
  assert.ok(page.includes('<div class="k">Matched all fresh</div><div class="v">1</div>'), 'matched_all_fresh tile');
  assert.ok(page.includes('<div class="k">Stale-flagged matches</div><div class="v">1</div>'), 'matched_with_stale_flagged tile');
  assert.ok(!/NaN|undefined/.test(page));
  for (const t of ['div', 'section', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'p', 'h1', 'h2', 'h3', 'ul', 'li', 'pre', 'span', 'header', 'footer']) {
    const open = (page.match(new RegExp('<' + t + '[ >]', 'g')) || []).length;
    const close = (page.match(new RegExp('</' + t + '>', 'g')) || []).length;
    assert.equal(open, close, `${t} balances`);
  }
  // no matched list at all: says so, never a 0-row table claiming nothing matched
  const none = statsPageHtml({ ...s, matched_list: [] }, { origin: 'https://board.example' });
  assert.ok(none.includes('No matched priced model in this read'), 'an empty matched list is explained');
  assert.ok(!/0 of 0 matched/.test(none));
});


console.log(`\n${passed} stats tests passed${process.exitCode ? ' (with failures)' : ''}`);
