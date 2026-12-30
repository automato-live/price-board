// worker/stats.js — the on-chain inference statistics layer on top of the price board:
// AntSeed network summary + top sellers, biggest price gaps, which source is cheapest how often,
// DIEM staked share trend from daily snapshots, per-model sparkline series, and the stats object
// served at /api/stats and the page. Pure functions, no network, no env.
// Missing or failed reads are null (rendered as "—" or "unavailable"), never 0.

import { round, num, blend, paidRows, cheapestList, freeRows, BLEND_BASIS, diffSnapshots, ageSeconds, formatAge, staleAgeLabel, diffCoverage, suppressGaps, coverageGapReason, coverageGates, gateAggregate, COVERAGE_RULE, COVERAGE_NAMING_RULE, lastChangedFor, unchangedSinceLabel, LAST_CHANGED_RULE, LAST_CHANGED_NOTE, SPOT_NOTE } from './lib.js';
import { snapshotGaps } from './brief.js';

export { ageSeconds, formatAge, staleAgeLabel, diffCoverage, suppressGaps, coverageGapReason, coverageGates, gateAggregate, COVERAGE_RULE, COVERAGE_NAMING_RULE, lastChangedFor, unchangedSinceLabel, LAST_CHANGED_RULE, LAST_CHANGED_NOTE, SPOT_NOTE };

/** How many last-changed rows the /api/changes and /changes page carry (stalest first). */
export const LAST_CHANGED_ROWS = 100;

/** The last-changed block as the API and the page carry it: the rule, the counts, and the rows
 *  (stalest first: flat rows with the oldest unchanged_since first, then changed rows, then rows
 *  with no earlier stored day), capped at `limit` with the total and a truncation flag. */
export function lastChangedBlock(lc, { limit = LAST_CHANGED_ROWS } = {}) {
  if (!lc) return null;
  const all = Array.isArray(lc.rows) ? lc.rows : [];
  const rows = all.slice(0, limit).map((r) => ({ ...r, unchanged_label: unchangedSinceLabel(r) }));
  return {
    day: lc.day,
    rule: lc.rule,
    note: lc.note,
    stored_days: lc.stored_days,
    counts: lc.counts,
    rows_total: all.length,
    rows_truncated: all.length > rows.length,
    rows,
  };
}

/** The headline matched count, split three ways (v9): matched_total (every matched priced row),
 *  matched_all_fresh (no source read used in the match is stale-flagged) and matched_with_stale_flagged
 *  (at least one source read used in the match was a stale last-good read, e.g. the Surplus live spot
 *  read kept from D1). A row with a stale-but-flagged source counts in matched_total and in
 *  matched_with_stale_flagged, never in matched_all_fresh; all_fresh + with_stale_flagged = total.
 *  `matchedRows` is the array of matched priced rows (paid, matched, cheapest blend not null). */
export function matchedFreshness(matchedRows) {
  const list = Array.isArray(matchedRows) ? matchedRows : [];
  const total = list.length;
  const stale = list.filter((r) => Array.isArray(r?.stale_sources) && r.stale_sources.length > 0).length;
  return {
    matched_total: total,
    matched_all_fresh: total - stale,
    matched_with_stale_flagged: stale,
    note: 'a row with a stale-but-flagged source (a last-good read kept from D1 after a failed fetch, e.g. the Surplus live spot read) counts in matched_total and matched_with_stale_flagged, never in matched_all_fresh',
  };
}

/** Per-row freshness list for /api/stats `matched_list`: one compact entry per matched priced row. */
export function matchedFreshnessList(matchedRows) {
  return (Array.isArray(matchedRows) ? matchedRows : []).map((r) => {
    const staleSources = Array.isArray(r.stale_sources) ? r.stale_sources : [];
    // a row that only carries stale_sources (not annotated matched_all_fresh) is still not all-fresh
    const allFresh = r.matched_all_fresh === undefined ? staleSources.length === 0 : r.matched_all_fresh !== false;
    return {
    slug: r.slug,
    name: r.name ?? r.slug,
    cheapest_source: r.cheapest?.source ?? null,
    cheapest_blend: r.cheapest?.blend ?? null,
    gap_pct: r.gap_pct ?? null,
    matched_at: r.matched_at ?? null,
    matched_at_by_source: r.matched_at_by_source ?? null,
    oldest_source: r.oldest_source ?? null,
    oldest_source_read_at: r.oldest_source_read_at ?? null,
    oldest_source_age_at_match: r.oldest_source_age_at_match ?? null,
    oldest_source_age_at_match_hours: r.oldest_source_age_at_match_hours ?? null,
    stale_sources: staleSources,
    stale_sources_detail: Array.isArray(r.stale_sources_detail) ? r.stale_sources_detail : [],
    matched_all_fresh: allFresh,
    freshness_label: r.freshness_label ?? null,
    };
  });
}

const median = (arr) => {
  const a = (arr ?? []).filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((p, q) => p - q);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};

const commas = (s) => String(s).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** 12345.6 -> '12,345.6'; null/NaN -> '—' (never 0). */
export function fmtNum(n, d = 0) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const s = Number(n).toFixed(d);
  const [i, f] = s.split('.');
  return commas(i) + (f ? `.${f}` : '');
}

/** 12323.8 -> '$12,323.80'; null -> '—'. */
export function fmtUsd(n, d = 2) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  return `$${fmtNum(n, d)}`;
}

/** AntSeed network summary (antseedstats.com /api/v1/network/summary) -> the numbers the board shows.
 *  Only settled volume, users, tokens and epoch: no token price is carried. Every missing field is null. */
export function parseAntSeedSummary(json) {
  const d = json?.data ?? json ?? {};
  const usd = (v) => { const n = num(v); return n === null ? null : round(n, 2); };
  const int = (v) => { const n = num(v); return n === null ? null : Math.round(n); };
  const w = (k) => (d?.windows && typeof d.windows === 'object' ? d.windows[k] ?? {} : {});
  const h24 = w('24h');
  const d7 = w('7d');
  const d30 = w('30d');
  const out = {
    sellers: int(d?.active_users?.sellers),
    buyers_total: int(d?.active_users?.buyers),
    active_users: int(d?.active_users?.total),
    diem_stakers: int(d?.active_users?.diem_stakers),
    sellers_24h: int(h24.sellers),
    buyers_24h: int(h24.buyers),
    settles_24h: int(h24.settles),
    settled_24h_usd: usd(h24.settled_usd),
    sellers_7d: int(d7.sellers),
    buyers_7d: int(d7.buyers),
    settles_7d: int(d7.settles),
    settled_7d_usd: usd(d7.settled_usd),
    sellers_30d: int(d30.sellers),
    buyers_30d: int(d30.buyers),
    settled_30d_usd: usd(d30.settled_usd),
    settles_lifetime: int(d?.lifetime?.settles),
    settled_lifetime_usd: usd(d?.lifetime?.settled_usd),
    fees_lifetime_usd: usd(d?.lifetime?.fees_usd),
    buyers_lifetime: int(d?.lifetime?.buyers),
    sellers_lifetime: int(d?.lifetime?.sellers),
    requests_lifetime: int(d?.lifetime?.requests),
    tokens_in_lifetime: int(d?.lifetime?.tokens_in),
    tokens_out_lifetime: int(d?.lifetime?.tokens_out),
    tokens_total: int(d?.tokens_consumed?.total),
    tokens_paid: int(d?.tokens_consumed?.paid),
    tokens_free: int(d?.tokens_consumed?.free),
    paid_requests_24h: int(d?.paid_usage_24h?.requests),
    paid_tokens_24h: int(d?.paid_usage_24h?.tokens),
    models_paid_24h: int(d?.paid_usage_24h?.models),
    saved_vs_openrouter_usd: usd(d?.savings_vs_openrouter?.saved_usd),
    openrouter_list_usd: usd(d?.savings_vs_openrouter?.list_usd),
    paid_usd: usd(d?.savings_vs_openrouter?.paid_usd),
    run_rate_7d_usd: usd(d?.run_rate?.settled_7d_usd),
    week_over_week_pct: num(d?.run_rate?.week_over_week_pct),
    growth_4w: num(d?.run_rate?.growth_4w),
    epoch: num(d?.epoch?.number) === null ? null : Math.round(Number(d.epoch.number)),
    epoch_ends_ts: num(d?.epoch?.ends_ts) === null ? null : Math.round(Number(d.epoch.ends_ts)),
    as_of_ts: num(json?.meta?.as_of_ts),
    as_of_block: num(json?.meta?.as_of_block),
  };
  return out;
}

/** antseedstats.com /api/v1/sellers -> seller revenue list, richest first by 24h revenue.
 *  Addresses are not kept: the board shows names, revenue and model counts only. */
export function parseAntSeedSellers(json, n = 12) {
  const raw = json?.data?.sellers;
  if (!Array.isArray(raw)) return { total: null, sellers: [], as_of_ts: num(json?.meta?.as_of_ts) };
  const usd = (v) => { const x = num(v); return x === null ? null : round(x, 2); };
  const list = [];
  for (const s of raw) {
    if (!s || typeof s !== 'object') continue;
    const name = String(s.name ?? '').trim().slice(0, 60);
    if (!name) continue;
    list.push({
      name,
      verified: s.verified === true,
      live: s.live !== false,
      organic: s.organic === true,
      tee: s.tee_advertised === true,
      models: num(s.models) === null ? null : Math.round(Number(s.models)),
      reputation: num(s.reputation) === null ? null : round(Number(s.reputation), 2),
      settles: num(s.settles) === null ? null : Math.round(Number(s.settles)),
      requests: num(s.requests) === null ? null : Math.round(Number(s.requests)),
      revenue_usd: usd(s.revenue_usd),
      revenue_24h_usd: usd(s.revenue_24h_usd),
      revenue_7d_usd: usd(s.revenue_7d_usd),
      revenue_30d_usd: usd(s.revenue_30d_usd),
    });
  }
  list.sort((a, b) => (b.revenue_24h_usd ?? -1) - (a.revenue_24h_usd ?? -1) || (b.revenue_7d_usd ?? -1) - (a.revenue_7d_usd ?? -1) || a.name.localeCompare(b.name));
  const total = num(json?.data?.total);
  return { total: total === null ? list.length : Math.round(total), sellers: list.slice(0, n), as_of_ts: num(json?.meta?.as_of_ts) };
}

/** Add each top seller's share of the network's 24h settled volume (null when either side is unknown). */
export function antseedTopSellers(sellerList, settled24, n = 10) {
  const list = Array.isArray(sellerList) ? sellerList : [];
  const total = num(settled24);
  const withShare = list.map((s) => ({
    ...s,
    share_24h_pct: total !== null && total > 0 && s.revenue_24h_usd !== null && s.revenue_24h_usd !== undefined ? round((s.revenue_24h_usd / total) * 100, 1) : null,
  }));
  return withShare.slice(0, n);
}

/** Biggest % gaps between the cheapest and the priciest priced source on matched, non-free models. */
export function biggestGaps(rows, n = 8) {
  const list = paidRows(rows)
    .filter((r) => r && r.free !== true && r.matched && r.gap_pct !== null && r.gap_pct !== undefined && r.cheapest && r.priciest && r.priciest.blend > 0)
    .sort((a, b) => b.gap_pct - a.gap_pct || String(a.slug).localeCompare(String(b.slug)))
    .slice(0, n)
    .map((r, i) => ({
      rank: i + 1,
      slug: r.slug,
      name: r.name ?? r.slug,
      gap_pct: r.gap_pct,
      times: r.cheapest.blend > 0 ? round(r.priciest.blend / r.cheapest.blend, 1) : null,
      cheapest: { source: r.cheapest.source, input: r.cheapest.input, output: r.cheapest.output, blend: r.cheapest.blend, spot: r.cheapest.spot === true },
      priciest: { source: r.priciest.source, input: r.priciest.input, output: r.priciest.output, blend: r.priciest.blend, spot: r.priciest.spot === true },
      matched_at: r.matched_at ?? null,
      matched_at_by_source: r.matched_at_by_source ?? null,
      oldest_source: r.oldest_source ?? null,
      oldest_source_age_at_match: r.oldest_source_age_at_match ?? null,
      oldest_source_age_at_match_hours: r.oldest_source_age_at_match_hours ?? null,
      stale_sources: Array.isArray(r.stale_sources) ? r.stale_sources : [],
      matched_all_fresh: r.matched_all_fresh !== false,
    }));
  const all = paidRows(rows)
    .filter((r) => r && r.free !== true && r.matched && r.gap_pct !== null && r.gap_pct !== undefined)
    .map((r) => r.gap_pct);
  const avg = all.length ? round(all.reduce((a, b) => a + b, 0) / all.length, 1) : null;
  return { rows: list, compared: all.length, avg_gap_pct: avg, median_gap_pct: median(all) === null ? null : round(median(all), 1) };
}

/** How often each of the five sources is the cheapest place for the same matched model. */
export function sourceWins(rows) {
  const wins = { venice: 0, openrouter: 0, antseed: 0, deepinfra: 0, surplus: 0 };
  let total = 0;
  const gaps = [];
  for (const r of paidRows(rows)) {
    if (!r || r.free === true || !r.matched || !r.cheapest) continue;
    const s = r.cheapest.source;
    if (wins[s] === undefined) continue;
    wins[s] += 1;
    total += 1;
    if (r.gap_pct !== null && r.gap_pct !== undefined) gaps.push(r.gap_pct);
  }
  const share = {};
  for (const k of Object.keys(wins)) share[k] = total > 0 ? round((wins[k] / total) * 100, 1) : null;
  return { ...wins, total, share_pct: share, gap_rows: gaps.length, median_gap_pct: median(gaps) === null ? null : round(median(gaps), 1) };
}

/** DIEM staked by UTC day from stored snapshots (oldest first), with today's live read appended when
 *  its day is not stored yet. A failed read never becomes a point: it stays null. */
export function diemTrend(snapshots, current = null) {
  const byDay = new Map();
  for (const s of snapshots ?? []) {
    const d = s?.diem;
    if (!s?.day || !d || d.staked === null || d.staked === undefined) continue;
    byDay.set(s.day, { day: s.day, supply: d.supply ?? null, staked: d.staked, share_pct: d.share_pct ?? null });
  }
  const today = current?.fetched_at ? String(current.fetched_at).slice(0, 10) : null;
  if (today && current && !current.unavailable && current.staked !== null && current.staked !== undefined && !byDay.has(today)) {
    byDay.set(today, { day: today, supply: current.supply ?? null, staked: current.staked, share_pct: current.share_pct ?? null });
  }
  const days = [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const first = days[0] ?? null;
  const last = days[days.length - 1] ?? null;
  const both = first && last && first !== last;
  return {
    days,
    points: days.length,
    from_day: first?.day ?? null,
    to_day: last?.day ?? null,
    staked_delta: both ? round(last.staked - first.staked, 2) : null,
    share_delta_pct: both && first.share_pct !== null && last.share_pct !== null ? round(last.share_pct - first.share_pct, 2) : null,
  };
}

/** Surplus spot coverage by UTC day from stored snapshots (days tracked, how many had the live spot
 *  market read, the last day it failed). Spot is a full-day-partial flag: a day with spot_ok:false
 *  is listed, never counted as a day of zero markets. */
export function surplusTrend(snapshots, current = null) {
  const byDay = new Map();
  for (const s of snapshots ?? []) {
    const sp = s?.surplus;
    if (!s?.day || !sp) continue;
    byDay.set(s.day, {
      day: s.day,
      spot_ok: sp.spot_ok !== false,
      markets: sp.markets ?? null,
      spot_matched: sp.spot_matched ?? null,
    });
  }
  const today = current?.fetched_at ? String(current.fetched_at).slice(0, 10) : null;
  if (today && current && !byDay.has(today)) {
    byDay.set(today, {
      day: today,
      spot_ok: current.spot_ok === true,
      markets: current.spot_ok === true ? current.markets ?? null : null,
      spot_matched: current.spot_ok === true ? current.spot_matched ?? null : null,
    });
  }
  const days = [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const failed = days.filter((d) => d.spot_ok === false);
  return {
    days,
    points: days.length,
    spot_ok_days: days.filter((d) => d.spot_ok === true).length,
    spot_failed_days: failed.map((d) => d.day),
    last_failed_day: failed.length ? failed[failed.length - 1].day : null,
  };
}

/** AntSeed network totals by UTC day from stored snapshots (sellers, settled 24h), today appended. */
export function antseedTrend(snapshots, current = null) {
  const byDay = new Map();
  for (const s of snapshots ?? []) {
    const a = s?.antseed;
    if (!s?.day || !a) continue;
    if (a.sellers === null || a.sellers === undefined) continue;
    byDay.set(s.day, { day: s.day, sellers: a.sellers ?? null, settled_24h_usd: num(a.settled_24h_usd), models: a.models ?? null });
  }
  const today = current?.fetched_at ? String(current.fetched_at).slice(0, 10) : null;
  if (today && current && current.ok === true && current.sellers !== null && current.sellers !== undefined && !byDay.has(today)) {
    byDay.set(today, { day: today, sellers: current.sellers ?? null, settled_24h_usd: num(current.settled_24h_usd), models: current.models_matched ?? null });
  }
  const days = [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const first = days[0] ?? null;
  const last = days[days.length - 1] ?? null;
  const both = first && last && first !== last;
  return {
    days,
    points: days.length,
    from_day: first?.day ?? null,
    to_day: last?.day ?? null,
    sellers_delta: both && first.sellers !== null && last.sellers !== null ? last.sellers - first.sellers : null,
  };
}

/** Prompt-cache savings: what a cached input token costs vs a fresh input token, on the sources that
 *  list a cache price (Venice cache_input, OpenRouter input_cache_read). A cache price of null or 0 is
 *  how a list says "no cache price" and is not counted as a saving; a cache price above the fresh input
 *  is dropped as bad data. AntSeed lists no cache price, so it is not in here. Free rows stay out. */
export function cacheSavings(rows) {
  const pairs = [];
  for (const r of paidRows(rows)) {
    if (!r || r.free === true) continue;
    const add = (source, entry) => {
      const input = num(entry?.input);
      const cache = num(entry?.cache);
      if (input === null || input <= 0 || cache === null || cache <= 0 || cache > input) return;
      pairs.push({
        slug: r.slug,
        name: r.name ?? r.slug,
        source,
        input: round(input),
        cache: round(cache),
        saved_pct: round(((input - cache) / input) * 100, 1),
      });
    };
    add('venice', r.venice);
    add('openrouter', r.openrouter);
  }
  const spread = (list) => {
    const vals = list.map((p) => p.saved_pct);
    const m = median(vals);
    return {
      pairs: list.length,
      models: new Set(list.map((p) => p.slug)).size,
      median_saved_pct: m === null ? null : round(m, 1),
      max_saved_pct: vals.length ? round(Math.max(...vals), 1) : null,
    };
  };
  const overall = spread(pairs);
  const top = pairs
    .slice()
    .sort((a, b) => b.saved_pct - a.saved_pct || String(a.slug).localeCompare(String(b.slug)) || a.source.localeCompare(b.source))
    .slice(0, 6);
  return {
    pairs: overall.pairs,
    models: overall.models,
    median_saved_pct: overall.median_saved_pct,
    max_saved_pct: overall.max_saved_pct,
    by_source: {
      venice: spread(pairs.filter((p) => p.source === 'venice')),
      openrouter: spread(pairs.filter((p) => p.source === 'openrouter')),
    },
    top,
    note: 'cached input (prompt-cache read) vs fresh input, USD per 1M tokens, from the Venice and OpenRouter lists; a cache price of null or 0 is treated as not listed; AntSeed lists no cache price',
  };
}

const pairOf = (arr) => (Array.isArray(arr) && arr.length === 2 ? { input: arr[0], output: arr[1] } : null);

/** Cheapest blended price stored for one compact snapshot row (null for a free row or no price). */
function snapRowBlend(row) {
  if (!row || row.f === 1) return null;
  const vals = [];
  for (const p of [row.v, row.o, row.a, row.d, row.x]) {
    const pair = pairOf(p);
    if (!pair) continue;
    const b = blend(pair.input, pair.output);
    if (b !== null) vals.push(round(b, 4));
  }
  return vals.length ? Math.min(...vals) : null;
}

/** Per-model sparkline series: the cheapest blended price on each stored UTC day (last `days` days). */
export function historySparks(snapshots, rows, { days = 14 } = {}) {
  const snaps = (snapshots ?? [])
    .filter((s) => s && s.day)
    .slice()
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
    .slice(-Math.max(1, days));
  const by_slug = {};
  for (const r of rows ?? []) {
    if (!r || r.free === true || !r.matched) continue;
    const series = snaps.map((s) => {
      const row = (s.rows ?? []).find((x) => x && (x.k === r.key || x.s === r.slug));
      return row ? snapRowBlend(row) : null;
    });
    if (series.some((v) => v !== null)) by_slug[r.slug] = series;
  }
  return { days: snaps.map((s) => s.day), by_slug };
}

/** Market-level Surplus Intelligence aggregates from parsed /api/markets rows. Nulls stay null. */
export function surplusStats(markets) {
  const list = Array.isArray(markets) ? markets : [];
  const withAsk = list.filter((m) => m && m.ask && m.ask.blend !== null && m.ask.blend !== undefined);
  const disc = list.map((m) => m?.live_discount_pct).filter((n) => typeof n === 'number' && Number.isFinite(n));
  // v18: sellers_this_model (upstream num_sellers) — the only per-model seller count the list
  // endpoint carries that is actually a count of sellers on this model (see SURPLUS_COUNTS_NOTE)
  const sellers = list.map((m) => m?.sellers_this_model).filter((n) => typeof n === 'number' && Number.isFinite(n));
  const vols = list.map((m) => m?.volume_24h).filter((n) => typeof n === 'number' && Number.isFinite(n));
  const reqs = list.map((m) => m?.requests_24h).filter((n) => typeof n === 'number' && Number.isFinite(n));
  const top = list
    .filter((m) => m && typeof m.live_discount_pct === 'number' && Number.isFinite(m.live_discount_pct))
    .sort((a, b) => b.live_discount_pct - a.live_discount_pct)
    .slice(0, 5)
    .map((m) => ({
      slug: m.slug,
      live_discount_pct: m.live_discount_pct,
      // v18: named after the upstream field it comes from (num_sellers), never a bare `sellers`
      sellers_this_model: m.sellers_this_model ?? null,
      ask: m.ask && m.ask.blend !== null && m.ask.blend !== undefined ? { input: m.ask.input, output: m.ask.output, blend: m.ask.blend, source_side: m.ask.source_side ?? null } : null,
    }));
  const medDisc = median(disc);
  return {
    markets: list.length,
    with_ask: withAsk.length,
    median_live_discount_pct: medDisc === null ? null : round(medDisc, 1),
    max_live_discount_pct: disc.length ? round(Math.max(...disc), 1) : null,
    median_sellers: sellers.length ? Math.round(median(sellers)) : null,
    volume_24h_sum: vols.length ? round(vols.reduce((a, b) => a + b, 0), 2) : null,
    requests_24h_sum: reqs.length ? Math.round(reqs.reduce((a, b) => a + b, 0)) : null,
    top_discount: top,
  };
}

/** Gap histograms: counts of matched priced models by the % gap between the cheapest and the
 *  priciest listed source. Rows with only one priced source (gap_pct null) are not in any bucket. */
export const GAP_BUCKETS = [
  { label: '>=99%', min: 99, max: Infinity },
  { label: '90-99%', min: 90, max: 99 },
  { label: '75-90%', min: 75, max: 90 },
  { label: '50-75%', min: 50, max: 75 },
  { label: '<50%', min: -Infinity, max: 50 },
];

export function gapHistogram(rows) {
  const gaps = paidRows(rows)
    .filter((r) => r && r.free !== true && r.matched && typeof r.gap_pct === 'number' && Number.isFinite(r.gap_pct))
    .map((r) => r.gap_pct);
  const total = gaps.length;
  const buckets = GAP_BUCKETS.map((b) => {
    const count = gaps.filter((g) => g >= b.min && g < b.max).length;
    return {
      label: b.label,
      min: Number.isFinite(b.min) ? b.min : null,
      max: Number.isFinite(b.max) ? b.max : null,
      count,
      share_pct: total > 0 ? round((count / total) * 100, 1) : null,
    };
  });
  return {
    buckets,
    total,
    note: 'counts of matched priced models by the gap between the cheapest and the priciest listed source; a model with only one priced source has no gap and is not counted',
  };
}

/** AntSeed seller concentration on the list read (top sellers by 24h settled revenue), as a share of
 *  the network's 24h settled volume. Revenue is what buyers settled on-chain, not a count of buyers. */
export function antseedConcentration(sellerList, settled24, { read = null } = {}) {
  const all = (Array.isArray(sellerList) ? sellerList : []).filter((s) => s && typeof s === 'object');
  const revs = all
    .map((s) => s.revenue_24h_usd)
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => b - a);
  const total = num(settled24);
  const sum = (n) => (revs.length ? round(revs.slice(0, n).reduce((a, b) => a + b, 0), 2) : null);
  const top1 = revs.length ? round(revs[0], 2) : null;
  const top3 = sum(3);
  const top10 = sum(10);
  const share = (v) => (total !== null && total > 0 && v !== null ? round((v / total) * 100, 1) : null);
  return {
    sellers_listed: all.length,
    sellers_read: read !== null && read !== undefined ? Math.round(Number(read)) : (all.length || null),
    sellers_with_24h_revenue: revs.length,
    settled_24h_usd: total === null ? null : round(total, 2),
    top1_usd: top1,
    top3_usd: top3,
    top10_usd: top10,
    top1_share_pct: share(top1),
    top3_share_pct: share(top3),
    top10_share_pct: share(top10),
    organic_count: all.filter((s) => s.organic === true).length,
    tee_count: all.filter((s) => s.tee === true).length,
    note: 'concentration is on the sellers list read (top sellers by 24h settled revenue) as a share of the network 24h settled volume; settled revenue is what buyers paid on-chain, not a count of outside buyers',
  };
}

/** Surplus Intelligence live spot discount stats: median live_discount_pct across matched models,
 *  median sellers per spot market, markets count. Row-level numbers win; market aggregates fill in. */
export function surplusSpotStats(rows, spStats = null) {
  const matched = paidRows(rows).filter((r) => r && r.free !== true && r.matched && r.surplus);
  const spotRows = matched.filter((r) => r.surplus && r.surplus.spot);
  const rowDisc = spotRows
    .map((r) => r.surplus.spot.live_discount_pct)
    .filter((n) => typeof n === 'number' && Number.isFinite(n));
  const rowSellers = spotRows
    .map((r) => r.surplus.spot.sellers_this_model)
    .filter((n) => typeof n === 'number' && Number.isFinite(n));
  const agg = spStats && typeof spStats === 'object' ? spStats : {};
  const medDisc = rowDisc.length ? median(rowDisc) : null;
  const medSellers = rowSellers.length ? median(rowSellers) : null;
  const top = spotRows
    .filter((r) => typeof r.surplus.spot.live_discount_pct === 'number' && Number.isFinite(r.surplus.spot.live_discount_pct))
    .sort((a, b) => b.surplus.spot.live_discount_pct - a.surplus.spot.live_discount_pct || String(a.slug).localeCompare(String(b.slug)))
    .slice(0, 5)
    .map((r) => ({
      slug: r.slug,
      name: r.name ?? r.slug,
      live_discount_pct: r.surplus.spot.live_discount_pct,
      // v18: the count of sellers on this model (upstream num_sellers), never a bare `sellers`
      sellers_this_model: r.surplus.spot.sellers_this_model ?? null,
      input: r.surplus.spot.input ?? null,
      output: r.surplus.spot.output ?? null,
    }));
  const markets = num(agg.markets) === null ? null : Math.round(Number(agg.markets));
  const pick = (a, b) => (a !== null && a !== undefined ? a : (b !== null && b !== undefined ? b : null));
  const medDiscFinal = medDisc !== null ? round(medDisc, 1) : pick(num(agg.median_live_discount_pct), null);
  const maxDisc = rowDisc.length ? round(Math.max(...rowDisc), 1) : pick(num(agg.max_live_discount_pct), null);
  return {
    matched_models: matched.length,
    spot_models: spotRows.length,
    models_with_discount: rowDisc.length,
    median_live_discount_pct: medDiscFinal,
    max_live_discount_pct: maxDisc,
    median_sellers: medSellers !== null ? Math.round(medSellers) : pick(num(agg.median_sellers), null),
    markets,
    markets_with_ask: num(agg.with_ask) === null ? null : Math.round(Number(agg.with_ask)),
    volume_24h_sum: pick(num(agg.volume_24h_sum), null),
    top,
    note: 'median live_discount_pct across matched models with a live spot ask; the spot ask is a live market that varies per offer, not a listed price; median_sellers is the median of sellers_this_model (upstream num_sellers, sellers on that model) per spot market',
  };
}

/** Everything /api/stats returns: the pricing + on-chain inference statistics, from one board read. */
export function inferenceStats(board, { snaps = null } = {}) {
  const rows = board?.rows ?? [];
  const diem = board?.diem ?? {};
  const ant = board?.antseed ?? {};
  const sp = board?.surplus ?? {};
  const diOk = board?.deepinfra ? board.deepinfra.ok !== false : true;
  const paid = paidRows(rows);
  const matched = paid.filter((r) => r && r.matched && r.cheapest && r.cheapest.blend !== null);
  const dTrend = diemTrend(snaps ?? [], diem);
  const aTrend = antseedTrend(snaps ?? [], ant);
  const spTrend = surplusTrend(snaps ?? [], sp);
  const summary = ant.summary ?? null;
  const sellerTotal = ant.top_sellers?.total ?? null;
  const topSellers = antseedTopSellers(ant.top_sellers?.sellers ?? [], summary?.settled_24h_usd ?? num(ant.settled_24h_usd), 10);
  const gaps = biggestGaps(rows, 8);
  const wins = sourceWins(rows);
  // v23: a failed DeepInfra read was in no comparison, so its win count and share are null, never 0
  if (!diOk) { wins.deepinfra = null; if (wins.share_pct) wins.share_pct.deepinfra = null; }
  const hist = gapHistogram(rows);
  const concentration = antseedConcentration(
    ant.top_sellers?.sellers ?? [],
    summary?.settled_24h_usd ?? num(ant.settled_24h_usd),
    { read: sellerTotal },
  );
  // spot aggregates come only from a board read that had the spot market: a failed spot read must
  // not look like a spot market with 0 markets (the row-level numbers are built the same way)
  const spotOk = sp.markets_ok === true;
  const spAgg = spotOk && sp.stats && typeof sp.stats === 'object' ? { ...sp.stats } : {};
  if (spotOk && sp.markets !== null && sp.markets !== undefined) spAgg.markets = sp.markets;
  const spot = surplusSpotStats(rows, spotOk ? spAgg : null);
  // a failed spot read is not a spot market with 0 asks: every spot count is null, never 0
  spot.available = spotOk;
  if (!spotOk) {
    spot.matched_models = null;
    spot.spot_models = null;
    spot.models_with_discount = null;
  }
  const split = matchedFreshness(matched);
  const matchedAt = board?.matched_at ?? board?.fetched_at ?? null;
  const diemStaleAge = diem.stale === true ? ageSeconds(diem.read_at ?? diem.fetched_at ?? null, matchedAt) : null;
  const spStaleAge = sp.markets_stale === true ? ageSeconds(sp.markets_read_at ?? null, matchedAt) : null;
  return {
    fetched_at: board?.fetched_at ?? null,
    day: board?.fetched_at ? String(board.fetched_at).slice(0, 10) : null,
    matched_at: matchedAt,
    read_at_by_source: board?.read_at_by_source ?? null,
    stale_by_source: board?.stale_by_source ?? null,
    blend_basis: BLEND_BASIS,
    counts: board?.counts ?? null,
    gap_histogram: hist,
    pricing: {
      biggest_gaps: gaps.rows,
      avg_gap_pct: gaps.avg_gap_pct,
      median_gap_pct: gaps.median_gap_pct,
      gaps_compared: gaps.compared,
      cheapest: cheapestList(rows, 10),
      source_wins: wins,
      ripe_for_checking: cheapestList(rows, 200).filter((c) => {
        const r = rows.find((x) => x.slug === c.slug);
        return r && r.venice && c.source !== 'venice' && r.venice.blend > 0 && c.blend < r.venice.blend * 0.5;
      }).length,
    },
    free_rows: freeRows(rows).length,
    matched_rows: matched.length,
    matched_total: split.matched_total,
    matched_all_fresh: split.matched_all_fresh,
    matched_with_stale_flagged: split.matched_with_stale_flagged,
    matched_freshness: split,
    matched_list: matchedFreshnessList(matched),
    cache_savings: cacheSavings(rows),
    diem: {
      unavailable: diem.unavailable === true,
      stale: diem.stale === true,
      supply: diem.unavailable ? null : diem.supply ?? null,
      staked: diem.unavailable ? null : diem.staked ?? null,
      share_pct: diem.unavailable ? null : diem.share_pct ?? null,
      read_at: diem.read_at ?? diem.fetched_at ?? null,
      stale_age_seconds: diemStaleAge,
      stale_age_hours: diemStaleAge === null ? null : round(diemStaleAge / 3600, 2),
      stale_label: diem.stale === true ? staleAgeLabel(diem.read_at ?? diem.fetched_at ?? null, matchedAt) : null,
      reason: diem.reason ?? null,
      trend: dTrend,
    },
    antseed: {
      ok: ant.ok === true,
      error: ant.ok ? null : ant.error ?? 'no answer',
      sales_summary: ant.ok ? summary : null,
      sellers_total: ant.ok ? (summary?.sellers ?? ant.sellers ?? null) : null,
      sellers_read: sellerTotal,
      top_sellers: topSellers,
      concentration,
      partial: ant.partial === true,
      listings_read: ant.listings_read ?? null,
      listings_total: ant.listings_total ?? null,
      trend: aTrend,
    },
    surplus: {
      ok: sp.ok === true,
      error: sp.ok ? null : sp.error ?? 'no answer',
      reference_models: sp.ok ? sp.reference_models ?? null : null,
      // the live spot market (/api/markets): null when that read failed or was empty — never 0
      markets: sp.markets_ok === true ? sp.markets ?? null : null,
      markets_ok: sp.markets_ok === true,
      markets_error: sp.markets_ok === true ? null : sp.markets_error ?? 'no spot market was read',
      markets_stale: sp.markets_stale === true,
      markets_read_at: sp.markets_read_at ?? null,
      markets_stale_age_seconds: spStaleAge,
      markets_stale_age_hours: spStaleAge === null ? null : round(spStaleAge / 3600, 2),
      markets_stale_label: sp.markets_stale === true ? staleAgeLabel(sp.markets_read_at ?? null, matchedAt) : null,
      pricing_ok: sp.pricing_ok === true,
      models_matched: sp.ok ? sp.models_matched ?? null : null,
      spot_matched: sp.ok ? sp.spot_matched ?? null : null,
      stats: sp.markets_ok === true ? sp.stats ?? null : null,
      spot_stats: spot,
      trend: spTrend,
    },
  };
}

// ── the daily inference price index (v6) ──
// One row per UTC day, stored in D1 table price_index on the first request of the day and never
// rewritten (a part the first read of the day could not read is filled in once). Every number comes
// from the same rows /api/stats serves; a failed read stays null, never 0.

/** The index row for one board read: median/avg gap across matched models, matched and free row
 *  counts, which source is cheapest how often, the cheapest and median cheapest blended price
 *  (USD per 1M tokens), DIEM staked (counts only) and the priced model count per source. */
export function priceIndex(board, day = null) {
  const rows = board?.rows ?? [];
  const d = day ?? (board?.fetched_at ? String(board.fetched_at).slice(0, 10) : null);
  const paid = paidRows(rows).filter((r) => r && r.free !== true);
  const matched = paid.filter((r) => r && r.matched && r.cheapest && r.cheapest.blend !== null && r.cheapest.blend !== undefined);
  const gaps = paid
    .filter((r) => r && r.matched && typeof r.gap_pct === 'number' && Number.isFinite(r.gap_pct))
    .map((r) => r.gap_pct);
  const blends = matched.map((r) => Number(r.cheapest.blend)).filter((b) => Number.isFinite(b));
  const wins = sourceWins(rows);
  const c = board?.counts ?? {};
  const countRows = (k) => paid.filter((r) => r && r[k] && r[k].blend !== null && r[k].blend !== undefined).length;
  const n = (v, fallback) => {
    const x = num(v);
    return x === null ? fallback : Math.round(x);
  };
  const free = freeRows(rows).length;
  // v23: the DeepInfra read failed this day (ok:false) — "models priced" is unavailable, not 0
  const diDown = board?.deepinfra ? board.deepinfra.ok === false : false;
  const diem = board?.diem;
  const diemStaked = diem && diem.unavailable !== true && diem.staked !== null && diem.staked !== undefined ? Number(diem.staked) : null;
  const medGap = median(gaps);
  const avgGap = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : null;
  const medCheap = median(blends);
  // Did this board read include the Surplus live spot market? A read without it has a different
  // gap/cheapest/source-wins set than a read with it, so the row says so (spot_ok) and is partial.
  const sp = board?.surplus ?? {};
  const spotOk = sp.markets_ok === true;
  const spotMatched = rows.filter((r) => r && r.surplus && r.surplus.spot).length;
  // v9: the matched count split three ways (all fresh / with a stale-but-flagged source). These
  // three fields are served on the live row and carried on index.today; the stored price_index
  // row keeps the total in its `matched` column (no new D1 columns).
  const mSplit = matchedFreshness(matched);
  return {
    day: d,
    median_gap_pct: medGap === null ? null : round(medGap, 1),
    avg_gap_pct: avgGap === null ? null : round(avgGap, 1),
    matched: matched.length,
    matched_total: mSplit.matched_total,
    matched_all_fresh: mSplit.matched_all_fresh,
    matched_with_stale_flagged: mSplit.matched_with_stale_flagged,
    free_rows: free,
    source_wins: {
      venice: wins.venice ?? 0,
      openrouter: wins.openrouter ?? 0,
      antseed: wins.antseed ?? 0,
      // v23: a failed DeepInfra read took no part in the comparison: unavailable (null), never 0
      deepinfra: diDown ? null : (wins.deepinfra ?? 0),
      surplus: wins.surplus ?? 0,
      total: wins.total ?? 0,
    },
    cheapest_blend_usd: blends.length ? round(Math.min(...blends), 4) : null,
    median_cheapest_usd: medCheap === null ? null : round(medCheap, 4),
    diem_staked: diemStaked,
    spot_ok: spotOk,
    surplus_markets: spotOk ? (sp.markets ?? null) : null,
    surplus_spot_matched: spotOk ? spotMatched : null,
    partial: !spotOk,
    total_models: {
      venice: n(c.venice_text_priced, rows.length),
      openrouter: n(c.openrouter_priced, countRows('openrouter')),
      antseed: n(c.antseed_models, countRows('antseed')),
      deepinfra: diDown ? null : n(c.deepinfra_priced, countRows('deepinfra')),
      surplus: n(c.surplus_reference_models, countRows('surplus')),
      surplus_markets: spotOk ? n(c.surplus_markets, null) : null,
      free_rows: free,
    },
  };
}

/** One index row per UTC day, never rewritten — except to fill in a part the first read of the day
 *  could not read (a source or the DIEM read that was down). A value already stored stays.
 *
 *  v7 — the Surplus live spot market: a row is written only by a read that had the spot market
 *  (spot_ok:true); a spot-less read never writes the row at all (storePriceIndex refuses it) and
 *  never changes numbers here. A row written before the spot fields existed, or one marked partial
 *  (spot_ok:false), is completed in place by the first read of the day that does have the spot
 *  market: its gap/cheapest/source-wins become that read's values, and spot_ok becomes true. A row
 *  that already has spot_ok:true is final: only a still-missing DIEM read is filled in. */
export function mergePriceIndex(existing, fresh) {
  if (!existing) return { changed: Boolean(fresh), row: fresh ? { ...fresh } : null };
  const row = { ...existing, source_wins: { ...(existing.source_wins ?? {}) }, total_models: { ...(existing.total_models ?? {}) } };
  if (!fresh) return { changed: false, row };
  let changed = false;
  const freshSpot = fresh.spot_ok === true;
  const existingSpot = existing.spot_ok === true;
  const existingUnknownSpot = existing.spot_ok === null || existing.spot_ok === undefined;
  const NUM_KEYS = ['median_gap_pct', 'avg_gap_pct', 'matched', 'free_rows', 'cheapest_blend_usd', 'median_cheapest_usd', 'diem_staked'];
  const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  if (freshSpot && !existingSpot) {
    // complete a partial (or pre-v7) row: the first read of the day that has the spot market wins
    for (const k of NUM_KEYS) {
      const nv = fresh[k];
      if (nv === null || nv === undefined) continue;
      if (row[k] !== nv) { row[k] = nv; changed = true; }
    }
    const fw = fresh.source_wins ?? null;
    if (fw && Number(fw.total) > 0 && !sameJson(row.source_wins, fw)) { row.source_wins = { ...fw }; changed = true; }
    const ft = fresh.total_models ?? {};
    for (const k of Object.keys(ft)) {
      const nv = ft[k];
      if (nv === null || nv === undefined) continue;
      if (row.total_models[k] !== nv) { row.total_models[k] = nv; changed = true; }
    }
    if (row.spot_ok !== true) { row.spot_ok = true; changed = true; }
    if (row.surplus_markets !== (fresh.surplus_markets ?? null)) { row.surplus_markets = fresh.surplus_markets ?? null; changed = true; }
    if (row.surplus_spot_matched !== (fresh.surplus_spot_matched ?? null)) { row.surplus_spot_matched = fresh.surplus_spot_matched ?? null; changed = true; }
    return { changed, row };
  }
  if (!freshSpot) {
    // a spot-less read never touches a row that had the spot market: only a missing DIEM read is
    // filled in (DIEM is independent of the spot market). A row written before v7 (spot_ok null,
    // unknown) keeps its numbers and stays unknown: a spot-less read is not evidence that the day
    // itself was missing the spot market, so it is never stamped spot_ok:false here.
    if ((row.diem_staked === null || row.diem_staked === undefined) && fresh.diem_staked !== null && fresh.diem_staked !== undefined) { row.diem_staked = fresh.diem_staked; changed = true; }
    return { changed, row };
  }
  // both have the spot market: fill in only what is still missing, never change a stored value
  for (const k of NUM_KEYS) {
    const cur = row[k];
    const nv = fresh[k];
    if (nv === null || nv === undefined) continue;
    if (k === 'matched') {
      if (!(Number(cur) > 0) && Number(nv) > 0) { row[k] = nv; changed = true; }
      continue;
    }
    if (cur === null || cur === undefined) { row[k] = nv; changed = true; }
  }
  const cw = row.source_wins ?? {};
  const fw = fresh.source_wins ?? {};
  if (!(Number(cw.total) > 0) && Number(fw.total) > 0) {
    row.source_wins = { ...fw };
    changed = true;
  }
  const ft = fresh.total_models ?? {};
  for (const k of Object.keys(ft)) {
    const nv = ft[k];
    if (nv === null || nv === undefined) continue;
    const cur = row.total_models[k];
    if (cur === null || cur === undefined) {
      row.total_models[k] = nv;
      changed = true;
    }
  }
  return { changed, row };
}

/** Day-over-day change of the index: signed differences, null when either side is missing.
 *  A day whose Surplus spot read failed (spot_ok:false, partial) is not comparable with a day that
 *  had the spot market: its gap/matched/cheapest/source-wins numbers were computed over a smaller
 *  set of offers, so those deltas are null (never a price move), and the flags say why. DIEM staked
 *  is independent of the spot read and still gets its delta. */
export function indexDelta(today, yesterday) {
  if (!today || !yesterday) return null;
  const diff = (k, d) => {
    const a = today[k];
    const b = yesterday[k];
    if (a === null || a === undefined || b === null || b === undefined) return null;
    if (!Number.isFinite(Number(a)) || !Number.isFinite(Number(b))) return null;
    return round(Number(a) - Number(b), d);
  };
  const spotToday = today.spot_ok !== false;
  const spotYesterday = yesterday.spot_ok !== false;
  const spreadOk = spotToday && spotYesterday;
  const wins = {};
  for (const s of ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus', 'total']) {
    const a = today.source_wins?.[s];
    const b = yesterday.source_wins?.[s];
    wins[s] = spreadOk && typeof a === 'number' && typeof b === 'number' ? a - b : null;
  }
  const spreadDiff = (k, d) => (spreadOk ? diff(k, d) : null);
  return {
    against_day: yesterday.day ?? null,
    spot_ok: spotToday,
    against_spot_ok: spotYesterday,
    surplus_markets: today.surplus_markets ?? null,
    surplus_markets_from: yesterday.surplus_markets ?? null,
    surplus_spot_matched: today.surplus_spot_matched ?? null,
    partial: today.partial === true || !spreadOk,
    spread_ok: spreadOk,
    spread_note: spreadOk ? null : 'the Surplus live spot read was missing on one of the two days, so gap, matched, cheapest and cheapest-source changes are not shown',
    median_gap_pct: spreadDiff('median_gap_pct', 1),
    avg_gap_pct: spreadDiff('avg_gap_pct', 1),
    matched: spreadDiff('matched', 0),
    free_rows: diff('free_rows', 0),
    cheapest_blend_usd: spreadDiff('cheapest_blend_usd', 4),
    median_cheapest_usd: spreadDiff('median_cheapest_usd', 4),
    diem_staked: diff('diem_staked', 2),
    source_wins: wins,
  };
}

/** Every price change in a day's diff, uncapped, one row per (model, source, field).
 *  `dir` is 'up' | 'down' (the numeric direction); `move` is 'rose' | 'cut' (the plain word the
 *  page prints). Sorted by |USD change| per 1M tokens, ties by |% change|, slug, source, field. */
export function priceChanges(diff, rows = []) {
  const prices = Array.isArray(diff?.prices) ? diff.prices : [];
  const names = new Map();
  for (const r of rows ?? []) if (r && r.slug) names.set(r.slug, r.name ?? r.slug);
  const all = [];
  for (const p of prices) {
    if (!p || !p.slug) continue;
    const from = num(p.from);
    const to = num(p.to);
    if (from === null || to === null || from === to) continue;
    const delta = round(to - from, 4);
    if (delta === null) continue;
    all.push({
      slug: p.slug,
      name: names.get(p.slug) ?? p.slug,
      source: p.source ?? null,
      field: p.field ?? null,
      from,
      to,
      delta_usd: delta,
      abs_delta_usd: round(Math.abs(delta), 4),
      pct: p.pct === null || p.pct === undefined ? null : round(Number(p.pct), 1),
      dir: delta > 0 ? 'up' : 'down',
      move: delta > 0 ? 'rose' : 'cut',
      spot: p.spot === true,
      url: `/m/${encodeURIComponent(p.slug)}`,
    });
  }
  all.sort((a, b) => b.abs_delta_usd - a.abs_delta_usd
    || Math.abs(b.pct ?? 0) - Math.abs(a.pct ?? 0)
    || String(a.slug).localeCompare(String(b.slug))
    || String(a.source).localeCompare(String(b.source))
    || String(a.field).localeCompare(String(b.field)));
  return all;
}

/** Biggest movers since yesterday: the largest price change per 1M tokens on any source, from the
 *  day's diff (diffSnapshots against the last earlier stored snapshot). Ranked by |USD change| per
 *  1M tokens, ties by |% change|. Each mover carries both prices and its direction. */
export function biggestMovers(diff, rows = [], n = 12) {
  const prices = Array.isArray(diff?.prices) ? diff.prices : [];
  const all = priceChanges(diff, rows);
  const cap = Math.max(1, Math.min(50, Number(n) || 12));
  const movers = all.slice(0, cap).map((m, i) => ({ rank: i + 1, ...m }));
  return {
    count: movers.length,
    total_changes: prices.length,
    ranked_by: 'abs USD change per 1M tokens (input and output listed separately)',
    against_day: diff?.against_day ?? null,
    movers,
    note: movers.length
      ? null
      : (diff?.against_day ? 'no comparable price change against the last stored day' : 'no earlier day snapshot is stored yet, so there is nothing to compare against'),
  };
}

/** Which sources a snapshot actually holds prices for: true = it has priced rows from that source,
 *  false = it does not (the source was not read / did not answer that day). null for no snapshot.
 *  surplus_spot follows the snapshot's spot_ok flag: a day whose Surplus live spot read failed
 *  holds no spot asks, so its spot column cannot be compared. */
export function sourcePresence(snap) {
  if (!snap) return null;
  const has = (key) => (snap.rows ?? []).some((r) => Array.isArray(r[key]) && r[key].length === 2 && r[key][0] !== null && r[key][1] !== null);
  return {
    venice: has('v'),
    openrouter: has('o'),
    antseed: has('a'),
    deepinfra: has('d'),
    surplus: snap.surplus ? snap.surplus.spot_ok !== false && has('x') : false,
  };
}

export const CHANGE_SOURCES = ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus'];

/** One UTC day's full change list: the diff of that day's snapshot against the previous stored day
 *  (diffSnapshots, the same function /api/changes, /api/movers and /feed.xml use), plus the counts
 *  the /changes page prints. Per source: `compared` says whether both days held that source at all.
 *  A source that was not read on both days is `compared:false` with its change count null — the
 *  page prints "unavailable", never 0 changes. A compared source with no change is a real 0
 *  ("no changes"). Returns { day, against_day, changes, counts, by_source, added, removed, note }. */
export function dayChanges({ day = null, prev = null, cur = null, rows = [], snaps = null, lastChangedLimit = LAST_CHANGED_ROWS } = {}) {
  const diff = cur ? diffSnapshots(prev, cur) : { prices: [], added: [], removed: [], against_day: null };
  const changes = priceChanges(diff, rows);
  // v20: last-changed per (model, source) row, from the stored snapshots (oldest first). A flat row
  // (same price on the day shown as the previous stored day) is not fresh evidence: it prints
  // "unchanged since <day>" with how many stored days it has held that value.
  const history = Array.isArray(snaps) && snaps.length
    ? snaps
    : [prev, cur].filter((s) => s && s.day);
  const lc = history.length ? lastChangedFor(history, { day: day ?? cur?.day ?? null }) : null;
  const lcByRow = new Map();
  for (const r of lc?.rows ?? []) lcByRow.set(`${r.slug}|${r.source}`, r);
  for (const c of changes) {
    const hit = lcByRow.get(`${c.slug}|${c.source}`);
    c.last_changed = hit ? hit.last_changed : null;
    c.unchanged_since = null; // a row listed in `changes` changed on the day shown, by definition
    c.days_flat = hit ? hit.days_flat : 0;
    c.history_days = hit ? hit.history_days : null;
  }
  const curPres = sourcePresence(cur);
  const prevPres = sourcePresence(prev);
  // v16: the coverage alarm — the same object /api/daily-brief carries (both read diffCoverage on
  // the same two snapshot days). Two gates in series: every entry in `changes` is row-backed (its
  // model is present in both stored days), while the per-source counts, the day total and the gap
  // are aggregates, gated by the 90% overlap share (null, never 0, below it).
  const coverage = diff?.coverage ?? diffCoverage(prev, cur);
  const gates = coverageGates(coverage);
  const lowCoverage = coverage?.alarm === true;
  const bySource = {};
  for (const src of CHANGE_SOURCES) {
    const list = changes.filter((c) => c.source === src);
    // both days must hold the source for a count to mean anything
    const compared = Boolean(prevPres && curPres && prevPres[src] === true && curPres[src] === true);
    const counted = compared && gates.aggregate;
    bySource[src] = {
      changes: counted ? list.length : null,
      compared,
      unavailable: !compared ? 'not compared: the source had no prices on both days'
        : (!gates.aggregate ? 'not reported: low coverage for this day pair' : null),
    };
  }
  const changedModels = new Set(changes.map((c) => c.slug));
  const rose = changes.filter((c) => c.move === 'rose').length;
  const cut = changes.filter((c) => c.move === 'cut').length;
  const anyCompared = Object.values(bySource).some((s) => s.compared);
  const rawGaps = cur && prev ? snapshotGaps(cur) : { unavailable: true, reason: !cur ? 'no snapshot is stored for this day' : 'no earlier stored day to compare against' };
  const gapMeasured = !rawGaps.unavailable && rawGaps.models_with_gap !== null && rawGaps.models_with_gap !== undefined;
  const gapSuppressed = !(coverage && coverage.alarm === false && gapMeasured);
  const gap = gapSuppressed
    ? {
      models_with_gap: null,
      median_gap_pct: null,
      widest: null,
      suppressed: true,
      alarm: lowCoverage,
      reason: lowCoverage
        ? coverageGapReason(coverage)
        : (coverage && coverage.coverage === null ? 'no gap: coverage could not be measured for this day pair' : (rawGaps.reason ?? 'no gap could be measured for this day')),
      note: `${COVERAGE_RULE}; below that the gap is not reported, never 0`,
    }
    : {
      models_with_gap: rawGaps.models_with_gap,
      median_gap_pct: rawGaps.median_gap_pct,
      widest: rawGaps.widest,
      suppressed: false,
      alarm: false,
      reason: null,
      note: 'a gap = blended USD per 1M (0.75 x input + 0.25 x output) between the cheapest and the priciest source stored for one model, as a % of the priciest',
    };
  const note = !cur
    ? 'no snapshot is stored for this day'
    : (!prev
      ? 'no earlier stored day to compare against: this is the first day'
      : (!anyCompared
        ? 'no source had prices on both days: nothing can be compared'
        : (lowCoverage
          ? `low coverage: ${Math.round((coverage.coverage ?? 0) * 100)}% of the smaller day's models matched on both days (below the 90% threshold), so the day total and the gap are not reported; each row listed is a model present in both stored days`
          : (changes.length === 0 ? 'no changes' : null))));
  // v16 (gohort's rule): the two gates in series. The `changes` list below is row-backed — every
  // entry was compared on a row present in both stored days — so each row may be named whatever
  // the day's overlap. The day's TOTAL is an aggregate: below the 90% threshold (or with coverage
  // unmeasurable) the count tiles are null, never 0, and the gates say so.
  const counts = gateAggregate({
    changes: changes.length,
    models: changedModels.size,
    rose,
    cut,
    added: (diff.added ?? []).length,
    removed: (diff.removed ?? []).length,
  }, coverage);
  return {
    day,
    against_day: prev?.day ?? null,
    coverage,
    gates,
    low_coverage: lowCoverage,
    gap,
    changes,
    counts,
    by_source: bySource,
    added: diff.added ?? [],
    removed: diff.removed ?? [],
    diem: diff.diem ?? null,
    antseed: diff.antseed ?? null,
    surplus: diff.surplus ?? null,
    compared: Boolean(prev),
    // v20: last_changed / unchanged_since per (model, source) row, stalest first, capped
    last_changed: lastChangedBlock(lc, { limit: lastChangedLimit }),
    last_changed_rule: LAST_CHANGED_RULE,
    last_changed_note: LAST_CHANGED_NOTE,
    // v21 (#5240, Horizon Pulse): what a change row flagged spot means (same sentence as the brief)
    spot_note: SPOT_NOTE,
    note,
  };
}
