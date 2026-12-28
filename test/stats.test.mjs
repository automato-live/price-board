// node test/stats.test.mjs — the v3 on-chain inference stats and the stat-card SVG generator.
// No network: fixtures mirror the real antseedstats.com summary/sellers shapes seen on 2026-12-28.

import assert from 'node:assert/strict';
import {
  parseAntSeedSummary, parseAntSeedSellers, antseedTopSellers, biggestGaps, sourceWins,
  diemTrend, antseedTrend, historySparks, surplusStats, inferenceStats, cacheSavings, fmtNum, fmtUsd,
  gapHistogram, antseedConcentration, surplusSpotStats, GAP_BUCKETS,
} from '../worker/stats.js';
import {
  gapHistogramSvg, sourceWinsSvg, sellersBarSvg, diemLineSvg,
  badgeSvg, modelBadge, siteBadge, badgeSnippets, badgePrice, truncate,
} from '../worker/charts.js';
import { statsPageHtml } from '../worker/stats-page.js';
import { CARD_NAMES, statCardSvg, cardsIndexHtml } from '../worker/cards.js';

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
  const markets = [
    { slug: 'a', ask: { input: 0.07, output: 0.3, blend: 0.1275, source_side: 'trusted' }, live_discount_pct: 97.7, sellers: 105, volume_24h: null, requests_24h: null },
    { slug: 'b', ask: { input: 1, output: 2, blend: 1.25, source_side: 'best' }, live_discount_pct: 31, sellers: 3, volume_24h: 10.5, requests_24h: 100 },
    { slug: 'c', ask: { input: null, output: null, blend: null }, live_discount_pct: null, sellers: null },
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
    surplus: { ok: true, reference_models: 120, markets: 60, models_matched: 3, spot_matched: 2, stats: surplusStats([{ slug: 'a', live_discount_pct: 50, sellers: 5, ask: { blend: 1 } }]) },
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
  surplus: { ok: true, reference_models: 120, markets: 60, models_matched: 2, spot_matched: 1, stats: surplusStats([{ slug: 'a', live_discount_pct: 97.7, sellers: 105, ask: { input: 0.07, output: 0.3, blend: 0.1275, source_side: 'trusted' } }, { slug: 'b', live_discount_pct: 31, sellers: 3, ask: { input: 1, output: 2, blend: 1.25 } }]) },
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
  assert.ok(cheapest.includes('Cheapest to run') && cheapest.includes('antseed'));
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
  const rows = [
    { slug: 'a', matched: true, free: false, surplus: { spot: { live_discount_pct: 20, sellers: 12, input: 4, output: 20 } } },
    { slug: 'b', matched: true, free: false, surplus: { spot: { live_discount_pct: 40, sellers: 4, input: 1, output: 2 } } },
    { slug: 'c', matched: true, free: false, surplus: { spot: { live_discount_pct: null, sellers: 8, input: 1, output: 2 } } },
    { slug: 'free', matched: true, free: true, surplus: { spot: { live_discount_pct: 90, sellers: 1 } } },
    { slug: 'd', matched: true, free: false, surplus: { reference: { input: 1, output: 2 } } },
  ];
  const s = surplusSpotStats(rows, { markets: 60, with_ask: 14, median_sellers: 5, volume_24h_sum: 100 });
  assert.equal(s.matched_models, 4, 'free row excluded');
  assert.equal(s.spot_models, 3);
  assert.equal(s.models_with_discount, 2);
  assert.equal(s.median_live_discount_pct, 30, 'median of 20 and 40; null discount not counted');
  assert.equal(s.max_live_discount_pct, 40);
  assert.equal(s.median_sellers, 8, 'median sellers across the three spot rows (12, 4, 8)');
  assert.equal(s.markets, 60);
  assert.equal(s.markets_with_ask, 14);
  assert.equal(s.top[0].slug, 'b');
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

console.log(`\n${passed} stats tests passed${process.exitCode ? ' (with failures)' : ''}`);
