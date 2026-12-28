// worker/index.js — the live inference price board (v6).
// Fetches Venice's, OpenRouter's and Surplus Intelligence's public price lists and AntSeed's trusted
// listings at request time (cached ~10 min in memory, per isolate), reads DIEM supply/staked from
// Base over 5 public RPCs (last good read kept in D1), stores one snapshot per UTC day in D1
// (table `snapshots`) and one daily inference price index row per UTC day (table `price_index`),
// and serves the board, per-model pages, an Atom feed, a sitemap and a JSON API for agents.
//
// Routes:
//   GET /                          the board (public/index.html)
//   GET /m/<slug>                  one model, server-rendered, with an inline SVG history chart
//   GET /stats                     server-rendered inference statistics page: daily price index
//                                  + history chart + index vs yesterday, biggest movers, inline SVG charts
//   GET /badge/site.svg            embeddable shields-style site badge
//   GET /badge/<slug>.svg          embeddable shields-style badge for one model
//   GET /feed.xml                  Atom 1.0 feed of the day's changes
//   GET /sitemap.xml               home, /stats, /llms.txt and every /m/<slug>, lastmod = today
//   GET /llms.txt                  what this board is, its endpoints, units and sources
//   GET /api/prices                every row: Venice, OpenRouter, AntSeed, Surplus, cheapest, % gap
//   GET /api/model?slug=<id>       one model, with its history
//   GET /api/changes               what changed vs the last stored UTC day snapshot
//   GET /api/alerts                the same diff as JSON, shaped for alerts
//   GET /api/movers?n=12           biggest movers since yesterday: largest price change per 1M tokens
//   GET /api/cheapest?n=20         matched, priced models ranked by cheapest blended price
//   GET /api/history?slug=<id>     price per source by day, from snapshots
//   GET /api/watchlist?slugs=a,b,c the board rows for a slug list (backing the watchlist panel)
//   GET /api/diem                  DIEM supply and staked (counts only), from Base; last good read if stale
//   GET /api/antseed               AntSeed network summary (antseedstats.com, CC BY 4.0)
//   GET /api/stats                 the on-chain inference statistics + `index` (today + 60-day history)
//   GET /api/health                what is fresh and what failed
// Everything JSON carries fetched_at and source. A failed read is null, never 0.

import {
  URLS, DIEM, BLEND, BLEND_BASIS,
  parseVenice, parseOpenRouter, parseAntSeed, parseSurplusPrices, parseSurplusMarkets,
  buildRows, cheapestList, freeRows, paidRows,
  makeSnapshot, diffSnapshots, historyFor, findRow, parseDiem, normalizeId,
  diemWithFallback, modelPageHtml, atomFeed, llmsTxt, sitemapXml,
} from './lib.js';
import {
  parseAntSeedSummary, parseAntSeedSellers, antseedTopSellers,
  biggestGaps, sourceWins, diemTrend, antseedTrend, historySparks, surplusStats, inferenceStats,
  priceIndex, mergePriceIndex, indexDelta, biggestMovers,
} from './stats.js';
import { CARD_NAMES, resolveCardName, statCardSvg, statCardPng, cardsIndexHtml } from './cards.js';
import { badgeSvg, modelBadge, siteBadge } from './charts.js';
import { statsPageHtml } from './stats-page.js';

const SOURCES = {
  venice: { url: URLS.venice, note: 'model_spec.pricing.{input,output}.usd, USD per 1M tokens, read from the public list' },
  openrouter: { url: URLS.openrouter, note: 'pricing.{prompt,completion} per token x 1e6, read from the public list' },
  antseed: { url: URLS.antseedPrices, note: 'antseedstats.com/api/v1/prices?trusted=true (CC BY 4.0, antseedstats.com); trusted sellers only, cheapest paid listing per model; free ($0) listings kept apart' },
  surplus: {
    prices: URLS.surplusPrices,
    markets: URLS.surplusMarkets,
    note: 'Surplus Intelligence: /v1/prices reference matrix in USD per 1M (provider "venice" = reference price, lowest = cheapest provider listed); /api/markets live spot best ask in micro-dollars per 1M (divided by 1e6). The spot ask is a spot market that varies per offer.',
  },
  diem: { url: 'https://mainnet.base.org eth_call', note: 'DIEM ERC-20 totalSupply() and totalStaked() on Base over 5 public RPCs, last good read kept in D1; counts only' },
};

const CACHE_MS = 10 * 60 * 1000;
const mem = { board: null, boardAt: 0, inflight: null };
// rendered PNG cards, keyed by card + slug + the board read they were drawn from (10-min, like the board)
const pngMem = new Map();
const PNG_MEM_MAX = 24;

const nowIso = () => new Date().toISOString();
const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);
const hostOf = (u) => { try { return new URL(u).host; } catch { return u; } };

async function getJson(url, ms = 12000) {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'automato-price-board' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/** One eth_call on one RPC. */
async function rpcCall(rpc, to, data, ms = 8000) {
  const r = await fetch(rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] }),
    signal: AbortSignal.timeout(ms),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  if (j?.result && typeof j.result === 'string') return j.result;
  throw new Error(j?.error?.message ?? 'no result');
}

/** DIEM supply + staked: try each of the 5 public Base RPCs for both selectors; first RPC that
 *  answers both with a readable value wins. Returns { unavailable: true, reason } when all fail. */
async function readDiem() {
  const reasons = [];
  for (let i = 0; i < DIEM.rpcs.length; i++) {
    const rpc = DIEM.rpcs[i];
    try {
      const [supplyHex, stakedHex] = await Promise.all([
        rpcCall(rpc, DIEM.contract, DIEM.supplySelector),
        rpcCall(rpc, DIEM.contract, DIEM.stakedSelector),
      ]);
      const d = parseDiem(supplyHex, stakedHex);
      if (d) {
        return {
          ...d,
          fetched_at: nowIso(),
          rpc: hostOf(rpc),
          rpcs_tried: i + 1,
          source: 'Base eth_call: totalSupply() and totalStaked() on DIEM, counts only',
        };
      }
      reasons.push(`${hostOf(rpc)}: unreadable response`);
    } catch (e) {
      reasons.push(`${hostOf(rpc)}: ${String(e?.message ?? e).slice(0, 60)}`);
    }
  }
  return {
    unavailable: true,
    reason: reasons.join('; ').slice(0, 240),
    rpcs_tried: DIEM.rpcs.length,
    fetched_at: nowIso(),
    source: 'base eth_call',
  };
}

// ── D1: last good DIEM read (table diem_last, one row) ──
async function ensureDiemLast(env) {
  if (!env?.DB) return false;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS diem_last (id INTEGER PRIMARY KEY, supply REAL NOT NULL, staked REAL NOT NULL, share_pct REAL, read_at TEXT NOT NULL)').run();
    return true;
  } catch {
    return false;
  }
}

async function loadDiemLast(env) {
  if (!env?.DB) return null;
  try {
    await ensureDiemLast(env);
    const r = await env.DB.prepare('SELECT supply, staked, share_pct, read_at FROM diem_last WHERE id = 1').first();
    if (!r || r.supply === null || r.supply === undefined) return null;
    return { supply: r.supply, staked: r.staked, share_pct: r.share_pct, read_at: r.read_at };
  } catch {
    return null;
  }
}

async function storeDiemLast(env, d) {
  if (!env?.DB || !d || d.unavailable || d.stale) return false;
  if (d.supply === null || d.supply === undefined) return false;
  try {
    await ensureDiemLast(env);
    await env.DB.prepare('INSERT OR REPLACE INTO diem_last (id, supply, staked, share_pct, read_at) VALUES (1, ?, ?, ?, ?)')
      .bind(d.supply, d.staked, d.share_pct ?? null, d.read_at ?? d.fetched_at ?? nowIso()).run();
    return true;
  } catch {
    return false;
  }
}

async function readSurplus() {
  const out = { ok: false, fetched_at: nowIso(), source: 'Surplus Intelligence: api.surplusintelligence.ai/v1/prices and /api/markets' };
  const [pRes, mRes] = await Promise.allSettled([getJson(URLS.surplusPrices), getJson(URLS.surplusMarkets)]);
  let prices = [];
  let markets = [];
  if (pRes.status === 'fulfilled') {
    prices = parseSurplusPrices(pRes.value);
    out.prices = prices;
    out.prices_ok = true;
  } else {
    out.prices_error = String(pRes.reason?.message ?? pRes.reason).slice(0, 120);
    out.prices_ok = false;
  }
  if (mRes.status === 'fulfilled') {
    markets = parseSurplusMarkets(mRes.value);
    out.markets = markets;
    out.markets_ok = true;
  } else {
    out.markets_error = String(mRes.reason?.message ?? mRes.reason).slice(0, 120);
    out.markets_ok = false;
  }
  out.ok = out.prices_ok || out.markets_ok;
  out.error = out.ok ? null : `${out.prices_error ?? ''} ${out.markets_error ?? ''}`.trim().slice(0, 160) || 'no answer';
  out.reference_models = prices.length;
  out.market_models = markets.length;
  out.stats = surplusStats(markets);
  return out;
}

async function readAntSeed() {
  const out = { ok: false, fetched_at: nowIso(), source: 'antseedstats.com/api/v1' };
  try {
    // trusted listings: the cheapest offer per model, up to the API's 1000-row page cap
    const p1 = await getJson(URLS.antseedPrices);
    let listings = Array.isArray(p1?.data?.listings) ? p1.data.listings : [];
    const total = Number(p1?.data?.total ?? listings.length);
    if (total > listings.length && listings.length >= 1000) {
      try {
        const p2 = await getJson(`${URLS.antseedPrices}&offset=${listings.length}`);
        if (Array.isArray(p2?.data?.listings)) listings = listings.concat(p2.data.listings);
      } catch { /* a partial list is still a list; say so below */ }
    }
    out.listings = listings;
    out.listings_total = total;
    out.listings_read = listings.length;
    out.partial = listings.length < total;
    out.ok = listings.length > 0;
    out.as_of_block = p1?.meta?.as_of_block ?? null;
    out.generated_at = p1?.meta?.generated_at ?? null;
    out.source = 'antseedstats.com/api/v1/prices?trusted=true (CC BY 4.0, antseedstats.com)';
  } catch (e) {
    out.error = String(e?.message ?? e).slice(0, 120);
    return out;
  }
  // summary + top sellers: each is a bonus on its own; a failure empties that part, never the board
  const [sumRes, selRes] = await Promise.allSettled([getJson(URLS.antseedSummary), getJson(URLS.antseedSellers)]);
  if (sumRes.status === 'fulfilled') {
    const s = sumRes.value;
    const d = s?.data ?? {};
    const parsed = parseAntSeedSummary(s);
    out.summary = parsed;
    out.sellers = parsed.sellers ?? (Number.isFinite(Number(d?.active_users?.sellers)) ? Number(d.active_users.sellers) : null);
    out.buyers_24h = d?.windows?.['24h']?.buyers ?? null;
    out.settled_24h_usd = d?.windows?.['24h']?.settled_usd ?? null;
    out.settled_7d_usd = d?.windows?.['7d']?.settled_usd ?? null;
    out.settles_lifetime = d?.lifetime?.settles ?? null;
    out.as_of_ts = s?.meta?.as_of_ts ?? null;
  } else {
    out.summary = null;
    out.summary_error = String(sumRes.reason?.message ?? sumRes.reason).slice(0, 120);
  }
  if (selRes.status === 'fulfilled') {
    out.top_sellers = parseAntSeedSellers(selRes.value, 12);
  } else {
    out.top_sellers = null;
    out.top_sellers_error = String(selRes.reason?.message ?? selRes.reason).slice(0, 120);
  }
  return out;
}

/** Build (or reuse for ~10 min) the whole board. Every upstream failure is recorded, never hidden. */
async function getBoard(env, { fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && mem.board && now - mem.boardAt < CACHE_MS) return mem.board;
  if (mem.inflight) return mem.inflight;
  mem.inflight = (async () => {
    const fetched_at = nowIso();
    const errors = {};
    const [vRes, oRes, asRes, spRes, diemFresh] = await Promise.all([
      getJson(URLS.venice).catch((e) => ((errors.venice = String(e?.message ?? e).slice(0, 120)), null)),
      getJson(URLS.openrouter).catch((e) => ((errors.openrouter = String(e?.message ?? e).slice(0, 120)), null)),
      readAntSeed(),
      readSurplus(),
      readDiem(),
    ]);
    if (!spRes.ok) errors.surplus = spRes.error ?? 'no answer';
    if (asRes.error) errors.antseed = asRes.error;

    // DIEM: fresh read -> store as last good; all-RPC failure -> last good from D1, marked stale; else unavailable
    let diem;
    if (!diemFresh.unavailable) {
      diem = { ...diemFresh, stale: false };
      await storeDiemLast(env, diem);
    } else {
      const last = await loadDiemLast(env);
      diem = diemWithFallback(diemFresh, last, fetched_at);
    }

    const venice = vRes ? parseVenice(vRes) : [];
    const openrouter = oRes ? parseOpenRouter(oRes) : [];
    const antseedMap = parseAntSeed(asRes.listings ?? []);
    const rows = buildRows(venice, openrouter, antseedMap, { prices: spRes.prices ?? [], markets: spRes.markets ?? [] });
    const free = freeRows(rows);
    const paid = paidRows(rows);
    const matchedOr = paid.filter((r) => r.openrouter).length;
    const matchedAs = paid.filter((r) => r.antseed).length;
    const matchedSp = paid.filter((r) => r.surplus).length;
    const antseed = {
      ok: asRes.ok === true,
      source: asRes.source,
      fetched_at: asRes.fetched_at,
      error: asRes.error ?? null,
      listings_read: asRes.listings_read ?? 0,
      listings_total: asRes.listings_total ?? null,
      partial: asRes.partial === true,
      models: antseedMap.size,
      models_matched: matchedAs,
      free_models: [...antseedMap.values()].filter((m) => m.paid === false).length,
      sellers: asRes.sellers ?? null,
      buyers_24h: asRes.buyers_24h ?? null,
      settled_24h_usd: asRes.settled_24h_usd ?? null,
      settled_7d_usd: asRes.settled_7d_usd ?? null,
      as_of_block: asRes.as_of_block ?? null,
      summary: asRes.summary ?? null,
      top_sellers: asRes.top_sellers ?? null,
      summary_error: asRes.summary_error ?? null,
      top_sellers_error: asRes.top_sellers_error ?? null,
      note: asRes.ok ? null : 'antseedstats.com did not answer; the AntSeed column is empty, not zero',
    };
    const surplus = {
      ok: spRes.ok === true,
      source: spRes.source,
      fetched_at: spRes.fetched_at,
      error: spRes.error ?? null,
      prices_ok: spRes.prices_ok === true,
      markets_ok: spRes.markets_ok === true,
      prices_error: spRes.prices_error ?? null,
      markets_error: spRes.markets_error ?? null,
      reference_models: spRes.reference_models ?? 0,
      markets: spRes.market_models ?? 0,
      models_matched: matchedSp,
      spot_matched: rows.filter((r) => r.surplus && r.surplus.spot).length,
      stats: spRes.stats ?? null,
      note: spRes.ok
        ? 'the spot ask is a live spot market that varies per offer; the reference price is the listed one'
        : 'api.surplusintelligence.ai did not answer; the Surplus column is empty, not zero',
    };
    const board = {
      fetched_at,
      cache_seconds: Math.round(CACHE_MS / 1000),
      blend_basis: BLEND_BASIS,
      blend_weights: BLEND,
      counts: {
        venice_text_priced: rows.length,
        openrouter_priced: openrouter.length,
        matched_openrouter: matchedOr,
        antseed_models: antseedMap.size,
        matched_antseed: matchedAs,
        surplus_reference_models: spRes.reference_models ?? 0,
        surplus_markets: spRes.market_models ?? 0,
        matched_surplus: matchedSp,
        matched_any: paid.filter((r) => r.matched).length,
        free_rows: free.length,
        paid_rows: paid.length,
      },
      diem,
      antseed,
      surplus,
      sources: SOURCES,
      errors,
      rows,
      free_rows: free,
    };
    board.cheapest = cheapestList(rows, 20);
    mem.board = board;
    mem.boardAt = Date.now();
    return board;
  })();
  try {
    return await mem.inflight;
  } finally {
    mem.inflight = null;
  }
}

// ── D1: one snapshot per UTC day, written on the first request of the day ──
async function ensureSnapshots(env) {
  if (!env?.DB) return false;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS snapshots (day TEXT PRIMARY KEY, json TEXT NOT NULL, created_at TEXT NOT NULL)').run();
    return true;
  } catch {
    return false;
  }
}

async function loadSnapshots(env, limit = 60) {
  if (!env?.DB) return [];
  try {
    const r = await env.DB.prepare('SELECT day, json FROM snapshots ORDER BY day DESC LIMIT ?').bind(limit).all();
    return (r?.results ?? []).map((x) => { try { return JSON.parse(x.json); } catch { return null; } }).filter(Boolean).reverse();
  } catch {
    return [];
  }
}

// ── D1: one daily inference price index row per UTC day (table price_index) ──
// Columns: day (PK), median_gap_pct, avg_gap_pct, matched, free_rows, source_wins (json),
// cheapest_blend_usd, median_cheapest_usd, diem_staked, total_models (json), created_at, updated_at.
const PRICE_INDEX_COLS = 'day, median_gap_pct, avg_gap_pct, matched, free_rows, source_wins, cheapest_blend_usd, median_cheapest_usd, diem_staked, total_models';

async function ensurePriceIndex(env) {
  if (!env?.DB) return false;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS price_index (day TEXT PRIMARY KEY, median_gap_pct REAL, avg_gap_pct REAL, matched INTEGER, free_rows INTEGER, source_wins TEXT, cheapest_blend_usd REAL, median_cheapest_usd REAL, diem_staked REAL, total_models TEXT, created_at TEXT NOT NULL, updated_at TEXT)').run();
    return true;
  } catch {
    return false;
  }
}

const parseJsonCell = (v, fallback = null) => {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return fallback; }
};

/** One D1 price_index row -> the index shape a JSON client sees (json columns parsed, nulls kept). */
function rowToPriceIndex(r) {
  if (!r || !r.day) return null;
  const n = (v) => (v === null || v === undefined ? null : Number(v));
  return {
    day: r.day,
    median_gap_pct: n(r.median_gap_pct),
    avg_gap_pct: n(r.avg_gap_pct),
    matched: n(r.matched),
    free_rows: n(r.free_rows),
    source_wins: parseJsonCell(r.source_wins, null),
    cheapest_blend_usd: n(r.cheapest_blend_usd),
    median_cheapest_usd: n(r.median_cheapest_usd),
    diem_staked: n(r.diem_staked),
    total_models: parseJsonCell(r.total_models, null),
  };
}

/** Stored index rows, oldest first, at most `limit` days. [] on any failure (never a throw). */
async function loadPriceIndex(env, limit = 60) {
  if (!env?.DB) return [];
  try {
    await ensurePriceIndex(env);
    const r = await env.DB.prepare(`SELECT ${PRICE_INDEX_COLS} FROM price_index ORDER BY day DESC LIMIT ?`).bind(limit).all();
    return (r?.results ?? []).map(rowToPriceIndex).filter(Boolean).reverse();
  } catch {
    return [];
  }
}

/** Store today's index row once. INSERT OR IGNORE on the day primary key; when the day already has a
 *  row it is never rewritten, except to fill in a part the first read of the day could not read.
 *  Idempotent per day: a second call with the same board writes nothing. */
async function storePriceIndex(env, board) {
  const day = utcDay();
  if (!env?.DB) return { stored: false, day, reason: 'no database bound' };
  if (!(await ensurePriceIndex(env))) return { stored: false, day, reason: 'database unavailable' };
  const fresh = priceIndex(board, day);
  try {
    const existing = await env.DB.prepare(`SELECT ${PRICE_INDEX_COLS} FROM price_index WHERE day = ?`).bind(day).first();
    if (!existing) {
      await env.DB.prepare('INSERT OR IGNORE INTO price_index (day, median_gap_pct, avg_gap_pct, matched, free_rows, source_wins, cheapest_blend_usd, median_cheapest_usd, diem_staked, total_models, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(
          day, fresh.median_gap_pct, fresh.avg_gap_pct, fresh.matched, fresh.free_rows,
          JSON.stringify(fresh.source_wins ?? null), fresh.cheapest_blend_usd, fresh.median_cheapest_usd,
          fresh.diem_staked, JSON.stringify(fresh.total_models ?? null), nowIso(), nowIso(),
        ).run();
      return { stored: true, day };
    }
    const merged = mergePriceIndex(rowToPriceIndex(existing), fresh);
    if (!merged.changed || !merged.row) return { stored: false, day, reason: 'already stored today' };
    const row = merged.row;
    await env.DB.prepare('UPDATE price_index SET median_gap_pct = ?, avg_gap_pct = ?, matched = ?, free_rows = ?, source_wins = ?, cheapest_blend_usd = ?, median_cheapest_usd = ?, diem_staked = ?, total_models = ?, updated_at = ? WHERE day = ?')
      .bind(
        row.median_gap_pct, row.avg_gap_pct, row.matched, row.free_rows,
        JSON.stringify(row.source_wins ?? null), row.cheapest_blend_usd, row.median_cheapest_usd,
        row.diem_staked, JSON.stringify(row.total_models ?? null), nowIso(), day,
      ).run();
    return { stored: false, updated: true, day };
  } catch (e) {
    return { stored: false, day, reason: String(e?.message ?? e).slice(0, 120) };
  }
}

/** The index as /api/stats serves it: today's row (the live read merged with the stored row),
 *  the last earlier stored day, the day-over-day delta and up to 60 stored days, oldest first. */
async function indexFor(env, board) {
  const day = utcDay();
  const live = priceIndex(board, day);
  const stored = await loadPriceIndex(env, 60);
  const storedToday = stored.find((r) => r.day === day) ?? null;
  let today = live;
  let history = stored;
  if (storedToday) {
    const m = mergePriceIndex(storedToday, live);
    today = { ...(m.row ?? storedToday), day };
    history = stored.map((r) => (r.day === day ? today : r));
  } else {
    history = [...stored, today];
  }
  history = history.slice(-60);
  const prev = history.filter((r) => r.day && r.day < day).slice(-1)[0] ?? null;
  return {
    today,
    yesterday: prev,
    delta: indexDelta(today, prev),
    history,
    days: history.length,
    from_day: history[0]?.day ?? null,
    to_day: today.day,
    stored_today: Boolean(storedToday),
    source: { index: 'D1 table price_index, one row per UTC day, written on the first request of the day' },
    note: 'one row per UTC day: median gap (cheapest vs priciest source across matched models), matched count, source wins, median and lowest cheapest blended price (USD per 1M tokens), DIEM staked (counts only), priced model count per source; today is the live read merged with the stored row; a failed read is null, never 0',
  };
}

/** Store today's snapshot once (first request of the UTC day). Returns { stored, day }. */
async function storeDailySnapshot(env, board) {
  const out = await storeSnapshotOnce(env, board);
  // the daily price index row is written by the same job, once per UTC day (idempotent per day)
  try {
    out.index = await storePriceIndex(env, board);
  } catch (e) {
    out.index = { stored: false, day: utcDay(), reason: String(e?.message ?? e).slice(0, 120) };
  }
  return out;
}

/** The snapshot half of storeDailySnapshot: today's snapshot once (first request of the UTC day). */
async function storeSnapshotOnce(env, board) {
  const day = utcDay();
  if (!env?.DB) return { stored: false, day, reason: 'no database bound' };
  if (!(await ensureSnapshots(env))) return { stored: false, day, reason: 'database unavailable' };
  try {
    const existing = await env.DB.prepare('SELECT json FROM snapshots WHERE day = ?').bind(day).first();
    if (existing) {
      // a snapshot first written while a read was failing gets that part filled in once, so the daily
      // DIEM (and AntSeed / Surplus) history is not lost for the day. Otherwise it is never rewritten.
      let prev = null;
      try { prev = existing.json ? JSON.parse(existing.json) : null; } catch { prev = null; }
      if (!prev) return { stored: false, day, reason: 'already stored today' };
      const goodDiem = board.diem && !board.diem.unavailable && board.diem.staked !== null && board.diem.staked !== undefined;
      const goodAnt = board.antseed?.ok === true;
      const goodSp = board.surplus?.ok === true;
      const needDiem = (!prev.diem || prev.diem.staked === null || prev.diem.staked === undefined) && goodDiem;
      const needAnt = !prev.antseed && goodAnt;
      const needSp = !prev.surplus && goodSp;
      if (needDiem || needAnt || needSp) {
        const cur = makeSnapshot(board, day);
        const merged = {
          ...prev,
          diem: needDiem ? cur.diem : prev.diem,
          antseed: needAnt ? cur.antseed : prev.antseed,
          surplus: needSp ? cur.surplus : prev.surplus,
        };
        await env.DB.prepare('UPDATE snapshots SET json = ? WHERE day = ?').bind(JSON.stringify(merged), day).run();
        return { stored: false, updated: true, day };
      }
      return { stored: false, day, reason: 'already stored today' };
    }
    const snap = makeSnapshot(board, day);
    await env.DB.prepare('INSERT OR IGNORE INTO snapshots (day, json, created_at) VALUES (?, ?, ?)').bind(day, JSON.stringify(snap), nowIso()).run();
    return { stored: true, day };
  } catch (e) {
    return { stored: false, day, reason: String(e?.message ?? e).slice(0, 120) };
  }
}

const json = (body, status = 200, extra = {}) =>
  new Response(JSON.stringify(body, null, 1), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=60', 'access-control-allow-origin': '*', ...extra },
  });

const html = (body, status = 200) =>
  new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=120' },
  });

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV of the board, for anyone who wants it in a sheet. Free rows are flagged, not dropped. */
function boardCsv(board) {
  const head = ['slug', 'name', 'free', 'venice_in', 'venice_out', 'openrouter_in', 'openrouter_out', 'antseed_in', 'antseed_out', 'antseed_seller', 'surplus_ref_in', 'surplus_ref_out', 'surplus_lowest_in', 'surplus_lowest_out', 'surplus_spot_in', 'surplus_spot_out', 'surplus_spot_sellers', 'surplus_live_discount_pct', 'cheapest', 'cheapest_blend', 'gap_pct', 'vs_openrouter_cheaper', 'vs_openrouter_gap_pct', 'fetched_at'];
  const lines = [head.join(',')];
  for (const r of board.rows) {
    const s = r.surplus;
    lines.push([
      r.slug, r.name, r.free === true ? 1 : 0,
      r.venice?.input, r.venice?.output,
      r.openrouter?.input, r.openrouter?.output,
      r.antseed && r.antseed.paid !== false ? r.antseed.input : null,
      r.antseed && r.antseed.paid !== false ? r.antseed.output : null,
      r.antseed?.seller,
      s?.reference?.input, s?.reference?.output,
      s?.lowest?.input, s?.lowest?.output,
      s?.spot?.input, s?.spot?.output, s?.spot?.sellers, s?.spot?.live_discount_pct,
      r.cheapest?.source, r.cheapest?.blend, r.gap_pct,
      r.vs_openrouter?.cheaper, r.vs_openrouter?.gap_pct,
      board.fetched_at,
    ].map(csvCell).join(','));
  }
  return lines.join('\n') + '\n';
}

/** The day's diff (today's snapshot or the live board vs the last earlier stored snapshot). */
async function dayDiff(env, board) {
  const day = utcDay();
  const snaps = await loadSnapshots(env, 60);
  const today = snaps.find((s) => s.day === day) ?? null;
  const earlier = snaps.filter((s) => s.day < day);
  const prev = earlier.length ? earlier[earlier.length - 1] : null;
  const curSnap = today ?? makeSnapshot(board, day);
  return { day, snaps, today, prev, diff: diffSnapshots(prev, curSnap) };
}

/** One D1 read of the snapshots feeding the day's diff AND the on-chain stats (trends, sparks). */
async function statsFor(env, board) {
  const day = utcDay();
  const snaps = await loadSnapshots(env, 60);
  const today = snaps.find((s) => s.day === day) ?? null;
  const earlier = snaps.filter((s) => s.day < day);
  const prev = earlier.length ? earlier[earlier.length - 1] : null;
  const curSnap = today ?? makeSnapshot(board, day);
  const diff = diffSnapshots(prev, curSnap);
  const stats = inferenceStats(board, { snaps });
  const index = await indexFor(env, board);
  return {
    day, snaps, today, prev, diff, stats, index,
    diem_series: stats.diem.trend.days,
    antseed_series: stats.antseed.trend.days,
    sparks: historySparks(snaps, board.rows, { days: 14 }),
  };
}

/** Flat alert list from a diff: one item per change, each with its /m/<slug> link. */
function alertsFrom(diff, day, againstDay) {
  const out = [];
  for (const p of diff?.prices ?? []) {
    out.push({
      type: 'price', slug: p.slug, source: p.source, field: p.field,
      from: p.from, to: p.to, pct: p.pct, dir: p.dir, spot: p.spot === true,
      title: `${p.slug} ${p.source} ${p.field}: ${p.from} -> ${p.to}${p.pct != null ? ` (${p.pct > 0 ? '+' : ''}${p.pct}%)` : ''}`,
      url: `/m/${encodeURIComponent(p.slug)}`,
    });
  }
  for (const a of diff?.added ?? []) out.push({ type: 'added', item: a, title: `added: ${a}`, url: `/m/${encodeURIComponent(String(a).replace(/\s*\(.*\)$/, ''))}` });
  for (const r of diff?.removed ?? []) out.push({ type: 'removed', item: r, title: `removed: ${r}`, url: `/m/${encodeURIComponent(String(r).replace(/\s*\(.*\)$/, ''))}` });
  if (diff?.diem) out.push({ type: 'diem', title: `DIEM staked ${diff.diem.staked_from} -> ${diff.diem.staked_to}`, delta: diff.diem.staked_delta, url: '/api/diem' });
  if (diff?.antseed) out.push({ type: 'antseed', title: `AntSeed sellers ${diff.antseed.sellers_from} -> ${diff.antseed.sellers_to}`, delta: diff.antseed.sellers_delta, url: '/api/antseed' });
  return { day, against_day: againstDay ?? null, count: out.length, alerts: out };
}

async function handleApi(req, env, url, boardIn) {
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const fresh = url.searchParams.get('fresh') === '1';
  const board = boardIn ?? (await getBoard(env, { fresh }));
  const fetched_at = board.fetched_at;

  if (p === '/api/prices') {
    return json({
      fetched_at,
      source: SOURCES,
      blend_basis: BLEND_BASIS,
      counts: board.counts,
      errors: board.errors,
      diem: board.diem,
      antseed: board.antseed,
      surplus: board.surplus,
      rows: paidRows(board.rows),
      free_rows: freeRows(board.rows),
    });
  }
  if (p === '/api/cheapest') {
    const n = Math.max(1, Math.min(50, Number(url.searchParams.get('n')) || 20));
    return json({ fetched_at, source: SOURCES, blend_basis: BLEND_BASIS, cheapest: cheapestList(board.rows, n) });
  }
  if (p === '/api/stats') {
    const s = await statsFor(env, board);
    return json({
      ...s.stats,
      index: s.index,
      source: SOURCES,
      cards: CARD_NAMES.map((n) => `/card/${n}.svg`),
      cards_png: CARD_NAMES.map((n) => `/card/${n}.png`),
      spread_card_png: '/card/spread.png?slug=<slug>',
      cards_page: '/cards',
      stats_page: '/stats',
      badges: { site: '/badge/site.svg', model: '/badge/<slug>.svg' },
    });
  }
  if (p === '/api/movers') {
    const n = Math.max(1, Math.min(50, Number(url.searchParams.get('n')) || 12));
    const { day, snaps, prev, diff } = await dayDiff(env, board);
    const m = biggestMovers(diff, board.rows, n);
    return json({
      fetched_at,
      source: { now: SOURCES, snapshots: 'D1 table snapshots, one row per UTC day, written on the first request of the day' },
      day,
      against_day: prev?.day ?? null,
      snapshot_days: snaps.map((s) => s.day),
      ...m,
      note: m.note ?? 'ranked by the size of the change in USD per 1M tokens on any source; input and output are listed separately; a Surplus spot ask is a live spot market that varies per offer',
    });
  }
  if (p === '/api/gaps') {
    const n = Math.max(1, Math.min(25, Number(url.searchParams.get('n')) || 8));
    const g = biggestGaps(board.rows, n);
    return json({ fetched_at, source: SOURCES, blend_basis: BLEND_BASIS, ...g });
  }
  if (p === '/api/sellers') {
    const n = Math.max(1, Math.min(50, Number(url.searchParams.get('n')) || 10));
    const a = board.antseed;
    const sm = a.summary ?? null;
    const settled24 = sm?.settled_24h_usd ?? (a.settled_24h_usd === null || a.settled_24h_usd === undefined ? null : Number(a.settled_24h_usd));
    const list = antseedTopSellers(a.top_sellers?.sellers ?? [], settled24, n);
    return json({
      fetched_at,
      source: {
        sellers: 'antseedstats.com/api/v1/sellers?limit=12&sort=revenue_24h (CC BY 4.0, antseedstats.com)',
        summary: 'antseedstats.com/api/v1/network/summary',
      },
      ok: a.ok === true && Array.isArray(a.top_sellers?.sellers),
      sellers_total: sm?.sellers ?? a.sellers ?? null,
      sellers_read: a.top_sellers?.total ?? null,
      settled_24h_usd: settled24,
      error: a.top_sellers ? null : (a.top_sellers_error ?? (a.ok ? 'the sellers list did not answer' : a.error ?? 'antseedstats did not answer')),
      sellers: list,
      note: 'a seller revenue is what buyers settled to it on-chain, not a count of outside buyers',
    });
  }
  if (p === '/api/model') {
    const slug = url.searchParams.get('slug') ?? url.searchParams.get('id') ?? '';
    const row = findRow(board.rows, slug);
    if (!row) return json({ error: 'no model matches that slug', slug, fetched_at, hint: 'GET /api/prices lists every slug' }, 404);
    const snaps = await loadSnapshots(env, 60);
    const history = historyFor(snaps, row.slug);
    return json({ fetched_at, source: SOURCES, blend_basis: BLEND_BASIS, model: row, history: history.days, history_note: history.days.length ? null : 'no stored snapshot holds this model yet' });
  }
  if (p === '/api/history') {
    const slug = url.searchParams.get('slug') ?? '';
    if (!slug) return json({ error: 'slug is required', fetched_at, example: '/api/history?slug=gemini-4-carbon' }, 400);
    const row = findRow(board.rows, slug);
    const snaps = await loadSnapshots(env, 60);
    const history = historyFor(snaps, row?.slug ?? slug);
    return json({
      fetched_at,
      source: { snapshots: 'D1 table snapshots, one row per UTC day, written on the first request of the day' },
      slug: history.slug,
      days: history.days,
      note: history.days.length ? null : 'history starts the first UTC day the board was requested',
    });
  }
  if (p === '/api/changes') {
    const { day, snaps, today, prev, diff } = await dayDiff(env, board);
    return json({
      fetched_at,
      source: { now: SOURCES, snapshots: 'D1 table snapshots' },
      day,
      against_day: prev?.day ?? null,
      snapshot_days: snaps.map((s) => s.day),
      today_stored: Boolean(today),
      changes: diff,
    });
  }
  if (p === '/api/alerts') {
    const { day, prev, diff } = await dayDiff(env, board);
    return json({
      fetched_at,
      source: { now: SOURCES, snapshots: 'D1 table snapshots' },
      ...alertsFrom(diff, day, prev?.day ?? null),
      changes: diff,
    });
  }
  if (p === '/api/watchlist') {
    const raw = url.searchParams.get('slugs') ?? url.searchParams.get('slugs[]') ?? '';
    const wanted = String(raw).split(',').map((s) => s.trim()).filter(Boolean).slice(0, 60);
    if (!wanted.length) return json({ error: 'slugs is required', fetched_at, example: '/api/watchlist?slugs=gemini-4-carbon,z-ai-glm-5-3' }, 400);
    const rows = [];
    const missing = [];
    for (const s of wanted) {
      const r = findRow(board.rows, s);
      if (r) rows.push(r); else missing.push(s);
    }
    return json({ fetched_at, source: SOURCES, blend_basis: BLEND_BASIS, requested: wanted.length, rows, missing });
  }
  if (p === '/api/diem') {
    const trend = diemTrend(await loadSnapshots(env, 60), board.diem);
    return json({
      fetched_at: board.diem.fetched_at ?? fetched_at,
      source: board.diem.source,
      diem: board.diem,
      stale: board.diem.stale === true,
      read_at: board.diem.read_at ?? board.diem.fetched_at ?? null,
      trend,
      note: 'counts only: supply and staked DIEM on Base, never a price',
    });
  }
  if (p === '/api/antseed') {
    return json({ fetched_at: board.antseed.fetched_at ?? fetched_at, source: board.antseed.source, antseed: board.antseed });
  }
  if (p === '/api/surplus') {
    return json({ fetched_at: board.surplus.fetched_at ?? fetched_at, source: SOURCES.surplus, surplus: board.surplus });
  }
  if (p === '/api/health') {
    return json({
      fetched_at,
      sources: SOURCES,
      errors: board.errors,
      counts: board.counts,
      venice: board.errors.venice ? 'unavailable' : 'ok',
      openrouter: board.errors.openrouter ? 'unavailable' : 'ok',
      diem: board.diem.unavailable ? 'unavailable' : board.diem.stale ? 'stale (last good read)' : 'ok',
      antseed: board.antseed.ok ? 'ok' : 'unavailable',
      surplus: board.surplus.ok ? 'ok' : 'unavailable',
      cache_seconds: board.cache_seconds,
    });
  }
  if (p === '/api/board') {
    const { day, snaps, today, prev, diff, stats, diem_series, antseed_series, sparks } = await statsFor(env, board);
    return json({
      fetched_at,
      source: SOURCES,
      blend_basis: BLEND_BASIS,
      counts: board.counts,
      errors: board.errors,
      diem: board.diem,
      antseed: board.antseed,
      surplus: board.surplus,
      rows: board.rows,
      free_rows: freeRows(board.rows),
      cheapest: board.cheapest,
      changes: diff,
      changes_against: prev?.day ?? null,
      snapshot_days: snaps.map((s) => s.day),
      stats,
      diem_series,
      antseed_series,
      sparks,
    });
  }
  return json({
    error: 'no such endpoint',
    fetched_at,
    endpoints: ['/api/prices', '/api/model?slug=', '/api/changes', '/api/alerts', '/api/movers?n=', '/api/cheapest', '/api/stats', '/api/gaps?n=', '/api/sellers?n=', '/api/history?slug=', '/api/watchlist?slugs=', '/api/diem', '/api/antseed', '/api/surplus', '/api/board', '/api/health', '/api/prices.csv', '/card/<name>.svg', '/card/<name>.png', '/card/spread.png?slug=', '/cards', '/stats', '/badge/site.svg', '/badge/<slug>.svg', '/m/<slug>', '/feed.xml', '/sitemap.xml', '/llms.txt'],
  }, 404);
}

// A tool the guard can sell on this app (POST /tool, guard-only). Not priced here: tool.json does that.
export const tools = {
  /** args: { slug: 'gemini-4-carbon' | 'google/gemini-4-carbon' } -> that model's prices on every source + cheapest + gap. */
  model_price: async (args, env) => {
    const slug = typeof args?.slug === 'string' ? args.slug.trim() : '';
    if (!slug || slug.length > 120) throw new Error('slug is required (e.g. gemini-4-carbon)');
    const board = await getBoard(env);
    const row = findRow(board.rows, slug);
    if (!row) throw new Error(`no model matches ${slug}`);
    return {
      fetched_at: board.fetched_at,
      source: SOURCES,
      blend_basis: BLEND_BASIS,
      model: row,
      diem: board.diem,
    };
  },
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    try {
      if (p === '/api/prices.csv') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        return new Response(boardCsv(board), { headers: { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'public, max-age=300', 'content-disposition': 'inline; filename="price-board.csv"' } });
      }
      // /card/<name>.svg and /card/<name>.png — the same card from one draw list, SVG or PNG
      const cardMatch = /^\/card\/([a-z0-9_-]+?)(?:\.(svg|png))?\/?$/i.exec(p);
      if (cardMatch) {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        const { stats, index } = await statsFor(env, board);
        // the index card reads s.index (today, yesterday, delta, history), the rest read the board stats
        const cardStats = { ...stats, index };
        const name = cardMatch[1];
        const format = (cardMatch[2] ?? 'svg').toLowerCase();
        const key = resolveCardName(name);
        if (!key) {
          return json({
            error: 'no such card',
            card: name,
            fetched_at: board.fetched_at,
            cards: CARD_NAMES.map((n) => `/card/${n}.svg`),
            cards_png: CARD_NAMES.map((n) => `/card/${n}.png`),
            spread_example: '/card/spread.png?slug=gemini-4-carbon',
          }, 404);
        }
        // the spread card is for one model: ?slug=<slug>, else the biggest-gap model
        let slug = url.searchParams.get('slug') ?? null;
        let row = null;
        if (key === 'spread') {
          if (!slug) slug = (stats?.pricing?.biggest_gaps ?? [])[0]?.slug ?? null;
          if (slug) row = findRow(board.rows, slug);
          if (slug && !row) {
            return json({ error: 'no model matches that slug', slug, fetched_at: board.fetched_at, hint: 'GET /api/prices lists every slug', example: '/card/spread.png?slug=gemini-4-carbon' }, 404);
          }
        }
        const opts = { at: board.fetched_at, slug, row };
        if (format === 'png') {
          const memKey = `${key}:${slug ?? ''}:${board.fetched_at}`;
          const hit = pngMem.get(memKey);
          let pngBytes = hit && Date.now() - hit.at < CACHE_MS ? hit.bytes : null;
          if (!pngBytes) {
            const out = await statCardPng(name, cardStats, opts);
            if (!out) return json({ error: 'no such card', card: name, fetched_at: board.fetched_at, cards_png: CARD_NAMES.map((n) => `/card/${n}.png`) }, 404);
            pngBytes = out.png;
            pngMem.set(memKey, { at: Date.now(), bytes: pngBytes });
            if (pngMem.size > PNG_MEM_MAX) pngMem.delete(pngMem.keys().next().value);
          }
          return new Response(pngBytes, {
            headers: {
              'content-type': 'image/png',
              'cache-control': 'public, max-age=600',
              'access-control-allow-origin': '*',
            },
          });
        }
        const svg = statCardSvg(name, cardStats, opts);
        if (!svg) return json({ error: 'no such card', card: name, fetched_at: board.fetched_at, cards: CARD_NAMES.map((n) => `/card/${n}.svg`) }, 404);
        return new Response(svg, {
          headers: {
            'content-type': 'image/svg+xml; charset=utf-8',
            'cache-control': 'public, max-age=600',
            'access-control-allow-origin': '*',
          },
        });
      }
      // /badge/site.svg and /badge/<slug>.svg — embeddable shields-style SVG badges (10-min cache)
      const badgeMatch = /^\/badge\/([^/]+?)(?:\.svg)?\/?$/.exec(p);
      if (badgeMatch) {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        const raw = decodeURIComponent(badgeMatch[1]);
        const svgHeaders = { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=600', 'access-control-allow-origin': '*' };
        if (raw === 'site') {
          const { stats } = await statsFor(env, board);
          return new Response(badgeSvg(siteBadge(stats)), { headers: svgHeaders });
        }
        const row = findRow(board.rows, raw);
        if (!row) {
          return json({ error: 'no model matches that slug', slug: raw, fetched_at: board.fetched_at, hint: 'GET /api/prices lists every slug', site_badge: '/badge/site.svg' }, 404);
        }
        return new Response(badgeSvg(modelBadge(row)), { headers: svgHeaders });
      }

      if (p === '/stats' || p === '/stats/') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        const { stats, index, diff, prev, day } = await statsFor(env, board);
        const movers = biggestMovers(diff, board.rows, 12);
        return html(statsPageHtml(stats, { origin: url.origin, fetchedAt: board.fetched_at, index, movers, againstDay: prev?.day ?? null, day }));
      }

      if (p === '/sitemap.xml') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        const xml = sitemapXml({ origin: url.origin, day: utcDay(), slugs: (board.rows ?? []).map((r) => r.slug) });
        return new Response(xml, {
          headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=600' },
        });
      }

      if (p === '/cards' || p === '/cards/' || p === '/card' || p === '/card/') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        return html(cardsIndexHtml({ fetchedAt: board.fetched_at }));
      }
      if (p.startsWith('/api/')) {
        // any request (page or API) is the first request of the UTC day: store today's snapshot once
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        return await handleApi(request, env, url, board);
      }

      if (p === '/feed.xml') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        const { day, prev, diff } = await dayDiff(env, board);
        const xml = atomFeed({ origin: url.origin, day, changes: diff, fetchedAt: board.fetched_at, againstDay: prev?.day ?? null });
        return new Response(xml, { headers: { 'content-type': 'application/atom+xml; charset=utf-8', 'cache-control': 'public, max-age=300' } });
      }

      if (p === '/llms.txt') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        return new Response(llmsTxt({ origin: url.origin, fetchedAt: board.fetched_at, counts: board.counts }), {
          headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=300' },
        });
      }

      const mPage = /^\/m\/([^/]+)\/?$/.exec(p);
      if (mPage) {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        const slug = decodeURIComponent(mPage[1]);
        const row = findRow(board.rows, slug);
        if (!row) {
          const list = board.rows.filter((r) => r.matched && !r.free).slice(0, 30).map((r) => `<li><a href="/m/${encodeURIComponent(r.slug)}">${r.name}</a></li>`).join('');
          return html(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>No such model — price board</title></head><body style="font:15px/1.45 system-ui;background:#0e1116;color:#e6edf3;padding:16px"><h1>No model matches "${slug.replace(/[<>&]/g, '')}"</h1><p><a href="/" style="color:#79c0ff">← the price board</a></p><p>Some models:</p><ul>${list}</ul></body></html>`, 404);
        }
        const snaps = await loadSnapshots(env, 60);
        const history = historyFor(snaps, row.slug);
        const { day, prev } = await dayDiff(env, board);
        return html(modelPageHtml(row, history.days, { fetchedAt: board.fetched_at, blendBasis: BLEND_BASIS, against: prev?.day ?? null, day, origin: url.origin }));
      }

      // page and anything else static is served by the assets binding; the first hit of the day also stores the snapshot
      const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
      const snap = await storeDailySnapshot(env, board);
      if (env?.ASSETS) {
        const res = await env.ASSETS.fetch(request);
        if (res.status !== 404 || p === '/') return res;
      }
      if (p === '/' || p === '/index.html') {
        return new Response('price board: public/index.html is not deployed', { status: 404 });
      }
      return json({ error: 'not found', path: p, snapshot: snap }, 404);
    } catch (e) {
      console.error('board failed', e);
      return json({ error: 'board failed', fetched_at: nowIso() }, 500);
    }
  },
};
