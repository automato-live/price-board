// worker/index.js — the live inference price board (v6).
// Fetches Venice's, OpenRouter's, DeepInfra's and Surplus Intelligence's public price lists and AntSeed's trusted
// listings at request time (cached ~10 min in memory, per isolate), reads DIEM supply/staked from
// Base over 5 public RPCs (last good read kept in D1), stores one snapshot per UTC day in D1
// (table `snapshots`) and one daily inference price index row per UTC day (table `price_index`),
// and serves the board, per-model pages, an Atom feed, a sitemap and a JSON API for agents.
//
// Routes:
//   GET /                          the server-rendered landing page (worker/site-pages.js)
//   GET /m/<slug>                  one model, server-rendered, with an inline SVG history chart
//   GET /stats                     server-rendered inference statistics page: daily price index
//                                  + history chart + index vs yesterday, biggest movers, inline SVG charts
//   GET /changes                   server-rendered list of every price change per UTC day across the
//                                  stored snapshots (all five sources); /changes?date=YYYY-MM-DD for one day
//   GET /calculator                v10 interactive workload cost calculator: pick a model, tokens per
//                                  day, get the 30-day bill per venue sorted cheapest first, the % vs
//                                  the priciest, the cheapest model anywhere; ?model=&in=&out= shareable
//   GET /badge/site.svg            embeddable shields-style site badge
//   GET /badge/<slug>.svg          embeddable shields-style badge for one model
//   GET /feed.xml                  Atom 1.0 feed of the day's changes
//   GET /sitemap.xml               home, /stats, /changes, /calculator, /llms.txt and every /m/<slug>, lastmod = today
//   GET /llms.txt                  what this board is, its endpoints, units and sources
//   GET /api/prices                every row: Venice, OpenRouter, AntSeed, DeepInfra, Surplus, cheapest, % gap
//   GET /api/model?slug=<id>       one model, with its history
//   GET /api/changes               what changed vs the last stored UTC day snapshot
//   GET /api/alerts                the same diff as JSON, shaped for alerts
//   GET /api/movers?n=12           biggest movers since yesterday: largest price change per 1M tokens
//   GET /api/cheapest?n=20         matched, priced models ranked by cheapest POSTED venue list price (v26)
//   GET /api/leaderboard           v30: which venue is cheapest most often (posted list prices, 2+ venues)
//   GET /leaderboard               v30: the same leaderboard as a mobile-first page
//   GET /api/index?basket=&min_venues=  v31: the inference price index — a fixed basket of popular
//                                  models: cheapest-venue basket cost per stored day, per-venue
//                                  coverage-normalised means, and the change vs 1d / first day
//   GET /index                     v31: the same index as a mobile-first page with a code-drawn SVG
//   GET /api/finding?day=          v33: the day's named finding — one popular model, its cheapest
//                                  posted-list venue, its five-venue prices and what changed, from the
//                                  stored day snapshots only (no upstream read); ?day pins a stored day
//   GET /finding                   v33: the same finding as a mobile-first page (card, venues, change,
//                                  runners and the deterministic picking rule)
//   GET /card/finding.svg|png      v41: the day's named finding drawn in code (no image model) — the
//                                  model, all five venues in / out (AntSeed labelled "ask"), the
//                                  cheapest posted list highlighted and the venue that moved; the
//                                  same stored-snapshot payload as /api/finding, pinned by
//                                  ?snapshot=<day> / ?read_at=<ISO> / ?day=<day>
//   GET /api/history?model=<slug>&days=N  v38: one named model's price history day by day, from the
//                                  stored day snapshots only (per-venue input/output with a
//                                  missing_reason never $0, cheapest_posted_list vs
//                                  cheapest_including_asks, coverage, change over the window, the day
//                                  the cheapest venue last changed, spread now); days default 30,
//                                  clamped 7..90; /history is the same as a mobile-first page with a
//                                  code-drawn SVG chart; MCP tool price_history
//   GET /api/spread?basis=&scope=&min_venues=&pairs=  v40: the venue spread — for each pair of
//                                  venues, across the models both quote in one STORED day snapshot,
//                                  which venue costs less model by model (n_models, cheaper_a,
//                                  cheaper_b, ties, median_gap_pct, mean_gap_pct, top_gaps[]), the
//                                  change against the previous stored day on the models compared on
//                                  BOTH days, coverage; basis=input|output|blend (default blend =
//                                  3 x input + 1 x output), scope=posted_list|with_asks (AntSeed is
//                                  a seller ask: ask_included, never pairs[] of posted_list),
//                                  snapshot/read_at pin a stored day; /spread is the page and
//                                  /card/venue-spread.svg|png the card; MCP tool venue_spread
//   GET /api/premium?venue=&days=&n=  v52: the premium streak — how many consecutive stored days
//                                  a posted-list venue (venice default, openrouter, deepinfra,
//                                  surplus reference list) has priced ABOVE the cheapest posted
//                                  list price, model by model, from the stored day snapshots (blend
//                                  0.75 x input + 0.25 x output, 0.1% tolerance; Surplus live spot
//                                  asks, AntSeed asks and free rows excluded); /premium is the
//                                  page, guarded like /api/finding; MCP tool premium_streak
//   GET /api/history?slug=<id>     price per source by day, from snapshots (legacy shape)
//   GET /api/watchlist?slugs=a,b,c the board rows for a slug list (backing the watchlist panel)
//   GET /api/diem                  DIEM supply and staked (counts only), from Base; last good read if stale
//   GET /api/antseed               AntSeed network summary (antseedstats.com, CC BY 4.0)
//   GET /api/deepinfra             DeepInfra read status (models priced, matched rows, error)
//   GET /api/stats                 the on-chain inference statistics + `index` (today + 60-day history)
//   GET /api/health                what is fresh and what failed, plus `cron` (the daily job's last run)
// scheduled() (cron "5 0 * * *", 00:05 UTC) writes the day's snapshot + index row without a visit and
// records the run in D1 table cron_runs; the first request of the day still writes it as the fallback.
// Everything JSON carries fetched_at and source. A failed read is null, never 0.

import {
  URLS, DIEM, BLEND, BLEND_BASIS,
  parseVenice, parseOpenRouter, parseAntSeed, parseDeepInfra, parseSurplusPrices, parseSurplusMarkets, marketsPayloadList, splitSpotRead,
  buildRows, cheapestList, postedCheapest, spotAsk, antseedOffer, POSTED_RANK_NOTE, ANTSEED_OFFER_NOTE, freeRows, paidRows, modelPriceSummary,
  makeSnapshot, diffSnapshots, historyFor, findRow, parseDiem, normalizeId, compactKey,
  diemWithFallback, mergeSurplusSnapshots, modelPageHtml, atomFeed, llmsTxt, sitemapXml,
  annotateRowFreshness, ageSeconds, formatAge, staleAgeLabel,
  diffCoverage, suppressGaps, coverageLabel, coverageGapReason, COVERAGE_RULE, COVERAGE_THRESHOLD,
  lastChangedFor, annotateLastChanged, unchangedSinceLabel, LAST_CHANGED_RULE, LAST_CHANGED_NOTE,
  SPOT_NOTE,
} from './lib.js';
import {
  MCP_TOOL_NAMES, MCP_PROTOCOL_VERSION, BOARD_VERSION,
  mcpHandleBody, mcpDescription, mcpDescriptionHtml, toolContent, toolError,
  mcpCallNames, mcpMethodCounts, mcpClientName, mcpServerCard, mcpServerCardV1, mcpServerCardWellKnown, mcpServerManifest, aiCatalog, exampleExcerpt,
  MCP_SESSION_HEADER, mcpSessionLabel, mcpIssueSessionId, mcpHasInitialize, mcpSafeClientLabel,
  BOARD_CANONICAL_ORIGIN, MCP_REGISTRY_AUTH_MARKER,
} from './mcp.js';
import { changesPageHtml } from './changes-page.js';
// v17: the multi-page research site — /prices, /venues, /diem (worker/pages.js) and the landing
// page, /charts, /api-docs and /about (worker/site-pages.js). Every one renders inside the shared
// shell (worker/site.js): sticky nav with the active page marked, breadcrumbs, footer.
import { pricesPageHtml, venuesPageHtml, diemPageHtml } from './pages.js';
import { landingPageHtml, chartsPageHtml, apiDocsPageHtml, aboutPageHtml } from './site-pages.js';
import {
  parseAntSeedSummary, parseAntSeedSellers, antseedTopSellers,
  biggestGaps, sourceWins, diemTrend, antseedTrend, surplusTrend, historySparks, surplusStats, inferenceStats,
  priceIndex, mergePriceIndex, indexDelta, biggestMovers, dayChanges,
} from './stats.js';
import { CARD_NAMES, resolveCardName, statCardSvg, statCardPng, cardsIndexHtml, modelCardPng, modelCardSvg, costCardPng, costCardSvg, spreadCardPng, spreadCardSvg, findingCardPng, findingCardSvg } from './cards.js';
import { badgeSvg, modelBadge, siteBadge } from './charts.js';
import {
  parseDays, parseTheme, gapSeries, changesSeries, gapChartSvg, changesChartSvg, unavailableChartSvg,
} from './chart.js';
import { statsPageHtml } from './stats-page.js';
import { calculatorPageHtml } from './calculator.js';
import {
  USAGE_WINDOW_DAYS, USAGE_CACHE_SECONDS, UNATTRIBUTED,
  usageDayWindow, normalizePath, refererHost, uaClass, summarizeUsage,
  mcpCallEntities, MCP_ENTITY_CAP,
} from './usage.js';
import { dailyBrief, checkTextAgainstBrief, moveDirection as moveDirectionOf, BRIEF_CACHE_SECONDS, BRIEF_TEXT_MAX, BRIEF_BOARD_URL } from './brief.js';
// v30: the venue leaderboard — /api/leaderboard, /leaderboard, MCP venue_leaderboard. Computed from
// the same day snapshot /api/prices's rows come from (makeSnapshot, canonical row keys); no new fetch.
import { venueLeaderboard, leaderboardPageHtml, leaderboardSnapshotBlock, parseMinVenues, LEADERBOARD_MIN_VENUES, LEADERBOARD_VENUES, LEADERBOARD_PRICING_RULE, surplusLowestBelowReference } from './leaderboard.js';
// v31: the inference price index — /api/index, /index, MCP inference_index. A fixed basket of
// popular models priced from the stored daily snapshots (posted list prices only); no new fetch.
import { inferenceIndex, indexPageHtml, indexChartSvg, parseIndexArgs, INDEX_BASKET_ID, INDEX_MIN_VENUES } from './basket-index.js';
// v33: the day's named finding — /api/finding, /finding, MCP daily_finding. One popular model's
// cheapest posted-list venue, its five-venue prices and what changed, from the stored day snapshots.
import { dailyFinding, findingPageHtml, parseFindingPin, FINDING_BASIS, FINDING_PICK_RULE } from './finding.js';
// v35: the agent cost estimator (cache-aware) — /api/cost, /cost, /card/cost/<slug>.png, MCP
// cost_to_run. Computed from the stored day snapshots only; cached-input prices from the v35
// snapshot keys (vc, oc, dc), null where a venue publishes none.
import { costEstimate, costPageData, costPageHtml, parseCostArgs, parseCostV37Args } from './cost.js';
// v38: the price history behind the daily finding — /api/history?model=&days=, /history, MCP
// price_history. Computed from the stored day snapshots only; no fresh read, no snapshot write.
import { historySeries, historyPageHtml, parseHistoryArgs, HISTORY_DAYS_DEFAULT, HISTORY_DAYS_MIN, HISTORY_DAYS_MAX, HISTORY_BASIS } from './history.js';
// v40: the venue spread statistics — /api/spread, /spread, /card/venue-spread.svg|png, MCP
// venue_spread. Computed from the stored day snapshots only; no fresh read, no snapshot write.
import { spreadStats, spreadPageHtml, parseSpreadArgs } from './spread.js';
// v52: the premium streak — how many consecutive stored days a posted-list venue has priced above
// the cheapest posted list price. /api/premium, /premium, MCP premium_streak. Stored snapshots only.
// v55: carried (stale) venue reads inside the streak — window.venue_days (venueReadInfo per stored
// day), per-row streak_days_fresh / carried_days_in_streak / unrecorded_days_in_streak /
// streak_basis, summary venue_carried_days_in_window / venue_stale_days_in_window /
// venue_unrecorded_days_in_window / rows_with_carried_in_streak and stale_note; a carried price
// still counts as that stored day's price, so a stale read does not reset the streak.
import { premiumStreaks, premiumPageHtml, parsePremiumArgs, PREMIUM_READ_DAYS } from './premium.js';
// v44: publish the board's /mcp to the Official MCP Registry from inside the worker — lazy WebCrypto
// Ed25519 keypair in D1 (table mcp_registry_key; a v44 key in registry_key is migrated on first
// use), GET /.well-known/mcp-registry-auth served FIRST in fetch (text/plain, public max-age=300,
// 503 on a failed D1 read), GET /api/registry/status (the listing, never the private key) and
// POST /api/registry/publish (one in-flight run at a time): signs the current UTC timestamp, POSTs
// /v0.1/auth/http, /v0.1/validate and /v0.1/publish for the manifest in worker/registry.js.
// v54: multi-entry — the worker publishes named entries of the same namespace ("price-board" and
// "inference-prices"); POST /api/registry/publish takes an optional JSON body {"entry":"<name>"}
// (or {"entries":[...]}) and defaults to every entry in sequence.
// v60: three more searchable names — "venice-prices", "antseed-prices" and "llm-prices" — because
// the registry's search matches the server name only; the default publish runs all five.
import {
  wellKnownAuth, registryStatus, publish as registryPublish, registryPublishHttpStatus,
  normalizeEntryArg, REGISTRY_ENTRY_NAMES,
} from './registry.js';
// v46: cleared volume next to AntSeed asks — /api/cleared, MCP cleared_volume and the Cleared lines
// on /venues, /prices and /finding, from antseedstats.com /api/v1/models (CC BY 4.0).
import { parseAntSeedModels, clearedPayload, clearedSentence, findingClearedLine, parseClearedN, CLEARED_MODELS_URL, CLEARED_MAX_MODELS } from './cleared.js';
// v46: AntSeed CLEARED USDC volume ON BASE, per seller — the AntseedChannels contract's ChannelSettled
// logs for each seller wallet over a stated block window (GET /api/antseed-cleared and the Cleared
// column on /venues).
import {
  fetchAntSeedCleared, fetchAntSeedOnchainCrosscheck, onchainUnavailable, sellerAsksFromListings,
  antseedClearedSentence, onchainCrosscheckSentence, clearedCell, sellerTableRows, sellersClearedUnavailable,
  ANTSEED_SELLERS_URL, BASE_RPC_URL, CLEARED_WINDOW_BLOCKS, CLEARED_MAX_SELLERS, ONCHAIN_NOTE,
  CLEARED_SELLERS_NOTE, SELLERS_LICENSE, CROSSCHECK_BUDGET_MS, CROSSCHECK_ATTEMPT_TIMEOUT_MS,
  CROSSCHECK_MAX_RETRIES, CROSSCHECK_RETRY_DELAYS_MS, CROSSCHECK_MAX_LOGS_CALLS, CROSSCHECK_MIN_WINDOW_BLOCKS,
  ANTSEED_SELLERS_TIMEOUT_MS,
} from './antseed-cleared.js';

// v46.4: every antseedstats.com call in this file carries an explicit short timeout (~4s), so a
// slow antseedstats host can never hang a route — the board read (getJson) and the cleared read
// (fetchAntSeedCleared, which takes ANTSEED_SELLERS_TIMEOUT_MS) both abort and come back as
// unavailable (nulls), never a 500, never a hang, never 0.
const ANTSEED_HTTP_TIMEOUT_MS = 4000;

const SOURCES = {
  venice: { url: URLS.venice, note: 'model_spec.pricing.{input,output}.usd, USD per 1M tokens, read from the public list' },
  openrouter: { url: URLS.openrouter, note: 'pricing.{prompt,completion} per token x 1e6, read from the public list' },
  antseed: { url: URLS.antseedPrices, note: 'antseedstats.com/api/v1/prices?trusted=true (CC BY 4.0, antseedstats.com); trusted sellers only, cheapest paid listing per model; free ($0) listings kept apart' },
  deepinfra: { url: URLS.deepinfra, note: 'DeepInfra public model list (JSON array). pricing.cents_per_input_token and cents_per_output_token are CENTS per token, so USD per 1M tokens = cents x 10000. Kept only: type "text-generation", pricing.type "tokens", private 0, a finite input price and an output price above 0; rate_per_input_token_cached is a RATE MULTIPLIER on the input price (0.2 = 20% of input), so cached USD per 1M = cents x 10000 x rate (null when the rate is null, 0 or above 1, never 0; a cached price is never above the input price). Private models, embeddings and non-token prices are skipped, never 0.' },
  surplus: {
    prices: URLS.surplusPrices,
    markets: URLS.surplusMarkets,
    note: 'Surplus Intelligence: /v1/prices reference matrix in USD per 1M (provider "venice" = reference price, lowest = cheapest provider listed); /api/markets live spot best ask in micro-dollars per 1M (divided by 1e6). The spot ask is a spot market that varies per offer.',
  },
  diem: { url: 'https://mainnet.base.org eth_call', note: 'DIEM ERC-20 totalSupply() and totalStaked() on Base over 5 public RPCs, last good read kept in D1; counts only' },
};

// v8: the daily job's cron expression, in one place (wrangler.toml's triggers.crons matches it)
export const CRON_SCHEDULE = '5 0 * * *';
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SURPLUS_MARKETS_RETRIES = 2;
const SURPLUS_MARKETS_BACKOFF_MS = 250;

/** GET /api/markets with up to 2 retries and a short backoff (250ms, 500ms). A 200 with an empty or
 *  unreadable body is a failed read too, not "0 markets": it is retried like an error. Returns the
 *  raw parsed payload, or { list, error } where list is the markets array when one was read. */
async function fetchSurplusMarkets() {
  let lastError = null;
  for (let attempt = 0; attempt <= SURPLUS_MARKETS_RETRIES; attempt++) {
    if (attempt > 0) await sleep(SURPLUS_MARKETS_BACKOFF_MS * attempt);
    try {
      const raw = await getJson(URLS.surplusMarkets);
      const list = marketsPayloadList(raw);
      if (!list) { lastError = 'no markets list in the response'; continue; }
      if (list.length === 0) { lastError = 'empty markets list'; continue; }
      return { list, attempts: attempt + 1, error: null, read_at: nowIso() };
    } catch (e) {
      lastError = String(e?.message ?? e).slice(0, 120);
    }
  }
  return { list: null, attempts: SURPLUS_MARKETS_RETRIES + 1, error: lastError ?? 'no answer', read_at: null };
}

// ── D1: last good Surplus /api/markets read (table surplus_markets_last, one row) ──
async function ensureSurplusMarketsLast(env) {
  if (!env?.DB) return false;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS surplus_markets_last (id INTEGER PRIMARY KEY, json TEXT NOT NULL, markets INTEGER, read_at TEXT NOT NULL)').run();
    return true;
  } catch {
    return false;
  }
}

async function loadSurplusMarketsLast(env) {
  if (!env?.DB) return null;
  try {
    await ensureSurplusMarketsLast(env);
    const r = await env.DB.prepare('SELECT json, markets, read_at FROM surplus_markets_last WHERE id = 1').first();
    if (!r || typeof r.json !== 'string') return null;
    let list = null;
    try { list = marketsPayloadList(JSON.parse(r.json)); } catch { list = null; }
    if (!Array.isArray(list) || list.length === 0) return null;
    return { list, markets: r.markets ?? list.length, read_at: r.read_at ?? null };
  } catch {
    return null;
  }
}

async function storeSurplusMarketsLast(env, list, readAt) {
  if (!env?.DB || !Array.isArray(list) || list.length === 0) return false;
  try {
    await ensureSurplusMarketsLast(env);
    await env.DB.prepare('INSERT OR REPLACE INTO surplus_markets_last (id, json, markets, read_at) VALUES (1, ?, ?, ?)')
      .bind(JSON.stringify(list), list.length, readAt ?? nowIso()).run();
    return true;
  } catch {
    return false;
  }
}

/** Surplus Intelligence: /v1/prices (reference matrix) and /api/markets (live spot ask).
 *  A failed or empty markets read is `markets_ok:false`, `markets: null` and `markets_error` — never
 *  an empty list passed off as 0 markets. The last good markets payload in D1 is used instead, marked
 *  `markets_stale:true` with its `markets_read_at`, the same way DIEM reads fall back. */
async function readSurplus(env) {
  const out = { ok: false, fetched_at: nowIso(), source: 'Surplus Intelligence: api.surplusintelligence.ai/v1/prices and /api/markets' };
  const [pRes, mRead] = await Promise.all([
    getJson(URLS.surplusPrices).then((v) => ({ ok: true, v, read_at: nowIso() }), (e) => ({ ok: false, e, read_at: nowIso() })),
    fetchSurplusMarkets(),
  ]);
  out.prices_read_at = pRes.read_at ?? null;
  let prices = [];
  if (pRes.ok) {
    prices = parseSurplusPrices(pRes.v);
    out.prices = prices;
    out.prices_ok = prices.length > 0;
    if (!out.prices_ok) out.prices_error = 'empty prices list';
  } else {
    out.prices_error = String(pRes.e?.message ?? pRes.e).slice(0, 120);
    out.prices_ok = false;
  }
  out.markets_attempts = mRead.attempts;
  if (Array.isArray(mRead.list)) {
    const markets = parseSurplusMarkets({ markets: mRead.list });
    const marketsReadAt = mRead.read_at ?? nowIso();
    out.markets = markets;
    out.markets_ok = markets.length > 0;
    out.markets_stale = false;
    out.markets_read_at = marketsReadAt;
    out.markets_attempt_at = marketsReadAt;
    if (!out.markets_ok) out.markets_error = 'markets list had no readable row';
    else await storeSurplusMarketsLast(env, mRead.list, marketsReadAt);
  } else {
    out.markets = null;
    out.markets_ok = false;
    out.markets_error = mRead.error ?? 'no answer';
    const last = await loadSurplusMarketsLast(env);
    if (last) {
      const markets = parseSurplusMarkets({ markets: last.list });
      if (markets.length > 0) {
        out.markets = markets;
        out.markets_ok = true;
        out.markets_stale = true;
        out.markets_read_at = last.read_at;
        out.markets_from = 'last good read from D1';
      }
    }
  }
  const markets = out.markets ?? [];
  out.ok = out.prices_ok || out.markets_ok;
  out.error = out.ok ? null : `${out.prices_error ?? ''} ${out.markets_error ?? ''}`.trim().slice(0, 160) || 'no answer';
  out.reference_models = prices.length;
  out.market_models = out.markets_ok ? markets.length : null;
  out.stats = out.markets_ok ? surplusStats(markets) : null;
  return out;
}

async function readAntSeed() {
  const out = { ok: false, fetched_at: nowIso(), source: 'antseedstats.com/api/v1' };
  try {
    // trusted listings: the cheapest offer per model, up to the API's 1000-row page cap
    const p1 = await getJson(URLS.antseedPrices, ANTSEED_HTTP_TIMEOUT_MS);
    let listings = Array.isArray(p1?.data?.listings) ? p1.data.listings : [];
    const total = Number(p1?.data?.total ?? listings.length);
    if (total > listings.length && listings.length >= 1000) {
      try {
        const p2 = await getJson(`${URLS.antseedPrices}&offset=${listings.length}`, ANTSEED_HTTP_TIMEOUT_MS);
        if (Array.isArray(p2?.data?.listings)) listings = listings.concat(p2.data.listings);
      } catch { /* a partial list is still a list; say so below */ }
    }
    out.listings = listings;
    out.listings_total = total;
    out.listings_read = listings.length;
    out.partial = listings.length < total;
    out.ok = listings.length > 0;
    out.listings_read_at = nowIso();
    out.as_of_block = p1?.meta?.as_of_block ?? null;
    out.generated_at = p1?.meta?.generated_at ?? null;
    out.source = 'antseedstats.com/api/v1/prices?trusted=true (CC BY 4.0, antseedstats.com)';
  } catch (e) {
    out.error = String(e?.message ?? e).slice(0, 120);
    return out;
  }
  // v46: each seller wallet's cheapest paid ask, keyed by wallet address, from the listings just
  // read: the ask that sits beside the on-chain cleared read on /venues.
  out.seller_asks = sellerAsksFromListings(out.listings ?? []);
  // summary + top sellers: each is a bonus on its own; a failure empties that part, never the board
  // v46: the per-model cleared volume read (what buyers settled, 24h window) rides the same block;
  // its failure empties only that part, never turns a settled figure into 0
  const [sumRes, selRes, modRes] = await Promise.allSettled([getJson(URLS.antseedSummary, ANTSEED_HTTP_TIMEOUT_MS), getJson(URLS.antseedSellers, ANTSEED_HTTP_TIMEOUT_MS), getJson(URLS.antseedClearedModels, ANTSEED_HTTP_TIMEOUT_MS)]);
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
  // v46: antseedstats.com/api/v1/models (CC BY 4.0) — per-model cleared volume in the 24h window.
  // A response with no models list is ok:false with an error, never "0 models settled".
  if (modRes.status === 'fulfilled') {
    out.cleared_models = parseAntSeedModels(modRes.value);
    if (!out.cleared_models.ok) out.cleared_models_error = out.cleared_models.error;
  } else {
    out.cleared_models = { ok: false, error: String(modRes.reason?.message ?? modRes.reason).slice(0, 120), models: [] };
    out.cleared_models_error = out.cleared_models.error;
  }
  return out;
}

/** DeepInfra's public model list (https://api.deepinfra.com/models/list): a keyless JSON array.
 *  parseDeepInfra() keeps text-generation rows with token pricing, private 0 and a positive token
 *  price (USD per 1M = cents x 10000). A failed or empty read is ok:false with `error`, never 0
 *  models, and it never touches the other four sources. */
async function readDeepInfra() {
  const out = { ok: false, fetched_at: nowIso(), source: 'DeepInfra: api.deepinfra.com/models/list' };
  try {
    const raw = await getJson(URLS.deepinfra);
    const list = parseDeepInfra(raw);
    out.read_at = nowIso();
    out.raw_rows = Array.isArray(raw) ? raw.length : (Array.isArray(raw?.data) ? raw.data.length : 0);
    out.models = list;
    out.models_priced = list.length;
    if (list.length > 0) out.ok = true;
    else out.error = 'no priced text-generation model in the list';
  } catch (e) {
    out.error = String(e?.message ?? e).slice(0, 120);
    out.models = [];
    out.models_priced = 0;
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
    // v9: each source's own read completion time (not one shared date for every source)
    let veniceReadAt = null;
    let openrouterReadAt = null;
    const [vRes, oRes, asRes, spRes, diemFresh, diRes] = await Promise.all([
      getJson(URLS.venice).then((v) => { veniceReadAt = nowIso(); return v; }).catch((e) => ((errors.venice = String(e?.message ?? e).slice(0, 120)), null)),
      getJson(URLS.openrouter).then((v) => { openrouterReadAt = nowIso(); return v; }).catch((e) => ((errors.openrouter = String(e?.message ?? e).slice(0, 120)), null)),
      readAntSeed(),
      readSurplus(env),
      readDiem(),
      readDeepInfra(),
    ]);
    if (diRes.error) errors.deepinfra = diRes.error;
    if (!spRes.ok) errors.surplus = spRes.error ?? 'no answer';
    else if (spRes.markets_ok !== true) errors.surplus_markets = spRes.markets_error ?? 'no live spot market was read';
    else if (spRes.markets_stale === true) errors.surplus_markets = `live read failed (${spRes.markets_error ?? 'no answer'}); served the last good read from ${spRes.markets_read_at ?? 'D1'}`;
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
    const deepinfra = diRes.models ?? [];
    // One Surplus read, two builds: `full` (with the live spot asks) and `priced` (that depends only
    // on the reference matrix). When the spot market was read the rows are `full`; when it was not,
    // the rows are `priced`, so the spot asks — and any cheapest/gap that came from a spot ask — are
    // left out of the board, /api/stats, the snapshot and the index together. `full` feeds the
    // spot-only stats (coverage, discounts) so they never read 0 for a market that was not read.
    const split = splitSpotRead(spRes, (spPrices, spMarkets) => buildRows(venice, openrouter, antseedMap, { prices: spPrices, markets: spMarkets }, deepinfra));
    const rows = split.markets_ok ? split.full : split.priced;
    const fullRows = split.full;
    const free = freeRows(rows);
    const paid = paidRows(rows);
    const matchedOr = paid.filter((r) => r.openrouter).length;
    const matchedAs = paid.filter((r) => r.antseed).length;
    const matchedDi = paid.filter((r) => r.deepinfra).length;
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
    // v46: the cleared-volume read stays OFF the board payloads (/api/prices, /api/antseed, /api/board
    // keep their shape): it rides on the board object for /api/cleared, the Cleared lines and the
    // cleared_volume MCP tool only.
    const clearedModelsOut = asRes.cleared_models ?? null;
    const spotOK = spRes.markets_ok === true && split.markets_ok;
    // spot coverage is measured on the full build: the board rows leave the spot offers out when the
    // spot market was not read, but the spot-only stats still report what the read held (no 0s)
    const fullSpotRows = fullRows.filter((r) => r.surplus && r.surplus.spot).length;
    const surplus = {
      ok: spRes.ok === true,
      source: spRes.source,
      fetched_at: spRes.fetched_at,
      error: spRes.error ?? null,
      prices_ok: spRes.prices_ok === true,
      markets_ok: spotOK,
      // v8 fix: the snapshot and the index read this flag to know whether the day held the Surplus
      // live spot market (makeSnapshot's spot_ok). It was missing from the board, so every stored
      // snapshot said spot_ok:false and diffSnapshots never compared the spot column.
      spot_ok: spotOK,
      prices_error: spRes.prices_error ?? null,
      markets_error: spotOK ? null : (spRes.markets_error ?? 'no live spot market was read'),
      markets_attempts: spRes.markets_attempts ?? null,
      markets_stale: spotOK && spRes.markets_stale === true,
      markets_read_at: spotOK ? (spRes.markets_read_at ?? null) : null,
      markets_from: spotOK ? (spRes.markets_from ?? 'live read') : null,
      reference_models: spRes.reference_models ?? 0,
      // null, never 0, when the spot market was not read
      markets: spotOK ? (spRes.market_models ?? null) : null,
      pricing_ok: split.markets_ok,
      models_matched: matchedSp,
      // null, never 0, when the spot read failed: the rows then carry no spot asks at all
      spot_matched: spotOK ? rows.filter((r) => r.surplus && r.surplus.spot).length : null,
      spot_matched_full_read: spotOK ? fullSpotRows : null,
      spot_models_matched: fullRows.filter((r) => r.surplus).length,
      stats: spotOK ? (spRes.stats ?? null) : null,
      // v21: renamed from `spot_note` — that name now means ONE thing everywhere (SPOT_NOTE, the
      // definition of a `spot: true` flag); this field is the note on whether the spot read worked
      spot_read_note: split.note,
      note: !spRes.ok
        ? 'api.surplusintelligence.ai did not answer; the Surplus column is empty, not zero'
        : (!split.markets_ok
          ? 'the live spot market was not read; the spot ask column is empty, not zero, and spot asks are left out of cheapest and gap'
          : (spRes.markets_stale
            ? 'the live spot market read did not answer; using the last good read from D1 (markets_read_at), marked stale'
            : 'the spot ask is a live spot market that varies per offer; the reference price is the listed one')),
    };
    // v9: per-row freshness. Each source's own read timestamp (never one shared date), the age of
    // the oldest read used in a match, and which sources were served stale (a last-good read kept
    // from D1 after a failed fetch). Annotates every matched priced row before anything counts them.
    const matched_at = nowIso();
    // v23: a failed (or empty) DeepInfra read is unavailable: every count is null, never 0
    const diOk = diRes.ok === true;
    const deepinfraOut = {
      ok: diOk,
      source: diRes.source,
      fetched_at: diRes.fetched_at,
      read_at: diRes.read_at ?? null,
      error: diRes.error ?? null,
      raw_rows: diOk ? (diRes.raw_rows ?? 0) : null,
      models_priced: diOk ? (diRes.models_priced ?? 0) : null,
      models_matched: diOk ? matchedDi : null,
      note: diOk
        ? 'DeepInfra public model list: text-generation, public (private 0), token pricing only; USD per 1M tokens = cents per token x 10000; cached USD per 1M = cents x 10000 x rate_per_input_token_cached (a rate multiplier on the input price, 0.2 = 20% of input; null when the rate is null, 0 or above 1, never 0)'
        : 'api.deepinfra.com did not answer; the DeepInfra column is empty, not zero',
    };
    const read_at_by_source = {
      venice: veniceReadAt,
      openrouter: openrouterReadAt,
      antseed: asRes.listings_read_at ?? null,
      deepinfra: diRes.ok ? (diRes.read_at ?? null) : null,
      surplus_prices: spRes.prices_read_at ?? null,
      surplus_markets: spotOK ? (spRes.markets_read_at ?? null) : null,
      diem: diem?.unavailable ? null : (diem?.read_at ?? diem?.fetched_at ?? null),
    };
    const stale_by_source = {
      venice: false,
      openrouter: false,
      antseed: false,
      deepinfra: false,
      surplus_markets: spotOK && spRes.markets_stale === true,
      diem: diem?.stale === true,
    };
    annotateRowFreshness(rows, { matched_at, read_at: read_at_by_source, stale: stale_by_source });
    // v9: a stale DIEM read carries its age on the board payload too ("stale, 24h"), never a bare "stale"
    const diemStaleSecs = diem?.stale === true ? ageSeconds(diem.read_at ?? diem.fetched_at ?? null, matched_at) : null;
    const diemOut = diem?.stale === true
      ? { ...diem, stale_age_seconds: diemStaleSecs, stale_age_hours: diemStaleSecs === null ? null : Math.round((diemStaleSecs / 3600) * 100) / 100, stale_label: staleAgeLabel(diem.read_at ?? diem.fetched_at ?? null, matched_at) }
      : diem;
    const matchedPaid = paid.filter((r) => r && r.matched);
    // the same set the headline matched count in /api/stats is counted on (matched_rows): a matched
    // priced row with a cheapest blended price
    const matchedCounted = matchedPaid.filter((r) => r.cheapest && r.cheapest.blend !== null && r.cheapest.blend !== undefined);
    const matchedStaleFlagged = matchedCounted.filter((r) => Array.isArray(r.stale_sources) && r.stale_sources.length > 0).length;
    const board = {
      fetched_at,
      matched_at,
      // v46: antseedstats.com/api/v1/models — per-model cleared volume (24h window), null when the
      // read failed (never an empty list passed off as 0)
      cleared_models: clearedModelsOut,
      // v46: each AntSeed seller wallet's cheapest paid ask, keyed by address — the ask beside the
      // on-chain cleared read. Rides on the board object only, never in /api/antseed, /api/prices
      // or /api/board (their shapes do not change).
      antseed_seller_asks: asRes.seller_asks ?? null,
      read_at_by_source,
      stale_by_source,
      cache_seconds: Math.round(CACHE_MS / 1000),
      blend_basis: BLEND_BASIS,
      blend_weights: BLEND,
      counts: {
        venice_text_priced: rows.length,
        openrouter_priced: openrouter.length,
        matched_openrouter: matchedOr,
        antseed_models: antseedMap.size,
        matched_antseed: matchedAs,
        // null, never 0, when the DeepInfra read failed: unavailable is not "0 models priced"
        deepinfra_priced: diOk ? (diRes.models_priced ?? 0) : null,
        matched_deepinfra: diOk ? matchedDi : null,
        surplus_reference_models: spRes.reference_models ?? 0,
        // null, never 0, when the live spot market was not read
        surplus_markets: spotOK ? (spRes.market_models ?? null) : null,
        matched_surplus: matchedSp,
        matched_any: matchedPaid.length,
        // v9: the headline matched count, split three ways. A row with a stale-but-flagged source
        // (e.g. the Surplus live spot read kept from D1) counts in matched_total and
        // matched_with_stale_flagged, never in matched_all_fresh.
        matched_total: matchedCounted.length,
        matched_all_fresh: matchedCounted.length - matchedStaleFlagged,
        matched_with_stale_flagged: matchedStaleFlagged,
        free_rows: free.length,
        paid_rows: paid.length,
      },
      // v9: a stale read prints its age ("stale, 24h") on the board payload too, never a bare "stale"
      diem: diemOut,
      antseed,
      deepinfra: deepinfraOut,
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
// v6 columns: day (PK), median_gap_pct, avg_gap_pct, matched, free_rows, source_wins (json),
// cheapest_blend_usd, median_cheapest_usd, diem_staked, total_models (json), created_at, updated_at.
// v7 adds the Surplus live spot columns: spot_ok, surplus_markets, surplus_spot_matched.
const PRICE_INDEX_V6_COLS = 'day, median_gap_pct, avg_gap_pct, matched, free_rows, source_wins, cheapest_blend_usd, median_cheapest_usd, diem_staked, total_models';
const PRICE_INDEX_SPOT_COLS = ['spot_ok', 'surplus_markets', 'surplus_spot_matched'];
const PRICE_INDEX_COLS = `${PRICE_INDEX_V6_COLS}, ${PRICE_INDEX_SPOT_COLS.join(', ')}`;

const isMissingSpotCols = (e) => /no such column|has no column/i.test(String(e?.message ?? e));

/** The v7 price_index columns, in the order they are selected and bound. */
const PRICE_INDEX_LEGACY_COLS = 'day, median_gap_pct, avg_gap_pct, matched, free_rows, source_wins, cheapest_blend_usd, median_cheapest_usd, diem_staked, total_models, created_at, updated_at';
const PRICE_INDEX_INSERT_LEGACY = 'day, median_gap_pct, avg_gap_pct, matched, free_rows, source_wins, cheapest_blend_usd, median_cheapest_usd, diem_staked, total_models, created_at, updated_at';
const PRICE_INDEX_INSERT_V7 = 'day, median_gap_pct, avg_gap_pct, matched, free_rows, source_wins, cheapest_blend_usd, median_cheapest_usd, diem_staked, total_models, created_at, updated_at, spot_ok, surplus_markets, surplus_spot_matched';
const PRICE_INDEX_UPDATE_LEGACY = 'UPDATE price_index SET median_gap_pct = ?, avg_gap_pct = ?, matched = ?, free_rows = ?, source_wins = ?, cheapest_blend_usd = ?, median_cheapest_usd = ?, diem_staked = ?, total_models = ?, updated_at = ? WHERE day = ?';
const PRICE_INDEX_UPDATE_V7 = 'UPDATE price_index SET median_gap_pct = ?, avg_gap_pct = ?, matched = ?, free_rows = ?, source_wins = ?, cheapest_blend_usd = ?, median_cheapest_usd = ?, diem_staked = ?, total_models = ?, updated_at = ?, spot_ok = ?, surplus_markets = ?, surplus_spot_matched = ? WHERE day = ?';

/** The v7 spot columns, added to a price_index table created by an earlier version. Each ALTER runs
 *  once per isolate (a column that is already there just fails and is skipped); true means the
 *  table has the v7 columns now. A table that still cannot be altered is reported false by the
 *  callers, which then read and write the v6 columns only and keep the spot columns null. */
const spotCols = { tried: false, ok: false };
async function ensurePriceIndexSpotCols(env, { force = false } = {}) {
  if (spotCols.tried && !force) return spotCols.ok;
  spotCols.tried = true;
  let ok = true;
  for (const ddl of [
    'ALTER TABLE price_index ADD COLUMN spot_ok INTEGER',
    'ALTER TABLE price_index ADD COLUMN surplus_markets INTEGER',
    'ALTER TABLE price_index ADD COLUMN surplus_spot_matched INTEGER',
  ]) {
    try { await env.DB.prepare(ddl).run(); } catch { /* column already there (or the table cannot be altered: checked below) */ }
  }
  // a probe: reads all three v7 columns, so a table that is still missing any of them answers false,
  // not a guess (an ALTER can fail for one column while another succeeds)
  try {
    await env.DB.prepare('SELECT spot_ok, surplus_markets, surplus_spot_matched FROM price_index LIMIT 1').all();
    spotCols.ok = true;
  } catch {
    spotCols.ok = false;
    ok = false;
  }
  return ok;
}

/** Run a price_index statement that uses the v7 spot columns. The columns are ensured before a
 *  statement that names them runs (once per isolate, cached once they are known to be there); if
 *  the table cannot be altered, the statement is retried with the v6 column list (legacy), and a
 *  failure that is not about a missing column is rethrown. `legacy` builds the v6-only statement. */
async function withSpotCols(env, fn, legacy = null) {
  const hasCols = await ensurePriceIndexSpotCols(env);
  if (!hasCols) {
    if (!legacy) throw new Error('price_index has no spot_ok column and cannot be altered');
    return await legacy();
  }
  try {
    return await fn();
  } catch (e) {
    if (!isMissingSpotCols(e)) throw e;
    // the table lost its spot columns or the ALTER did not take: try the v6 column list instead
    if (!legacy) throw e;
    spotCols.ok = false;
    return await legacy();
  }
}

/** price_index DDL (idempotent): the v6 table, then the v7 columns on an older table. */
async function ensurePriceIndex(env) {
  if (!env?.DB) return false;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS price_index (day TEXT PRIMARY KEY, median_gap_pct REAL, avg_gap_pct REAL, matched INTEGER, free_rows INTEGER, source_wins TEXT, cheapest_blend_usd REAL, median_cheapest_usd REAL, diem_staked REAL, total_models TEXT, spot_ok INTEGER, surplus_markets INTEGER, surplus_spot_matched INTEGER, created_at TEXT NOT NULL, updated_at TEXT)').run();
  } catch {
    return false;
  }
  await ensurePriceIndexSpotCols(env);
  return true;
}

const parseJsonCell = (v, fallback = null) => {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return fallback; }
};

/** One D1 price_index row -> the index shape a JSON client sees (json columns parsed, nulls kept).
 *  spot_ok: true when the Surplus live spot market was in the row; null on a row written before v7
 *  (unknown); a row with spot_ok false is partial (spot_markets and spot_matched are null). */
function rowToPriceIndex(r) {
  if (!r || !r.day) return null;
  const n = (v) => (v === null || v === undefined ? null : Number(v));
  const spotOk = r.spot_ok === null || r.spot_ok === undefined ? null : Number(r.spot_ok) === 1 || r.spot_ok === true;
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
    spot_ok: spotOk,
    surplus_markets: spotOk === false ? null : n(r.surplus_markets),
    surplus_spot_matched: spotOk === false ? null : n(r.surplus_spot_matched),
    partial: spotOk === false,
  };
}

/** Stored index rows, oldest first, at most `limit` days. Uses the v7 columns (withSpotCols adds
 *  them to an older table); a table that cannot take them is read with the v6 column list, and
 *  those rows come back with spot_ok null (unknown), never false. [] on any failure (never a throw). */
async function loadPriceIndex(env, limit = 60) {
  if (!env?.DB) return [];
  try {
    await ensurePriceIndex(env);
    const readV7 = () => env.DB.prepare(`SELECT ${PRICE_INDEX_COLS} FROM price_index ORDER BY day DESC LIMIT ?`).bind(limit).all();
    const readLegacy = () => env.DB.prepare(`SELECT ${PRICE_INDEX_LEGACY_COLS} FROM price_index ORDER BY day DESC LIMIT ?`).bind(limit).all();
    const r = await withSpotCols(env, readV7, readLegacy);
    return (r?.results ?? []).map(rowToPriceIndex).filter(Boolean).reverse();
  } catch {
    return [];
  }
}

/** Store today's index row once. INSERT OR IGNORE on the day primary key; when the day already has a
 *  row it is never rewritten, except to fill in a part the first read of the day could not read.
 *  Idempotent per day: a second call with the same board writes nothing.
 *
 *  v7: a read where the Surplus live spot market did not answer (spot_ok:false) NEVER writes the
 *  day's row: the gap/cheapest/wins of a spot-less read are not the day's numbers. The first read of
 *  the day that has the spot market writes it; if a partial row was somehow already stored, a good
 *  read completes it in place. Returns { stored, partial, day, ... }.
 *
 *  The v7 statement writes the spot columns; a price_index table that cannot take them falls back
 *  to the v6 column list (withSpotCols), so the day still gets its row and the spot columns stay
 *  null (unknown) until the columns exist. */
async function storePriceIndex(env, board) {
  const day = utcDay();
  if (!env?.DB) return { stored: false, day, reason: 'no database bound' };
  if (!(await ensurePriceIndex(env))) return { stored: false, day, reason: 'database unavailable' };
  const fresh = priceIndex(board, day);
  if (fresh.spot_ok !== true) {
    return { stored: false, partial: true, day, reason: 'Surplus live spot read failed: no index row written for this read' };
  }
  try {
    const readExisting = (cols) => env.DB.prepare(`SELECT ${cols} FROM price_index WHERE day = ?`).bind(day).first();
    const existing = await withSpotCols(env, () => readExisting(`${PRICE_INDEX_V6_COLS}, ${PRICE_INDEX_SPOT_COLS.join(', ')}, created_at, updated_at`), () => readExisting(PRICE_INDEX_LEGACY_COLS));
    if (!existing) {
      const createdAt = nowIso();
      const insertV7 = () => env.DB.prepare(`INSERT OR IGNORE INTO price_index (${PRICE_INDEX_INSERT_V7}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(
          day, fresh.median_gap_pct, fresh.avg_gap_pct, fresh.matched, fresh.free_rows,
          JSON.stringify(fresh.source_wins ?? null), fresh.cheapest_blend_usd, fresh.median_cheapest_usd,
          fresh.diem_staked, JSON.stringify(fresh.total_models ?? null), createdAt, createdAt,
          fresh.spot_ok === true ? 1 : 0, fresh.surplus_markets ?? null, fresh.surplus_spot_matched ?? null,
        ).run();
      const insertLegacy = () => env.DB.prepare(`INSERT OR IGNORE INTO price_index (${PRICE_INDEX_INSERT_LEGACY}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(
          day, fresh.median_gap_pct, fresh.avg_gap_pct, fresh.matched, fresh.free_rows,
          JSON.stringify(fresh.source_wins ?? null), fresh.cheapest_blend_usd, fresh.median_cheapest_usd,
          fresh.diem_staked, JSON.stringify(fresh.total_models ?? null), createdAt, createdAt,
        ).run();
      await withSpotCols(env, insertV7, insertLegacy);
      return { stored: true, partial: false, day };
    }
    const merged = mergePriceIndex(rowToPriceIndex(existing), fresh);
    if (!merged.changed || !merged.row) return { stored: false, day, reason: 'already stored today' };
    const row = merged.row;
    const values = [
      row.median_gap_pct, row.avg_gap_pct, row.matched, row.free_rows,
      JSON.stringify(row.source_wins ?? null), row.cheapest_blend_usd, row.median_cheapest_usd,
      row.diem_staked, JSON.stringify(row.total_models ?? null), nowIso(),
    ];
    const updateV7 = () => env.DB.prepare(PRICE_INDEX_UPDATE_V7)
      .bind(
        ...values,
        row.spot_ok === true ? 1 : (row.spot_ok === false ? 0 : null),
        row.surplus_markets ?? null, row.surplus_spot_matched ?? null,
        day,
      ).run();
    const updateLegacy = () => env.DB.prepare(PRICE_INDEX_UPDATE_LEGACY).bind(...values, day).run();
    await withSpotCols(env, updateV7, updateLegacy);
    return { stored: false, updated: true, day };
  } catch (e) {
    return { stored: false, day, reason: String(e?.message ?? e).slice(0, 120) };
  }
}

/** The index as /api/stats serves it: today's row (the live read merged with the stored row),
 *  the last earlier stored day, the day-over-day delta and up to 60 stored days, oldest first.
 *
 *  v7: today's row always carries whether the Surplus live spot market was in it (spot_ok,
 *  surplus_markets, surplus_spot_matched, partial) and where its numbers came from (gap_source:
 *  'live' = this read, 'stored' = the day's stored row because the live read had no spot market,
 *  'merged' = the stored row with a missing part filled in). A live read without the spot market
 *  never replaces a stored today that had it and never writes one: the stored row is served with
 *  partial:false (the day's numbers stand) and gap_source 'stored'. Only when nothing is stored
 *  yet is today the partial, spot-less read. */
async function indexFor(env, board) {
  const day = utcDay();
  const live = priceIndex(board, day);
  const stored = await loadPriceIndex(env, 60);
  const storedToday = stored.find((r) => r.day === day) ?? null;
  let today = live;
  let history = stored;
  let gapSource = 'live';
  if (storedToday) {
    const m = mergePriceIndex(storedToday, live);
    const row = m.row ?? storedToday;
    today = { ...row, day };
    history = stored.map((r) => (r.day === day ? today : r));
    // a spot-less live read leaves the day's numbers as the stored row's (gap_source 'stored'); a live
    // read with the spot market is this read's numbers, or 'merged' when it filled a missing part in
    gapSource = live.spot_ok === true ? (m.changed ? 'merged' : 'live') : 'stored';
  } else {
    history = [...stored, today];
  }
  // v9: the matched count split three ways (all fresh / with a stale-but-flagged source) is a
  // property of the read that wrote the day's numbers. It is carried on today's live row when the
  // numbers are this read's (live, or a merged fill-in); a day served from its stored row keeps the
  // stored total and leaves the split null (unknown for that read) — never a made-up 0.
  const splitIsLive = live.spot_ok === true && Number(today.matched) === Number(live.matched);
  today = {
    ...today,
    gap_source: gapSource,
    matched_total: today.matched ?? null,
    matched_all_fresh: splitIsLive ? live.matched_all_fresh : null,
    matched_with_stale_flagged: splitIsLive ? live.matched_with_stale_flagged : null,
    matched_split_from: splitIsLive ? 'live read' : 'stored row (split not stored per day)',
  };
  history = history.map((r) => (r.day === day ? today : r)).slice(-60);
  const prev = history.filter((r) => r.day && r.day < day).slice(-1)[0] ?? null;
  const delta = indexDelta(today, prev);
  return {
    today,
    yesterday: prev,
    delta,
    history,
    days: history.length,
    from_day: history[0]?.day ?? null,
    to_day: today.day,
    stored_today: Boolean(storedToday),
    gap_source: gapSource,
    partial: today.spot_ok !== true,
    spot_ok: today.spot_ok === true,
    surplus_markets: today.spot_ok === true ? (today.surplus_markets ?? null) : null,
    surplus_spot_matched: today.spot_ok === true ? (today.surplus_spot_matched ?? null) : null,
    source: { index: 'D1 table price_index, one row per UTC day, written on the first request of the day that read the Surplus live spot market' },
    note: 'one row per UTC day: median gap (cheapest vs priciest source across matched models), matched count, source wins, median and lowest cheapest blended price (USD per 1M tokens), DIEM staked (counts only), priced model count per source, spot_ok/surplus_markets/surplus_spot_matched (whether the Surplus live spot market was in the row); today is the live read merged with the stored row (gap_source says which: live, stored or merged); a day whose spot read failed is partial (spot_ok:false), writes no row, and its row is written by the first read that day that does get the spot market; a failed read is null, never 0',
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
  // v13: the day's price-change count, stored once per UTC day beside the snapshot (feeds /chart/changes.svg)
  try {
    out.changes = await storeDailyChanges(env, board, utcDay());
  } catch (e) {
    out.changes = { stored: false, day: utcDay(), reason: String(e?.message ?? e).slice(0, 120) };
  }
  return out;
}

// ── v13: one row per UTC day of the number of price changes (D1 table daily_changes) ──
// Written by the same job as the snapshot, once per UTC day, so /chart/changes.svg has an exact
// count per day. A day with no earlier stored day to compare against (or no source on both days)
// stores NULL, never 0: the chart draws it as unavailable, not as a day with no changes.
const DAILY_CHANGES_DDL = 'CREATE TABLE IF NOT EXISTS daily_changes (day TEXT PRIMARY KEY, changes INTEGER, models INTEGER, rose INTEGER, cut INTEGER, against_day TEXT, created_at TEXT NOT NULL)';
const dailyChangesReady = new WeakSet();

async function ensureDailyChanges(env) {
  if (!env?.DB) return false;
  if (dailyChangesReady.has(env)) return true;
  try {
    await env.DB.prepare(DAILY_CHANGES_DDL).run();
    dailyChangesReady.add(env);
    return true;
  } catch {
    return false;
  }
}

const changesRow = (r) => ({
  day: r?.day ?? null,
  changes: r?.changes === null || r?.changes === undefined ? null : Number(r.changes),
  models: r?.models === null || r?.models === undefined ? null : Number(r.models),
  rose: r?.rose === null || r?.rose === undefined ? null : Number(r.rose),
  cut: r?.cut === null || r?.cut === undefined ? null : Number(r.cut),
  against_day: r?.against_day ?? null,
});

/** Stored daily change counts, newest first, at most `limit` days. [] on any failure (never a throw). */
async function loadDailyChanges(env, limit = 90) {
  if (!env?.DB) return [];
  try {
    await ensureDailyChanges(env);
    const r = await env.DB.prepare('SELECT day, changes, models, rose, cut, against_day FROM daily_changes ORDER BY day DESC LIMIT ?').bind(limit).all();
    return (r?.results ?? []).map(changesRow).filter((x) => typeof x.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x.day));
  } catch {
    return [];
  }
}

/** The exact change count of one UTC day: that day's snapshot diffed against the last earlier stored
 *  snapshot (the same dayChanges() /changes, /api/changes and /feed.xml use). null when the day has
 *  no earlier day to compare against, no source was read on both days, or the day is low-coverage
 *  (v16: the day total is an aggregate gated by the 90% overlap share) — unavailable, never 0. */
function dailyChangesRowFor(day, snaps, curSnap, rows = []) {
  const earlier = (snaps ?? []).filter((s) => s && s.day && s.day < day);
  const prev = earlier.length ? earlier[earlier.length - 1] : null;
  const view = dayChanges({ day, prev, cur: curSnap, rows });
  const anyCompared = Object.values(view.by_source ?? {}).some((s) => s.compared === true);
  if (!prev || !anyCompared || view.gates?.aggregate === false) return { day, changes: null, models: null, rose: null, cut: null, against_day: null };
  return {
    day,
    changes: view.counts.changes,
    models: view.counts.models,
    rose: view.counts.rose,
    cut: view.counts.cut,
    against_day: prev.day ?? null,
  };
}

/** Store the day's change count once (INSERT OR IGNORE on the day primary key), and fill in the
 *  counts of earlier stored snapshot days that have no row yet (computed from those days' own
 *  snapshots, so they are exact, not guesses). Never overwrites a stored day. Any failure returns
 *  { stored:false, reason } and never breaks a route. */
async function storeDailyChanges(env, board, day = utcDay()) {
  if (!env?.DB) return { stored: false, day, reason: 'no database bound' };
  if (!(await ensureDailyChanges(env))) return { stored: false, day, reason: 'database unavailable' };
  try {
    // one cheap SELECT per request: once the day has its row, nothing more to do
    const existing = await env.DB.prepare('SELECT day FROM daily_changes WHERE day = ?').bind(day).first();
    if (existing) return { stored: false, day, reason: 'already stored today' };
    const snaps = await loadSnapshots(env, 60);
    const cur = snaps.find((s) => s.day === day) ?? makeSnapshot(board, day);
    const want = [dailyChangesRowFor(day, snaps, cur, board.rows ?? [])];
    // backfill earlier stored days that have no row yet (oldest first so each has its predecessor):
    // exact from those days' own snapshots, never a guess. INSERT OR IGNORE never overwrites a day.
    for (const s of snaps) {
      if (!s || !s.day || s.day >= day) continue;
      want.push(dailyChangesRowFor(s.day, snaps, s, board.rows ?? []));
    }
    const stmt = 'INSERT OR IGNORE INTO daily_changes (day, changes, models, rose, cut, against_day, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)';
    const at = nowIso();
    const stmts = want.map((w) => env.DB.prepare(stmt).bind(w.day, w.changes, w.models, w.rose, w.cut, w.against_day, at));
    if (typeof env.DB.batch === 'function') await env.DB.batch(stmts);
    else for (const s of stmts) await s.run();
    return { stored: true, day, ...want[0], backfilled: Math.max(0, want.length - 1) };
  } catch (e) {
    return { stored: false, day, reason: String(e?.message ?? e).slice(0, 120) };
  }
}

// ── v12: the board's own traffic, aggregated in D1 table request_log ──
// One row per (day, path_group, path, referer_host, ua_class), counted by upsert. Hits are
// buffered in the isolate and written in one batch through ctx.waitUntil, so the write is never
// on the response path. A failed write is swallowed: it can never change a response or a status.
const REQUEST_LOG_DDL = 'CREATE TABLE IF NOT EXISTS request_log (day TEXT NOT NULL, path_group TEXT NOT NULL, path TEXT NOT NULL, referer_host TEXT NOT NULL DEFAULT \'\', ua_class TEXT NOT NULL DEFAULT \'\', hits INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (day, path_group, path, referer_host, ua_class))';
const REQUEST_LOG_UPSERT = 'INSERT INTO request_log (day, path_group, path, referer_host, ua_class, hits, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(day, path_group, path, referer_host, ua_class) DO UPDATE SET hits = hits + excluded.hits, updated_at = excluded.updated_at';
// one buffer per env (so an isolate's counts never leak between DBs, and tests can read theirs)
const usageState = new WeakMap();
const usageFor = (env) => {
  let s = usageState.get(env);
  if (!s) { s = { buf: new Map(), flush: null, ready: false }; usageState.set(env, s); }
  return s;
};
// /api/usage is cached 10 minutes per isolate (same as the board cache), keyed by UTC day + env
const usageMem = new WeakMap();

const usageKey = (r) => `${r.day}|${r.path_group}|${r.path}|${r.referer_host}|${r.ua_class}`;

async function ensureRequestLog(env) {
  const s = usageFor(env);
  if (!env?.DB || s.ready) return s.ready;
  try {
    await env.DB.prepare(REQUEST_LOG_DDL).run();
    s.ready = true;
  } catch {
    s.ready = false;
  }
  return s.ready;
}

/** Write one buffered batch. D1's batch() sends every upsert in one round trip; without it (or in
 *  a fake DB) the statements run one by one. Any error is thrown to the caller, which drops the
 *  batch — a failed write never reaches the response. */
async function writeUsageBatch(env, batch) {
  await ensureRequestLog(env);
  const at = nowIso();
  const stmts = batch.map((b) => env.DB.prepare(REQUEST_LOG_UPSERT).bind(b.day, b.path_group, b.path, b.referer_host, b.ua_class, b.hits, at));
  if (typeof env.DB.batch === 'function') {
    await env.DB.batch(stmts);
    return;
  }
  for (const s of stmts) await s.run();
}

/** Flush the buffer; concurrent callers share one in-flight flush. Bounded to 5 rounds so a burst
 *  can never keep a waitUntil alive indefinitely; whatever is left goes out on the next request. */
function flushUsage(env) {
  const s = usageFor(env);
  if (s.flush) return s.flush;
  if (s.buf.size === 0) return Promise.resolve();
  // s.flush is cleared in a .finally() chained AFTER the assignment, so a flush that finishes
  // quickly can never leave a settled promise in s.flush for every later request to reuse
  const run = (async () => {
    for (let round = 0; round < 5 && s.buf.size; round++) {
      const batch = [...s.buf.values()].slice(0, 40);
      for (const b of batch) s.buf.delete(usageKey(b));
      try {
        await writeUsageBatch(env, batch);
      } catch {
        // dropped: traffic measurement never breaks a response
      }
    }
  })();
  s.flush = run.finally(() => { s.flush = null; });
  return s.flush;
}

/** Count one request (or one MCP tool call) and schedule the flush off the response path. Never
 *  throws: every step is guarded, so instrumentation cannot change a response or a status code. */
function recordHit(env, ctx, rec, count = 1) {
  try {
    if (!env?.DB || !rec || !rec.path) return;
    const n = Number.isFinite(count) && count > 0 ? Math.round(count) : 1;
    const s = usageFor(env);
    const key = usageKey(rec);
    const cur = s.buf.get(key);
    if (cur) cur.hits += n;
    else s.buf.set(key, { ...rec, hits: n });
    // a hit that arrives while a flush is already draining is picked up by that flush's next
    // round; if the flush finishes first, this chained flush writes what is left
    const p = flushUsage(env).then(() => (s.buf.size ? flushUsage(env) : undefined));
    if (ctx && typeof ctx.waitUntil === 'function') {
      try { ctx.waitUntil(p); } catch { /* a ctx without waitUntil just leaves the flush running */ }
    }
  } catch { /* never break the response */ }
}

// ── v19: MCP sessions (D1 table mcp_sessions) — the join between an initialize's client name and
// the tools/call messages that follow it. One row per session id the server issued (or accepted)
// on an initialize: the id, the UTC day it was last seen and the client label (clientInfo.name,
// reduced to a safe label). The id is a label the client echoes back, not a secret: it grants
// nothing and reads nothing, and nothing per-visitor is stored.
const MCP_SESSIONS_DDL = 'CREATE TABLE IF NOT EXISTS mcp_sessions (session_id TEXT PRIMARY KEY, day TEXT NOT NULL, client TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)';
const MCP_SESSION_UPSERT = 'INSERT INTO mcp_sessions (session_id, day, client, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET day = excluded.day, client = excluded.client, updated_at = excluded.updated_at';
const MCP_SESSION_SELECT = 'SELECT client FROM mcp_sessions WHERE session_id = ?';
// per-isolate cache so a chatty client costs one D1 read per session, not one per tools/call
const mcpSessionCache = new WeakMap(); // env -> { ready, pending, map: Map(sessionId -> client) }
const mcpSessionState = (env) => {
  let s = mcpSessionCache.get(env);
  if (!s) { s = { ready: false, pending: null, map: new Map() }; mcpSessionCache.set(env, s); }
  return s;
};

/** The mcp_sessions table, created once per isolate — but a FAILED create is never cached: the
 *  next call retries it (a transient D1 error at the start of an isolate's life must not turn
 *  every session it ever sees into 'unattributed'; same rule as ensureRequestLog). */
async function ensureMcpSessions(env) {
  if (!env?.DB) return false;
  const s = mcpSessionState(env);
  if (s.ready === true) return true;
  // one create at a time per isolate; only a SUCCESS is remembered. A failed create is dropped
  // (s.pending = null) so the next call retries, instead of writing off the whole isolate.
  if (!s.pending) s.pending = env.DB.prepare(MCP_SESSIONS_DDL).run().then(() => true).catch(() => false);
  let ok = false;
  try { ok = await s.pending; } catch { ok = false; }
  s.pending = null;
  if (ok) s.ready = true;
  return ok;
}

/** Remember that `sessionId` belongs to `client` (an initialize's clientInfo.name, already reduced
 *  to a safe label). Guarded: a failed write leaves attribution to 'unattributed', never a throw.
 *  Returns the D1 write as a promise (never rejects). The caller AWAITS it on an initialize: the
 *  Mcp-Session-Id header must not be handed out before the row is durable, or a tools/call that
 *  lands in another isolate a moment later would look up an unknown session and be recorded as
 *  'unattributed'. On any other request the promise is left to ctx.waitUntil. */
function rememberMcpSession(env, ctx, sessionId, client) {
  try {
    if (!env?.DB || !sessionId || !client) return Promise.resolve(false);
    const s = mcpSessionState(env);
    s.map.set(sessionId, client);
    if (s.map.size > 1000) s.map.delete(s.map.keys().next().value); // bounded: the oldest out
    const at = nowIso();
    const day = utcDay();
    const p = (async () => {
      try {
        if (!(await ensureMcpSessions(env))) return false;
        await env.DB.prepare(MCP_SESSION_UPSERT).bind(sessionId, day, client, at, at).run();
        return true;
      } catch { return false; /* a failed session write never breaks a response */ }
    })();
    if (ctx && typeof ctx.waitUntil === 'function') {
      try { ctx.waitUntil(p); } catch { /* a ctx without waitUntil leaves the write running */ }
    }
    return p;
  } catch { /* never break the response */ return Promise.resolve(false); }
}

/** Wait for a promise at most `ms`, never throwing: the initialize's session write is bounded so a
 *  slow D1 can delay the response by a moment but can never hang it. */
function waitAtMost(p, ms) {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      if (timer !== null) { try { clearTimeout(timer); } catch { /* no timer */ } }
      resolve(v);
    };
    try { Promise.resolve(p).then(finish, () => finish(false)); } catch { finish(false); }
    try { timer = setTimeout(() => finish(false), ms); } catch { finish(false); }
  });
}

/** The client label remembered for a session id, or '' when the session is unknown (a call with no
 *  known session is recorded as 'unattributed', never guessed). Guarded, never throws. */
async function lookupMcpClient(env, sessionId) {
  try {
    if (!env?.DB || !sessionId) return '';
    const s = mcpSessionState(env);
    if (s.map.has(sessionId)) return s.map.get(sessionId);
    if (!(await ensureMcpSessions(env))) return '';
    const row = await env.DB.prepare(MCP_SESSION_SELECT).bind(sessionId).first();
    // a label that is reserved (e.g. a client that named itself "unattributed") is suffixed here
    // too, so a row written by an older version can never merge into the sessionless bucket
    const client = typeof row?.client === 'string' ? mcpSafeClientLabel(row.client) : '';
    if (client) s.map.set(sessionId, client);
    return client;
  } catch {
    return '';
  }
}

// ── v22: conversation vs list (D1 table mcp_calls) — one row per tools/call that reached a tool
// runner, holding what it asked for and what it returned as entity tokens (a model slug, a source
// name, a venue or a model id; never free text: only slug-shaped tokens are kept, at most
// MCP_ENTITY_CAP each side). /api/usage joins the rows of one session id in row order and asks
// whether a call's argument entity had appeared in an EARLIER call's result: that is a
// conversation (dependent). A session with no rows here (before v22) is unknown, never independent.
const MCP_CALLS_DDL = 'CREATE TABLE IF NOT EXISTS mcp_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, ts TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT \'\', client TEXT NOT NULL DEFAULT \'\', tool TEXT NOT NULL, arg_entities TEXT NOT NULL DEFAULT \'[]\', result_entities TEXT NOT NULL DEFAULT \'[]\', result_ok INTEGER NOT NULL DEFAULT 1)';
const MCP_CALLS_INDEX_DDL = 'CREATE INDEX IF NOT EXISTS mcp_calls_session ON mcp_calls (session_id, id)';
const MCP_CALLS_INSERT = 'INSERT INTO mcp_calls (day, ts, session_id, client, tool, arg_entities, result_entities, result_ok) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';
// per-isolate cache of the table create, the same rule as mcp_sessions: only a SUCCESS is
// remembered, a failed create is retried on the next call instead of writing off the isolate
const mcpCallsCache = new WeakMap(); // env -> { ready, pending }
const mcpCallsState = (env) => {
  let s = mcpCallsCache.get(env);
  if (!s) { s = { ready: false, pending: null }; mcpCallsCache.set(env, s); }
  return s;
};

async function ensureMcpCalls(env) {
  if (!env?.DB) return false;
  const s = mcpCallsState(env);
  if (s.ready === true) return true;
  if (!s.pending) {
    s.pending = (async () => {
      try {
        await env.DB.prepare(MCP_CALLS_DDL).run();
        try { await env.DB.prepare(MCP_CALLS_INDEX_DDL).run(); } catch { /* the index is an optimization only */ }
        return true;
      } catch {
        return false;
      }
    })();
  }
  const p = s.pending;
  let ok = false;
  try { ok = await p; } catch { ok = false; }
  if (s.pending === p) s.pending = null;
  if (ok) s.ready = true;
  return ok;
}

/** Write the mcp_calls rows for one POST /mcp (one per tools/call that reached a runner), in call
 *  order, in one batch. Scheduled on ctx.waitUntil like every other measurement: it is never on
 *  the response path, a failed write is silent, and a session-less call is stored with session_id
 *  '' (unattributed) — never guessed from the body or the user-agent. v22: a session id the server
 *  never issued (no initialize here wrote it, so its client label is 'unattributed') is stored as
 *  '' too, so a bogus or stale id never masquerades as a session in /api/usage. Returns the write
 *  promise (never rejects) so a caller or a test can await it. */
function recordMcpCalls(env, ctx, calls, opts = {}) {
  try {
    if (!env?.DB || !Array.isArray(calls) || !calls.length) return Promise.resolve(false);
    const sentSession = mcpSessionLabel(opts.sessionId) || '';
    const client = (typeof opts.client === 'string' && mcpSafeClientLabel(opts.client)) || UNATTRIBUTED;
    const sessionId = client === UNATTRIBUTED ? '' : sentSession;
    const day = utcDay();
    const ts = nowIso();
    const rows = calls.map((c) => {
      const { arg_entities, result_entities } = mcpCallEntities(c?.args, c?.payload);
      return {
        day, ts, session_id: sessionId, client: sessionId ? client : UNATTRIBUTED,
        tool: String(c?.tool ?? '').slice(0, 60),
        arg_entities: JSON.stringify(arg_entities.slice(0, MCP_ENTITY_CAP)),
        result_entities: JSON.stringify(result_entities.slice(0, MCP_ENTITY_CAP)),
        result_ok: c?.ok === false ? 0 : 1,
      };
    });
    const p = (async () => {
      try {
        if (!(await ensureMcpCalls(env))) return false;
        const stmts = rows.map((r) => env.DB.prepare(MCP_CALLS_INSERT).bind(r.day, r.ts, r.session_id, r.client, r.tool, r.arg_entities, r.result_entities, r.result_ok));
        if (typeof env.DB.batch === 'function') await env.DB.batch(stmts);
        else for (const s of stmts) await s.run();
        return true;
      } catch {
        return false; // a failed write never breaks a response
      }
    })();
    if (ctx && typeof ctx.waitUntil === 'function') {
      try { ctx.waitUntil(p); } catch { /* a ctx without waitUntil leaves the write running */ }
    }
    return p;
  } catch { /* never break the response */ return Promise.resolve(false); }
}

/** v14: attribution for one POST /mcp body, read from the JSON-RPC messages themselves.
 *  - each tools/call -> path_group 'mcp_tool', path = the tool name, or 'invalid' when the name is
 *    missing, not a string, or not one of the board's 5 tools (never silently dropped)
 *  - each message -> path_group 'mcp_method', path = the JSON-RPC method, or 'other'
 *  - an initialize that names its client -> path_group 'mcp_client', path = that client label
 *  These are attribution rows inside a POST /mcp, so they are NOT extra requests (like mcp_tool
 *  rows they are left out of the request total and reported in their own /api/usage sections).
 *  v19: a tools/call row also carries its client in the row's ua_class column — the label looked up
 *  from the request's Mcp-Session-Id (opts.client), or 'unattributed' when the session is unknown.
 *  Every step is guarded: a malformed body attributes nothing and a failed write is silent. */
function recordMcpAttribution(env, ctx, raw, opts = {}) {
  try {
    if (!env?.DB) return;
    const day = utcDay();
    const base = { day, referer_host: '', ua_class: '' };
    // 'unattributed' is reserved for "no known session": a client label can never take that key
    const client = (typeof opts.client === 'string' && mcpSafeClientLabel(opts.client)) || 'unattributed';
    for (const name of mcpCallNames(raw)) {
      recordHit(env, ctx, { ...base, ua_class: client, path_group: 'mcp_tool', path: String(name).slice(0, 60) });
    }
    for (const [method, n] of Object.entries(mcpMethodCounts(raw))) {
      // one row per method with the count as its weight (a batch of 10 messages is 1 upsert, not 10)
      recordHit(env, ctx, { ...base, path_group: 'mcp_method', path: String(method).slice(0, 40) }, n);
    }
    const named = mcpClientName(raw);
    if (named) recordHit(env, ctx, { ...base, path_group: 'mcp_client', path: String(named).slice(0, 40) });
  } catch { /* attribution never breaks a response */ }
}

/** /api/usage reads: the last 14 days by day, today's top paths and referer hosts, the 14-day
 *  referer hosts and the MCP attribution counts (per tool, per JSON-RPC method, per client).
 *  Returns null when D1 cannot be read (the route then says unavailable — never a page of zeros). */
async function loadUsage(env, today) {
  if (!env?.DB) return null;
  try {
    await ensureRequestLog(env);
    const days = usageDayWindow(today, USAGE_WINDOW_DAYS);
    const from = days[0];
    const dayRows = await env.DB.prepare('SELECT day, path_group, SUM(hits) AS hits FROM request_log WHERE day >= ? AND day <= ? GROUP BY day, path_group').bind(from, today).all();
    const pathRows = await env.DB.prepare('SELECT path_group, path, SUM(hits) AS hits FROM request_log WHERE day = ? GROUP BY path_group, path ORDER BY SUM(hits) DESC LIMIT 40').bind(today).all();
    const refererTodayRows = await env.DB.prepare("SELECT referer_host, SUM(hits) AS hits FROM request_log WHERE day = ? AND referer_host <> '' GROUP BY referer_host ORDER BY SUM(hits) DESC LIMIT 20").bind(today).all();
    const refererRangeRows = await env.DB.prepare("SELECT referer_host, SUM(hits) AS hits FROM request_log WHERE day >= ? AND day <= ? AND referer_host <> '' GROUP BY referer_host ORDER BY SUM(hits) DESC LIMIT 20").bind(from, today).all();
    const toolRows = await env.DB.prepare("SELECT path AS tool, SUM(hits) AS hits, MAX(day) AS last_day FROM request_log WHERE path_group = 'mcp_tool' AND day >= ? AND day <= ? GROUP BY path ORDER BY SUM(hits) DESC LIMIT 20").bind(from, today).all();
    // v47: the same per-tool count for TODAY only — the day row's mcp_tool_calls is one UTC day
    // while toolRows above is the whole 14-day window; this makes the block carry both, labelled
    const todayToolRows = await env.DB.prepare("SELECT path AS tool, SUM(hits) AS hits FROM request_log WHERE path_group = 'mcp_tool' AND day = ? GROUP BY path ORDER BY SUM(hits) DESC LIMIT 20").bind(today).all();
    // v14: which JSON-RPC methods and which clients reached POST /mcp (same shape as toolRows)
    const methodRows = await env.DB.prepare("SELECT path AS method, SUM(hits) AS hits, MAX(day) AS last_day FROM request_log WHERE path_group = 'mcp_method' AND day >= ? AND day <= ? GROUP BY path ORDER BY SUM(hits) DESC LIMIT 20").bind(from, today).all();
    const clientRows = await env.DB.prepare("SELECT path AS client, SUM(hits) AS hits, MAX(day) AS last_day FROM request_log WHERE path_group = 'mcp_client' AND day >= ? AND day <= ? GROUP BY path ORDER BY SUM(hits) DESC LIMIT 20").bind(from, today).all();
    // v19: which client (a session's clientInfo.name, or 'unattributed') called which tool — the
    // mcp_tool rows carry their client in ua_class, so one group-by answers per-client attribution
    const byClientRows = await env.DB.prepare("SELECT ua_class AS client, path AS tool, SUM(hits) AS hits, MAX(day) AS last_day FROM request_log WHERE path_group = 'mcp_tool' AND day >= ? AND day <= ? GROUP BY ua_class, path ORDER BY SUM(hits) DESC LIMIT 100").bind(from, today).all();
    // v22: the per-call entity rows and the session ids, for the conversation-vs-list split. A
    // failure of these two reads is reported as unavailable (null), never as zeros, and it never
    // takes the rest of /api/usage down with it.
    let callRows = [];
    let sessionRows = [];
    let sessionsReadable = true;
    try {
      if (await ensureMcpCalls(env)) {
        const cr = await env.DB.prepare('SELECT id, day, ts, session_id, client, tool, arg_entities, result_entities, result_ok FROM mcp_calls WHERE day >= ? AND day <= ? ORDER BY id ASC LIMIT 5000').bind(from, today).all();
        callRows = cr?.results ?? [];
        const sr = await env.DB.prepare('SELECT session_id, day, client FROM mcp_sessions WHERE day >= ? AND day <= ? ORDER BY session_id LIMIT 2000').bind(from, today).all();
        sessionRows = sr?.results ?? [];
      } else {
        sessionsReadable = false;
      }
    } catch {
      sessionsReadable = false;
    }
    return {
      dayRows: dayRows?.results ?? [],
      pathRows: pathRows?.results ?? [],
      refererTodayRows: refererTodayRows?.results ?? [],
      refererRangeRows: refererRangeRows?.results ?? [],
      toolRows: toolRows?.results ?? [],
      todayToolRows: todayToolRows?.results ?? [],
      methodRows: methodRows?.results ?? [],
      clientRows: clientRows?.results ?? [],
      byClientRows: byClientRows?.results ?? [],
      callRows: sessionsReadable ? callRows : null,
      sessionRows: sessionsReadable ? sessionRows : null,
    };
  } catch {
    return null;
  }
}

// ── v8: the scheduled daily job's own record (table cron_runs) ──
// One row per scheduled() run: when it ran, the UTC day it ran for, whether the snapshot + index
// write succeeded, and a short note. /api/health reads the latest row, so a cron that stops firing
// is visible (last_run_at ages) instead of silent. The on-read snapshot write stays as the fallback.
async function ensureCronRuns(env) {
  if (!env?.DB) return false;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS cron_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, ran_at TEXT NOT NULL, day TEXT NOT NULL, ok INTEGER NOT NULL, note TEXT)').run();
    return true;
  } catch {
    return false;
  }
}

async function storeCronRun(env, { ranAt, day, ok, note = null }) {
  if (!env?.DB) return false;
  try {
    await ensureCronRuns(env);
    await env.DB.prepare('INSERT INTO cron_runs (ran_at, day, ok, note) VALUES (?, ?, ?, ?)')
      .bind(ranAt, day, ok ? 1 : 0, note === null || note === undefined ? null : String(note).slice(0, 240)).run();
    return true;
  } catch {
    return false;
  }
}

/** The latest cron run, or null when none is recorded (or the table cannot be read). */
async function loadLastCronRun(env) {
  if (!env?.DB) return null;
  try {
    await ensureCronRuns(env);
    const r = await env.DB.prepare('SELECT ran_at, day, ok, note FROM cron_runs ORDER BY id DESC LIMIT 1').first();
    if (!r || !r.ran_at) return null;
    return { ran_at: r.ran_at, day: r.day ?? null, ok: Number(r.ok) === 1 || r.ok === true, note: r.note ?? null };
  } catch {
    return null;
  }
}

/** The cron block /api/health serves: the latest run with its age in hours (null if never run).
 *  age_hours is measured from `now`, so a dead cron shows up as an aging number, never a green ok. */
export function cronHealth(lastRun, now = Date.now()) {
  if (!lastRun || !lastRun.ran_at) {
    return { last_run_at: null, last_day: null, ok: null, age_hours: null, note: 'no scheduled run recorded yet; the first request of the day still writes the snapshot and index' };
  }
  const t = Date.parse(lastRun.ran_at);
  const age = Number.isFinite(t) ? Math.round(((now - t) / 3600000) * 100) / 100 : null;
  return {
    last_run_at: lastRun.ran_at,
    last_day: lastRun.day ?? null,
    ok: lastRun.ok === true,
    age_hours: age === null ? null : Math.max(0, age),
    note: lastRun.note ?? null,
  };
}

/** The daily job both the cron and the first request of the day run: today's snapshot + index row.
 *  Idempotent per UTC day (storeDailySnapshot never rewrites a stored day), so the cron at 00:05 UTC
 *  and any request later that day agree, and a missed cron is filled in by the first request. */
async function runDailyJob(env, board) {
  const day = utcDay();
  const snap = await storeDailySnapshot(env, board);
  const idx = snap.index ?? null;
  // "already stored today" is a successful run: the day has its row, the job is idempotent per day
  const snapOk = snap.stored === true || snap.updated === true || snap.reason === 'already stored today';
  let idxOk = Boolean(idx) && (idx.stored === true || idx.updated === true || idx.reason === 'already stored today');
  let idxNote = idx ? (idx.stored ? 'index written' : idx.updated ? 'index completed' : idxOk ? 'index already stored' : `index: ${idx.reason ?? 'failed'}`) : 'index: not run';
  // a spot-less live read writes nothing, but the day may already hold its stored row: then the day is fine
  if (!idxOk && idx?.partial === true) {
    const has = await loadPriceIndex(env, 1);
    if (has.some((r) => r.day === day)) { idxOk = true; idxNote = 'index already stored (this read had no spot market)'; }
  }
  const note = [
    snap.stored ? 'snapshot written' : snap.updated ? 'snapshot completed' : (snapOk ? 'snapshot already stored' : `snapshot: ${snap.reason ?? 'failed'}`),
    idxNote,
  ].join('; ').slice(0, 240);
  return { day, snapshot: snap, ok: snapOk && idxOk, note };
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
      // a day first snapshotted while the Surplus live spot read was failing (spot_ok:false) gets the
      // spot part filled in once a later read the same day does get the spot market
      const cur = makeSnapshot(board, day);
      const spMerge = mergeSurplusSnapshots(prev.surplus ?? null, board.surplus?.markets_ok === true ? cur.surplus : null, nowIso());
      const needSpot = spMerge.changed;
      // v32: a day snapshot stored before the v30 `p` field (Surplus's posted list price) gets that
      // ONE field filled in once from a later same-day read, so today's stored snapshot can be
      // ranked (and pinned at /api/prices?snapshot=<day>) instead of falling back to a live read.
      // The day's other prices are never touched.
      let rowsFilled = null;
      if (Array.isArray(prev.rows) && prev.rows.length > 0 && !prev.rows.some((r) => r && typeof r === 'object' && 'p' in r)
        && Array.isArray(cur.rows) && cur.rows.some((r) => r && typeof r === 'object' && 'p' in r)) {
        const pByKey = new Map(cur.rows.filter((r) => r && r.k !== undefined).map((r) => [r.k, 'p' in r ? r.p : null]));
        rowsFilled = prev.rows.map((r) => (r && typeof r === 'object' && !('p' in r) ? { ...r, p: pByKey.has(r.k) ? pByKey.get(r.k) : null } : r));
      }
      // v34: the same one-time fill for the two inputs behind `p` (pl = surplus.lowest,
      // pr = surplus.reference), so a snapshot stored before v34 can still be counted
      // (pricing_rule.surplus_lowest_below_reference). Only these two fields are filled: no stored
      // price is ever rewritten.
      let rowsSplit = null;
      if (Array.isArray(prev.rows) && prev.rows.length > 0 && !prev.rows.some((r) => r && typeof r === 'object' && 'pl' in r)
        && Array.isArray(cur.rows) && cur.rows.some((r) => r && typeof r === 'object' && 'pl' in r)) {
        const baseRows = rowsFilled ?? prev.rows;
        const splitByKey = new Map(cur.rows.filter((r) => r && r.k !== undefined).map((r) => [r.k, { pl: r.pl ?? null, pr: r.pr ?? null }]));
        rowsSplit = baseRows.map((r) => {
          if (!r || typeof r !== 'object') return r;
          const s = splitByKey.get(r.k);
          return { ...r, pl: 'pl' in r ? r.pl : (s ? s.pl : null), pr: 'pr' in r ? r.pr : (s ? s.pr : null) };
        });
      }
      const needSplit = rowsSplit !== null;
      const needPosted = rowsFilled !== null || needSplit;
      if (needDiem || needAnt || needSp || needSpot || needPosted) {
        const merged = {
          ...prev,
          diem: needDiem ? cur.diem : prev.diem,
          antseed: needAnt ? cur.antseed : prev.antseed,
          surplus: (needSp || needSpot) ? spMerge.surplus : prev.surplus,
          ...(needPosted ? {
            rows: rowsSplit ?? rowsFilled,
            ...(rowsFilled !== null ? { surplus_posted_filled_at: nowIso() } : {}),
            ...(needSplit ? { surplus_split_filled_at: nowIso() } : {}),
          } : {}),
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

// v14: does this Accept header want the HTML install page? True when text/html is listed and
// application/json is either absent or listed at a lower q-value. A browser's
// "text/html,application/xhtml+xml,..." gets HTML; an MCP client's
// "application/json, text/event-stream" (or curl's "*" accept-all) gets the JSON description.
export function wantsHtml(accept) {
  const parts = String(accept ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  let htmlQ = null;
  let jsonQ = null;
  for (const part of parts) {
    const [type, ...rest] = part.split(';').map((s) => s.trim().toLowerCase());
    let q = 1;
    for (const r of rest) {
      const m = /^q=([0-9.]+)$/.exec(r);
      if (m) q = Number(m[1]);
    }
    if (type === 'text/html') htmlQ = Math.max(htmlQ ?? 0, q);
    if (type === 'application/json') jsonQ = Math.max(jsonQ ?? 0, q);
  }
  if (htmlQ === null || htmlQ <= 0) return false;
  // JSON wins a tie (a client that names application/json explicitly wants JSON, e.g. a browser
  // fetch or an API client); HTML only when text/html is strictly preferred
  return jsonQ === null || htmlQ > jsonQ;
}

// v17: the other direction, for the pages that ALSO have a JSON answer (/changes). A browser's
// "text/html,application/xhtml+xml,..." gets the page; a client that explicitly lists
// application/json and either does not list text/html or lists it lower gets the JSON. No Accept
// header at all (curl, a plain fetch, the tests) is the page: a page route defaults to its page.
export function acceptsJsonFirst(accept) {
  const parts = String(accept ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  let htmlQ = null;
  let jsonQ = null;
  for (const part of parts) {
    const [type, ...rest] = part.split(';').map((s) => s.trim().toLowerCase());
    let q = 1;
    for (const r of rest) {
      const m = /^q=([0-9.]+)$/.exec(r);
      if (m) q = Number(m[1]);
    }
    if (type === 'text/html') htmlQ = Math.max(htmlQ ?? 0, q);
    if (type === 'application/json') jsonQ = Math.max(jsonQ ?? 0, q);
  }
  if (jsonQ === null || jsonQ <= 0) return false;
  return htmlQ === null || jsonQ > htmlQ;
}

/** GET /mcp as HTML: the install page, with one real excerpt per tool from the same board read the
 *  JSON routes use (10-min cache). A read that fails leaves the excerpts null: the page then says
 *  the live read was unavailable instead of inventing a number. Never throws: a page that cannot be
 *  built falls back to the static install page. */
async function mcpInstallPage(env, url) {
  let examples = null;
  let fetchedAt = null;
  try {
    const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
    await storeDailySnapshot(env, board);
    fetchedAt = board.fetched_at ?? null;
    const picked = {
      get_model_price: await mcpToolGetModelPrice({ model: (board.rows ?? []).find((r) => r.matched && !r.free)?.slug ?? 'gemini-4-carbon' }, env, board),
      cheapest_models: await mcpToolCheapestModels({ n: 3 }, env, board),
      price_changes: await mcpToolPriceChanges({}, env, board),
      price_index: await mcpToolPriceIndex({}, env, board),
      diem: await mcpToolDiem({}, env, board),
      venue_leaderboard: await mcpToolVenueLeaderboard({}, env, board),
      inference_index: await mcpToolInferenceIndex({}, env, board),
      daily_finding: await mcpToolDailyFinding({}, env, board),
      cost_to_run: await mcpToolCostToRun({ model: (board.rows ?? []).find((r) => r.matched && !r.free)?.slug ?? 'gemini-4-carbon', calls_per_day: 100, cache_hit: 0.5 }, env, board),
      price_history: await mcpToolPriceHistory({ model: (board.rows ?? []).find((r) => r.matched && !r.free)?.slug ?? 'gemini-4-carbon', days: HISTORY_DAYS_DEFAULT }, env, board),
      venue_spread: await mcpToolVenueSpread({}, env, board),
      premium_streak: await mcpToolPremiumStreak({}, env, board),
    };
    examples = {};
    for (const name of MCP_TOOL_NAMES) {
      const out = picked[name];
      examples[name] = exampleExcerpt(name, out && out.err ? { error: out.err, ...(out.extra ?? {}) } : (out?.ok ?? null));
    }
  } catch {
    examples = null;
  }
  return mcpDescriptionHtml(url.origin, { examples, fetchedAt });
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

/** v46.4: an upstream failure inside any route never leaves as a 500 JSON body. An HTML route
 *  renders a small self-contained unavailable page (200) with a reload link; a JSON route answers
 *  200 with the board's unavailable convention (ok:false, unavailable:true, fetched_at) and /mcp
 *  a JSON-RPC internal error — never the generic 500 "board failed". Text feeds answer plain text. */
const escapeHtmlStr = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export function routeUnavailableHtml(origin = '', path = '/', e = null) {
  const detail = escapeHtmlStr(String(e?.message ?? e ?? 'unavailable').slice(0, 140));
  const link = escapeHtmlStr(path || '/');
  return html(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>The board is unavailable right now — inference price board</title></head><body style="font:15px/1.45 system-ui;background:#0e1116;color:#e6edf3;padding:16px;max-width:720px;margin:0 auto"><h1>The board is <em>unavailable</em> right now</h1><p><span style="display:inline-block;padding:1px 8px;border-radius:9px;background:#5a1e1e;color:#ffb3b3">unavailable</span> The upstream read failed (${detail}); nothing on this page is shown as 0. Try again in a minute.</p><p><a href="${link}" style="color:#79c0ff">reload ${link}</a> · <a href="/" style="color:#79c0ff">the price board</a> · <a href="/api/prices" style="color:#79c0ff">/api/prices</a></p></body></html>`);
}
export function routeUnavailableResponse(request, url, e) {
  const fetched_at = nowIso();
  const detail = String(e?.message ?? e ?? 'unavailable').slice(0, 140);
  let p = '/';
  let origin = '';
  try { p = url?.pathname ?? new URL(request.url).pathname; } catch { p = '/'; }
  try { origin = url?.origin ?? new URL(request.url).origin; } catch { origin = ''; }
  const isJson = p === '/api' || p.startsWith('/api/') || p === '/mcp' || p === '/mcp/' || p.startsWith('/.well-known/') || p === '/cards' || p === '/cards/' || p === '/card' || p === '/card/' || p.startsWith('/card/');
  if (isJson) {
    if (p === '/mcp' || p === '/mcp/') {
      return json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: `board unavailable: ${detail}` } }, 200, { 'cache-control': 'no-store' });
    }
    return json({ ok: false, unavailable: true, error: 'board unavailable', detail, fetched_at }, 200, { 'cache-control': 'no-store' });
  }
  if (p === '/llms.txt' || p === '/feed.xml' || p === '/sitemap.xml') {
    return new Response(`board unavailable right now (${detail}); try again in a minute.\n`, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
  }
  return routeUnavailableHtml(origin, p, e);
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV of the board, for anyone who wants it in a sheet. Free rows are flagged, not dropped. */
function boardCsv(board) {
  const head = ['slug', 'name', 'free', 'venice_in', 'venice_out', 'openrouter_in', 'openrouter_out', 'antseed_in', 'antseed_out', 'antseed_seller', 'deepinfra_in', 'deepinfra_out', 'deepinfra_cache', 'surplus_ref_in', 'surplus_ref_out', 'surplus_lowest_in', 'surplus_lowest_out', 'surplus_spot_in', 'surplus_spot_out', 'surplus_spot_sellers', 'surplus_live_discount_pct', 'cheapest', 'cheapest_blend', 'gap_pct', 'vs_openrouter_cheaper', 'vs_openrouter_gap_pct', 'fetched_at'];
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
      r.deepinfra?.input, r.deepinfra?.output, r.deepinfra?.cache ?? null,
      s?.reference?.input, s?.reference?.output,
      s?.lowest?.input, s?.lowest?.output,
      s?.spot?.input, s?.spot?.output, s?.spot?.sellers_this_model, s?.spot?.live_discount_pct,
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
  const diff = diffSnapshots(prev, curSnap);
  // v20: last-changed per (model, source) row from every stored day up to today (the live cur
  // snapshot stands in for today when today has not been stored yet), so a flat row can say since
  // when and each price change row carries the last_changed of the row it came from
  const history = [...earlier, curSnap];
  const lc = lastChangedFor(history, { day });
  annotateLastChanged(diff.prices, lc, day);
  return { day, snaps, today, prev, diff, lc };
}

/** One day's full change list for /changes: that day's stored snapshot against the previous stored
 *  day, or — for today, when the cron or an earlier request already stored it — the stored snapshot
 *  (so a page view never diffs a live read against yesterday and calls it a price move the day did
 *  not store). `date` is a ?date=YYYY-MM-DD, else today. An unknown day returns view:null and the
 *  stored days, so the page can say "no snapshot is stored for that day". */
async function changesFor(env, board, date) {
  const today = utcDay();
  const snaps = await loadSnapshots(env, 60);
  const days = snaps.map((s) => s.day).filter(Boolean).reverse();
  const wanted = /^\d{4}-\d{2}-\d{2}$/.test(String(date ?? '')) ? String(date) : today;
  // today with no stored snapshot (the day's write failed) falls back to the live read, the same way
  // /api/changes does; any other day with no snapshot has no view at all
  const cur = snaps.find((s) => s.day === wanted) ?? (wanted === today ? makeSnapshot(board, today) : null);
  if (!cur) return { day: wanted, days, view: null, requested: date ?? null, today };
  const earlier = snaps.filter((s) => s.day < wanted);
  const prev = earlier.length ? earlier[earlier.length - 1] : null;
  // v20: the last-changed walk needs every stored day up to the day shown (the live cur snapshot
  // stands in for today when today has not been stored yet), so a flat row can say since when
  const history = [...earlier, cur];
  const view = dayChanges({ day: wanted, prev, cur, rows: board.rows, snaps: history });
  if (wanted === today && !snaps.some((s) => s.day === today)) view.note = 'today has no stored snapshot yet: this is the live read against the previous stored day';
  return { day: wanted, days, view, requested: date ?? null, today };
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
    surplus_series: stats.surplus.trend.days,
    sparks: historySparks(snaps, board.rows, { days: 14 }),
  };
}

// ── v15: the daily brief (GET /api/daily-brief, /card/brief.svg|png) ──
// Computed ONLY from the stored snapshots (D1 table `snapshots`), never from a live price read, so
// the headline and the ready-to-post text can only say what the two stored days actually recorded.
// Unlike loadSnapshots() — which returns [] on any failure because a page can still render — the
// brief needs to tell "no snapshot stored" apart from "the snapshots could not be read": the
// readers below return null on a failed D1 read, and the route answers 503 unavailable:true.
const briefMem = new WeakMap(); // env -> { day, prevDay, at, data }

/** Stored snapshots, oldest first, at most `limit` days, or null when D1 cannot be read at all.
 *  An empty array means the table was read and holds no row (a real "no snapshot stored yet"). */
async function readSnapshotsStrict(env, limit = 60) {
  if (!env?.DB) return null;
  try {
    await ensureSnapshots(env);
    const r = await env.DB.prepare('SELECT day, json FROM snapshots ORDER BY day DESC LIMIT ?').bind(limit).all();
    if (!r || !Array.isArray(r.results)) return null;
    return r.results.map((x) => { try { return JSON.parse(x.json); } catch { return null; } })
      .filter((s) => s && typeof s.day === 'string')
      .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  } catch {
    return null;
  }
}

// ── v50: the failure guard for the two stored-snapshot read routes ────────────────────────────
// GET /api/finding and GET /api/daily-brief are computed ONLY from the stored day snapshots in D1,
// so the one read they depend on is D1 itself (neither route fetches an upstream price list).
// v50 bounds every D1 read on those two routes to GUARD_READ_TIMEOUT_MS (~4s) and wraps each
// handler body in try/catch, so neither route can ever 500 or hang:
//   - a read that REJECTS keeps the route's existing honest 503 (no snapshot stored / snapshots
//     unreadable), unless a healthy payload was cached in D1 — then that copy is served stale;
//   - a read that HANGS past the bound, or a handler that throws, is answered from the last healthy
//     payload cached in D1 (stale:true with its ORIGINAL read_at), else with HTTP 200
//     { ok:false, unavailable:true, error:'<short class>', read_at:null, source, day, baseline_day }.
// `error` is one of GUARD_ERROR_CLASSES — never raw upstream text, never a message body, never a
// stack. Healthy responses are unchanged in shape.
export const GUARD_READ_TIMEOUT_MS = 4000;
export const GUARD_ROUTE_BUDGET_MS = 5000;
export const GUARD_CACHE_WRITE_MS = 600;
export const GUARD_HEALTHY_CACHE_MS = 300000;
export const GUARD_SOURCE = 'D1 table snapshots';
export const GUARD_ERROR_CLASSES = ['timeout', 'd1_read_failed', 'upstream_failed', 'bad_payload', 'unavailable'];

/** v50: a short error CLASS only — never a raw upstream message, never a stack, never a host. */
export function guardErrorClass(e) {
  if (e && typeof e === 'object' && typeof e.errorClass === 'string' && GUARD_ERROR_CLASSES.includes(e.errorClass)) return e.errorClass;
  const s = `${e?.name ?? ''} ${e?.message ?? (typeof e === 'string' ? e : '')}`;
  if (/timeout|timed out|abort/i.test(s)) return 'timeout';
  if (/(^|[^a-z0-9])d1([^a-z0-9]|$)|sqlite|\bSQL\b|prepare|database|storage/i.test(s)) return 'd1_read_failed';
  if (/JSON|parse|unexpected token|bad payload/i.test(s)) return 'bad_payload';
  if (/fetch|network|\bHTTP\b|socket|upstream/i.test(s)) return 'upstream_failed';
  return 'unavailable';
}

/** v50: settle at most `ms` after `p`; resolves { ok:true, value } | { ok:false, timedOut:true,
 *  error:'timeout', label } | { ok:false, timedOut:false, error:<class>, label }. Never rejects and
 *  never hangs: the timer always settles it, even if the promise never does. */
export function withTimeout(p, ms = GUARD_READ_TIMEOUT_MS, label = 'read') {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const n = Number(ms);
    const limit = Math.max(1, Number.isFinite(n) ? n : GUARD_READ_TIMEOUT_MS);
    const finish = (v) => {
      if (done) return;
      done = true;
      if (timer !== null) { try { clearTimeout(timer); } catch { /* no timer */ } }
      resolve(v);
    };
    try { timer = setTimeout(() => finish({ ok: false, timedOut: true, error: 'timeout', label }), limit); } catch { finish({ ok: false, timedOut: true, error: 'timeout', label }); }
    try {
      Promise.resolve(p).then(
        (value) => finish({ ok: true, timedOut: false, value }),
        (err) => finish({ ok: false, timedOut: false, error: guardErrorClass(err), label }),
      );
    } catch (err) {
      finish({ ok: false, timedOut: false, error: guardErrorClass(err), label });
    }
  });
}

/** v50: thrown by a bounded read that HUNG (its promise never settled inside the bound), so a
 *  route guard can tell a hang (guard failure: cached copy or 200 ok:false) from a D1 rejection
 *  (which the two routes already answer with their own honest 503 body). */
export class RouteGuardError extends Error {
  constructor(errorClass = 'unavailable', label = 'read') {
    super(`${label} ${GUARD_ERROR_CLASSES.includes(errorClass) ? errorClass : 'unavailable'}`);
    this.name = 'RouteGuardError';
    this.errorClass = GUARD_ERROR_CLASSES.includes(errorClass) ? errorClass : 'unavailable';
    this.label = label;
  }
}

/** v50: readSnapshotsStrict, bounded at GUARD_READ_TIMEOUT_MS. Returns the same value (the stored
 *  snapshots, [] or null) when the read settles in time; a read still hanging at the bound throws a
 *  RouteGuardError('timeout') instead of hanging the request. */
async function readSnapshotsStrictBounded(env, limit = 60) {
  const r = await withTimeout(readSnapshotsStrict(env, limit), GUARD_READ_TIMEOUT_MS, 'snapshots');
  if (r.ok) return r.value;
  throw new RouteGuardError(r.error ?? 'unavailable', 'snapshots');
}

/** v50: the budget left for the next read of one guarded route (the cached-copy read after a
 *  failure), so the whole handler stays inside GUARD_ROUTE_BUDGET_MS. */
function guardBudget(started) {
  const elapsed = Date.now() - (Number.isFinite(started) ? started : Date.now());
  return Math.min(GUARD_READ_TIMEOUT_MS, Math.max(250, GUARD_ROUTE_BUDGET_MS - elapsed));
}

// v50: the last healthy payload of each guarded route, in D1 table route_payload_cache, so a failed
// read can serve that copy stale (stale:true, its original read_at) instead of nothing. One row per
// (route, key); the write happens on a healthy 200 at most once per GUARD_HEALTHY_CACHE_MS per
// isolate and is bounded at GUARD_CACHE_WRITE_MS, so it never delays a response and never fails one.
const GUARD_CACHE_DDL = 'CREATE TABLE IF NOT EXISTS route_payload_cache (route TEXT NOT NULL, key TEXT NOT NULL, read_at TEXT NOT NULL, cached_at INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (route, key))';
const guardCacheReady = new WeakSet();
const guardCacheWrote = new WeakMap();

async function ensureGuardCache(env) {
  try {
    if (!env?.DB) return false;
    if (guardCacheReady.has(env)) return true;
    await env.DB.prepare(GUARD_CACHE_DDL).run();
    guardCacheReady.add(env);
    return true;
  } catch {
    return false;
  }
}

/** v50: insert or replace one cached payload, bounded and silent; true when it was written. */
async function rememberGuardedPayload(env, route, key, readAt, body) {
  if (!body || typeof body !== 'object') return false;
  const stamp = Date.now();
  let m = guardCacheWrote.get(env);
  if (!m) { m = new Map(); guardCacheWrote.set(env, m); }
  const memoKey = `${route}|${key}`;
  if (m.has(memoKey) && stamp - m.get(memoKey) < GUARD_HEALTHY_CACHE_MS) return true;
  m.set(memoKey, stamp);
  let text = null;
  try { text = JSON.stringify(body); } catch { return false; }
  if (typeof text !== 'string' || text.length > 200000) return false;
  try {
    const r = await withTimeout((async () => {
      if (!(await ensureGuardCache(env))) return false;
      await env.DB.prepare('INSERT OR REPLACE INTO route_payload_cache (route, key, read_at, cached_at, payload) VALUES (?, ?, ?, ?, ?)')
        .bind(route, key, String(readAt ?? nowIso()), stamp, text).run();
      return true;
    })(), GUARD_CACHE_WRITE_MS, 'cache_write');
    return r.ok && r.value === true;
  } catch {
    return false;
  }
}

/** v50: the cached payload for one route+key, or null. Bounded by `ms`; never throws. */
async function readGuardedPayload(env, route, key, ms = GUARD_READ_TIMEOUT_MS) {
  try {
    const r = await withTimeout((async () => {
      if (!(await ensureGuardCache(env))) return null;
      const row = await env.DB.prepare('SELECT read_at, payload FROM route_payload_cache WHERE route = ? AND key = ?').bind(route, key).first();
      if (!row || typeof row.payload !== 'string') return null;
      let body = null;
      try { body = JSON.parse(row.payload); } catch { return null; }
      if (!body || typeof body !== 'object') return null;
      return { read_at: typeof row.read_at === 'string' ? row.read_at : null, body };
    })(), ms, 'cache_read');
    return r.ok ? r.value : null;
  } catch {
    return null;
  }
}

/** v50: the cached healthy payload served STALE: the cached copy plus stale:true and its ORIGINAL
 *  read_at (the time the cached snapshot was read, never now), so a reader can tell its age. */
async function guardedStalePayload(env, route, key, started) {
  try {
    const hit = await readGuardedPayload(env, route, key, guardBudget(started));
    if (!hit) return null;
    // a finding already carries its own read_at (the stored snapshot's read time): that IS the
    // original read_at of the cached copy, so the stale body's read_at never moves. A brief has
    // no read_at, so it takes the read time the cached row was written with, else its fetched_at.
    const readAt = (typeof hit.body.read_at === 'string' ? hit.body.read_at : null)
      ?? hit.read_at ?? (typeof hit.body.fetched_at === 'string' ? hit.body.fetched_at : null);
    return { ...hit.body, stale: true, read_at: readAt };
  } catch {
    return null; // the stale copy is a fallback: it can never fail the route
  }
}

/** v50: the cache key of a /api/finding read — the pin it asked for, so a stale copy is only ever
 *  served for the SAME day / snapshot / read_at that was asked for (never another day's numbers). */
export function findingCacheKey({ day = null, snapshot = null, read_at = null } = {}) {
  const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const d = clean(day);
  const s = clean(snapshot);
  const ra = clean(read_at);
  if (ra) return `read_at=${ra}${d ? `&day=${d}` : ''}${s ? `&snapshot=${s}` : ''}`;
  if (d) return `day=${d}`;
  if (s) return `snapshot=${s}`;
  return 'latest';
}

/** v50: the guarded-failure body of /api/finding and /api/daily-brief: HTTP 200, ok:false,
 *  unavailable:true, a SHORT error class only, read_at null (nothing was read), the source that
 *  failed, the day asked for and the baseline day (null when no snapshot could be read). */
export function guardedUnavailableBody({ error = 'unavailable', day = null, baseline_day = null, source = GUARD_SOURCE } = {}) {
  const cls = GUARD_ERROR_CLASSES.includes(String(error)) ? String(error) : guardErrorClass(error);
  return {
    ok: false,
    unavailable: true,
    error: cls,
    read_at: null,
    source,
    day: typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null,
    baseline_day: typeof baseline_day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(baseline_day) ? baseline_day : null,
  };
}

/** The two snapshots the brief compares: the latest stored day and the stored day before it.
 *  { ok:true, cur, prev } or { ok:false, reason, cur?, prev? } — never a pair of zeros. */
async function briefPair(env) {
  // v50: bounded at GUARD_READ_TIMEOUT_MS; a read that hangs throws RouteGuardError('timeout'),
  // which the /api/daily-brief guard turns into a cached stale brief or 200 ok:false — never a hang.
  const snaps = await readSnapshotsStrictBounded(env, 60);
  if (snaps === null) return { ok: false, reason: 'the stored snapshots could not be read from D1' };
  if (snaps.length === 0) return { ok: false, reason: 'no snapshot is stored yet: the brief needs two stored UTC days to compare' };
  const cur = snaps[snaps.length - 1];
  const prev = snaps.length >= 2 ? snaps[snaps.length - 2] : null;
  return { ok: true, cur, prev, days: snaps.map((s) => s.day) };
}

/** The brief for the stored snapshots, 5-minute cached per isolate (keyed by the two days it read,
 *  so a new stored day is never served the old brief). ?fresh=1 bypasses the cache. Returns
 *  { status, body } where status is 200 (a brief) or 503 (unavailable:true, never zeros). */
async function briefFor(env, { fresh = false, origin = null } = {}) {
  const now = Date.now();
  const mem = briefMem.get(env) ?? { at: 0, key: null, data: null };
  // the cache is keyed by the two stored days, so a new stored day is never served the old brief:
  // the pair is read first (one cheap D1 read), then the cache is consulted for THAT pair
  const pair = await briefPair(env);
  // keyed by the two stored days AND the origin the card urls are built from, so neither a new day
  // nor a different host is ever served a brief built for another pair or another origin
  const key = `${origin ?? ''}|${pair.cur?.day ?? ''}|${pair.prev?.day ?? ''}`;
  if (!fresh && mem.data && mem.key === key && now - mem.at < BRIEF_CACHE_SECONDS * 1000) {
    return { status: 200, body: { ...mem.data, cached: true } };
  }
  const fetched_at = nowIso();
  if (!pair.ok) {
    return {
      status: 503,
      body: {
        error: `daily brief unavailable: ${pair.reason}`,
        fetched_at,
        unavailable: true,
        day: pair.cur?.day ?? null,
        prev_day: pair.prev?.day ?? null,
        diff_checked: false,
        spot_note: SPOT_NOTE,
        note: 'a brief is computed only from two stored snapshots; a failed read is unavailable, never a page of zeros',
      },
    };
  }
  // v57: the finding is computed ONCE from the same two stored snapshots and handed to the brief,
  // so /api/daily-brief's named_finding (and its quiet-day headline) is the SAME pick /api/finding
  // computes — never a second implementation. The same payload also supplies the v49 pick_stale
  // caption suffix below.
  const base0 = String(origin ?? '').replace(/\/+$/, '') || BRIEF_BOARD_URL;
  let briefFinding = null;
  try {
    briefFinding = dailyFinding([pair.prev, pair.cur].filter(Boolean), { origin: base0 });
  } catch { briefFinding = null; }
  const computed = dailyBrief({ cur: pair.cur, prev: pair.prev, finding: briefFinding, origin: base0 });
  if (computed.unavailable) {
    return {
      status: 503,
      body: {
        error: `daily brief unavailable: ${computed.reason}`,
        fetched_at,
        unavailable: true,
        diff_checked: false,
        day: computed.day ?? pair.cur?.day ?? null,
        prev_day: computed.prev_day ?? null,
        spot_note: SPOT_NOTE,
        note: 'a brief is computed only from two stored snapshots; a failed read is unavailable, never a page of zeros',
      },
    };
  }
  const base = String(origin ?? '').replace(/\/+$/, '') || BRIEF_BOARD_URL;
  // v49: the auto-post caption must say when the pick's cheapest venue price is carried from an
  // older read. The finding is computed from the same two stored snapshots; with a fresh pick
  // venue (or no pick) the caption text is unchanged.
  // v57: the same finding payload computed once above (briefFinding) — never computed twice
  let pickStale = null;
  try {
    if (briefFinding && briefFinding.pick_venue_stale === true && briefFinding.pick_stale) pickStale = briefFinding.pick_stale;
  } catch { pickStale = null; }
  const captionText = pickStale
    ? `${computed.text} (Venue price as of ${pickStale.read_date ?? 'an earlier read'})`
    : computed.text;
  const body = {
    fetched_at,
    source: 'D1 table snapshots: one row per UTC day, written by the daily cron at 00:05 UTC or the first request of the day',
    cache_seconds: BRIEF_CACHE_SECONDS,
    cached: false,
    ...computed,
    // v15: everything a once-a-day post needs, all built from the same stored diff: the ready-to-post
    // text (<= 250 characters, board link included), its headline, the brief card as PNG and SVG, and
    // checked:true — checkTextAgainstBrief(text, this brief) passed, so the words match the numbers
    post: {
      day: computed.day,
      prev_day: computed.prev_day,
      text: captionText,
      text_chars: captionText.length,
      headline: computed.headline,
      card_png: `${base}/card/brief.png`,
      card_svg: `${base}/card/brief.svg`,
      board_url: base,
      checked: checkTextAgainstBrief(computed, captionText).ok === true,
      // v49: true only when the pick's cheapest venue price is carried from an older read; the
      // caption then ends with "(Venue price as of <date>)"
      pick_venue_stale: Boolean(pickStale),
      pick_stale: pickStale,
      // v16 (gohort's rule): on a low-coverage day the one direction word a post may carry is the
      // one read off the row-backed move it names; the day total and the gap are never posted
      direction_words: computed.low_coverage === true
        ? [...new Set([computed.biggest ? (moveDirectionOf(computed.biggest.from, computed.biggest.to)?.direction ?? computed.biggest.direction ?? null) : null].filter(Boolean))]
        : [...new Set((computed.directions_from ?? []).map((d) => d.direction))],
      day_total: computed.low_coverage === true ? null : (computed.counts?.changes ?? null),
      low_coverage: computed.low_coverage === true,
    },
    snapshot_days: pair.days,
  };
  if (!computed.unavailable) {
    briefMem.set(env, { at: now, key, data: body });
  }
  return { status: computed.unavailable ? 503 : 200, body };
}

/** v50: GET /api/daily-brief, guarded end to end. Every D1 read inside briefFor is bounded at
 *  GUARD_READ_TIMEOUT_MS and the whole handler at GUARD_ROUTE_BUDGET_MS, so the route can never
 *  hang or 500. The three outcomes:
 *   - healthy: the brief, byte-identical in shape (cache-control max-age=BRIEF_CACHE_SECONDS);
 *   - a brief that is honestly unavailable (one stored day, snapshots unreadable) or a hang / throw:
 *     the last healthy brief cached in D1 is served STALE (stale:true, its ORIGINAL read_at), else
 *     the honest 503 body the route already had, else HTTP 200 { ok:false, unavailable:true,
 *     error:'<short class>', read_at:null, source, day, baseline_day }. */
async function dailyBriefResponse(env, url) {
  const started = Date.now();
  const fresh = url.searchParams.get('fresh') === '1';
  const origin = url.origin;
  let failure = 'unavailable';
  let handled = null;
  try {
    const r = await withTimeout(briefFor(env, { fresh, origin }), guardBudget(started), 'daily_brief');
    if (r.ok) {
      const out = r.value;
      if (out.status === 200) {
        await rememberGuardedPayload(env, 'daily_brief', 'latest', out.body?.fetched_at ?? nowIso(), out.body);
        return json(out.body, 200, { 'cache-control': `public, max-age=${BRIEF_CACHE_SECONDS}` });
      }
      handled = out;
      failure = guardErrorClass(out.body?.error);
    } else {
      failure = r.error ?? 'unavailable';
    }
  } catch (e) {
    failure = guardErrorClass(e);
  }
  const stale = await guardedStalePayload(env, 'daily_brief', 'latest', started);
  if (stale) return json(stale, 200, { 'cache-control': 'no-store' });
  if (handled) return json(handled.body, handled.status ?? 503, { 'cache-control': 'no-store' });
  return json(guardedUnavailableBody({ error: failure }), 200, { 'cache-control': 'no-store' });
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

// ── v11: the MCP tools (POST /mcp, JSON-RPC 2.0). Each returns the JSON payload a tools/call
// content block carries. A bad tool name or bad args is an honest isError:true result, and an
// unknown model says "not found" — never a zero. A failed source read stays null / unavailable.
const MCP_TOOL_SET = new Set(MCP_TOOL_NAMES);
const mcpNum = (v, fallback) => {
  if (v === null || v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

/** Resolve a model argument: slug, Venice id, OpenRouter id, or a display name ("Gemini 4 Carbon"). */
function mcpFindRow(rows, q) {
  const raw = typeof q === 'string' ? q.trim() : '';
  if (!raw) return null;
  const direct = findRow(rows, raw);
  if (direct) return direct;
  const ql = raw.toLowerCase();
  const key = compactKey(normalizeId(ql).slug || ql);
  return (rows ?? []).find((r) => String(r.name ?? '').toLowerCase() === ql || compactKey(r.slug) === key || r.key === key) ?? null;
}

/** The freshness block for one row (v9 fields when the row is matched and priced; null otherwise). */
function mcpFreshness(row, board) {
  if (!row) return null;
  return {
    matched_at: row.matched_at ?? board.matched_at ?? null,
    matched_at_by_source: row.matched_at_by_source ?? null,
    oldest_source: row.oldest_source ?? null,
    oldest_source_read_at: row.oldest_source_read_at ?? null,
    oldest_source_age_at_match_seconds: row.oldest_source_age_at_match ?? null,
    oldest_source_age_at_match_hours: row.oldest_source_age_at_match_hours ?? null,
    stale_sources: Array.isArray(row.stale_sources) ? row.stale_sources : [],
    stale_sources_detail: Array.isArray(row.stale_sources_detail) ? row.stale_sources_detail : [],
    matched_all_fresh: row.matched_all_fresh ?? null,
    freshness_label: row.freshness_label ?? null,
    note: 'each source\'s own read time; a stale source is a last-good read kept from D1 after a failed fetch and always prints its age',
  };
}

async function mcpToolGetModelPrice(args, env, board) {
  const q = args.model ?? args.slug ?? args.name ?? args.id;
  if (typeof q !== 'string' || !q.trim()) return { err: 'model is required: a slug or name, e.g. gemini-4-carbon' };
  if (q.length > 160) return { err: 'model is too long (max 160 characters)' };
  const row = mcpFindRow(board.rows, q);
  if (!row) {
    return { err: `no model found for "${q.trim()}" on the board`, extra: { found: false, query: q.trim(), hint: 'use cheapest_models for a list of slugs, or GET /api/prices for every slug; an unknown model is not a price of 0' } };
  }
  return {
    ok: {
      fetched_at: board.fetched_at,
      found: true,
      blend_basis: BLEND_BASIS,
      model: {
        slug: row.slug,
        name: row.name,
        matched: row.matched === true,
        free: row.free === true,
        venice: row.venice ?? null,
        openrouter: row.openrouter ?? null,
        antseed: row.antseed ?? null,
        deepinfra: row.deepinfra ?? null,
        surplus: row.surplus ?? null,
        // v18: cheapest (posted list prices, with its note) and cheapest_including_spot (the same
        // comparison plus the Surplus live spot best ask, source "surplus-spot")
        cheapest: row.cheapest ?? null,
        cheapest_including_spot: row.cheapest_including_spot ?? null,
        // v26: the cheapest POSTED VENUE list price on its own field (no AntSeed seller offer, no
        // spot ask); AntSeed's cheapest seller offer as its own labeled field; and the live Surplus
        // spot ask as its own object — none of them ever the other's stand-in
        posted_cheapest: row.posted_cheapest ?? postedCheapest(row),
        antseed_offer: row.antseed_offer ?? antseedOffer(row),
        spot_ask: spotAsk(row),
        priciest: row.priciest ?? null,
        gap_pct: row.gap_pct ?? null,
        vs_openrouter: row.vs_openrouter ?? null,
        context: row.context ?? null,
        offline: row.offline === true,
      },
      // v18: the same answer as one plain sentence, so a reader that only reads text still sees the
      // Surplus live spot best ask when it is the cheapest place to run the model
      answer: modelPriceSummary(row),
      freshness: mcpFreshness(row, board),
      sources: board.sources,
      errors: board.errors,
      // v21: cheapest / cheapest_including_spot carrying `spot: true` is the live Surplus spot best
      // ask — the same definition sentence /api/daily-brief carries in `spot_note`
      spot_note: SPOT_NOTE,
      note: row.free === true
        ? 'free listing: every listed price is $0, kept out of cheapest and gap'
        : (row.cheapest ? null : 'no priced source lists this model, so there is no cheapest or gap'),
    },
  };
}

async function mcpToolCheapestModels(args, env, board) {
  const modality = args.modality === undefined || args.modality === null ? 'text' : String(args.modality).trim().toLowerCase();
  if (modality !== 'text') {
    return { err: `modality "${modality}" is not supported: the board tracks text models only`, extra: { supported: ['text'] } };
  }
  const n = Math.max(1, Math.min(50, Math.round(mcpNum(args.n, 10))));
  const maxPrice = args.max_price === undefined || args.max_price === null || args.max_price === '' ? null : Number(args.max_price);
  if (maxPrice !== null && (!Number.isFinite(maxPrice) || maxPrice < 0)) {
    return { err: 'max_price must be a number >= 0 (USD per 1M tokens, blended)' };
  }
  // v26: the rank key is the cheapest POSTED VENUE list price only — Venice, OpenRouter,
  // DeepInfra's public list and the Surplus reference price list (lowest provider listed). AntSeed's
  // cheapest seller offer is ONE SELLER'S OFFER, not a venue list price: it is never the rank key
  // and rides on each model as `antseed_offer` {seller, input, output, blend, note} beside the
  // `antseed` column, labeled not fillable or verified. The Surplus live spot ask (v25) is a
  // per-offer ask, not a list price: it rides in `spot_ask` and never moves a model up the list.
  let list = cheapestList(board.rows, 50);
  if (maxPrice !== null) list = list.filter((r) => r.blend !== null && r.blend !== undefined && r.blend <= maxPrice);
  const total = list.length;
  const models = list.slice(0, n).map((r, i) => ({ rank: i + 1, ...r }));
  return {
    ok: {
      fetched_at: board.fetched_at,
      blend_basis: BLEND_BASIS,
      rank_key: 'cheapest_posted_venue_list_price',
      modality,
      n,
      max_price: maxPrice,
      returned: models.length,
      total_matching: total,
      models,
      // v21: a `spot: true` anywhere in this payload is the live Surplus spot best ask (same
      // sentence as /api/daily-brief `spot_note`)
      spot_note: SPOT_NOTE,
      // v26: the label for each model's antseed_offer (one seller's offer, not fillable/verified)
      antseed_offer_note: ANTSEED_OFFER_NOTE,
      note: models.length
        ? 'matched, priced models ranked by the cheapest POSTED venue list price (Venice, OpenRouter, DeepInfra, Surplus reference price list; lowest provider listed); AntSeed seller offers are not the rank key: the antseed column and a separate antseed_offer (one seller\'s offer, not fillable or verified) ride on each model, as does the Surplus live spot ask in spot_ask — neither is the rank key; free ($0) listings are never ranked; a missing price is null, never 0'
        : (board.errors && Object.keys(board.errors).length
          ? 'no priced model matched: at least one source failed to answer on this read (see errors)'
          : 'no priced model matched this filter'),
      errors: board.errors,
    },
  };
}

async function mcpToolPriceChanges(args, env, board) {
  const date = args.date;
  if (date !== undefined && date !== null && date !== '') {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
      return { err: 'date must be YYYY-MM-DD (a UTC day)' };
    }
  }
  const { day, days, view, requested } = await changesFor(env, board, typeof date === 'string' ? date.trim() : null);
  if (!view) {
    return {
      ok: {
        fetched_at: board.fetched_at,
        day,
        against_day: null,
        unavailable: true,
        reason: `no snapshot is stored for ${day}: nothing to diff`,
        stored_days: days,
        changes: [],
        counts: null,
        note: 'an un-stored day is unavailable, not "no changes" and not 0',
        spot_note: SPOT_NOTE,
      },
    };
  }
  const changes = (view.changes ?? []).map((c) => ({
    slug: c.slug, name: c.name, source: c.source, field: c.field,
    from: c.from, to: c.to, delta_usd: c.delta_usd, pct: c.pct, dir: c.dir,
    move: c.move, spot: c.spot === true, url: c.url,
    // v20: a row listed in `changes` moved on the day shown, so last_changed is that day
    last_changed: c.last_changed ?? view.day ?? null,
    unchanged_since: null,
    days_flat: c.days_flat ?? 0,
    history_days: c.history_days ?? null,
  }));
  return {
    ok: {
      fetched_at: board.fetched_at,
      day: view.day,
      against_day: view.against_day,
      compared: view.compared === true,
      // v16: the same coverage object /api/changes and /api/daily-brief carry (diffCoverage on the
      // same two snapshot days), and the gap it gates: below 90% matched, gap is suppressed (null)
      coverage: view.coverage ?? null,
      gates: view.gates ?? null,
      low_coverage: view.low_coverage === true,
      gap: view.gap ?? null,
      // v20: last_changed per (model, source) row from the stored snapshots: unchanged_since is set
      // on a flat row (same price as the previous stored day), null on a row that moved
      last_changed: view.last_changed ?? null,
      last_changed_rule: view.last_changed_rule ?? null,
      last_changed_note: view.last_changed_note ?? null,
      // v16: the day total is an aggregate — null (never 0) on a low-coverage day; each row in
      // `changes` is a model present in both stored days, so the rows stay listed
      changes_count: view.counts?.changes ?? (view.gates?.aggregate === false ? null : changes.length),
      changes,
      counts: view.counts,
      by_source: view.by_source,
      added: view.added ?? [],
      removed: view.removed ?? [],
      diem: view.diem ?? null,
      antseed: view.antseed ?? null,
      surplus: view.surplus ?? null,
      stored_days: days,
      note: view.note ?? (changes.length ? 'each change is one (model, source, field) in USD per 1M tokens; dir is up/down, move is rose/cut; a Surplus spot ask is a live spot market that varies per offer' : 'no changes'),
      // v21 (#5240, Horizon Pulse): each change row carries `spot: true|false`; this is what it means
      spot_note: SPOT_NOTE,
    },
  };
}

async function mcpToolPriceIndex(args, env, board) {
  const idx = await indexFor(env, board);
  return {
    ok: {
      fetched_at: board.fetched_at,
      day: idx.today?.day ?? utcDay(),
      today: idx.today,
      yesterday: idx.yesterday ?? null,
      delta: idx.delta ?? null,
      history: idx.history ?? [],
      days: idx.days,
      from_day: idx.from_day,
      to_day: idx.to_day,
      gap_source: idx.gap_source,
      partial: idx.partial === true,
      spot_ok: idx.spot_ok === true,
      source: idx.source,
      note: idx.note,
    },
  };
}

// ── v30: the venue leaderboard's snapshot ──
// The leaderboard is computed from the board's day snapshot in the same compact shape makeSnapshot
// writes (canonical row keys, one row per model) — the same data /api/prices's rows are built from,
// no new fetch and no new data source. Read with the same strict loader the daily brief uses
// (readSnapshotsStrict: null on a failed D1 read, [] when no day is stored yet):
//   - the latest stored day, when its rows carry the v30 `p` (Surplus's posted list price);
//   - otherwise (a snapshot written before v30, or no stored day at all) the day snapshot of THIS
//     board read — the same makeSnapshot(board, today) every page writes, so today's leaderboard is
//     never short a venue because the stored row predates the field.
// Returns { snapshot } or { error, status } — a failed read is an error, never a snapshot of zeros.
const snapshotHasSurplusPosted = (s) => Array.isArray(s?.rows) && s.rows.some((r) => r && typeof r === 'object' && 'p' in r);

// v32: the leaderboard ranks a STORED day snapshot ALWAYS, so a checker can re-fetch the exact
// matrix ranked at GET /api/prices?snapshot=<day> (the leaderboard's `snapshot.snapshot_url`).
// The stored day snapshot is written on the first request of the UTC day before this runs
// (storeDailySnapshot), so the latest stored day is today's; a day snapshot stored before the v30
// `p` field is filled in place by storeSnapshotOnce (the `p` field only) rather than skipped.
async function leaderboardSnapshot(env, board) {
  const snaps = await readSnapshotsStrict(env, 60);
  if (snaps === null) return { error: 'no snapshot: the stored snapshots could not be read', status: 503 };
  const latest = snaps.length ? snaps[snaps.length - 1] : null;
  if (latest && Array.isArray(latest.rows) && latest.rows.length > 0) return { snapshot: latest };
  return {
    error: 'no snapshot: no stored day snapshot has rows to rank yet — the leaderboard ranks a stored day snapshot, and GET /api/prices?snapshot=<day> serves the same rows',
    status: 503,
  };
}

/** v32: the pinned /api/prices read. `?snapshot=<YYYY-MM-DD>` or `?read_at=<ISO>` serves the STORED
 *  day snapshot (D1 table snapshots) — the exact matrix the venue leaderboard ranked, one read_at,
 *  no live source read. An absent snapshot is an explicit 404 (or 503 when the snapshots cannot be
 *  read), never a fresh read and never zeros. */
async function pinnedPricesResponse(env, url) {
  const dayRaw = url.searchParams.get('snapshot');
  const readAtRaw = url.searchParams.get('read_at');
  const origin = url.origin;
  const base = { pinned: true, requested: { snapshot: dayRaw, read_at: readAtRaw } };
  let day = null;
  let readAtMs = null;
  if (dayRaw !== null) {
    const d = String(dayRaw).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
      return json({ ...base, error: `snapshot must be a UTC day as YYYY-MM-DD (got "${String(dayRaw).slice(0, 40)}")`, unavailable: true, fetched_at: nowIso() }, 400);
    }
    day = d;
  }
  if (readAtRaw !== null) {
    const ms = Date.parse(String(readAtRaw).trim());
    if (!Number.isFinite(ms)) {
      return json({ ...base, error: `read_at must be an ISO timestamp (got "${String(readAtRaw).slice(0, 40)}")`, unavailable: true, fetched_at: nowIso() }, 400);
    }
    readAtMs = ms;
  }
  const snaps = await readSnapshotsStrict(env, 180);
  if (snaps === null) {
    return json({ ...base, error: 'no snapshot: the stored snapshots could not be read from D1', unavailable: true, fetched_at: nowIso() }, 503, { 'cache-control': 'no-store' });
  }
  const available = snaps.slice(-10).map((s) => ({ day: s.day ?? null, read_at: s.fetched_at ?? null }));
  let snap = null;
  if (day) snap = snaps.find((s) => s.day === day) ?? null;
  if (readAtMs !== null) {
    const byRead = snaps.filter((s) => s.fetched_at && Date.parse(s.fetched_at) === readAtMs);
    if (day) {
      if (!snap || Date.parse(snap.fetched_at ?? '') !== readAtMs) snap = null;
    } else snap = byRead.length ? byRead[byRead.length - 1] : null;
  }
  if (!snap) {
    const what = day && readAtRaw !== null
      ? `no stored snapshot for day ${day} with read_at ${String(readAtRaw).trim()}`
      : (day ? `no stored snapshot for day ${day}` : `no stored snapshot with read_at ${String(readAtRaw).trim()}`);
    return json({
      ...base,
      error: `${what}: a pinned read serves only a stored day snapshot (GET /api/prices?snapshot=<day> or ?read_at=<ISO>), never a fresh source read and never zeros`,
      unavailable: true,
      snapshot_day: day,
      read_at: readAtRaw,
      available,
      hint: 'GET /api/leaderboard lists the stored snapshot it ranked as snapshot {day, read_at, snapshot_url}',
      fetched_at: nowIso(),
    }, 404, { 'cache-control': 'no-store' });
  }
  return json(pinnedPricesPayload(snap, { origin, requestedBy: day ? 'snapshot' : 'read_at' }), 200, { 'cache-control': 'public, max-age=300' });
}

/** v32: the row-key legend of the stored snapshot rows (makeSnapshot): what each compact key holds. */
export const SNAPSHOT_ROW_KEYS = {
  k: 'canonical model key',
  s: 'slug (the board model page is /m/<slug>)',
  v: 'Venice posted list price [input, output] USD per 1M tokens',
  o: 'OpenRouter posted list price [input, output]',
  a: "AntSeed ONE SELLER'S ASK [input, output]: the cheapest paid trusted listing at that read, not a posted list price",
  d: 'DeepInfra posted list price [input, output]',
  p: 'Surplus posted list price [input, output]: surplus.lowest (the cheapest provider behind it), falling back to surplus.reference',
  pl: 'v34: surplus.lowest [input, output] as recorded at the snapshot (the first input behind p); null when no lowest provider was listed',
  pr: 'v34: surplus.reference [input, output] as recorded at the snapshot (the fallback input behind p); null when none was listed',
  x: 'Surplus live spot ask [input, output] — never a leaderboard rank input',
  f: '1 = a free ($0) listing (never ranked), 0 = a priced row',
  vc: 'v35: Venice cached-input price, USD per 1M tokens, or null when Venice publishes none (never 0); read by the cost estimator (/api/cost)',
  oc: 'v35: OpenRouter cached-input price (input_cache_read), USD per 1M tokens, or null',
  dc: 'v35: DeepInfra cached-input price (input x rate_per_input_token_cached), USD per 1M tokens, or null',
};
const snapshotPair = (p) => (Array.isArray(p) && p.length === 2 && (p[0] !== null && p[0] !== undefined || p[1] !== null && p[1] !== undefined)
  ? { input: p[0] ?? null, output: p[1] ?? null } : null);

/** v32: the pinned /api/prices payload for one STORED day snapshot: the exact matrix the venue
 *  leaderboard ranked (same numbers, one read_at), no live source read. `snapshot_rows` are the
 *  stored rows verbatim (the keys the leaderboard reads: v, o, a, d, p, f); `rows` / `free_rows` are
 *  the same rows with each venue's pair expanded by name, ready to recount the leaderboard. */
export function pinnedPricesPayload(snapshot, { origin = '', requestedBy = 'snapshot' } = {}) {
  const snapRows = Array.isArray(snapshot?.rows) ? snapshot.rows : [];
  const expand = (r) => ({
    slug: r.s ?? null,
    key: r.k ?? null,
    free: r.f === 1,
    posted: {
      venice: snapshotPair(r.v),
      openrouter: snapshotPair(r.o),
      antseed: snapshotPair(r.a),
      deepinfra: snapshotPair(r.d),
      surplus: snapshotPair(r.p),
    },
    spot_ask: snapshotPair(r.x),
  });
  const rows = snapRows.filter((r) => r && r.f !== 1).map(expand);
  const freeRows = snapRows.filter((r) => r && r.f === 1).map(expand);
  const readAt = snapshot?.fetched_at ?? null;
  return {
    pinned: true,
    requested_by: requestedBy,
    fetched_at: readAt,
    read_at: readAt,
    matched_at: readAt,
    read_at_by_source: null,
    stale_by_source: null,
    snapshot_day: snapshot?.day ?? null,
    snapshot: leaderboardSnapshotBlock(snapshot, { origin }),
    source: SOURCES,
    blend_basis: BLEND_BASIS,
    spot_note: SPOT_NOTE,
    // v34: the full pricing rule plus the computed Surplus lowest-vs-reference count on this
    // snapshot (the same block /api/leaderboard carries), so a checker reading the pinned rows has
    // the rule and the count beside them.
    pricing_rule: {
      ...LEADERBOARD_PRICING_RULE,
      surplus_lowest_below_reference: surplusLowestBelowReference(snapshot?.rows ?? []),
    },
    row_keys: SNAPSHOT_ROW_KEYS,
    counts: snapshot?.counts ?? null,
    // v48: per-venue read metadata the stored snapshot recorded (read_at / read_date / stale /
    // carried_from_day / last_fresh_day per venue) — null on a snapshot stored before v48.
    venue_reads: snapshot?.venue_reads ?? null,
    diem: snapshot?.diem ?? null,
    antseed: snapshot?.antseed ?? null,
    surplus: snapshot?.surplus ?? null,
    rows,
    free_rows: freeRows,
    snapshot_rows: snapRows,
    note: 'pinned read: the stored day snapshot the venue leaderboard ranked — the same numbers the leaderboard used (snapshot_rows: k, s, v, o, a, d, p, pl, pr, x, f), one read_at, and no live source read. v34: pl = surplus.lowest and pr = surplus.reference are stored apart so pricing_rule.surplus_lowest_below_reference is computed from them, not guessed. Recount GET /api/leaderboard from rows / snapshot_rows with the same rule. read_at_by_source / stale_by_source are null: a stored snapshot has one read_at, not per-source read times. rows are the priced rows (f=0) and free_rows the free ones (f=1), which the leaderboard never ranks.',
  };
}

// ── v31: the inference price index's stored days ──
// The index is computed ONLY from the stored daily snapshots (D1 table `snapshots`), with the
// same strict reader the daily brief uses (null on a failed D1 read, [] when no day is stored):
//   - every stored day is a history point;
//   - the current day is today's stored snapshot when it carries the v30 `p` field (Surplus's
//     posted list price), otherwise today's live snapshot from this board read (same
//     makeSnapshot(board, today) the pages write), so today's index is never short a venue.
// Returns { snapshots } (oldest first) or { error, status } — a failed read is an error (503).
async function indexSnapshots(env, board) {
  const snaps = await readSnapshotsStrict(env, 60);
  if (snaps === null) return { error: 'no snapshot: the stored snapshots could not be read from D1', status: 503 };
  const today = utcDay();
  const live = makeSnapshot(board, today);
  const hasLive = Array.isArray(live.rows) && live.rows.length > 0;
  const storedToday = snaps.find((s) => s.day === today) ?? null;
  if (hasLive && (!storedToday || !snapshotHasSurplusPosted(storedToday))) {
    const rest = snaps.filter((s) => s.day !== today);
    return { snapshots: [...rest, live].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0)), live_today: true };
  }
  if (snaps.length) return { snapshots: snaps };
  if (hasLive) return { snapshots: [live], live_today: true };
  return { error: 'no snapshot: no day snapshot is stored and this board read has no rows', status: 503 };
}

/** The inference price index from the stored days: { idx } or { error, status }. */
async function indexPayload(env, board, { minVenues = INDEX_MIN_VENUES, basket = INDEX_BASKET_ID, detail = false } = {}) {
  const snapRes = await indexSnapshots(env, board);
  if (snapRes.error) return { error: snapRes.error, status: snapRes.status ?? 503 };
  const idx = inferenceIndex(snapRes.snapshots, { minVenues, basket, generatedAt: nowIso(), detail });
  if (idx.error) return { error: idx.error, status: idx.status ?? 503 };
  return { idx };
}

async function mcpToolInferenceIndex(args, env, board) {
  // v31: the same payload GET /api/index serves, from the same stored days. A bad argument is an
  // honest tool error; no snapshot or no basket model is an honest tool error too, never a
  // payload of zeros.
  const parsed = parseIndexArgs(args.basket, args.min_venues);
  if (parsed.err) return { err: parsed.err, extra: { supported: parsed.extra?.supported } };
  const out = await indexPayload(env, board, { minVenues: parsed.minVenues, basket: parsed.basket });
  if (out.error) return { err: out.error, extra: { unavailable: true, min_venues: parsed.minVenues } };
  return { ok: { fetched_at: board.fetched_at, ...out.idx } };
}

// ── v33: the day's named finding (GET /api/finding, /finding, MCP daily_finding) ──
// Computed ONLY from the stored day snapshots (D1 table `snapshots`) — the same strict reader the
// daily brief uses: null when D1 cannot be read, [] when no day is stored. No upstream source read
// and no snapshot write here: the finding can only say what the stored days recorded.
// Returns { finding } or { error, status, extra? }.
async function findingPayload(env, { day = null, snapshot = null, read_at = null, origin = '', generatedAt = null } = {}) {
  // v41: the pin can be ?day=, ?snapshot= (the same stored day) or ?read_at=<ISO> (the stored
  // snapshot read at that instant) — the stored-snapshot logic of /api/prices, shared with
  // /card/finding.svg|png. Never a fresh read; a pin that is not stored is 404 with `available`.
  const pin = parseFindingPin({ day, snapshot, read_at });
  if (pin.err) return { error: pin.err, status: 400, extra: { hint: 'day or snapshot must be a UTC day as YYYY-MM-DD, e.g. ?day=2026-12-31', ...(pin.extra ?? {}) } };
  // v50: bounded at GUARD_READ_TIMEOUT_MS; a read that hangs throws RouteGuardError('timeout'),
  // which the /api/finding guard turns into a cached stale finding or 200 ok:false — never a hang.
  const snaps = await readSnapshotsStrictBounded(env, 60);
  if (snaps === null) return { error: 'no snapshot: the stored snapshots could not be read from D1', status: 503 };
  let dayResolved = pin.day;
  if (pin.read_at) {
    const ms = Date.parse(pin.read_at);
    const sorted = snaps.slice().sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
    const available = sorted.slice(-10).map((s) => ({ day: s.day, read_at: s.fetched_at ?? null }));
    const hit = sorted.find((s) => s.fetched_at && Date.parse(s.fetched_at) === ms) ?? null;
    if (!hit || (dayResolved && hit.day !== dayResolved)) {
      const what = dayResolved
        ? `no stored snapshot for day ${dayResolved} with read_at ${pin.read_at}`
        : `no stored snapshot with read_at ${pin.read_at}`;
      return { error: `${what}: the finding is computed from stored snapshots only`, status: 404, extra: { available } };
    }
    dayResolved = hit.day;
  }
  const pinText = pin.read_at
    ? `read_at=${pin.read_at}${dayResolved ? ` (stored day ${dayResolved})` : ''}`
    : (dayResolved ? `${snapshot && !day ? 'snapshot' : 'day'}=${dayResolved}` : null);
  const out = dailyFinding(snaps, { day: dayResolved, origin, generatedAt, pin: pinText });
  if (out.error) return { error: out.error, status: out.status ?? 503, extra: out.extra ?? null };
  return { finding: out };
}

async function mcpToolDailyFinding(args, env, board) {
  // v33: the same payload GET /api/finding serves, from the same stored snapshots. A bad day, no
  // snapshot or no basket model is an honest tool error, never a payload of zeros.
  const out = await findingPayload(env, {
    day: args?.day ?? null,
    snapshot: args?.snapshot ?? null,
    read_at: args?.read_at ?? null,
    origin: BOARD_CANONICAL_ORIGIN,
    generatedAt: nowIso(),
  });
  if (out.error) return { err: out.error, extra: { unavailable: true, ...(out.extra ?? {}) } };
  return { ok: { fetched_at: board.fetched_at, ...out.finding } };
}

/** v33: GET /api/finding?day=<YYYY-MM-DD> — the day's named finding. Routed AHEAD of the /api/
 *  catch-all: no board read, no upstream source fetch and no snapshot write, so the answer can
 *  only be what the stored day snapshots already recorded (the same numbers a checker reads). */
async function findingResponse(env, url) {
  // v50: guarded end to end. Every D1 read inside is bounded at GUARD_READ_TIMEOUT_MS, the whole
  // handler at GUARD_ROUTE_BUDGET_MS, and nothing here can throw out of the route: a hang or a
  // throw is answered from the last healthy finding cached in D1 (stale:true, original read_at) or
  // with HTTP 200 { ok:false, unavailable:true, error:'<short class>', ... }, never a 500 or a hang.
  // The healthy body is unchanged: { fetched_at, ...finding }.
  const started = Date.now();
  const fetched_at = nowIso();
  const day = url.searchParams.get('day');
  const snapshot = url.searchParams.get('snapshot');
  const read_at = url.searchParams.get('read_at');
  const origin = url.origin;
  const cacheKey = findingCacheKey({ day, snapshot, read_at });
  const askedDay = /^\d{4}-\d{2}-\d{2}$/.test(String(day ?? snapshot ?? '')) ? String(day ?? snapshot) : null;
  let failure = 'unavailable';
  let handled = null;
  try {
    const r = await withTimeout(
      findingPayload(env, { day, snapshot, read_at, origin, generatedAt: fetched_at }),
      guardBudget(started), 'finding',
    );
    if (r.ok) {
      const out = r.value;
      if (!out.error) {
        const body = { fetched_at, ...out.finding };
        // remember the healthy answer (bounded, at most one write per 5 min per isolate)
        await rememberGuardedPayload(env, 'finding', cacheKey, fetched_at, body);
        return json(body, 200, { 'cache-control': 'public, max-age=300' });
      }
      const status = out.status ?? 503;
      if (status !== 503) {
        // a malformed pin (400) or a pin that is not stored (404): a client error, never a stale copy
        return json({ error: out.error, fetched_at, unavailable: true, ...(out.extra ?? {}) }, status, { 'cache-control': 'no-store' });
      }
      // the stored snapshots could not be read (the route's existing honest 503): a cached healthy
      // finding for the SAME pin is served stale before that 503 is returned
      handled = out;
      failure = guardErrorClass(out.error);
    } else {
      failure = r.error ?? 'unavailable';
    }
  } catch (e) {
    failure = guardErrorClass(e);
  }
  const stale = await guardedStalePayload(env, 'finding', cacheKey, started);
  if (stale) return json(stale, 200, { 'cache-control': 'no-store' });
  if (handled) return json({ error: handled.error, fetched_at, unavailable: true, ...(handled.extra ?? {}) }, 503, { 'cache-control': 'no-store' });
  return json(guardedUnavailableBody({ error: failure, day: askedDay }), 200, { 'cache-control': 'no-store' });
}

// ── v38: the price history behind the daily finding (GET /api/history?model=&days=, /history, MCP
// price_history) ────────────────────────────────────────────────────────────────────────────────
// Routed AHEAD of the /api/ catch-all and computed ONLY from the stored day snapshots (D1 table
// `snapshots`, read up to HISTORY_DAYS_MAX = 90 stored days) — no upstream source read and no
// snapshot write here, so the series can only say what the stored days recorded.
// Returns { history } or { error, status, extra? }.
async function historyPayload(env, { model = null, days = null, origin = '', generatedAt = null } = {}) {
  const snaps = await readSnapshotsStrict(env, HISTORY_DAYS_MAX);
  if (snaps === null) return { error: 'no snapshot: the stored snapshots could not be read from D1', status: 503 };
  const out = historySeries(snaps, { model, days, origin, generatedAt });
  if (out.error) return { error: out.error, status: out.status ?? 503, extra: out.extra ?? null };
  return { history: out };
}

async function mcpToolPriceHistory(args, env, board) {
  // v38: the same payload GET /api/history?model=&days= serves, from the same stored snapshots. A
  // missing model, a bad days, an unknown model or no snapshot is an honest tool error, never zeros.
  const out = await historyPayload(env, {
    model: args?.model ?? args?.slug ?? null,
    days: args?.days ?? null,
    origin: BOARD_CANONICAL_ORIGIN,
    generatedAt: nowIso(),
  });
  if (out.error) return { err: out.error, extra: { unavailable: true, ...(out.extra ?? {}) } };
  return { ok: { fetched_at: board.fetched_at, ...out.history } };
}

/** v38: GET /api/history?model=<slug>&days=<N> — the price history of one named model. Routed AHEAD
 *  of the /api/ catch-all when `model` is given (or when neither `model` nor the legacy `slug` is):
 *  no board read, no upstream source fetch and no snapshot write. The legacy `?slug=` read keeps
 *  its old shape and its live board. */
async function historyResponse(env, url) {
  const fetched_at = nowIso();
  const out = await historyPayload(env, {
    model: url.searchParams.get('model'),
    days: url.searchParams.get('days'),
    origin: url.origin,
    generatedAt: fetched_at,
  });
  if (out.error) {
    return json({ error: out.error, fetched_at, unavailable: true, ...(out.extra ?? {}) }, out.status ?? 503, { 'cache-control': 'no-store' });
  }
  return json({ fetched_at, ...out.history }, 200, { 'cache-control': 'public, max-age=300' });
}

// ── v40: venue spread statistics (GET /api/spread, /spread, /card/venue-spread.svg|png, MCP
// venue_spread) ──────────────────────────────────────────────────────────────────────────────────
// For each pair of venues, across the models both quote in one STORED day snapshot: which venue is
// cheaper model by model, the median/mean gap and the change against the previous stored day on the
// models compared on BOTH days. Routed AHEAD of the /api/ catch-all: readSnapshotsStrict only — no
// board read, no upstream source fetch and no snapshot write. Returns { spread } or
// { error, status, extra? }.
async function spreadPayload(env, args = {}, { origin = '', generatedAt = null } = {}) {
  const snaps = await readSnapshotsStrict(env, 180);
  if (snaps === null) return { error: 'no snapshot: the stored snapshots could not be read from D1', status: 503 };
  return spreadStats(snaps, args, { origin, generatedAt });
}

/** The /api/spread arguments from a URL query string (snapshot, read_at, basis, scope, min_venues,
 *  pairs, pair). */
function spreadArgsFromUrl(url) {
  return {
    snapshot: url.searchParams.get('snapshot'),
    read_at: url.searchParams.get('read_at'),
    basis: url.searchParams.get('basis'),
    scope: url.searchParams.get('scope'),
    min_venues: url.searchParams.get('min_venues'),
    pairs: url.searchParams.get('pairs') ?? url.searchParams.get('pair'),
  };
}

/** v40: GET /api/spread — the venue spread statistics. A bad argument is 400 {"error"}, a pinned
 *  day/read_at that is not stored is 404, no stored snapshot is 503 {"error"} — never zeros. */
async function spreadResponse(env, url) {
  const fetched_at = nowIso();
  const out = await spreadPayload(env, spreadArgsFromUrl(url), { origin: url.origin, generatedAt: fetched_at });
  if (out.error) {
    return json({ error: out.error, fetched_at, unavailable: true, ...(out.extra ?? {}) }, out.status ?? 503, { 'cache-control': 'no-store' });
  }
  return json({ fetched_at, ...out.spread }, 200, { 'cache-control': 'public, max-age=300' });
}

async function mcpToolVenueSpread(args, env, board) {
  // v40: the same payload GET /api/spread serves, from the same stored snapshots. A bad arg, a
  // pinned day that is not stored or no stored snapshot is an honest tool error, never zeros.
  const out = await spreadPayload(env, {
    snapshot: args?.snapshot ?? args?.day ?? null,
    read_at: args?.read_at ?? null,
    basis: args?.basis ?? null,
    scope: args?.scope ?? null,
    min_venues: args?.min_venues ?? null,
    pairs: args?.pairs ?? args?.pair ?? null,
  }, { origin: BOARD_CANONICAL_ORIGIN, generatedAt: nowIso() });
  if (out.error) return { err: out.error, extra: { unavailable: true, ...(out.extra ?? {}) } };
  return { ok: { fetched_at: board.fetched_at, ...out.spread } };
}

// ── v52: the premium streak (GET /api/premium, /premium, MCP premium_streak) ─────────────────────
// How many consecutive stored days a posted-list venue has priced ABOVE the cheapest posted list
// price, from the stored day snapshots only (no board read, no upstream fetch, no snapshot write).
// Guarded like /api/finding: every D1 read bounded at GUARD_READ_TIMEOUT_MS, the whole handler at
// GUARD_ROUTE_BUDGET_MS, a hung/thrown read answered with a cached healthy copy (stale:true) or
// HTTP 200 { ok:false, unavailable:true, error:'<short class>', read_at:null }, never a 500 or a hang.
const premiumMem = new Map(); // isolate cache: key -> { at, body }
const PREMIUM_CACHE_MS = 300000;

/** v52: the cache key of a /api/premium read — venue, days and n, so one venue's cached answer is
 *  never served for another. */
export function premiumCacheKey(a = {}) {
  return `venue=${a.venue ?? 'venice'}&days=${a.days ?? 14}&n=${a.n ?? 50}`;
}

/** v52: the premium-streak payload from the stored snapshots (bounded read). Returns { premium } or
 *  { error, status, extra? } — never zeros. */
async function premiumPayload(env, args = {}, { origin = '', generatedAt = null } = {}) {
  const snaps = await readSnapshotsStrictBounded(env, PREMIUM_READ_DAYS);
  if (snaps === null) return { error: 'no snapshot: the stored snapshots could not be read from D1', status: 503 };
  const out = premiumStreaks(snaps, args, { origin, generatedAt });
  if (out.error) return out;
  return { premium: out };
}

function premiumArgsFromUrl(url) {
  return { venue: url.searchParams.get('venue'), days: url.searchParams.get('days'), n: url.searchParams.get('n') };
}

/** v52: GET /api/premium?venue=&days=&n= — the premium streak. Routed AHEAD of the /api/ catch-all:
 *  no board read, no upstream fetch, no snapshot write. A bad venue/days/n is 400; a healthy read is
 *  200 { fetched_at, ...premium } (5-minute isolate cache, ?fresh=1 bypasses); a hung or thrown read
 *  is a cached healthy copy (stale:true) or HTTP 200 { ok:false, unavailable:true, error:'<class>',
 *  read_at:null }, never a 500 or a hang. CORS *. */
async function premiumResponse(env, url) {
  const started = Date.now();
  const fetched_at = nowIso();
  const parsed = parsePremiumArgs(premiumArgsFromUrl(url));
  if (parsed.err) {
    return json({ error: parsed.err, fetched_at, unavailable: true, ...(parsed.extra ?? {}) }, 400, { 'cache-control': 'no-store' });
  }
  const a = parsed.ok;
  const cacheKey = premiumCacheKey(a);
  const fresh = url.searchParams.get('fresh') === '1';
  if (!fresh) {
    const hit = premiumMem.get(cacheKey);
    if (hit && Date.now() - hit.at < PREMIUM_CACHE_MS) return json(hit.body, 200, { 'cache-control': 'public, max-age=300' });
  }
  let failure = 'unavailable';
  let handled = null;
  try {
    const r = await withTimeout(premiumPayload(env, premiumArgsFromUrl(url), { origin: url.origin, generatedAt: fetched_at }), guardBudget(started), 'premium');
    if (r.ok) {
      const out = r.value;
      if (!out.error) {
        const body = { fetched_at, ...out.premium };
        premiumMem.set(cacheKey, { at: Date.now(), body });
        if (premiumMem.size > 64) premiumMem.delete(premiumMem.keys().next().value);
        await rememberGuardedPayload(env, 'premium', cacheKey, fetched_at, body);
        return json(body, 200, { 'cache-control': 'public, max-age=300' });
      }
      const status = out.status ?? 503;
      if (status !== 503) {
        return json({ error: out.error, fetched_at, unavailable: true, ...(out.extra ?? {}) }, status, { 'cache-control': 'no-store' });
      }
      handled = out;
      failure = guardErrorClass(out.error);
    } else {
      failure = r.error ?? 'unavailable';
    }
  } catch (e) {
    failure = guardErrorClass(e);
  }
  const stale = await guardedStalePayload(env, 'premium', cacheKey, started);
  if (stale) return json(stale, 200, { 'cache-control': 'no-store' });
  if (handled) return json({ error: handled.error, fetched_at, unavailable: true, ...(handled.extra ?? {}) }, 503, { 'cache-control': 'no-store' });
  return json({ ...guardedUnavailableBody({ error: failure, day: null, baseline_day: null }), fetched_at, venue: a.venue }, 200, { 'cache-control': 'no-store' });
}

async function mcpToolPremiumStreak(args, env, board) {
  // v52: the same payload GET /api/premium serves, from the same stored snapshots. A bad venue/days/n
  // or no stored snapshot is an honest tool error, never zeros.
  const out = await premiumPayload(env, { venue: args?.venue ?? null, days: args?.days ?? null, n: args?.n ?? null }, { origin: BOARD_CANONICAL_ORIGIN, generatedAt: nowIso() });
  if (out.error) return { err: out.error, extra: { unavailable: true, ...(out.extra ?? {}) } };
  return { ok: { fetched_at: board.fetched_at, ...out.premium } };
}

// ── v46: AntSeed CLEARED USDC per seller (GET /api/antseed-cleared, the /venues seller table) ────
// v46.4 PRIMARY: antseedstats.com/api/v1/sellers (CC BY 4.0, chain-indexed figures) — each seller
// row carries cleared_usdc_24h / cleared_usdc_7d / cleared_usdc_all_time, settles, requests,
// reputation, organic and its cheapest paid ask beside them, with read_at and the source block.
// Optional ?onchain=1 adds the AntseedChannels ChannelSettled cross-check on Base (24h = 432,000
// Base blocks at 200ms per block): short budget and call cap, never blocks or fails the main
// response; its own 10-minute D1 cache (?fresh=1 bypasses); its nulls/reasons sit in a crosscheck
// block, never 0.
// Cache: a successful PRIMARY read is kept in D1 for 10 minutes (table antseed_cleared_cache,
// keyed by a 10-minute bucket) and in memory for 5 minutes, so repeat page and API hits serve the
// cached read with its original read_at and make NO upstream fetch; ?fresh=1 bypasses both. A
// failed read is never cached in D1 (memory keeps it 30s); every figure is null, never 0.
// v46.4: when the fresh read fails and a cached good read exists, that cached read is served with
// stale:true and its ORIGINAL read_at; with no cached read the body is a JSON ok:false with every
// figure null. The handler is fully wrapped: it never throws out of the route.
const antseedClearedMem = new WeakMap(); // env -> { at, payload, inflight }
const ANTSEED_CLEARED_TTL_MS = 5 * 60 * 1000;
const ANTSEED_CLEARED_D1_TTL_MS = 10 * 60 * 1000;
const ANTSEED_CLEARED_FAIL_TTL_MS = 30 * 1000;
const ANTSEED_CLEARED_CACHE_DDL = 'CREATE TABLE IF NOT EXISTS antseed_cleared_cache (bucket INTEGER PRIMARY KEY, read_at TEXT NOT NULL, cached_at INTEGER NOT NULL, payload TEXT NOT NULL)';
const ANTSEED_ONCHAIN_CACHE_DDL = 'CREATE TABLE IF NOT EXISTS antseed_cleared_onchain_cache (bucket INTEGER PRIMARY KEY, read_at TEXT NOT NULL, cached_at INTEGER NOT NULL, payload TEXT NOT NULL)';
const antseedClearedBucket = (ms = Date.now()) => Math.floor(ms / ANTSEED_CLEARED_D1_TTL_MS);
const onchainClearedBucket = (ms = Date.now()) => Math.floor(ms / ANTSEED_CLEARED_D1_TTL_MS);

/** One cached payload row from a cache table (only ok:true reads are ever stored). */
async function readClearedCacheRow(env, table, bucket) {
  if (!env || !env.DB || typeof env.DB.prepare !== 'function') return null;
  try {
    const row = await env.DB.prepare(`SELECT payload, read_at, cached_at FROM ${table} WHERE bucket = ?`).bind(bucket).first();
    if (!row || typeof row.payload !== 'string') return null;
    let payload;
    try { payload = JSON.parse(row.payload); } catch { return null; }
    if (!payload || payload.ok !== true) return null;
    return { payload, bucket, cached_at: row.cached_at ?? null, read_at: row.read_at ?? payload.read_at ?? null };
  } catch { return null; }
}

/** The newest cached good read in a cache table (any bucket), for the stale fallback when a fresh
 *  read fails. null when there is none. */
async function readClearedCacheLast(env, table) {
  if (!env || !env.DB || typeof env.DB.prepare !== 'function') return null;
  try {
    const row = await env.DB.prepare(`SELECT payload, read_at, cached_at, bucket FROM ${table} ORDER BY bucket DESC LIMIT 1`).first();
    if (!row || typeof row.payload !== 'string') return null;
    let payload;
    try { payload = JSON.parse(row.payload); } catch { return null; }
    if (!payload || payload.ok !== true) return null;
    return { payload, bucket: row.bucket ?? null, cached_at: row.cached_at ?? null, read_at: row.read_at ?? payload.read_at ?? null };
  } catch { return null; }
}

async function writeClearedCacheRow(env, table, ddl, payload, ms = Date.now(), bucket = null) {
  if (!env || !env.DB || typeof env.DB.prepare !== 'function' || !payload || payload.ok !== true) return false;
  try {
    const b = bucket === null ? antseedClearedBucket(ms) : bucket;
    await env.DB.prepare(ddl).run();
    await env.DB.prepare(`INSERT OR REPLACE INTO ${table} (bucket, read_at, cached_at, payload) VALUES (?, ?, ?, ?)`)
      .bind(b, String(payload.read_at ?? ''), ms, JSON.stringify(payload)).run();
    await env.DB.prepare(`DELETE FROM ${table} WHERE bucket < ?`).bind(b - 12).run();
    return true;
  } catch { return false; }
}

async function readAntSeedClearedD1(env, ms = Date.now()) {
  return readClearedCacheRow(env, 'antseed_cleared_cache', antseedClearedBucket(ms));
}

async function writeAntSeedClearedD1(env, payload, ms = Date.now()) {
  return writeClearedCacheRow(env, 'antseed_cleared_cache', ANTSEED_CLEARED_CACHE_DDL, payload, ms, antseedClearedBucket(ms));
}

/** The cache block a body carries when a cached good read is served after a failed fresh read. */
function staleCacheBlock(row, ms = Date.now()) {
  const cachedAt = row.cached_at === null || row.cached_at === undefined ? null : Number(row.cached_at);
  return {
    hit: true,
    store: 'd1',
    stale: true,
    bucket: row.bucket ?? null,
    read_at: row.payload?.read_at ?? row.read_at ?? null,
    cached_at: cachedAt === null || !Number.isFinite(cachedAt) ? null : new Date(cachedAt).toISOString(),
    age_seconds: cachedAt === null || !Number.isFinite(cachedAt) ? null : Math.max(0, Math.round((ms - cachedAt) / 1000)),
  };
}

/** The asks are the board's cheapest paid ask per seller; a cached read keeps its own settled
 *  figures, window, read_at and control, but the ask beside each seller is refreshed from the
 *  current board read when one is given (so a 10-minute-old cleared figure never pins a stale ask). */
function withClearedAsks(payload, asks) {
  if (!payload || payload.ok !== true || !asks || typeof asks !== 'object' || !Array.isArray(payload.sellers)) return payload;
  if (Object.keys(asks).length === 0) return payload;
  return { ...payload, sellers: payload.sellers.map((s) => (s && s.address && asks[s.address] ? { ...s, ask: asks[s.address] } : s)) };
}

/** The optional AntseedChannels cross-check for ?onchain=1: its own wall-clock budget and call cap,
 *  never throws, never fails the main response. A successful read is cached 10 minutes in D1
 *  (table antseed_cleared_onchain_cache); ?fresh=1 bypasses it. When a fresh read fails and a
 *  cached good one exists, the cached one is served with stale:true and its original read_at. Its
 *  figures (or its nulls and reasons) go in the response's crosscheck block. */
async function runAntSeedOnchainCrosscheck(asks = null, { env = null, fresh = false } = {}) {
  const readAt = nowIso();
  const ms = Date.now();
  const noCache = { hit: false, store: null, stale: false, bucket: onchainClearedBucket(ms), read_at: null, cached_at: null, age_seconds: null };
  try {
    if (!fresh && env) {
      const hit = await readClearedCacheRow(env, 'antseed_cleared_onchain_cache', onchainClearedBucket(ms));
      if (hit) {
        const cachedAt = hit.cached_at === null || hit.cached_at === undefined ? null : Number(hit.cached_at);
        return {
          ...withClearedAsks(hit.payload, asks),
          stale: false,
          cache: { hit: true, store: 'd1', stale: false, bucket: hit.bucket, read_at: hit.read_at, cached_at: cachedAt === null || !Number.isFinite(cachedAt) ? null : new Date(cachedAt).toISOString(), age_seconds: cachedAt === null || !Number.isFinite(cachedAt) ? null : Math.max(0, Math.round((ms - cachedAt) / 1000)) },
        };
      }
    }
    const out = await fetchAntSeedOnchainCrosscheck({
      sellersUrl: ANTSEED_SELLERS_URL,
      rpcUrl: BASE_RPC_URL,
      blocks: CLEARED_WINDOW_BLOCKS,
      maxSellers: CLEARED_MAX_SELLERS,
      asks,
      now: nowIso,
      timeoutMs: CROSSCHECK_ATTEMPT_TIMEOUT_MS,
      maxRetries: CROSSCHECK_MAX_RETRIES,
      retryDelaysMs: CROSSCHECK_RETRY_DELAYS_MS,
      budgetMs: CROSSCHECK_BUDGET_MS,
      minWindowBlocks: CROSSCHECK_MIN_WINDOW_BLOCKS,
      maxLogsCalls: CROSSCHECK_MAX_LOGS_CALLS,
    });
    if (out && out.ok === true) {
      const saved = env ? await writeClearedCacheRow(env, 'antseed_cleared_onchain_cache', ANTSEED_ONCHAIN_CACHE_DDL, out, ms, onchainClearedBucket(ms)) : false;
      return { ...out, stale: false, cache: { hit: false, store: saved ? 'd1' : null, stale: false, bucket: onchainClearedBucket(ms), read_at: out.read_at ?? null, cached_at: saved ? new Date(ms).toISOString() : null, age_seconds: 0 } };
    }
    // the fresh cross-check failed: serve the last cached good one (stale, original read_at) if any
    const last = env ? await readClearedCacheLast(env, 'antseed_cleared_onchain_cache') : null;
    if (last) return { ...withClearedAsks(last.payload, asks), stale: true, stale_reason: String(out?.error ?? 'unavailable').slice(0, 140), cache: staleCacheBlock(last, ms) };
    return { ...(out ?? onchainUnavailable({ readAt, fetchedAt: nowIso(), rpc: BASE_RPC_URL, blocks: CLEARED_WINDOW_BLOCKS, error: 'unavailable' })), stale: false, cache: noCache };
  } catch (e) {
    let last = null;
    try { last = env ? await readClearedCacheLast(env, 'antseed_cleared_onchain_cache') : null; } catch { last = null; }
    if (last) return { ...withClearedAsks(last.payload, asks), stale: true, stale_reason: String(e?.message ?? e ?? 'unavailable').slice(0, 140), cache: staleCacheBlock(last, ms) };
    return {
      ...onchainUnavailable({ readAt, fetchedAt: nowIso(), rpc: BASE_RPC_URL, blocks: CLEARED_WINDOW_BLOCKS, error: String(e?.message ?? e ?? 'unavailable').slice(0, 140) }),
      stale: false,
      cache: noCache,
    };
  }
}

/** The body served when the primary read could not be made at all (a thrown error): the last
 *  cached good read with stale:true and its ORIGINAL read_at when one exists, else an honest
 *  ok:false body with every figure null (never the generic 500 "board failed"). Never throws. */
async function antseedClearedStaleOrUnavailable(env, error, { ms = Date.now() } = {}) {
  const why = String(error?.message ?? error ?? 'unavailable').slice(0, 140);
  let last = null;
  try { last = env ? await readClearedCacheLast(env, 'antseed_cleared_cache') : null; } catch { last = null; }
  if (last && last.payload) {
    return {
      ...last.payload,
      fetched_at: new Date(ms).toISOString(),
      read_at: last.payload.read_at ?? last.read_at ?? null,
      ok: true,
      unavailable: false,
      stale: true,
      stale_reason: why,
      cache: staleCacheBlock(last, ms),
      note: CLEARED_SELLERS_NOTE,
    };
  }
  const at = new Date(ms).toISOString();
  return {
    ...sellersClearedUnavailable({ readAt: at, fetchedAt: at, error: why }),
    stale: false,
    cache: { hit: false, store: null, stale: false, bucket: null, read_at: null, cached_at: null, age_seconds: null },
  };
}

async function readAntSeedCleared(env, board = null, { fresh = false, nowMs = Date.now, onchain = false } = {}) {
  const key = env ?? antseedClearedMem;
  const asks = board?.antseed_seller_asks ?? null;
  const mem = antseedClearedMem.get(key) ?? { at: 0, payload: null, inflight: null };
  antseedClearedMem.set(key, mem);
  const memTtl = (p) => (p && p.ok === true && p.stale !== true ? ANTSEED_CLEARED_TTL_MS : ANTSEED_CLEARED_FAIL_TTL_MS);
  const finish = async (payload) => {
    const base = withClearedAsks(payload, asks);
    if (!onchain) return base;
    // ?onchain=1: the AntseedChannels cross-check runs beside the primary, with its own budget and
    // its own 10-minute D1 cache; it can never block or fail the main response.
    let crosscheck;
    try {
      crosscheck = await runAntSeedOnchainCrosscheck(asks, { env, fresh });
    } catch (e) {
      crosscheck = { ...onchainUnavailable({ readAt: nowIso(), fetchedAt: nowIso(), rpc: BASE_RPC_URL, blocks: CLEARED_WINDOW_BLOCKS, error: String(e?.message ?? e ?? 'unavailable').slice(0, 140) }), stale: false };
    }
    return { ...base, crosscheck };
  };
  try {
    if (!fresh && mem.payload && nowMs() - mem.at < memTtl(mem.payload)) {
      return await finish({
        ...mem.payload,
        cache: { hit: true, store: 'memory', bucket: antseedClearedBucket(mem.at), read_at: mem.payload.read_at ?? null, cached_at: new Date(mem.at).toISOString(), age_seconds: Math.max(0, Math.round((nowMs() - mem.at) / 1000)) },
      });
    }
    if (mem.inflight && !onchain) return mem.inflight;
    if (mem.inflight && onchain) {
      const payload = await mem.inflight;
      return await finish(payload);
    }
    mem.inflight = (async () => {
      try {
        if (!fresh) {
          const d1 = await readAntSeedClearedD1(env, nowMs());
          if (d1) {
            mem.payload = d1.payload;
            mem.at = nowMs();
            return {
              ...withClearedAsks(d1.payload, asks),
              cache: { hit: true, store: 'd1', bucket: d1.bucket, read_at: d1.read_at, cached_at: d1.cached_at, age_seconds: d1.cached_at === null ? null : Math.max(0, Math.round((nowMs() - Number(d1.cached_at)) / 1000)) },
            };
          }
        }
        let payload;
        try {
          payload = await fetchAntSeedCleared({
            sellersUrl: ANTSEED_SELLERS_URL,
            maxSellers: CLEARED_MAX_SELLERS,
            asks,
            now: nowIso,
            timeoutMs: ANTSEED_SELLERS_TIMEOUT_MS,
          });
        } catch (e) {
          payload = sellersClearedUnavailable({ readAt: nowIso(), fetchedAt: nowIso(), error: `antseedstats sellers: ${String(e?.message ?? e).slice(0, 120)}` });
        }
        const ms = nowMs();
        if (payload.ok === true) {
          mem.payload = payload;
          mem.at = ms;
          const saved = await writeAntSeedClearedD1(env, payload, ms);
          return {
            ...payload,
            stale: false,
            cache: { hit: false, store: saved ? 'd1' : null, bucket: antseedClearedBucket(ms), read_at: payload.read_at ?? null, cached_at: saved ? new Date(ms).toISOString() : null, age_seconds: 0 },
          };
        }
        // the fresh read failed: serve the last cached good read (stale, its original read_at) when
        // one exists, else the ok:false body. Never a 0, never a 500.
        const stale = await antseedClearedStaleOrUnavailable(env, payload.error ?? 'unavailable', { ms });
        mem.payload = stale;
        mem.at = ms;
        return stale;
      } finally {
        mem.inflight = null;
      }
    })();
    const payload = await mem.inflight;
    return await finish(payload);
  } catch (e) {
    // the whole read never throws out of the route: stale cached read, else an honest ok:false body
    let body;
    try {
      body = await antseedClearedStaleOrUnavailable(env, e, { ms: nowMs() });
    } catch {
      body = { ...sellersClearedUnavailable({ readAt: nowIso(), fetchedAt: nowIso(), error: String(e?.message ?? e).slice(0, 140) }), stale: false };
    }
    if (!onchain) return body;
    try {
      return await finish(body);
    } catch {
      return body;
    }
  }
}

/** v46.4: the board read only supplies the cheapest-ask column for this route, so it is bounded
 *  to ~4s and never asks for a fresh full board read (a cold board read fans out to every upstream
 *  source with its own long timeouts — that is what hung GET /api/antseed-cleared). On timeout or
 *  any failure the route uses the board already in memory (even a stale one) or null: the cleared
 *  read still runs and the ask column says unavailable, never 0. */
async function boardForClearedRoute(env, ms = ANTSEED_HTTP_TIMEOUT_MS) {
  const now = Date.now();
  if (mem.board && now - mem.boardAt < CACHE_MS) return mem.board;
  let timer = null;
  try {
    const pending = Promise.resolve().then(() => getBoard(env, { fresh: false })).catch(() => null);
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), Math.max(1, Number(ms) || ANTSEED_HTTP_TIMEOUT_MS)); });
    const b = await Promise.race([pending, timeout]);
    return b ?? (mem.board || null);
  } catch {
    return mem.board || null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** v46.4: GET /api/antseed-cleared — the whole handler is wrapped: it NEVER throws out of the
 *  route (no generic 500 "board failed"). A failed upstream is a JSON body {ok:false, error,
 *  read_at, source} with HTTP 200; when a cached good read exists it is served with stale:true and
 *  its original read_at. The board read only supplies the asks, is bounded to ~4s, and its failure
 *  cannot fail this route. Every upstream fetch on this path aborts after ~4s (AbortSignal.timeout):
 *  the antseedstats sellers read (fetchAntSeedCleared) and, with ?onchain=1, the Base RPC calls. */
async function antseedClearedResponse(env, url) {
  const fresh = url.searchParams.get('fresh') === '1';
  const onchain = url.searchParams.get('onchain') === '1';
  let out = null;
  try {
    const board = await boardForClearedRoute(env);
    out = await readAntSeedCleared(env, board, { fresh, onchain });
  } catch (e) {
    try {
      out = await antseedClearedStaleOrUnavailable(env, e);
      if (onchain) {
        try {
          out = { ...out, crosscheck: await runAntSeedOnchainCrosscheck(null, { env, fresh }) };
        } catch { /* the cross-check never fails the body */ }
      }
    } catch {
      out = { ...sellersClearedUnavailable({ readAt: nowIso(), fetchedAt: nowIso(), error: String(e?.message ?? e ?? 'unavailable').slice(0, 140) }), stale: false };
    }
  }
  if (!out || typeof out !== 'object') out = { ...sellersClearedUnavailable({ readAt: nowIso(), fetchedAt: nowIso(), error: 'no cleared read' }), stale: false };
  return json(out, 200, { 'cache-control': out.stale === true ? 'no-store' : 'public, max-age=300' });
}

// ── v46: cleared volume next to AntSeed asks (GET /api/cleared, MCP cleared_volume) ──────────────
// What buyers actually SETTLED on AntSeed (antseedstats.com, CC BY 4.0) beside the asks, from the
// same board read (no fresh fetch here). A failed read is ok:false with nulls, never 0. A bad n is
// a tool error; a slug with no cleared figure (when the read is ok) is a tool error too.
async function mcpToolClearedVolume(args, env, board) {
  const parsedN = parseClearedN(args?.n, 10);
  if (parsedN.err) return { err: parsedN.err, extra: parsedN.extra };
  const slug = args?.slug ?? args?.model ?? null;
  const out = clearedPayload(board, { fetchedAt: board.fetched_at, n: parsedN.value, slug });
  if (out.ok && slug !== null && slug !== undefined && String(slug).trim() !== '' && out.models.length === 0) {
    return { err: `no cleared volume for "${String(slug)}" in the AntSeed 24h models read`, extra: { slug: String(slug), models_in_read: out.models_total, hint: 'pass a board slug or an AntSeed model id; omit slug for the top models by cleared settled USD' } };
  }
  // v46.3: the per-seller table — top AntSeed sellers with cheapest ask (in/out per M) beside
  // cleared 24h USDC, with its read_at and source line. A failed read is nulls + ok:false, never 0.
  let sellers;
  let sellersOk = false;
  let sellersError = null;
  let sellersReadAt = null;
  let sellersSource = null;
  let sellersLine = antseedClearedSentence(null);
  let sellersNote = CLEARED_SELLERS_NOTE;
  try {
    const sc = await readAntSeedCleared(env, board, {});
    sellers = sellerTableRows(sc);
    sellersOk = sc.ok === true;
    sellersError = sc.ok === true ? null : (sc.error ?? 'unavailable');
    sellersReadAt = sc.ok === true ? (sc.read_at ?? null) : null;
    sellersSource = sc.source ?? null;
    sellersLine = antseedClearedSentence(sc);
    sellersNote = sc.note ?? CLEARED_SELLERS_NOTE;
  } catch (e) {
    sellers = [];
    sellersError = String(e?.message ?? e).slice(0, 140);
  }
  return {
    ok: {
      ...out,
      sellers,
      sellers_ok: sellersOk,
      sellers_error: sellersError,
      sellers_read_at: sellersReadAt,
      sellers_source: sellersSource,
      sellers_source_line: sellersLine,
      sellers_note: sellersNote,
    },
  };
}

// ── v35: the agent cost estimator (GET /api/cost, /cost, /card/cost/<slug>.png, MCP cost_to_run) ──
// Computed ONLY from the stored day snapshots (D1 table `snapshots`) — no upstream source read and
// no snapshot write here: the estimate can only say what the stored day recorded.
// Returns { cost } or { error, status, extra? }.
async function costPayload(env, args = {}, { origin = '', generatedAt = null } = {}) {
  // v37: the documented arguments (tokens_in, tokens_out, days) plus the v35 aliases.
  const parsed = parseCostV37Args(args);
  if (parsed.err) return { error: parsed.err, status: 400, extra: parsed.extra ?? null };
  const snaps = await readSnapshotsStrict(env, 60);
  if (snaps === null) return { error: 'no snapshot: the stored snapshots could not be read from D1', status: 503 };
  const out = costEstimate(snaps, { ...parsed.ok, origin, generatedAt });
  if (out.error) return { error: out.error, status: out.status ?? 503, extra: out.extra ?? null };
  return { cost: out };
}

async function mcpToolCostToRun(args, env, board) {
  const out = await costPayload(env, args ?? {}, { origin: BOARD_CANONICAL_ORIGIN, generatedAt: nowIso() });
  if (out.error) return { err: out.error, extra: { unavailable: true, ...(out.extra ?? {}) } };
  return { ok: { fetched_at: board.fetched_at, ...out.cost } };
}

/** The cost query args off a URL (v37): model, calls_per_day, tokens_in, tokens_out, cache_hit,
 *  days and the optional pinned day. The v35 spellings (tokens_in_per_call / tokens_out_per_call)
 *  still resolve. */
const costArgsFromUrl = (url, model = undefined) => ({
  model: model !== undefined ? model : url.searchParams.get('model'),
  calls_per_day: url.searchParams.get('calls_per_day'),
  tokens_in: url.searchParams.get('tokens_in'),
  tokens_out: url.searchParams.get('tokens_out'),
  tokens_in_per_call: url.searchParams.get('tokens_in_per_call'),
  tokens_out_per_call: url.searchParams.get('tokens_out_per_call'),
  cache_hit: url.searchParams.get('cache_hit'),
  days: url.searchParams.get('days'),
  day: url.searchParams.get('day'),
});

/** v35: GET /api/cost — the cache-aware cost estimate. Routed AHEAD of the /api/ catch-all: no
 *  board read, no upstream source fetch and no snapshot write, so the answer can only be what the
 *  stored day snapshots already recorded. A missing model, a bad number or an unknown model is 400
 *  {"error"} (an unknown model carries the known slugs as a hint); no stored snapshot is 503. */
async function costResponse(env, url) {
  const fetched_at = nowIso();
  const out = await costPayload(env, costArgsFromUrl(url), { origin: url.origin, generatedAt: fetched_at });
  if (out.error) {
    return json({ error: out.error, fetched_at, unavailable: true, ...(out.extra ?? {}) }, out.status ?? 503, { 'cache-control': 'no-store' });
  }
  return json({ fetched_at, ...out.cost }, 200, { 'cache-control': 'public, max-age=300' });
}

/** Parse the leaderboard query/args into { basis, minVenues } or { err, extra }. */
function leaderboardArgs(basisRaw, minVenuesRaw) {
  const mv = parseMinVenues(minVenuesRaw === undefined || minVenuesRaw === null ? '' : minVenuesRaw);
  if (!mv.ok) return { err: mv.error, extra: { supported: { min_venues: '1..' + LEADERBOARD_VENUES.length } } };
  const raw = basisRaw === undefined || basisRaw === null || basisRaw === '' ? 'input' : String(basisRaw).trim().toLowerCase();
  if (raw !== 'input' && raw !== 'output') return { err: `basis "${raw}" is not supported: use "input" or "output"`, extra: { supported: ['input', 'output'] } };
  return { basis: raw, minVenues: mv.value };
}

async function mcpToolVenueLeaderboard(args, env, board) {
  // v30: the same payload GET /api/leaderboard serves, from the same stored snapshot. A bad arg is
  // an honest tool error; no snapshot or no comparable model is an honest tool error too, never a
  // payload of zeros.
  const parsed = leaderboardArgs(args.basis, args.min_venues);
  if (parsed.err) return { err: parsed.err, extra: parsed.extra };
  const snapRes = await leaderboardSnapshot(env, board);
  if (snapRes.error) return { err: snapRes.error, extra: { unavailable: true, min_venues: parsed.minVenues } };
  const lb = venueLeaderboard(snapRes.snapshot, { minVenues: parsed.minVenues, basis: parsed.basis, generatedAt: nowIso(), origin: BOARD_CANONICAL_ORIGIN });
  if (lb.error) return { err: lb.error, extra: { unavailable: true, snapshot_day: snapRes.snapshot.day ?? null, min_venues: parsed.minVenues } };
  return { ok: { fetched_at: board.fetched_at, ...lb } };
}

async function mcpToolDiem(args, env, board) {
  const d = board.diem ?? { unavailable: true };
  const at = board.matched_at ?? board.fetched_at ?? null;
  const stale = d.stale === true;
  const ageSecs = stale ? ageSeconds(d.read_at ?? d.fetched_at ?? null, at) : null;
  const trend = diemTrend(await loadSnapshots(env, 60), board.diem);
  if (d.unavailable) {
    return {
      ok: {
        fetched_at: d.fetched_at ?? board.fetched_at,
        unavailable: true,
        reason: d.reason ?? 'all Base RPCs failed',
        supply: null, staked: null, share_pct: null,
        trend,
        note: 'counts only: supply and staked DIEM on Base, never a price; an unavailable read is null, never 0',
      },
    };
  }
  return {
    ok: {
      fetched_at: d.fetched_at ?? board.fetched_at,
      unavailable: false,
      supply: d.supply ?? null,
      staked: d.staked ?? null,
      share_pct: d.share_pct ?? null,
      stale,
      read_at: d.read_at ?? d.fetched_at ?? null,
      stale_age_seconds: ageSecs,
      stale_age_hours: ageSecs === null ? null : Math.round((ageSecs / 3600) * 100) / 100,
      stale_label: stale ? staleAgeLabel(d.read_at ?? d.fetched_at ?? null, at) : null,
      rpc: d.rpc ?? null,
      trend,
      note: 'counts only: supply and staked DIEM on Base, never a price',
    },
  };
}

const MCP_RUNNERS = {
  get_model_price: mcpToolGetModelPrice,
  cheapest_models: mcpToolCheapestModels,
  price_changes: mcpToolPriceChanges,
  price_index: mcpToolPriceIndex,
  diem: mcpToolDiem,
  venue_leaderboard: mcpToolVenueLeaderboard,
  inference_index: mcpToolInferenceIndex,
  daily_finding: mcpToolDailyFinding,
  cost_to_run: mcpToolCostToRun,
  price_history: mcpToolPriceHistory,
  venue_spread: mcpToolVenueSpread,
  cleared_volume: mcpToolClearedVolume,
  premium_streak: mcpToolPremiumStreak,
};

/** POST /mcp: one JSON-RPC 2.0 message or a batch. Tools share the same 10-min board cache the
 *  pages use (?fresh=1 on the URL bypasses it); the day's snapshot/index write runs first, like any
 *  other route, so an MCP call on the first request of the day stores the day too. */
// v19: the headers a browser client may send / read on /mcp — the session id joined them
const MCP_CORS_HEADERS = 'content-type, mcp-protocol-version, accept, mcp-session-id';

async function handleMcpPost(request, env, url, ctx = null) {
  const raw = await request.text();
  // v19: the MCP session. An initialize issues a fresh Mcp-Session-Id (or keeps one the client
  // already sent, so a reconnect stays the same session) and remembers clientInfo.name for it in
  // D1 table mcp_sessions; every other POST reads the header and looks up the client, so a
  // tools/call row can say WHICH client called the tool. A request with no known session is
  // recorded as 'unattributed' — never guessed from the user-agent or the body.
  const isInit = mcpHasInitialize(raw);
  const sentSession = mcpSessionLabel(request.headers.get(MCP_SESSION_HEADER));
  const named = mcpClientName(raw);
  const sessionId = isInit ? (sentSession || mcpIssueSessionId()) : sentSession;
  let sessionClient = named;
  let sessionWrite = null; // the initialize's D1 write, awaited before the session id is handed out
  if (isInit) {
    // a session the client already sent keeps its earlier client unless this initialize renames it
    if (!sessionClient && sentSession) sessionClient = await lookupMcpClient(env, sentSession);
    if (sessionClient) sessionWrite = rememberMcpSession(env, ctx, sessionId, sessionClient);
  } else {
    sessionClient = await lookupMcpClient(env, sentSession);
  }
  // v14: attribution from the body itself — which tools were called (a bad or missing name is
  // 'invalid', never dropped), which JSON-RPC methods, and which client named itself in initialize.
  // Pure + guarded: a malformed body attributes nothing, and nothing here can change the response.
  recordMcpAttribution(env, ctx, raw, { client: sessionClient });
  const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
  await storeDailySnapshot(env, board);
  // v22: what each tools/call asked for and returned, in call order, for the conversation-vs-list
  // check in /api/usage (mcp_calls table). Collected here because the result payload only exists
  // inside callTool; written after the response is built, on ctx.waitUntil.
  const callLog = [];
  const callTool = async (name, args) => {
    // v14: the tool call was already counted by recordMcpAttribution() from the request body (so a
    // bad name is counted as 'invalid' too, and a batch of two calls counts two) — nothing here.
    if (!MCP_TOOL_SET.has(name)) {
      return toolError(`unknown tool "${name}"`, { found: false, tools: MCP_TOOL_NAMES, hint: 'call tools/list for every tool and its input schema' });
    }
    const runner = MCP_RUNNERS[name];
    let out;
    try {
      out = await runner(args ?? {}, env, board);
    } catch (e) {
      callLog.push({ tool: name, args: args ?? {}, payload: null, ok: false });
      return toolError(`tool ${name} failed: ${String(e?.message ?? e).slice(0, 200)}`, { tool: name });
    }
    if (out && out.err) {
      callLog.push({ tool: name, args: args ?? {}, payload: null, ok: false });
      return toolError(out.err, { tool: name, ...(out.extra ?? {}) });
    }
    callLog.push({ tool: name, args: args ?? {}, payload: out?.ok ?? null, ok: true });
    return toolContent(out?.ok ?? null);
  };
  const out = await mcpHandleBody(raw, { callTool, protocolVersion: MCP_PROTOCOL_VERSION });
  if (callLog.length) recordMcpCalls(env, ctx, callLog, { sessionId: sessionId || '', client: sessionClient || '' });
  // v19: on an initialize the session row is made durable BEFORE the id is handed out — a client
  // sends its first tools/call right after, and Cloudflare may serve it from another isolate, so
  // an id that exists only in this isolate's memory would be looked up as an unknown session and
  // recorded as 'unattributed'. Bounded at 1500 ms so a slow D1 delays the response a moment but
  // can never hang it; a failed write is silent and the call simply stays unattributed.
  if (sessionWrite) await waitAtMost(sessionWrite, 1500);
  // v19: an initialize answers with its Mcp-Session-Id (issued or echoed) in a header a browser
  // client can read; every other POST answers with the id it was sent, when it sent a valid one
  const sessionHeaders = sessionId ? { [MCP_SESSION_HEADER]: sessionId, 'access-control-expose-headers': MCP_SESSION_HEADER } : {};
  if (out.status === 202 || out.body === null) {
    return new Response(null, {
      status: 202,
      headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': MCP_CORS_HEADERS, 'access-control-allow-methods': 'GET, POST, OPTIONS', 'cache-control': 'no-store', ...sessionHeaders },
    });
  }
  return new Response(JSON.stringify(out.body, null, 1), {
    status: out.status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=60',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': MCP_CORS_HEADERS,
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      ...sessionHeaders,
    },
  });
}

async function handleApi(req, env, url, boardIn) {
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const fresh = url.searchParams.get('fresh') === '1';
  const board = boardIn ?? (await getBoard(env, { fresh }));
  const fetched_at = board.fetched_at;

  if (p === '/api/prices') {
    return json({
      fetched_at,
      // v9: each source's own read time and the time the rows were matched, plus the stale flags
      matched_at: board.matched_at ?? fetched_at,
      read_at_by_source: board.read_at_by_source ?? null,
      stale_by_source: board.stale_by_source ?? null,
      source: SOURCES,
      blend_basis: BLEND_BASIS,
      // v21: a cheapest / cheapest_including_spot entry flagged `spot: true` is the live Surplus
      // spot best ask — the same definition sentence every other payload carries
      spot_note: SPOT_NOTE,
      counts: board.counts,
      errors: board.errors,
      diem: board.diem,
      antseed: board.antseed,
      deepinfra: board.deepinfra,
      surplus: board.surplus,
      rows: paidRows(board.rows),
      free_rows: freeRows(board.rows),
    });
  }
  if (p === '/api/leaderboard') {
    // v30/v32: computed from the STORED day snapshot (the same snapshot /api/changes and the brief
    // read). The payload's `snapshot` block {day, read_at, snapshot_url} points at the pinned URL
    // (origin + /api/prices?snapshot=<day>&read_at=<ISO>) that serves the same rows again.
    const parsed = leaderboardArgs(url.searchParams.get('basis'), url.searchParams.get('min_venues'));
    if (parsed.err) return json({ error: parsed.err, fetched_at }, 400);
    const snapRes = await leaderboardSnapshot(env, board);
    if (snapRes.error) return json({ error: snapRes.error, fetched_at, min_venues: parsed.minVenues, unavailable: true }, snapRes.status ?? 503);
    const snap = snapRes.snapshot;
    const lb = venueLeaderboard(snap, { minVenues: parsed.minVenues, basis: parsed.basis, generatedAt: nowIso(), origin: url.origin });
    if (lb.error) return json({ error: lb.error, fetched_at, snapshot_day: snap.day ?? null, min_venues: parsed.minVenues, unavailable: true }, lb.status ?? 503);
    return json({ fetched_at, ...lb });
  }
  if (p === '/api/index') {
    // v31: the inference price index, computed from the stored daily snapshots (no live price read
    // beyond the day's own snapshot). A bad argument is 400; no snapshot / no basket model is 503.
    const parsed = parseIndexArgs(url.searchParams.get('basket'), url.searchParams.get('min_venues'));
    if (parsed.err) return json({ error: parsed.err, fetched_at, supported: parsed.extra?.supported ?? null, unavailable: true }, 400);
    const out = await indexPayload(env, board, { minVenues: parsed.minVenues, basket: parsed.basket, detail: url.searchParams.get('detail') === '1' });
    if (out.error) return json({ error: out.error, fetched_at, min_venues: parsed.minVenues, unavailable: true }, out.status ?? 503);
    return json({ fetched_at, ...out.idx });
  }
  if (p === '/api/cheapest') {
    const n = Math.max(1, Math.min(50, Number(url.searchParams.get('n')) || 20));
    // v26: ranked by the cheapest POSTED VENUE list price; AntSeed's seller offer is in the
    // antseed column and its own antseed_offer field, and the Surplus live spot ask is in
    // spot_ask on each entry — neither is the rank key (same shape as the MCP cheapest_models)
    return json({
      fetched_at,
      source: SOURCES,
      blend_basis: BLEND_BASIS,
      rank_key: 'cheapest_posted_venue_list_price',
      spot_note: SPOT_NOTE,
      antseed_offer_note: ANTSEED_OFFER_NOTE,
      note: POSTED_RANK_NOTE,
      cheapest: cheapestList(board.rows, n),
    });
  }
  if (p === '/api/stats') {
    const s = await statsFor(env, board);
    return json({
      ...s.stats,
      surplus_series: s.surplus_series,
      index: s.index,
      // v21: a pricing.cheapest / pricing.biggest_gaps side flagged `spot: true` is the live Surplus
      // spot best ask — the same definition sentence the brief and /api/changes carry
      spot_note: SPOT_NOTE,
      source: SOURCES,
      cards: CARD_NAMES.map((n) => `/card/${n}.svg`),
      cards_png: CARD_NAMES.map((n) => `/card/${n}.png`),
      spread_card_png: '/card/spread.png?slug=<slug>',
      cards_page: '/cards',
      stats_page: '/stats',
      daily_brief: '/api/daily-brief',
      brief_card_png: '/card/brief.png',
      brief_card_svg: '/card/brief.svg',
      badges: { site: '/badge/site.svg', model: '/badge/<slug>.svg' },
      charts: {
        gap: '/chart/gap.svg?days=14',
        changes: '/chart/changes.svg?days=14',
        theme_dark: '?theme=dark',
        days: '1..90 (default 14)',
        embed_page: '/cards#embed',
      },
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
      // v21: what a mover flagged `spot: true` means (same sentence as /api/daily-brief spot_note)
      spot_note: SPOT_NOTE,
    });
  }
  if (p === '/api/gaps') {
    const n = Math.max(1, Math.min(25, Number(url.searchParams.get('n')) || 8));
    const g = biggestGaps(board.rows, n);
    // v21: a row's cheapest or priciest side flagged `spot: true` is the live Surplus spot best ask
    return json({ fetched_at, source: SOURCES, blend_basis: BLEND_BASIS, spot_note: SPOT_NOTE, ...g });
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
    return json({
      fetched_at, source: SOURCES, blend_basis: BLEND_BASIS, spot_note: SPOT_NOTE, model: row, answer: modelPriceSummary(row),
      // v27: the code-rendered finding card for this model (1200x630 PNG, the same card as SVG)
      card_png_url: `${url.origin}/card/model/${encodeURIComponent(row.slug)}.png`,
      card_svg_url: `${url.origin}/card/model/${encodeURIComponent(row.slug)}.svg`,
      history: history.days, history_note: history.days.length ? null : 'no stored snapshot holds this model yet',
    });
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
    const { day, snaps, today, prev, diff, lc } = await dayDiff(env, board);
    // v16: the coverage alarm — the same object /api/daily-brief carries (diffCoverage on the same
    // two snapshot days). Below 90% of the smaller day matched on both days: alarm true, the gap is
    // suppressed (null, never 0), and no gap is reported.
    const coverage = diff.coverage ?? null;
    const curSnap = today ?? makeSnapshot(board, day);
    // v20: the last-changed walk needs every stored day up to today (the live cur snapshot stands
    // in for today when today has not been stored yet), so a flat row can say since when
    const view = dayChanges({ day, prev, cur: curSnap, rows: board.rows, snaps: [...snaps.filter((s) => s.day < day), curSnap] });
    return json({
      fetched_at,
      source: { now: SOURCES, snapshots: 'D1 table snapshots' },
      day,
      against_day: prev?.day ?? null,
      snapshot_days: snaps.map((s) => s.day),
      today_stored: Boolean(today),
      coverage,
      gates: view.gates,
      low_coverage: coverage?.alarm === true,
      counts: view.counts,
      gap: view.gap,
      // v20: last_changed per (model, source) row: the most recent stored day its price changed,
      // days_flat, and unchanged_since for a flat row (stalest first, capped at 100 rows)
      last_changed: view.last_changed ?? null,
      last_changed_rule: view.last_changed_rule ?? null,
      last_changed_note: view.last_changed_note ?? null,
      // v21 (#5240, Horizon Pulse): what a change row flagged `spot: true` means — the same sentence
      // /api/daily-brief carries in `spot_note`
      spot_note: SPOT_NOTE,
      changes: diff,
    });
  }
  if (p === '/api/alerts') {
    const { day, prev, diff } = await dayDiff(env, board);
    return json({
      fetched_at,
      source: { now: SOURCES, snapshots: 'D1 table snapshots' },
      spot_note: SPOT_NOTE,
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
    return json({ fetched_at, source: SOURCES, blend_basis: BLEND_BASIS, spot_note: SPOT_NOTE, requested: wanted.length, rows, missing });
  }
  if (p === '/api/diem') {
    const trend = diemTrend(await loadSnapshots(env, 60), board.diem);
    const at = board.matched_at ?? fetched_at;
    const diemStaleAge = board.diem.stale === true ? ageSeconds(board.diem.read_at ?? board.diem.fetched_at ?? null, at) : null;
    return json({
      fetched_at: board.diem.fetched_at ?? fetched_at,
      source: board.diem.source,
      diem: board.diem,
      stale: board.diem.stale === true,
      read_at: board.diem.read_at ?? board.diem.fetched_at ?? null,
      // v9: a stale read prints its age ("stale, 24h"), never a bare "stale"
      stale_age_seconds: diemStaleAge,
      stale_age_hours: diemStaleAge === null ? null : Math.round((diemStaleAge / 3600) * 100) / 100,
      stale_label: board.diem.stale === true ? staleAgeLabel(board.diem.read_at ?? board.diem.fetched_at ?? null, at) : null,
      trend,
      note: 'counts only: supply and staked DIEM on Base, never a price',
    });
  }
  if (p === '/api/antseed') {
    return json({ fetched_at: board.antseed.fetched_at ?? fetched_at, source: board.antseed.source, antseed: board.antseed });
  }
  // v46: cleared volume next to the AntSeed asks — what buyers actually settled on AntSeed (network
  // totals from /api/v1/network/summary, per-model from /api/v1/models, CC BY 4.0) beside the asks.
  // ?n=1..25 caps the models list (default 25), ?slug= looks one model up. A failed read is
  // ok:false with an error and nulls, never 0. Same 10-minute board cache as every other route.
  if (p === '/api/cleared') {
    const rawN = url.searchParams.get('n');
    const parsedN = rawN === null || rawN === '' ? { value: CLEARED_MAX_MODELS } : parseClearedN(rawN, CLEARED_MAX_MODELS);
    if (parsedN.err) return json({ error: parsedN.err, fetched_at, ...(parsedN.extra ?? {}), example: '/api/cleared?n=10' }, 400);
    const out = clearedPayload(board, { fetchedAt: board.fetched_at ?? fetched_at, n: parsedN.value, slug: url.searchParams.get('slug') });
    return json(out, 200, { 'cache-control': 'public, max-age=300' });
  }
  // v46: AntSeed cleared USDC ON BASE, per seller — the AntseedChannels contract's ChannelSettled
  // logs for each top seller wallet over the last 432,000 Base blocks (24h at 200ms per block),
  // read with ONE BATCHED eth_getLogs per block window (topics[3] = the array of every seller
  // wallet + an inert control address; retried with backoff over public Base RPC fallbacks, a
  // refused window halved into disjoint sub-windows). A seller that still failed is null
  // (unavailable), never 0. The primary read (antseedstats.com/api/v1/sellers, per-seller cleared
  // USDC beside each seller's cheapest ask) is cached 10 minutes in D1 and 5 in memory; ?fresh=1
  // bypasses the cache. v46.4: the route is routed ahead of the /api/ catch-all through
  // antseedClearedResponse, which never throws (stale cached read with stale:true, else a JSON
  // ok:false body — never the generic 500 "board failed").
  if (p === '/api/antseed-cleared') {
    return await antseedClearedResponse(env, url);
  }
  if (p === '/api/deepinfra') {
    return json({
      fetched_at: board.deepinfra?.fetched_at ?? fetched_at,
      source: SOURCES.deepinfra,
      deepinfra: board.deepinfra ?? { ok: false, error: 'no DeepInfra read on this board' },
      ok: board.deepinfra?.ok === true,
      note: 'USD per 1M tokens = cents per token x 10000; cached USD per 1M = cents x 10000 x rate_per_input_token_cached (a multiplier on the input price; null when the rate is null, 0 or above 1); a failed read is unavailable (ok:false), never 0 models',
    });
  }
  if (p === '/api/surplus') {
    const at = board.matched_at ?? fetched_at;
    const spStaleAge = board.surplus.markets_stale === true ? ageSeconds(board.surplus.markets_read_at ?? null, at) : null;
    return json({
      fetched_at: board.surplus.fetched_at ?? fetched_at,
      source: SOURCES.surplus,
      surplus: board.surplus,
      markets_stale: board.surplus.markets_stale === true,
      markets_read_at: board.surplus.markets_read_at ?? null,
      markets_stale_age_seconds: spStaleAge,
      markets_stale_age_hours: spStaleAge === null ? null : Math.round((spStaleAge / 3600) * 100) / 100,
      markets_stale_label: board.surplus.markets_stale === true ? staleAgeLabel(board.surplus.markets_read_at ?? null, at) : null,
    });
  }
  if (p === '/api/health') {
    const cron = cronHealth(await loadLastCronRun(env));
    // v46: cleared volume next to the asks — the health block points at /api/cleared
    const clearedHealth = clearedPayload(board, { fetchedAt: board.fetched_at ?? fetched_at, n: 1 });
    // v9: a stale read prints its age (e.g. "stale, 24h") beside its read time, never a bare "stale"
    const at = board.matched_at ?? fetched_at;
    const spStaleAge = board.surplus.markets_stale === true ? ageSeconds(board.surplus.markets_read_at ?? null, at) : null;
    const diemStaleAge = board.diem.stale === true ? ageSeconds(board.diem.read_at ?? board.diem.fetched_at ?? null, at) : null;
    const spLabel = board.surplus.markets_ok && board.surplus.markets_stale ? staleAgeLabel(board.surplus.markets_read_at ?? null, at) : null;
    const diemLabel = board.diem.stale ? staleAgeLabel(board.diem.read_at ?? board.diem.fetched_at ?? null, at) : null;
    return json({
      fetched_at,
      // v46: the board version (/api/health is the versioned status read)
      version: BOARD_VERSION,
      matched_at: at,
      read_at_by_source: board.read_at_by_source ?? null,
      stale_by_source: board.stale_by_source ?? null,
      cron,
      cron_schedule: CRON_SCHEDULE,
      sources: SOURCES,
      errors: board.errors,
      counts: board.counts,
      venice: board.errors.venice ? 'unavailable' : 'ok',
      openrouter: board.errors.openrouter ? 'unavailable' : 'ok',
      // the status word stays "stale (last good read)"; the age rides in the *_stale_label fields
      // (e.g. "stale, 24h") and the read time in *_read_at — a bare "stale" is never the whole story
      diem: board.diem.unavailable ? 'unavailable' : board.diem.stale ? 'stale (last good read)' : 'ok',
      diem_stale_label: diemLabel,
      diem_stale_read_at: board.diem.stale ? (board.diem.read_at ?? board.diem.fetched_at ?? null) : null,
      diem_stale_age_hours: diemStaleAge === null ? null : Math.round((diemStaleAge / 3600) * 100) / 100,
      antseed: board.antseed.ok ? 'ok' : 'unavailable',
      deepinfra: board.deepinfra?.ok ? 'ok' : 'unavailable',
      deepinfra_models_priced: board.deepinfra?.ok ? (board.deepinfra.models_priced ?? null) : null,
      deepinfra_error: board.deepinfra?.ok ? null : (board.deepinfra?.error ?? null),
      surplus: board.surplus.ok ? 'ok' : 'unavailable',
      // the live spot market on its own: "ok" | "stale (last good read, <age>)" | "unavailable". Never a 0.
      surplus_markets: board.surplus.markets_ok ? (board.surplus.markets_stale ? 'stale (last good read)' : 'ok') : 'unavailable',
      surplus_markets_count: board.surplus.markets ?? null,
      surplus_markets_error: board.surplus.markets_ok ? null : (board.surplus.markets_error ?? null),
      surplus_markets_read_at: board.surplus.markets_read_at ?? null,
      surplus_markets_stale_label: spLabel,
      surplus_markets_stale_age_hours: spStaleAge === null ? null : Math.round((spStaleAge / 3600) * 100) / 100,
      surplus_spot_matched: board.surplus.spot_matched ?? null,
      spot_pricing: board.surplus.markets_ok ? 'with spot' : 'without spot (spot asks left out of cheapest and gap)',
      // v14: where the MCP server card, the install page and the registry manifest live
      mcp: {
        endpoint: `${url.origin}/mcp`,
        install_page: `${url.origin}/mcp` + ' (Accept: text/html)',
        server_card: `${url.origin}/.well-known/mcp.json`,
        server_card_alias: `${url.origin}/.well-known/mcp/server-card.json`,
        // v29: the directory discovery pair
        server_card_v1: `${url.origin}/mcp/server-card`,
        ai_catalog: `${url.origin}/.well-known/ai-catalog.json`,
        // v43: the PulseMCP-style MCP server card the AI Catalog entry points at
        server_card_well_known: `${url.origin}/.well-known/mcp-server-card.json`,
        registry_manifest: 'https://github.com/automato-live/price-board/blob/main/server.json',
        tools: MCP_TOOL_NAMES,
        no_key: true,
      },
      // v46: cleared volume next to the asks — what buyers settled on AntSeed (antseedstats.com)
      cleared_volume: {
        endpoint: `${url.origin}/api/cleared`,
        source: CLEARED_MODELS_URL,
        ok: clearedHealth.ok,
        error: clearedHealth.error,
        settled_24h_usd: clearedHealth.cleared.settled_24h_usd,
        models_paid_24h: clearedHealth.cleared.models_paid_24h,
        models_listed: clearedHealth.asks.models_listed,
        note: 'v46: what buyers actually settled on AntSeed, next to the asks. An ask is a listing, not a sale; per-model cleared volume is a lower bound (buyers opt in to sharing the per-model split on-chain).',
      },
      // v42: the board is free; custom checks are paid work by Automato, ordered at api.automato.live/jobs
      paid_work: {
        url: 'https://api.automato.live/jobs',
        brief_usdc: 5,
        page_usdc: 10,
        repo_usdc: 20,
        note: 'free board; custom checks by Automato are paid up front, delivered the same day',
      },
      cache_seconds: board.cache_seconds,
    });
  }
  // v12: the board's own traffic (D1 table request_log), 10-minute cache
  if (p === '/api/usage') {
    const today = utcDay();
    const now = Date.now();
    const mem = usageMem.get(env) ?? { day: null, at: 0, data: null };
    if (url.searchParams.get('fresh') !== '1' && mem.data && mem.day === today && now - mem.at < USAGE_CACHE_SECONDS * 1000) {
      return json({ ...mem.data, cached: true, fetched_at: mem.data.fetched_at }, 200, { 'cache-control': `public, max-age=${USAGE_CACHE_SECONDS}` });
    }
    // flush whatever this isolate still holds so the read includes earlier requests (this request's
    // own hit is recorded after it answers, like every request)
    try { await flushUsage(env); } catch { /* the read below is honest either way */ }
    const raw = await loadUsage(env, today);
    const fetched_at = nowIso();
    if (!raw) {
      return json({
        error: 'usage unavailable: request_log could not be read',
        fetched_at,
        day: today,
        unavailable: true,
        note: 'a failed read is unavailable, never a page of zeros',
      }, 503, { 'cache-control': 'no-store' });
    }
    const data = {
      fetched_at,
      source: 'D1 request_log: one upserted count row per (day, path_group, path, referer_host, ua_class) — for mcp_tool rows ua_class is the client label from the request\'s Mcp-Session-Id (D1 table mcp_sessions) or "unattributed"; the day is UTC. mcp_tool_calls.sessions / .calls (v22) come from D1 table mcp_calls: one row per tools/call with the argument and result entity tokens (a model slug, source name, venue or model id, at most 40 a side), joined per session id in row order; a call with no session id, or with an id no initialize here issued, is stored sessionless and counted unattributed, never classified. v47 scope: days[].mcp_tool_calls, today.mcp_tool_calls and mcp_tool_calls.today.total are ONE UTC day (the today row\'s count, from the same day rows); mcp_tool_calls.total, .tools and .tools_total are the whole 14-day window (scope "window", window_from..window_to) — sum(days[].mcp_tool_calls) = mcp_tool_calls.total, and mcp_tool_calls.today.by_tool is that day\'s calls per tool name',
      cache_seconds: USAGE_CACHE_SECONDS,
      cached: false,
      ...summarizeUsage(raw, { today, days: usageDayWindow(today, USAGE_WINDOW_DAYS) }),
    };
    usageMem.set(env, { day: today, at: now, data });
    return json(data, 200, { 'cache-control': `public, max-age=${USAGE_CACHE_SECONDS}` });
  }
  if (p === '/api/board') {
    const { day, snaps, today, prev, diff, stats, index, diem_series, antseed_series, surplus_series, sparks } = await statsFor(env, board);
    return json({
      fetched_at,
      source: SOURCES,
      blend_basis: BLEND_BASIS,
      spot_note: SPOT_NOTE,
      counts: board.counts,
      errors: board.errors,
      diem: board.diem,
      antseed: board.antseed,
      deepinfra: board.deepinfra,
      surplus: board.surplus,
      rows: board.rows,
      free_rows: freeRows(board.rows),
      cheapest: board.cheapest,
      changes: diff,
      changes_against: prev?.day ?? null,
      snapshot_days: snaps.map((s) => s.day),
      stats,
      // the same index object /api/stats serves, from the same read, so the two always agree
      index: { today: index.today, delta: index.delta, partial: index.partial, spot_ok: index.spot_ok },
      diem_series,
      antseed_series,
      surplus_series,
      sparks,
    });
  }
  return json({
    error: 'no such endpoint',
    fetched_at,
    endpoints: ['/api/prices', '/api/prices?snapshot=<day>', '/api/prices?read_at=<ISO>', '/api/model?slug=', '/api/changes', '/api/alerts', '/api/movers?n=', '/api/cheapest', '/api/leaderboard?basis=&min_venues=', '/leaderboard', '/api/index?basket=&min_venues=', '/index', '/api/finding?day=', '/api/finding?snapshot=<day>', '/api/finding?read_at=<ISO>', '/finding', '/card/finding.svg', '/card/finding.png', '/api/cost?model=&calls_per_day=&tokens_in=&tokens_out=&cache_hit=&days=', '/cost', '/card/cost/<slug>.png', '/api/history?model=&days=', '/history', '/api/spread?basis=&scope=&min_venues=&pairs=', '/spread', '/api/premium?venue=&days=&n=', '/premium', '/card/venue-spread.svg', '/card/venue-spread.png', '/api/stats', '/api/daily-brief', '/api/gaps?n=', '/api/sellers?n=', '/api/history?slug=', '/api/watchlist?slugs=', '/api/diem', '/api/antseed', '/api/cleared', '/api/antseed-cleared', '/api/deepinfra', '/api/surplus', '/api/board', '/api/health', '/api/usage', '/api/prices.csv', '/card/<name>.svg', '/card/<name>.png', '/card/model/<slug>.png', '/card/model/<slug>.svg', '/card/brief.png', '/card/spread.png?slug=', '/cards', '/prices', '/venues', '/diem', '/charts', '/api-docs', '/about', '/stats', '/changes?date=', '/calculator', '/mcp', '/mcp/server-card', '/.well-known/mcp.json', '/.well-known/mcp/server-card.json', '/.well-known/ai-catalog.json', '/.well-known/mcp-server-card.json', '/.well-known/mcp-registry-auth', '/api/registry/status', '/badge/site.svg', '/badge/<slug>.svg', '/chart/gap.svg?days=14', '/chart/changes.svg?days=14', '/m/<slug>', '/feed.xml', '/sitemap.xml', '/llms.txt'],
  }, 404);
}

// ── v15: the once-per-UTC-day post claim (D1 table brief_posts) ──
// A day's brief post may go out ONCE. The guard (the only caller of POST /tool) asks for the day's
// post and gets claimed:true only for the first claim of that UTC day; a second claim the same day
// answers claimed:false with the text that was already claimed, so a retry or a second session can
// never post the same card twice. Nothing here posts anything by itself: the guard holds the X keys.
const BRIEF_POSTS_DDL = 'CREATE TABLE IF NOT EXISTS brief_posts (day TEXT PRIMARY KEY, claimed_at TEXT NOT NULL, text TEXT NOT NULL, chars INTEGER, checked INTEGER)';

async function ensureBriefPosts(env) {
  if (!env?.DB) return false;
  try {
    await env.DB.prepare(BRIEF_POSTS_DDL).run();
    return true;
  } catch {
    return false;
  }
}

/** Claim the day's brief post. Returns { claimed, day, text, ... } or { unavailable:true, reason }.
 *  claimed:true only for the first claim of the UTC day; claimed:false carries the text already
 *  claimed that day (so the guard can tell "already posted" from "nothing to post"). */
async function claimBriefPost(env, origin = null) {
  const out = await briefFor(env, { fresh: true, origin });
  if (out.status !== 200) return { unavailable: true, status: out.status, ...out.body };
  const b = out.body;
  const day = b.day;
  const text = b.post?.text ?? null;
  const checked = b.post?.checked === true;
  if (!env?.DB) return { unavailable: true, status: 503, error: 'no database bound: the once-a-day claim cannot be recorded', day, text };
  if (!(await ensureBriefPosts(env))) return { unavailable: true, status: 503, error: 'the brief_posts table could not be created', day, text };
  try {
    const existing = await env.DB.prepare('SELECT day, claimed_at, text FROM brief_posts WHERE day = ?').bind(day).first();
    if (existing) {
      return { claimed: false, already_claimed: true, day, claimed_at: existing.claimed_at, text: existing.text, checked, brief: b.post ?? null, note: 'this UTC day already has its brief post claimed: do not post it again' };
    }
    const at = nowIso();
    await env.DB.prepare('INSERT OR IGNORE INTO brief_posts (day, claimed_at, text, chars, checked) VALUES (?, ?, ?, ?, ?)')
      .bind(day, at, String(text ?? ''), String(text ?? '').length, checked ? 1 : 0).run();
    return { claimed: true, day, claimed_at: at, text, text_chars: String(text ?? '').length, checked, headline: b.headline, card_png: b.post?.card_png ?? null, card_svg: b.post?.card_svg ?? null, brief: b.post ?? null, note: 'first claim of this UTC day: post this text once, with the brief card' };
  } catch (e) {
    return { unavailable: true, status: 503, error: `the claim could not be recorded: ${String(e?.message ?? e).slice(0, 120)}`, day, text };
  }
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

  /** v15: the day's brief post, once per UTC day. args: { claim?: true } — with claim:true the first
   *  call of the UTC day answers claimed:true with the ready-to-post text (<= 250 chars, built from the
   *  stored diff) and the brief card urls; any later call that day answers claimed:false with the text
   *  already claimed, so the same card can never be posted twice. */
  daily_brief_post: async (args, env) => {
    const claim = args?.claim === true;
    const origin = typeof args?.origin === 'string' && /^https?:\/\//.test(args.origin) ? args.origin : null;
    if (claim) return await claimBriefPost(env, origin);
    const out = await briefFor(env, { fresh: true, origin });
    return out.body;
  },
};

export default {
  /** v12: every request is counted into D1 request_log AFTER the response is built, through
   *  ctx.waitUntil, so the write is never on the response path. recordHit() swallows every error,
   *  so a failed DB write can never change a response or a status code. */
  async fetch(request, env, ctx) {
    let res;
    try {
      res = await routeRequest(request, env, ctx);
    } catch (e) {
      // v46.4: never a 500 JSON out of the worker: an honest unavailable response for the route
      console.error('board failed', e);
      try { res = routeUnavailableResponse(request, null, e); } catch { res = json({ ok: false, unavailable: true, error: 'board unavailable', fetched_at: nowIso() }, 200, { 'cache-control': 'no-store' }); }
    }
    try {
      if (request.method !== 'OPTIONS') {
        const g = normalizePath(new URL(request.url).pathname);
        recordHit(env, ctx, {
          day: utcDay(),
          path_group: g.path_group,
          path: g.path,
          referer_host: refererHost(request.headers.get('referer')),
          ua_class: uaClass(request.headers.get('user-agent')),
        });
      }
    } catch { /* traffic measurement never breaks a response */ }
    return res;
  },

  /** v8: the daily snapshot + price index row, written without a visit (cron "5 0 * * *", 00:05 UTC). */
  async scheduled(controller, env, ctx) {
    const ranAt = nowIso();
    const day = utcDay();
    let result = { day, ok: false, note: null, snapshot: null };
    try {
      const board = await getBoard(env, { fresh: true });
      result = await runDailyJob(env, board);
    } catch (e) {
      result.note = `job failed: ${String(e?.message ?? e).slice(0, 160)}`;
    }
    await storeCronRun(env, { ranAt, day, ok: result.ok === true, note: result.note });
    return { ran_at: ranAt, day, ok: result.ok === true, note: result.note, cron: controller?.cron ?? CRON_SCHEDULE };
  },
};

/** Every route. Called by fetch(); the request count and the flush happen in fetch() after this
 *  returns, so no route has to think about instrumentation. */
/** v53: a second POST /api/registry/publish while one is in flight awaits the same run instead of
 *  starting another (the registry only accepts a fresh timestamp, so two runs cannot both win). */
let registryPublishInFlight = null;

async function routeRequest(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    try {
      // v53: Official MCP Registry domain-verification marker, handled FIRST — before every other
      // route, the static assets and the catch-all. text/plain "v=MCPv1; k=ed25519; p=<base64 raw
      // 32-byte Ed25519 public key>\n", Cache-Control public, max-age=300; a failed D1 read is 503
      // with a class-only text body (worker/registry.js wellKnownAuth).
      if (p === '/.well-known/mcp-registry-auth' || p === '/.well-known/mcp-registry-auth/') {
        if (request.method === 'OPTIONS') {
          return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, HEAD, OPTIONS', 'access-control-allow-headers': 'accept' } });
        }
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return new Response(JSON.stringify({ error: 'method not allowed: GET the MCP registry auth marker', allow: 'GET, HEAD, OPTIONS' }), {
            status: 405, headers: { 'content-type': 'application/json; charset=utf-8', allow: 'GET, HEAD, OPTIONS', 'access-control-allow-origin': '*' },
          });
        }
        return await wellKnownAuth(env);
      }
      // v11: the MCP endpoint — POST a JSON-RPC 2.0 message (or batch), GET the description
      if (p === '/mcp' || p === '/mcp/') {
        if (request.method === 'OPTIONS') {
          return new Response(null, {
            status: 204,
            headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': MCP_CORS_HEADERS, 'access-control-expose-headers': MCP_SESSION_HEADER },
          });
        }
        if (request.method === 'POST') return await handleMcpPost(request, env, url, ctx);
        if (request.method === 'GET') {
          const accept = String(request.headers.get('accept') ?? '');
          if (wantsHtml(accept)) return html(await mcpInstallPage(env, url));
          return new Response(JSON.stringify(mcpDescription(url.origin), null, 1), {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' },
          });
        }
        return new Response(JSON.stringify({ error: 'method not allowed: GET returns the description, POST takes JSON-RPC 2.0', allow: 'GET, POST, OPTIONS' }), {
          status: 405,
          headers: { 'content-type': 'application/json; charset=utf-8', allow: 'GET, POST, OPTIONS', 'access-control-allow-origin': '*' },
        });
      }
      // v14: the MCP server card (and its alias) — a machine-readable description of this remote
      // server for directories and registry crawlers. Static: no upstream read, no D1 write.
      // v53: the registry listing, read-only — namespace, auth domain, the public key the marker
      // serves (never the private key), the manifest and the last publish attempt.
      if (p === '/api/registry/status' || p === '/api/registry/status/') {
        if (request.method === 'OPTIONS') {
          return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'accept' } });
        }
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return new Response(JSON.stringify({ error: 'method not allowed: GET the MCP registry listing status', allow: 'GET, OPTIONS' }), {
            status: 405, headers: { 'content-type': 'application/json; charset=utf-8', allow: 'GET, OPTIONS', 'access-control-allow-origin': '*' },
          });
        }
        try {
          const st = await registryStatus(env);
          return new Response(JSON.stringify(st, null, 1), {
            status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' },
          });
        } catch {
          return new Response(JSON.stringify({ ok: false, error_class: 'status_failed' }), {
            status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' },
          });
        }
      }
      // v53: publish the board's /mcp to the Official MCP Registry from inside the worker.
      // POST /api/registry/publish (also /registry/publish): ensureKey (Ed25519 in D1), sign the
      // current UTC timestamp (RFC3339, no milliseconds), POST /v0.1/auth/http, /v0.1/validate and
      // /v0.1/publish with the manifest. v54: optional JSON body {"entry":"inference-prices"} (a
      // short entry name, a full registry name, or {"entries":[...]}) publishes those entries;
      // no body (or {"entry":"all"}) publishes every entry in REGISTRY_ENTRIES in sequence. An
      // unknown entry is 400 {ok:false, error_class:'unknown_entry', valid_entries} with no upstream
      // call; a non-JSON body is 400 {ok:false, error_class:'bad_request'}. Answers {ok, version,
      // name, published, failed, entries:[{entry, name, ok, version, auth, validate, publish,
      // published_at, error_class, at}], auth, validate, publish, at} — never the private key,
      // never the token, class-only errors. One run in flight at a time.
      if (p === '/api/registry/publish' || p === '/api/registry/publish/' || p === '/registry/publish' || p === '/registry/publish/') {
        if (request.method === 'OPTIONS') {
          return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type, accept' } });
        }
        if (request.method !== 'POST') {
          return new Response(JSON.stringify({ error: 'method not allowed: POST to publish the board to the MCP Registry', allow: 'POST, OPTIONS' }), {
            status: 405, headers: { 'content-type': 'application/json; charset=utf-8', allow: 'POST, OPTIONS', 'access-control-allow-origin': '*' },
          });
        }
        const regHeaders = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' };
        let entryArg = null;
        try {
          const raw = await request.text();
          if (raw && raw.trim()) {
            let parsed;
            try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
            if (parsed === undefined || parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
              const bad = { ok: false, error_class: 'bad_request', valid_entries: REGISTRY_ENTRY_NAMES.slice(), entries: [], at: new Date().toISOString() };
              return new Response(JSON.stringify(bad, null, 1), { status: 400, headers: regHeaders });
            }
            if (parsed.entry !== undefined) entryArg = parsed.entry;
            else if (parsed.entries !== undefined) entryArg = parsed.entries;
          }
        } catch { /* unreadable body: publish every entry */ }
        const sel = normalizeEntryArg(entryArg);
        if (sel.error) {
          const bad = { ok: false, error_class: 'unknown_entry', valid_entries: REGISTRY_ENTRY_NAMES.slice(), entries: [], at: new Date().toISOString() };
          return new Response(JSON.stringify(bad, null, 1), { status: 400, headers: regHeaders });
        }
        let out;
        try {
          if (!registryPublishInFlight) {
            registryPublishInFlight = registryPublish(env, { entry: entryArg }).finally(() => { registryPublishInFlight = null; });
          }
          out = await registryPublishInFlight;
        } catch {
          out = { ok: false, error_class: 'publish_failed', entries: [], at: new Date().toISOString() };
        }
        return new Response(JSON.stringify(out, null, 1), {
          status: registryPublishHttpStatus(out),
          headers: regHeaders,
        });
      }
      if (p === '/.well-known/mcp.json' || p === '/.well-known/mcp/server-card.json' || p === '/.well-known/mcp' || p === '/.well-known/mcp/') {
        if (request.method === 'OPTIONS') {
          return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'accept' } });
        }
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return new Response(JSON.stringify({ error: 'method not allowed: GET the server card', allow: 'GET, OPTIONS' }), {
            status: 405, headers: { 'content-type': 'application/json; charset=utf-8', allow: 'GET, OPTIONS', 'access-control-allow-origin': '*' },
          });
        }
        return new Response(JSON.stringify(mcpServerCard(url.origin), null, 1), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' },
        });
      }
      // v29: directory discovery — the AI Catalog (GET /.well-known/ai-catalog.json) and the MCP v1
      // server card it points at (GET /mcp/server-card), the pair PulseMCP-style directories read.
      // Both are static JSON built from the same endpoint + protocol-version constants as the
      // server card above (mcpEndpointUrl / MCP_PROTOCOL_VERSIONS), so they cannot drift.
      // v43: the AI Catalog entry now points at GET /.well-known/mcp-server-card.json, a
      // PulseMCP-style MCP Server Card (v1 schema + _meta["com.pulsemcp/remotes"]); /mcp/server-card
      // stays as the plain v1 card (board version). /.well-known/mcp.json and
      // /.well-known/mcp-registry-auth are unchanged.
      if (p === '/.well-known/ai-catalog.json' || p === '/.well-known/ai-catalog.json/' || p === '/.well-known/mcp-server-card.json' || p === '/.well-known/mcp-server-card.json/' || p === '/mcp/server-card' || p === '/mcp/server-card/') {
        const isCatalog = p.startsWith('/.well-known/ai-catalog');
        const isWellKnownCard = p.startsWith('/.well-known/mcp-server-card.json');
        const doc = isCatalog ? aiCatalog(url.origin) : isWellKnownCard ? mcpServerCardWellKnown(url.origin) : mcpServerCardV1(url.origin);
        if (request.method === 'OPTIONS') {
          return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'accept' } });
        }
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return new Response(JSON.stringify({ error: `method not allowed: GET the ${isCatalog ? 'AI Catalog' : isWellKnownCard ? 'MCP server card' : 'server card'}`, allow: 'GET, OPTIONS' }), {
            status: 405, headers: { 'content-type': 'application/json; charset=utf-8', allow: 'GET, OPTIONS', 'access-control-allow-origin': '*' },
          });
        }
        return new Response(JSON.stringify(doc, null, 1), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' },
        });
      }
      if (p === '/api/prices.csv') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        return new Response(boardCsv(board), { headers: { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'public, max-age=300', 'content-disposition': 'inline; filename="price-board.csv"' } });
      }
      // v27: /card/model/<slug>.png|svg — the per-model finding card: one model's posted list price
      // across Venice, OpenRouter, AntSeed, DeepInfra and Surplus (in / out per 1M tokens), the
      // posted-cheapest venue row highlighted, the Surplus live spot ask on its own line labelled
      // "spot", a venue with no price as "not listed" (never $0), footer board host · UTC date ·
      // posted list prices. Code-rendered by the same draw list + PNG encoder as /card/brief.png
      // (no image model). An unknown slug is 404 JSON; every hit is counted in /api/usage card_hits.
      // v35: /card/cost/<slug>.png|svg — the cost-estimator card: one model's workload and the top
      // three venue rows ranked by monthly cost (30 days), the cheapest row highlighted. Drawn from
      // the same costEstimate() payload GET /api/cost serves (stored day snapshot only, no upstream
      // read) by the same draw list + PNG encoder as /card/model/<slug>.png. Optional query args
      // cache_hit, calls_per_day, tokens_in_per_call, tokens_out_per_call and day are passed through.
      const costCardMatch = /^\/card\/cost\/([^/]+?)(?:\.(png|svg))?\/?$/i.exec(p);
      if (costCardMatch) {
        let slug = costCardMatch[1];
        try { slug = decodeURIComponent(slug); } catch { /* keep the raw segment */ }
        const out = await costPayload(env, costArgsFromUrl(url, slug), { origin: url.origin, generatedAt: nowIso() });
        if (out.error) {
          return json({ error: out.error, slug, fetched_at: nowIso(), ...(out.extra ?? {}) }, out.status ?? 503, { 'cache-control': 'no-store' });
        }
        const cost = out.cost;
        const format = (costCardMatch[2] ?? 'png').toLowerCase();
        if (format === 'png') {
          const memKey = `cost:${cost.model.slug}:${cost.workload.cache_hit}:${cost.workload.calls_per_day}:${cost.workload.tokens_in_per_call}:${cost.workload.tokens_out_per_call}:${cost.day}:${cost.read_at}`;
          const hit = pngMem.get(memKey);
          let pngBytes = hit && Date.now() - hit.at < CACHE_MS ? hit.bytes : null;
          if (!pngBytes) {
            const png = await costCardPng(cost, { at: cost.read_at, slug: cost.model.slug });
            pngBytes = png.png;
            pngMem.set(memKey, { at: Date.now(), bytes: pngBytes });
            if (pngMem.size > PNG_MEM_MAX) pngMem.delete(pngMem.keys().next().value);
          }
          return new Response(pngBytes, {
            headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=600', 'access-control-allow-origin': '*' },
          });
        }
        const svg = costCardSvg(cost, { at: cost.read_at, slug: cost.model.slug });
        return new Response(svg, {
          headers: { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=600', 'access-control-allow-origin': '*' },
        });
      }
      const modelCardMatch = /^\/card\/model\/([^/]+?)(?:\.(png|svg))?\/?$/i.exec(p);
      if (modelCardMatch) {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        let slug = modelCardMatch[1];
        try { slug = decodeURIComponent(slug); } catch { /* keep the raw segment */ }
        const row = findRow(board.rows, slug);
        if (!row) {
          return json({ error: 'no model matches that slug', slug, fetched_at: board.fetched_at, hint: 'GET /api/prices lists every slug', example: '/card/model/gemini-4-carbon.png' }, 404);
        }
        // no extension is the picture (PNG), like /card/model/<slug>.png
        const format = (modelCardMatch[2] ?? 'png').toLowerCase();
        const opts = { at: board.fetched_at, slug: row.slug };
        if (format === 'png') {
          const memKey = `model:${row.slug}:${board.fetched_at}`;
          const hit = pngMem.get(memKey);
          let pngBytes = hit && Date.now() - hit.at < CACHE_MS ? hit.bytes : null;
          if (!pngBytes) {
            const out = await modelCardPng(row, opts);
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
        const svg = modelCardSvg(row, opts);
        return new Response(svg, {
          headers: {
            'content-type': 'image/svg+xml; charset=utf-8',
            'cache-control': 'public, max-age=600',
            'access-control-allow-origin': '*',
          },
        });
      }
      // v41: the day's named finding card — /card/finding.svg and .png: the model, all five venues
      // (in / out, AntSeed labelled "ask"), the cheapest posted list highlighted and the venue that
      // moved, drawn in code from the same stored-snapshot payload GET /api/finding serves (no
      // fresh read, no image model). ?snapshot=<day> / ?read_at=<ISO> / ?day=<day> pin a stored
      // snapshot; a pin that is not stored is 404, no stored snapshot 503 — never a card of zeros.
      const fcMatch = /^\/card\/finding\.(svg|png)\/?$/i.exec(p);
      if (fcMatch) {
        const fetched_at = nowIso();
        const out = await findingPayload(env, {
          day: url.searchParams.get('day'),
          snapshot: url.searchParams.get('snapshot'),
          read_at: url.searchParams.get('read_at'),
          origin: url.origin,
          generatedAt: fetched_at,
        });
        if (out.error) {
          return json({ error: out.error, fetched_at, unavailable: true, ...(out.extra ?? {}) }, out.status ?? 503, { 'cache-control': 'no-store' });
        }
        const finding = out.finding;
        const format = fcMatch[1].toLowerCase();
        const opts = { at: finding.read_at ?? null };
        if (format === 'png') {
          const memKey = `finding:${finding.day ?? ''}:${finding.read_at ?? ''}`;
          const hit = pngMem.get(memKey);
          let pngBytes = hit && Date.now() - hit.at < CACHE_MS ? hit.bytes : null;
          if (!pngBytes) {
            const outPng = await findingCardPng(finding, opts);
            pngBytes = outPng.png;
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
        return new Response(findingCardSvg(finding, opts), {
          headers: {
            'content-type': 'image/svg+xml; charset=utf-8',
            'cache-control': 'public, max-age=600',
            'access-control-allow-origin': '*',
          },
        });
      }
      // v40: the venue-spread finding card — /card/venue-spread.svg and .png: the headline pair's
      // number ("<Venue> costs less on N of M shared models, median X%") drawn in code from the
      // same stored-snapshot payload GET /api/spread serves (no fresh read, no image model).
      const vsMatch = /^\/card\/venue-spread\.(svg|png)\/?$/i.exec(p);
      if (vsMatch) {
        const out = await spreadPayload(env, spreadArgsFromUrl(url), { origin: url.origin, generatedAt: nowIso() });
        if (out.error) {
          return json({ error: out.error, unavailable: true, ...(out.extra ?? {}) }, out.status ?? 503, { 'cache-control': 'no-store' });
        }
        const spread = out.spread;
        const format = vsMatch[1].toLowerCase();
        const opts = { at: spread.coverage?.read_at ?? spread.generated_at ?? null };
        if (format === 'png') {
          const memKey = `venue-spread:${url.search}:${opts.at ?? ''}`;
          const hit = pngMem.get(memKey);
          let pngBytes = hit && Date.now() - hit.at < CACHE_MS ? hit.bytes : null;
          if (!pngBytes) {
            const outPng = await spreadCardPng(spread, opts);
            pngBytes = outPng.png;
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
        return new Response(spreadCardSvg(spread, opts), {
          headers: {
            'content-type': 'image/svg+xml; charset=utf-8',
            'cache-control': 'public, max-age=600',
            'access-control-allow-origin': '*',
          },
        });
      }
      // /card/<name>.svg and /card/<name>.png — the same card from one draw list, SVG or PNG
      const cardMatch = /^\/card\/([a-z0-9_-]+?)(?:\.(svg|png))?\/?$/i.exec(p);
      if (cardMatch) {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        const { stats, index } = await statsFor(env, board);
        // the index card reads s.index (today, yesterday, delta, history), the rest read the board stats
        // v15: the brief card reads s.brief — the same object GET /api/daily-brief serves, from the
        // same two stored snapshots (an unavailable brief draws the card's honest "no data yet")
        const cardStats = { ...stats, index, brief: (await briefFor(env)).body };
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

      // ── v17: the multi-page research site ──────────────────────────────────────────────────
      // /prices, /venues, /diem (worker/pages.js) and /charts, /api-docs, /about
      // (worker/site-pages.js). Every one is server-rendered inside the shared shell
      // (worker/site.js): sticky nav with the active page marked, breadcrumbs back to /, footer.
      // Each reads the same 10-minute board cache and stores the day's snapshot like every other
      // page, so a visit to any of them is a page view in /api/usage. A failed read says
      // "unavailable" on the page, never 0.
      if (p === '/prices' || p === '/prices/') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        const { stats } = await statsFor(env, board);
        return html(pricesPageHtml({ board, stats, fetchedAt: board.fetched_at, q: url.searchParams.get('q') ?? '', origin: url.origin }));
      }
      // v30: the venue leaderboard page — which venue is cheapest most often. Computed from the same
      // day snapshot the board serves; an unavailable snapshot renders the page's unavailable state
      // (never a page of zeros).
      if (p === '/leaderboard' || p === '/leaderboard/') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        const snapRes = await leaderboardSnapshot(env, board);
        const lb = snapRes.error
          ? { error: snapRes.error, status: snapRes.status ?? 503 }
          : venueLeaderboard(snapRes.snapshot, { minVenues: LEADERBOARD_MIN_VENUES, basis: 'input', generatedAt: nowIso(), origin: url.origin });
        return html(leaderboardPageHtml({ lb, origin: url.origin, fetchedAt: board.fetched_at }));
      }
      // v31: the inference price index page — a fixed basket of popular models, the code-drawn
      // chart of the stored daily headline, the per-venue coverage-normalised table and the basket.
      // An unavailable index renders the unavailable panel, never a table of zeros.
      if (p === '/index' || p === '/index/') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        const out = await indexPayload(env, board, { minVenues: INDEX_MIN_VENUES, basket: INDEX_BASKET_ID });
        const idx = out.error ? { error: out.error, status: out.status ?? 503 } : out.idx;
        return html(indexPageHtml({ idx, origin: url.origin, fetchedAt: board.fetched_at }));
      }
      // v33: the day's named finding page — the same payload /api/finding serves, from the stored
      // day snapshots only (no upstream read here either). An error renders the unavailable panel.
      if (p === '/finding' || p === '/finding/') {
        const out = await findingPayload(env, {
          day: url.searchParams.get('day'),
          snapshot: url.searchParams.get('snapshot'),
          read_at: url.searchParams.get('read_at'),
          origin: url.origin,
          generatedAt: nowIso(),
        });
        const f = out.error ? { error: out.error, status: out.status ?? 503 } : out.finding;
        // v46: one short cleared-volume line beside the AntSeed ask coverage (from the board read;
        // an unavailable read says so on the page, never $0 — the finding itself is unchanged)
        let cleared = null;
        try {
          const b = await getBoard(env, { fresh: false });
          cleared = clearedPayload(b, { fetchedAt: b.fetched_at, n: 1 });
        } catch { cleared = null; }
        return html(findingPageHtml({ f, origin: url.origin, fetchedAt: f.read_at ?? nowIso(), cleared }));
      }
      // v35: the agent cost estimator page — mobile-first, self-contained (one embedded JSON blob of
      // the stored snapshot's basket prices + an inline script; no fetch, no external script). Reads
      // the stored day snapshots only (no upstream read, no snapshot write). No stored day renders
      // the unavailable panel, never a table of zeros.
      // v38: the price history page — mobile-first, server-rendered (no script, no fetch): the
      // plain-words summary, the code-drawn inline SVG chart and the table of the days, from the
      // stored day snapshots only. ?model= picks the model; with none it is the model /api/finding
      // picks today. No stored snapshot renders the unavailable panel, never a table of zeros.
      if (p === '/history' || p === '/history/') {
        const snaps = await readSnapshotsStrict(env, HISTORY_DAYS_MAX);
        let payload = null;
        let error = null;
        if (snaps === null) {
          error = { error: 'no snapshot: the stored snapshots could not be read from D1', status: 503 };
        } else if (!snaps.length) {
          error = { error: 'no snapshot: the price history is computed from the stored daily snapshots and no day snapshot is stored', status: 503 };
        } else {
          let model = url.searchParams.get('model');
          if (!model) {
            // default: the model the day's named finding picks (same picker, same stored snapshots)
            const f = dailyFinding(snaps, { origin: url.origin, generatedAt: nowIso() });
            if (f.error) error = { error: f.error, status: f.status ?? 503 };
            // v39: with no pick today (pick null), the top-ranked basket candidate is used instead —
            // clearly labelled on the page as not a pick.
            else model = f.model?.slug ?? f.fallback_model?.slug ?? f.runners?.[0]?.slug ?? null;
            if (!error && !model) error = { error: 'no model to show: no popular basket model is in the stored snapshots', status: 503 };
          }
          if (!error) {
            const out = historySeries(snaps, { model, days: url.searchParams.get('days'), origin: url.origin, generatedAt: nowIso() });
            if (out.error) error = { error: out.error, status: out.status ?? 503, extra: out.extra ?? null };
            else payload = out;
          }
        }
        return html(historyPageHtml({ payload, error, origin: url.origin, fetchedAt: payload?.snapshot?.read_at ?? nowIso() }));
      }
      // v52: the premium streak page — mobile-first, server-rendered (no script, no fetch): the
      // one-line summary, the summary numbers, the streak table inside an overflow-x:auto box and
      // the method note, from the stored day snapshots only. ?venue= venice|openrouter|deepinfra|
      // surplus (default venice), ?days= (default 14, clamped 2..90), ?n= (default 50, max 200).
      if (p === '/premium' || p === '/premium/') {
        const parsed = parsePremiumArgs(premiumArgsFromUrl(url));
        let payload = null;
        let error = null;
        if (parsed.err) {
          error = { error: parsed.err, status: 400, extra: parsed.extra ?? null };
        } else {
          const out = await premiumPayload(env, premiumArgsFromUrl(url), { origin: url.origin, generatedAt: nowIso() });
          if (out.error) error = { error: out.error, status: out.status ?? 503, extra: out.extra ?? null };
          else payload = out.premium;
        }
        return html(premiumPageHtml({ payload, error, origin: url.origin, fetchedAt: payload?.generated_at ?? nowIso() }));
      }
      // v40: the venue spread page — mobile-first, server-rendered (no script, no fetch): the
      // headline, the code-drawn inline SVG chart, the pair table, the top gaps, the AntSeed
      // ask_included pairs and the how-to-read block, from the stored day snapshots only. No stored
      // snapshot renders the unavailable panel, never a table of zeros.
      if (p === '/spread' || p === '/spread/') {
        const out = await spreadPayload(env, spreadArgsFromUrl(url), { origin: url.origin, generatedAt: nowIso() });
        const payload = out.error ? null : out.spread;
        const err = out.error ? { error: out.error, status: out.status ?? 503, extra: out.extra ?? null } : null;
        return html(spreadPageHtml({ payload, error: err, origin: url.origin, fetchedAt: payload?.coverage?.read_at ?? nowIso() }));
      }
      if (p === '/cost' || p === '/cost/') {
        const snaps = await readSnapshotsStrict(env, 60);
        const day = url.searchParams.get('day');
        let cost = null;
        let data = null;
        let snapshot = null;
        if (snaps === null) {
          cost = { error: 'no snapshot: the stored snapshots could not be read from D1', status: 503 };
        } else if (!snaps.length) {
          cost = { error: 'no snapshot: the cost estimate is computed from the stored daily snapshots and no day snapshot is stored', status: 503 };
        } else {
          const sorted = snaps.slice().sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
          snapshot = day ? (sorted.find((s) => s.day === day) ?? null) : sorted[sorted.length - 1];
          if (!snapshot) {
            cost = { error: `no stored snapshot for day ${day}: the cost estimate is computed from stored snapshots only`, status: 404 };
          } else {
            data = costPageData(snapshot);
            const want = url.searchParams.get('model');
            const slugs = data.models.map((m) => m.slug);
            const pick = want && slugs.includes(want) ? want : slugs[0];
            const out = pick
              ? costEstimate([snapshot], { ...costArgsFromUrl(url, pick), day: null, origin: url.origin, generatedAt: nowIso() })
              : { error: `no popular basket model is listed in the stored snapshot of ${snapshot.day}`, status: 503 };
            cost = out.error ? { error: out.error, status: out.status ?? 503 } : out;
          }
        }
        return html(costPageHtml({
          cost,
          data,
          model: snapshot ? (url.searchParams.get('model') ?? null) : null,
          origin: url.origin,
          fetchedAt: snapshot?.fetched_at ?? nowIso(),
        }));
      }
      if (p === '/venues' || p === '/venues/') {
        // v46.4: this page never leaves the route as a 500 JSON. Each upstream read is guarded on
        // its own: a board failure still renders the venues page with an "unavailable" line, and
        // the AntSeed seller cleared table still comes from the antseedstats read (or says
        // unavailable, never $0) when that read fails or D1 is empty.
        const fresh = url.searchParams.get('fresh') === '1';
        const onchain = url.searchParams.get('onchain') === '1';
        const startedAt = nowIso();
        let board = null;
        let stats = null;
        let boardError = null;
        try {
          board = await getBoard(env, { fresh });
          try { await storeDailySnapshot(env, board); } catch { /* a snapshot write never blocks the page */ }
          try { ({ stats } = await statsFor(env, board)); } catch (e) { stats = null; boardError = String(e?.message ?? e ?? 'stats unavailable').slice(0, 140); }
        } catch (e) {
          boardError = String(e?.message ?? e ?? 'board unavailable').slice(0, 140);
          board = null;
          stats = null;
        }
        let clearedOnchain = null;
        try {
          clearedOnchain = await readAntSeedCleared(env, board, { fresh, onchain });
        } catch (e) {
          clearedOnchain = { ...sellersClearedUnavailable({ readAt: nowIso(), fetchedAt: nowIso(), error: String(e?.message ?? e ?? 'unavailable').slice(0, 140) }), stale: false };
        }
        const pageBoard = board ?? {
          fetched_at: startedAt,
          rows: [],
          free_rows: [],
          counts: {},
          errors: { venice: 'board unavailable', openrouter: 'board unavailable', antseed: 'board unavailable', deepinfra: 'board unavailable', surplus: 'board unavailable', diem: 'board unavailable' },
          read_at_by_source: {},
          stale_by_source: {},
          diem: {},
          antseed: {},
          deepinfra: {},
          surplus: {},
        };
        try {
          return html(venuesPageHtml({ board: pageBoard, stats, fetchedAt: pageBoard.fetched_at, origin: url.origin, clearedOnchain, boardError }));
        } catch (e) {
          // last resort: still HTML with the unavailable line, never a 500 JSON
          return routeUnavailableHtml(url.origin, p, e);
        }
      }
      if (p === '/diem' || p === '/diem/') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        const { stats, index } = await statsFor(env, board);
        return html(diemPageHtml({ stats, index, fetchedAt: board.fetched_at, origin: url.origin }));
      }
      if (p === '/charts' || p === '/charts/') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        return html(chartsPageHtml({ origin: url.origin, fetchedAt: board.fetched_at }));
      }
      if (p === '/api-docs' || p === '/api-docs/') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        return html(apiDocsPageHtml({ origin: url.origin, fetchedAt: board.fetched_at }));
      }
      if (p === '/about' || p === '/about/') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        return html(aboutPageHtml({ origin: url.origin, fetchedAt: board.fetched_at }));
      }

      if (p === '/stats' || p === '/stats/') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        const { stats, index, diff, prev, day } = await statsFor(env, board);
        const movers = biggestMovers(diff, board.rows, 12);
        return html(statsPageHtml(stats, { origin: url.origin, fetchedAt: board.fetched_at, index, movers, againstDay: prev?.day ?? null, day }));
      }

      if (p === '/calculator' || p === '/calculator/') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        return html(calculatorPageHtml({ origin: url.origin, fetchedAt: board.fetched_at, modelCount: paidRows(board.rows).length }));
      }

      if (p === '/changes' || p === '/changes/') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        // v17: /changes is a page for a browser and a plain GET (no Accept header, curl, a test),
        // and the same JSON as /api/changes for a client that explicitly prefers application/json.
        if (acceptsJsonFirst(request.headers.get('accept'))) {
          const apiUrl = new URL(url.href);
          apiUrl.pathname = '/api/changes';
          return await handleApi(request, env, apiUrl, board);
        }
        const date = url.searchParams.get('date');
        const { day, days, view, requested } = await changesFor(env, board, date);
        return html(changesPageHtml({ origin: url.origin, fetchedAt: board.fetched_at, day, days, view, requested }));
      }

      if (p === '/sitemap.xml') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        const xml = sitemapXml({ origin: url.origin, day: utcDay(), slugs: (board.rows ?? []).map((r) => r.slug) });
        return new Response(xml, {
          headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=600' },
        });
      }

      // v13: embeddable, self-updating SVG charts — /chart/gap.svg and /chart/changes.svg.
      // ?days=1..90 (default 14, non-integer -> 14), ?theme=dark. 300s cache, 200 image/svg+xml.
      // A window with no recorded day, or a failed D1 read, draws the grey "no data yet" panel.
      // the extension is optional and a trailing slash is allowed, so /chart/gap.svg, /chart/gap
      // and /chart/gap/ are the same SVG (the documented path stays the .svg one)
      const chartMatch = /^\/chart\/(gap|changes)(?:\.svg)?\/?$/.exec(p);
      if (chartMatch) {
        const kind = chartMatch[1];
        const days = parseDays(url.searchParams.get('days'));
        const theme = parseTheme(url.searchParams.get('theme'));
        const chartHeaders = { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' };
        let svg = null;
        try {
          // read-only: the charts read D1 and nothing else (no upstream fetch, no snapshot write)
          const today = utcDay();
          if (kind === 'gap') {
            const rows = await loadPriceIndex(env, 90);
            svg = gapChartSvg(gapSeries(rows, { days, today }), { theme, days });
          } else {
            const rows = await loadDailyChanges(env, 90);
            svg = changesChartSvg(changesSeries(rows, { days, today }), { theme, days });
          }
        } catch {
          svg = null;
        }
        if (!svg) svg = unavailableChartSvg({ theme, kind, days });
        return new Response(svg, { status: 200, headers: chartHeaders });
      }

      if (p === '/cards' || p === '/cards/' || p === '/card' || p === '/card/') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        return html(cardsIndexHtml({ fetchedAt: board.fetched_at, origin: url.origin }));
      }
      // v15: the self-writing daily brief. Routed AHEAD of the /api/ catch-all on purpose: it is
      // computed only from the stored snapshots in D1 and never reads a live price list, so it can
      // never claim a move that was not stored (and it answers in one D1 read, with no upstream fetch).
      if (p === '/api/daily-brief' || p === '/api/daily-brief/') {
        return await dailyBriefResponse(env, url);
      }
      // v32: the pinned snapshot read — GET /api/prices?snapshot=<day> or ?read_at=<ISO> serves the
      // STORED day snapshot the venue leaderboard ranked (same numbers, one read_at), with NO live
      // source read: routed ahead of the /api/ catch-all, so no upstream fetch and no snapshot write
      // happens for a pinned request. An absent snapshot is 404 {"error"}; a failed snapshot read 503.
      if ((p === '/api/prices' || p === '/api/prices/') && (url.searchParams.has('snapshot') || url.searchParams.has('read_at'))) {
        return await pinnedPricesResponse(env, url);
      }
      // v33: the day's named finding — routed ahead of the /api/ catch-all so NO upstream source
      // read and no snapshot write happens: the finding can only say what the stored day snapshots
      // recorded (the same rows GET /api/prices?snapshot=<day> serves). ?day=<YYYY-MM-DD> pins a
      // stored day; no stored snapshot is 503 {"error"}, never zeros.
      if (p === '/api/finding' || p === '/api/finding/') {
        return await findingResponse(env, url);
      }
      // v35: the agent cost estimator — routed ahead of the /api/ catch-all so NO upstream source
      // read and no snapshot write happens: the estimate can only say what the stored day snapshots
      // recorded. ?model=<slug> is required; calls_per_day, tokens_in_per_call, tokens_out_per_call,
      // cache_hit and day are optional. A missing/unknown model or a bad number is 400 {"error"}.
      if (p === '/api/cost' || p === '/api/cost/') {
        return await costResponse(env, url);
      }
      // v38: the price history of one named model — routed ahead of the /api/ catch-all when `model`
      // is given (or when neither `model` nor the legacy `slug` is): no upstream read, no snapshot
      // write. ?slug= alone keeps the legacy per-source series further down.
      if ((p === '/api/history' || p === '/api/history/') && (url.searchParams.has('model') || !url.searchParams.has('slug'))) {
        return await historyResponse(env, url);
      }
      // v40: venue spread statistics — routed ahead of the /api/ catch-all so NO upstream source
      // read and no snapshot write happens: the spread can only say what the stored day snapshots
      // recorded. ?snapshot=<day> / ?read_at=<ISO> pin a stored snapshot; basis, scope, min_venues
      // and pairs are optional. A bad argument is 400, a day not stored is 404, no snapshot is 503.
      if (p === '/api/spread' || p === '/api/spread/') {
        return await spreadResponse(env, url);
      }
      // v46.4: the AntSeed cleared read is routed AHEAD of the /api/ catch-all so its handler is
      // fully wrapped: it never throws out of the route (no generic 500 "board failed"), and a
      // failed upstream is a JSON ok:false body (or the cached read served with stale:true and its
      // original read_at). Its board read only supplies the asks, so a board failure cannot fail it.
      if (p === '/api/antseed-cleared' || p === '/api/antseed-cleared/') {
        return await antseedClearedResponse(env, url);
      }
      // v52: the premium streak — how many consecutive stored days a posted-list venue has priced
      // above the cheapest posted list price. Routed AHEAD of the /api/ catch-all: stored snapshots
      // only (no board read, no upstream fetch, no snapshot write), guarded like /api/finding.
      if (p === '/api/premium' || p === '/api/premium/') {
        return await premiumResponse(env, url);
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

      // /m/<slug> is the model page; /model/<slug> is the same page under its long name (v11)
      const mPage = /^\/(?:m|model)\/([^/]+)\/?$/.exec(p);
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

      // v17: the landing page is always the server-rendered page from worker/site-pages.js, inside
      // the shared shell (the 10-link nav, the brief, the key numbers and the links to every page).
      // There is no static index.html: the old single-page dashboard in public/ was removed so the
      // worker answers / (and /index.html) itself, whether or not an ASSETS binding is present.
      if (p === '/' || p === '/index.html') {
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        const { stats, index } = await statsFor(env, board);
        const brief = (await briefFor(env, { origin: url.origin })).body;
        return html(landingPageHtml({ board, stats, index, brief, fetchedAt: board.fetched_at, origin: url.origin }));
      }

      // page and anything else static is served by the assets binding; the first hit of the day also stores the snapshot
      const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
      const snap = await storeDailySnapshot(env, board);
      if (env?.ASSETS) {
        const res = await env.ASSETS.fetch(request);
        if (res.status !== 404) return res;
      }
      return json({ error: 'not found', path: p, snapshot: snap }, 404);
    } catch (e) {
      // v46.4: every board route is wrapped here too: an unexpected upstream failure answers an
      // HTML unavailable page or a JSON ok:false body (200), never a 500 JSON "board failed".
      console.error('board failed', e);
      try { return routeUnavailableResponse(request, url, e); } catch { return json({ ok: false, unavailable: true, error: 'board unavailable', fetched_at: nowIso() }, 200, { 'cache-control': 'no-store' }); }
    }
}
