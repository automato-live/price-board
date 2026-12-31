// worker/cost.js — v35: the agent cost estimator (cache-aware).
//
// What a named model costs to run for a workload, on each of the board's five venues, computed ONLY
// from the stored day snapshots (D1 table `snapshots`, the same rows GET /api/prices?snapshot=<day>
// serves) — never a fresh upstream read, so the /api/cost answer, the /cost page and the cost card
// all read the same numbers.
//
// Inputs (query string on GET /api/cost, MCP arguments on cost_to_run, the form on /cost):
//   model                 required; a slug in the stored snapshot (basket spellings resolve too)
//   calls_per_day         default 100   (> 0)
//   tokens_in_per_call    default 20000 (>= 0)
//   tokens_out_per_call   default 2000  (>= 0)
//   cache_hit             0..1, default 0: the share of INPUT tokens served from the venue's cache
//   day                   optional YYYY-MM-DD: pin a stored day (default the latest stored day)
//
// Prices per venue — the board's posted-list pricing rule, unchanged:
//   venice     snapshot `v`  [input, output]
//   openrouter snapshot `o`
//   antseed    snapshot `a`  (the cheapest paid trusted listing: ONE SELLER'S ASK, labelled as such)
//   deepinfra  snapshot `d`
//   surplus    snapshot `p`  (surplus.lowest, falling back to surplus.reference)
// The Surplus LIVE SPOT ASK (snapshot `x`) is never an input to the cost. A free row (f === 1) is
// not a price: every venue is "not listed" (null, never $0).
//
// Cached-input price: only where the venue's posted list publishes one, stored in the snapshot row
// by makeSnapshot v35 — `vc` (Venice), `oc` (OpenRouter), `dc` (DeepInfra), USD per 1M tokens. A
// venue that publishes none (AntSeed, Surplus) and a snapshot stored before v35 read null, never $0.
//
// The arithmetic, per venue:
//   tokens_in_per_day  = calls_per_day x tokens_in_per_call
//   tokens_out_per_day = calls_per_day x tokens_out_per_call
//   cached_tokens      = tokens_in_per_day x cache_hit        (only when a cached-input price exists)
//   fresh_tokens       = tokens_in_per_day - cached_tokens
//   daily_usd   = (fresh_tokens x input + cached_tokens x cached_input) / 1e6 + (tokens_out_per_day x output) / 1e6
//                 (with no cached-input price: tokens_in_per_day x input / 1e6 + output as above)
//   monthly_usd = daily_usd x 30
//   input_basis = "cached" when a cached-input price is published AND cache_hit > 0, else "list"
// Prices are compared as integer micro-dollars (priceMicro), the same way the leaderboard compares
// them, so exact ties are exact ties. A missing venue is null / "not listed", never $0.
//
// Ranking: cheapest -> most expensive by monthly_usd; venues with the same monthly_usd (to 6
// decimals) share a rank and are counted as ties; unlisted venues come last with rank null.
// saving.monthly_usd = priciest.monthly_usd - cheapest.monthly_usd; saving.pct = that saving as a
// share of the priciest venue's monthly bill. Fewer than two listed venues is null with a reason.
//
// Errors: a missing model or a bad number is 400 {"error": ...} (a bad model carries the known
// slugs as a hint); no stored snapshot is 503 {"error": ...}; a pinned day that is not stored is
// 404 {"error": ...} with the stored days — never zeros.

import { pageShell, esc } from './site.js';
import { p1m, pct1 } from './pages.js';
import { compactKey } from './lib.js';
import {
  LEADERBOARD_VENUES, LEADERBOARD_VENUE_LABELS, LEADERBOARD_SNAPSHOT_KEYS,
} from './leaderboard.js';
import { POPULAR_BASKET, venuePrices, rowsByKey, selectBasket } from './basket-index.js';
import { leaderboardSnapshotBlock } from './leaderboard.js';

export const COST_VENUES = LEADERBOARD_VENUES;
export const COST_VENUE_LABELS = LEADERBOARD_VENUE_LABELS;
export const COST_SNAPSHOT_KEYS = LEADERBOARD_SNAPSHOT_KEYS;
/** v35: the snapshot row key each venue's cached-input price lives in (makeSnapshot v35). A venue
 *  not in this map publishes no cached-input price on its posted list row. */
export const COST_CACHE_KEYS = { venice: 'vc', openrouter: 'oc', deepinfra: 'dc' };
export const COST_DAYS = 30;
export const COST_DEFAULTS = { calls_per_day: 100, tokens_in_per_call: 20000, tokens_out_per_call: 2000, cache_hit: 0 };
export const COST_MAX_CALLS_PER_DAY = 1e9;
export const COST_MAX_TOKENS_PER_CALL = 1e7;
export const COST_CARD_ROWS = 3;

/** The assumptions the arithmetic makes, echoed in every payload as `assumptions`. */
export const COST_ASSUMPTIONS = {
  days: COST_DAYS,
  unit: 'USD per 1M tokens; cost = tokens x price per 1M / 1e6',
  formula: 'daily_usd = (fresh_input_tokens x input + cached_input_tokens x cached_input) / 1e6 + (output_tokens x output) / 1e6 per day; monthly_usd = daily_usd x 30; cached_input_tokens = tokens_in_per_day x cache_hit when the venue publishes a cached-input price, otherwise every input token is priced at the list input price (input_basis "list")',
  blend: 'no blend is used: the estimator prices the actual input and output token counts you gave it',
  cache_hit: 'cache_hit is the share of INPUT tokens served from the venue\'s prompt cache, 0..1; output tokens are never cached',
  calls: 'calls_per_day x tokens_in_per_call = input tokens per day; calls_per_day x tokens_out_per_call = output tokens per day',
};

/** The pricing rule, carried in the JSON as `basis` and printed on the page. */
export const COST_BASIS = {
  prices: 'posted list price per 1M tokens for the model on each of the five venues: Venice (snapshot key v), OpenRouter (o), AntSeed (a: its cheapest paid trusted listing — seller asks, not a posted list price), DeepInfra (d), Surplus (p: the reference list\'s lowest provider, falling back to surplus.reference)',
  spot_ask: 'the Surplus live spot ask (snapshot key x) is excluded from the cost: it is a per-offer ask, not a posted list price',
  cached_input: 'cached_input_usd_per_1m is the cached-input price a venue\'s posted list publishes, read from the stored snapshot row (Venice vc, OpenRouter oc, DeepInfra dc), and is null (never $0) when that venue publishes none or the snapshot was stored before v35 recorded it; AntSeed and Surplus publish none on the stored row',
  input_basis: '"cached" when a cached-input price is published AND cache_hit > 0 (the cached price is applied to cache_hit of the input tokens), otherwise "list" (the list input price applies to every input token)',
  missing: 'a venue that does not list the model on the stored day (no finite positive posted price for both input and output, or a free $0 listing) is "not listed": every price and cost is null, never $0',
  ties: 'venues with the same monthly_usd (to 6 decimals) share a rank and are counted as ties: cheapest.tied is true, cheapest.tied_with names the rest, and each venue carries tied_with',
  saving: 'saving.monthly_usd = priciest.monthly_usd - cheapest.monthly_usd; saving.pct = that saving as a share of the priciest venue\'s monthly bill, ((priciest - cheapest) / priciest) * 100 (1 decimal); null with a reason when fewer than two venues list the model',
  ranking: 'venues are ranked cheapest to most expensive by monthly_usd; unlisted venues come last with rank null; an exact tie keeps board order (venice, openrouter, antseed, deepinfra, surplus)',
  source: 'the stored day snapshots only (D1 table snapshots) — the same rows GET /api/prices?snapshot=<day> serves; no fresh upstream read',
};

export const COST_NOTE =
  'the agent cost estimator: what a named model costs to run for a workload (calls per day, tokens in and out per call, and the share of input tokens served from cache), per venue, from the stored day snapshot. Posted list prices only — the Surplus live spot ask is never used; AntSeed is one seller\'s ask, not a posted list price; a cached-input price is applied only where the venue publishes one (Venice, OpenRouter, DeepInfra) and is null (never $0) otherwise; a venue that does not list the model is "not listed" (null, never $0); monthly = 30 days.';

// ── v37: the documented /api/cost contract — canonical argument names, a horizon (days), flat
// per-venue fields, a snapshot block, the cheapest posted-list venue split from the cheapest ask,
// savings_pct and the DIEM stake the cheapest daily bill needs. Every v35 field is kept unchanged
// (v35 is live and its tests pin the old names), so v37 is a strict superset of the payload.
export const COST_V37_DAYS_DEFAULT = 30;
export const COST_V37_DAYS_MAX = 365;
/** v37: canonical argument names -> the v35 keys they map to. `tokens_in` / `tokens_out` are the
 *  documented per-call token counts; the v35 names keep working as aliases. */
export const COST_V37_ALIASES = { tokens_in: 'tokens_in_per_call', tokens_out: 'tokens_out_per_call' };
/** v37: the pricing rule in words, carried in the payload as `pricing_rule`. */
export const COST_PRICING_RULE = {
  posted_list: 'posted_list = a price the venue publishes for the model: Venice, OpenRouter, DeepInfra and Surplus (surplus.lowest, falling back to surplus.reference)',
  antseed: 'ask = AntSeed\'s cheapest paid trusted listing at the snapshot read: ONE SELLER\'S ASK. AntSeed is never called a posted list price and is excluded from cheapest_posted_list',
  spot_ask: 'the Surplus live spot ask is never an input to the cost',
  cache: 'cache_hit is the share of INPUT tokens served from cache; the venue\'s published cached-input price is applied to those tokens only where the stored snapshot carries one (Venice, OpenRouter, DeepInfra). Where a venue publishes none, cache_hit > 0 still bills every input token at the posted list input price and the venue is flagged cache_rate_available:false — never an assumed discount',
  missing: 'a venue that does not list the model is null with a reason ("not listed"), never $0',
  total: 'total_usd = daily_usd x days (days defaults to 30; monthly_usd stays daily_usd x 30)',
  cheapest_posted_list: 'the cheapest venue among the posted_list venues only (AntSeed excluded), ranked by total_usd; null with a reason when no posted-list venue lists the model',
  savings_percent: 'savings_percent = (most_expensive.total_usd - cheapest.total_usd) / most_expensive.total_usd x 100, 1 decimal, across the priced venues (the ask included); null with a reason when fewer than two venues price the model',
  diem: '1 staked DIEM buys about $1 a day of Venice inference credit, and credit refills daily without rolling over, so diem_to_stake_per_day = ceil(cheapest daily_usd) is the whole-DIEM stake that covers the cheapest venue\'s daily bill',
  source: 'the stored day snapshots only (D1 table snapshots) — the same rows GET /api/prices?snapshot=<day>&read_at=<ISO> serves; no fresh upstream read',
};

/** v37: the assumptions as an ordered list of strings (`assumptions_list` in the payload), so a
 *  reader or an agent can quote one line without parsing the object. */
export const COST_ASSUMPTIONS_LIST = [
  COST_ASSUMPTIONS.unit,
  COST_ASSUMPTIONS.formula,
  COST_ASSUMPTIONS.cache_hit,
  'no cached-input price published by a venue means every input token is billed at the posted list input price, flagged cache_rate_available:false — never an assumed discount',
  COST_PRICING_RULE.antseed,
  COST_PRICING_RULE.spot_ask,
  COST_PRICING_RULE.missing,
  COST_PRICING_RULE.total,
  COST_PRICING_RULE.diem,
];

const v37DaysOf = (a) => (a && typeof a.days === 'number' && Number.isFinite(a.days) && a.days >= 1 && a.days <= COST_V37_DAYS_MAX ? a.days : COST_V37_DAYS_DEFAULT);
const ceilStake = (usd) => (typeof usd === 'number' && Number.isFinite(usd) && usd > 0 ? Math.max(1, Math.ceil(usd - 1e-9)) : null);

/** v37: parse the documented cost arguments — model, calls_per_day, tokens_in, tokens_out (per
 *  call), cache_hit, days, optional pinned day. `tokens_in`/`tokens_out` are the canonical names
 *  and the v35 `tokens_in_per_call`/`tokens_out_per_call` still work; `days` is the horizon
 *  (default 30, 1..365). Returns { ok } or { err, extra? }. Pure. */
export function parseCostV37Args(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const given = (v) => v !== null && v !== undefined && String(v).trim() !== '';
  const daysRaw = numArg(r.days);
  if (Number.isNaN(daysRaw) || (daysRaw !== null && !(daysRaw >= 1 && daysRaw <= COST_V37_DAYS_MAX))) {
    return {
      err: `days must be a number from 1 to ${COST_V37_DAYS_MAX} (got "${String(r.days).slice(0, 40)}")`,
      extra: { hint: `default ${COST_V37_DAYS_DEFAULT}` },
    };
  }
  const p = parseCostArgs({
    model: r.model,
    calls_per_day: r.calls_per_day,
    tokens_in_per_call: given(r.tokens_in) ? r.tokens_in : r.tokens_in_per_call,
    tokens_out_per_call: given(r.tokens_out) ? r.tokens_out : r.tokens_out_per_call,
    cache_hit: r.cache_hit,
    day: r.day,
  });
  if (p.err) return p;
  return { ok: { ...p.ok, days: daysRaw === null ? COST_V37_DAYS_DEFAULT : daysRaw } };
}

const round6 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : null);
const round1 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
const labelOf = (venue) => COST_VENUE_LABELS[venue] ?? venue;
const byDay = (a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0);

/** Round a USD amount to 6 decimals; a real but tiny cost (rounds to 0 at 6 dp) keeps up to 10
 *  decimals so a cost that exists is never printed as $0. Pure. */
export function money6(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const r = Math.round(n * 1e6) / 1e6;
  if (r !== 0 || n === 0) return r;
  return Math.round(n * 1e10) / 1e10;
}

/** Parse a numeric argument (query string or MCP argument). Missing/empty -> null (use default);
 *  a non-number -> NaN (the caller reports the error). Pure. */
function numArg(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  const s = String(raw).trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

/** Parse the cost arguments into { ok } or { err, extra? }. Pure. */
export function parseCostArgs(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const model = r.model === null || r.model === undefined ? '' : String(r.model).trim();
  if (!model) {
    return {
      err: 'model is required: pass a model slug, e.g. /api/cost?model=gemini-4-carbon',
      extra: { hint: 'model is required', example: '/api/cost?model=gemini-4-carbon' },
    };
  }
  if (model.length > 120) return { err: 'model is too long (120 characters at most)' };
  const calls = numArg(r.calls_per_day);
  if (Number.isNaN(calls) || (calls !== null && !(calls > 0 && calls <= COST_MAX_CALLS_PER_DAY))) {
    return { err: `calls_per_day must be a number greater than 0 and at most ${COST_MAX_CALLS_PER_DAY} (got "${String(r.calls_per_day).slice(0, 40)}")`, extra: { hint: 'default 100' } };
  }
  const tin = numArg(r.tokens_in_per_call);
  if (Number.isNaN(tin) || (tin !== null && !(tin >= 0 && tin <= COST_MAX_TOKENS_PER_CALL))) {
    return { err: `tokens_in_per_call must be a number from 0 to ${COST_MAX_TOKENS_PER_CALL} (got "${String(r.tokens_in_per_call).slice(0, 40)}")`, extra: { hint: 'default 20000' } };
  }
  const tout = numArg(r.tokens_out_per_call);
  if (Number.isNaN(tout) || (tout !== null && !(tout >= 0 && tout <= COST_MAX_TOKENS_PER_CALL))) {
    return { err: `tokens_out_per_call must be a number from 0 to ${COST_MAX_TOKENS_PER_CALL} (got "${String(r.tokens_out_per_call).slice(0, 40)}")`, extra: { hint: 'default 2000' } };
  }
  const hit = numArg(r.cache_hit);
  if (Number.isNaN(hit) || (hit !== null && !(hit >= 0 && hit <= 1))) {
    return { err: `cache_hit must be a number from 0 to 1 — the share of input tokens served from cache (got "${String(r.cache_hit).slice(0, 40)}")`, extra: { hint: 'default 0' } };
  }
  let day = null;
  if (r.day !== null && r.day !== undefined && String(r.day).trim() !== '') {
    day = String(r.day).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { err: `day must be a UTC day as YYYY-MM-DD (got "${day.slice(0, 40)}")` };
  }
  return {
    ok: {
      model,
      calls_per_day: calls === null ? COST_DEFAULTS.calls_per_day : calls,
      tokens_in_per_call: tin === null ? COST_DEFAULTS.tokens_in_per_call : tin,
      tokens_out_per_call: tout === null ? COST_DEFAULTS.tokens_out_per_call : tout,
      cache_hit: hit === null ? COST_DEFAULTS.cache_hit : hit,
      day,
    },
  };
}

/** The workload in tokens per day: the exact values (raw) and the rounded ones for the payload. Pure. */
export function costWorkload(a) {
  const tokensIn = a.calls_per_day * a.tokens_in_per_call;
  const tokensOut = a.calls_per_day * a.tokens_out_per_call;
  const cached = tokensIn * a.cache_hit;
  const fresh = tokensIn - cached;
  return {
    raw: { tokens_in_per_day: tokensIn, tokens_out_per_day: tokensOut, cached_tokens: cached, fresh_tokens: fresh },
    display: {
      calls_per_day: a.calls_per_day,
      tokens_in_per_call: a.tokens_in_per_call,
      tokens_out_per_call: a.tokens_out_per_call,
      cache_hit: a.cache_hit,
      days: COST_DAYS,
      tokens_in_per_day: round6(tokensIn),
      tokens_out_per_day: round6(tokensOut),
      cached_input_tokens_per_day: round6(cached),
      fresh_input_tokens_per_day: round6(fresh),
    },
  };
}

/** The cached-input price a venue publishes for this row, USD per 1M tokens, or null (never 0).
 *  Read only from the snapshot row's v35 key (vc / oc / dc); a venue with no such key, a snapshot
 *  stored before v35, a null/zero/negative value, or a cached price above the fresh input is null.
 *  Pure. */
export function cachedInputFor(row, venue, inputMu = null) {
  const key = COST_CACHE_KEYS[venue];
  if (!key || !row || typeof row !== 'object') return null;
  const v = row[key];
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return null;
  const mu = Math.round(v * 1e6);
  if (!(mu > 0)) return null;
  // the venue's posted input price (given, or read off the row) is the ceiling: a cached price is
  // never above the fresh input
  let input = inputMu;
  if (input === null || input === undefined) {
    const p = venuePrices(row)[venue];
    input = p ? p.input_mu : null;
  }
  if (input !== null && input !== undefined && mu > input) return null;
  return round6(mu / 1e6);
}

/** One venue's cost for the workload. Pure. A venue that does not list the model (or a free row)
 *  returns listed:false with every price and cost null and note 'not listed' — never $0. */
export function costVenue(venue, row, wl, a) {
  const label = labelOf(venue);
  const antNote = venue === 'antseed'
    ? 'AntSeed is seller asks: the cheapest paid trusted listing for the model at the snapshot read — one seller\'s ask, not a posted list price'
    : null;
  const prices = venuePrices(row);
  const p = prices[venue];
  const days = v37DaysOf(a);
  const pricing = venue === 'antseed' ? 'ask' : 'posted_list';
  if (!p) {
    return {
      venue, label, listed: false, rank: null, pricing, cheapest: false,
      input_usd_per_1m: null, output_usd_per_1m: null,
      input: null, output: null,
      cached_input_usd_per_1m: null, cached_input_price: null,
      cached_input_published: false, cache_rate_available: false,
      cache_rate_note: 'not listed: the venue posts no price for this model on the stored day',
      input_basis: null,
      input_cost_daily_usd: null, output_cost_daily_usd: null,
      daily_usd: null, monthly_usd: null, total_usd: null, days,
      reason: 'not listed',
      tied_with: [], saving_vs_priciest_monthly_usd: null, saving_vs_priciest_pct: null,
      note: antNote ? `not listed — ${antNote}` : 'not listed',
    };
  }
  const input = p.input_mu / 1e6;
  const output = p.output_mu / 1e6;
  const cached = cachedInputFor(row, venue, p.input_mu);
  const cachedMu = cached === null ? null : Math.round(cached * 1e6);
  const useCache = cached !== null && a.cache_hit > 0;
  const inputUnits = useCache
    ? wl.raw.fresh_tokens * p.input_mu + wl.raw.cached_tokens * cachedMu
    : wl.raw.tokens_in_per_day * p.input_mu;
  const outputUnits = wl.raw.tokens_out_per_day * p.output_mu;
  const inputDaily = inputUnits / 1e12;
  const outputDaily = outputUnits / 1e12;
  const daily = inputDaily + outputDaily;
  const cacheNote = cached !== null
    ? null
    : (a.cache_hit > 0
      ? `no cached-input price is published for this venue on the stored day: cache_hit ${a.cache_hit} bills every input token at the posted input price (no assumed discount)`
      : 'no cached-input price is published for this venue on the stored day');
  return {
    venue, label, listed: true, rank: null, pricing, cheapest: false,
    input_usd_per_1m: round6(input),
    output_usd_per_1m: round6(output),
    input: round6(input),
    output: round6(output),
    cached_input_usd_per_1m: cached,
    cached_input_price: cached,
    cached_input_published: cached !== null,
    cache_rate_available: cached !== null,
    cache_rate_note: cacheNote,
    input_basis: useCache ? 'cached' : 'list',
    input_cost_daily_usd: money6(inputDaily),
    output_cost_daily_usd: money6(outputDaily),
    daily_usd: money6(daily),
    monthly_usd: money6(daily * COST_DAYS),
    total_usd: money6(daily * days),
    days,
    tied_with: [],
    saving_vs_priciest_monthly_usd: null,
    saving_vs_priciest_pct: null,
    ...(antNote ? { note: antNote } : {}),
  };
}

/** A few slugs the stored snapshot knows, for an unknown-model hint. Pure. */
export function knownSlugs(rows, n = 6) {
  const out = [];
  const seen = new Set();
  const add = (slug) => {
    const s = String(slug ?? '').trim();
    if (!s || seen.has(s) || out.length >= n) return;
    seen.add(s);
    out.push(s);
  };
  try {
    const { basket } = selectBasket(rows, { minVenues: 1 });
    for (const m of basket) add(m.slug);
  } catch { /* fall through to raw rows */ }
  for (const r of Array.isArray(rows) ? rows : []) {
    if (out.length >= n) break;
    if (r && typeof r === 'object') add(r.s);
  }
  return out;
}

/** Resolve a model slug against the stored snapshot rows: the row, its slug, key and the name to
 *  show (the popular basket's name when the slug is a basket model, else the slug). Pure. */
export function resolveCostModel(rows, raw) {
  const q = String(raw ?? '').trim();
  if (!q) return null;
  const list = Array.isArray(rows) ? rows : [];
  const key = compactKey(q);
  const byKey = rowsByKey(list);
  let row = byKey.get(key) ?? null;
  if (!row) {
    const lower = q.toLowerCase();
    row = list.find((r) => r && typeof r === 'object' && String(r.s ?? '').toLowerCase() === lower) ?? null;
  }
  if (!row) {
    for (const entry of POPULAR_BASKET) {
      const names = [entry.name, ...(Array.isArray(entry.slugs) ? entry.slugs : [])];
      if (!names.some((n) => compactKey(n) === key)) continue;
      for (const slug of names) {
        const hit = byKey.get(compactKey(slug));
        if (hit) { row = hit; break; }
      }
      if (row) break;
    }
  }
  if (!row) return null;
  const slug = String(row.s ?? q);
  const basketEntry = POPULAR_BASKET.find((e) => [e.name, ...(Array.isArray(e.slugs) ? e.slugs : [])]
    .some((n) => compactKey(n) === compactKey(slug) || compactKey(n) === key));
  return { row, slug, key: row.k ?? compactKey(slug), name: basketEntry?.name ?? slug };
}

/** Rank the venue entries: listed venues cheapest -> most expensive by monthly_usd (board order
 *  keeps an exact tie), ties share a rank and are counted, unlisted venues last with rank null.
 *  Fills tied_with, saving_vs_priciest_* and returns { venues, ranking, cheapest, priciest, saving }.
 *  Pure. Mutates the venue entries it is given (they are freshly built by costVenue). */
export function rankCostVenues(entries) {
  const listed = entries.filter((v) => v.listed);
  const unlisted = entries.filter((v) => !v.listed);
  listed.sort((x, y) => (x.monthly_usd - y.monthly_usd) || (COST_VENUES.indexOf(x.venue) - COST_VENUES.indexOf(y.venue)));
  let rank = 0;
  let prev = null;
  for (const v of listed) {
    if (prev === null || Math.abs(v.monthly_usd - prev) > 1e-9) rank += 1;
    v.rank = rank;
    prev = v.monthly_usd;
  }
  // ties counted: every venue at the same monthly_usd as this one (to 1e-9) is in its tied_with
  for (const v of listed) {
    v.tied_with = listed.filter((o) => o !== v && Math.abs(o.monthly_usd - v.monthly_usd) <= 1e-9).map((o) => o.venue);
  }
  const priciestUsd = listed.length ? listed[listed.length - 1].monthly_usd : null;
  for (const v of listed) {
    const save = priciestUsd - v.monthly_usd;
    v.saving_vs_priciest_monthly_usd = money6(save);
    v.saving_vs_priciest_pct = priciestUsd > 0 ? round1((save / priciestUsd) * 100) : null;
  }
  const cheapGroup = listed.filter((v) => v.rank === 1);
  const maxRank = listed.length ? listed[listed.length - 1].rank : 0;
  const priceGroup = listed.filter((v) => v.rank === maxRank);
  // v37: the per-venue cheapest flag (true for every venue tied at rank 1), and the priced-venue
  // objects carry the flat v37 fields too (pricing: posted_list | ask, total_usd for `days`).
  for (const v of entries) v.cheapest = v.listed === true && v.rank === 1;
  const flat = (v) => ({
    venue: v.venue,
    label: v.label,
    pricing: v.pricing,
    monthly_usd: v.monthly_usd,
    daily_usd: v.daily_usd,
    total_usd: v.total_usd ?? null,
    tied: undefined,
    tied_with: undefined,
  });
  const cheapest = cheapGroup.length
    ? {
      ...flat(cheapGroup[0]),
      tied: cheapGroup.length > 1,
      tied_with: cheapGroup.slice(1).map((v) => v.venue),
    }
    : null;
  const priciest = priceGroup.length
    ? {
      ...flat(priceGroup[0]),
      tied: priceGroup.length > 1,
      tied_with: priceGroup.slice(1).map((v) => v.venue),
    }
    : null;
  let saving;
  if (listed.length >= 2) {
    const saveUsd = money6(priciest.monthly_usd - cheapest.monthly_usd);
    saving = {
      monthly_usd: saveUsd,
      pct: priciest.monthly_usd > 0 ? round1((saveUsd / priciest.monthly_usd) * 100) : null,
      vs: { cheapest: cheapest.venue, priciest: priciest.venue },
      basis: 'saving.monthly_usd = priciest.monthly_usd - cheapest.monthly_usd; saving.pct = that saving as a share of the priciest venue\'s monthly bill',
    };
  } else if (listed.length === 1) {
    saving = { monthly_usd: null, pct: null, reason: 'only one venue lists this model on the stored day: there is no pricier venue to compare against' };
  } else {
    saving = { monthly_usd: null, pct: null, reason: 'no venue lists a posted price for this model on the stored day' };
  }
  return { venues: [...listed, ...unlisted], ranking: listed.map((v) => v.venue), cheapest, priciest, saving };
}

/** The whole cost estimate from the stored day snapshots (oldest first). Returns the payload or
 *  { error, status, extra? } — 400 for a missing model / bad number / unknown model (with the
 *  known slugs as a hint), 503 when no snapshot is stored, 404 for a pinned day that is not stored.
 *  Never zeros. */
export function costEstimate(snapshots, { model, calls_per_day, tokens_in_per_call, tokens_out_per_call, tokens_in, tokens_out, cache_hit, days = null, day = null, origin = '', generatedAt = null } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const parsed = parseCostV37Args({ model, calls_per_day, tokens_in_per_call, tokens_out_per_call, tokens_in, tokens_out, cache_hit, days, day });
  if (parsed.err) return { error: parsed.err, status: 400, extra: parsed.extra ?? null };
  const a = parsed.ok;
  const snapsByDay = (Array.isArray(snapshots) ? snapshots : [])
    .filter((s) => s && typeof s.day === 'string' && Array.isArray(s.rows))
    .slice()
    .sort(byDay);
  if (!snapsByDay.length) {
    return { error: 'no snapshot: the cost estimate is computed from the stored daily snapshots and no day snapshot is stored', status: 503 };
  }
  let idx = snapsByDay.length - 1;
  if (a.day) {
    idx = snapsByDay.findIndex((s) => s.day === a.day);
    if (idx < 0) {
      return {
        error: `no stored snapshot for day ${a.day}: the cost estimate is computed from stored snapshots only`,
        status: 404,
        extra: { available: snapsByDay.slice(-10).map((s) => ({ day: s.day, read_at: s.fetched_at ?? null })) },
      };
    }
  }
  const cur = snapsByDay[idx];
  const found = resolveCostModel(cur.rows, a.model);
  if (!found) {
    const known = knownSlugs(cur.rows);
    return {
      error: `no model matches "${String(a.model).slice(0, 60)}" in the stored snapshot of ${cur.day}`,
      status: 400,
      extra: {
        hint: 'pass a model slug the stored snapshot lists',
        known_slugs: known,
        example: `/api/cost?model=${encodeURIComponent(known[0] ?? 'gemini-4-carbon')}`,
      },
    };
  }
  const wl = costWorkload(a);
  const entries = COST_VENUES.map((v) => costVenue(v, found.row, wl, a));
  const ranked = rankCostVenues(entries);
  const snapshot = leaderboardSnapshotBlock(cur, { origin: base });
  const qs = [];
  if (a.cache_hit !== COST_DEFAULTS.cache_hit) qs.push(`cache_hit=${a.cache_hit}`);
  if (a.calls_per_day !== COST_DEFAULTS.calls_per_day) qs.push(`calls_per_day=${a.calls_per_day}`);
  if (a.tokens_in_per_call !== COST_DEFAULTS.tokens_in_per_call) qs.push(`tokens_in=${a.tokens_in_per_call}`);
  if (a.tokens_out_per_call !== COST_DEFAULTS.tokens_out_per_call) qs.push(`tokens_out=${a.tokens_out_per_call}`);
  if (a.days !== COST_V37_DAYS_DEFAULT) qs.push(`days=${a.days}`);
  if (a.day) qs.push(`day=${a.day}`);
  const q = qs.length ? `?${qs.join('&')}` : '';
  const withCache = ranked.venues.filter((v) => v.cached_input_published).map((v) => v.venue);
  const freeRow = found.row.f === 1;
  // v37: the cheapest POSTED LIST venue (AntSeed is an ask and is excluded), the most expensive
  // priced venue, savings_percent and the DIEM stake the cheapest daily bill needs.
  const postedListed = ranked.venues.filter((v) => v.listed && v.pricing === 'posted_list');
  const cheapestPosted = postedListed.length ? postedListed[0] : null;
  const cheapest_posted_list = cheapestPosted
    ? {
      venue: cheapestPosted.venue,
      label: cheapestPosted.label,
      pricing: 'posted_list',
      daily_usd: cheapestPosted.daily_usd,
      monthly_usd: cheapestPosted.monthly_usd,
      total_usd: cheapestPosted.total_usd,
      tied_with: cheapestPosted.tied_with ?? [],
      excludes: 'AntSeed (its row is a seller ask, not a posted list price)',
    }
    : {
      venue: null, label: null, pricing: 'posted_list', daily_usd: null, monthly_usd: null, total_usd: null,
      tied_with: [],
      reason: 'no posted-list venue (Venice, OpenRouter, DeepInfra, Surplus) lists this model on the stored day',
    };
  const most_expensive = ranked.priciest
    ? {
      venue: ranked.priciest.venue,
      label: ranked.priciest.label,
      pricing: ranked.priciest.pricing,
      daily_usd: ranked.priciest.daily_usd,
      monthly_usd: ranked.priciest.monthly_usd,
      total_usd: ranked.priciest.total_usd,
      tied: ranked.priciest.tied,
      tied_with: ranked.priciest.tied_with,
    }
    : null;
  const savings_percent = ranked.saving?.pct ?? null;
  const diem_to_stake_per_day = ranked.cheapest ? ceilStake(ranked.cheapest.daily_usd) : null;
  const payload = {
    generated_at: generatedAt ?? new Date().toISOString(),
    day: cur.day,
    read_at: cur.fetched_at ?? null,
    snapshot_url: snapshot.snapshot_url,
    pinned: Boolean(a.day),
    // v37: the documented contract — slug, the arguments echoed with their defaults, the pinned
    // snapshot block, the horizon, and the pricing rule.
    slug: found.slug,
    params: {
      model: found.slug,
      requested_model: a.model,
      calls_per_day: a.calls_per_day,
      tokens_in: a.tokens_in_per_call,
      tokens_out: a.tokens_out_per_call,
      tokens_in_per_call: a.tokens_in_per_call,
      tokens_out_per_call: a.tokens_out_per_call,
      cache_hit: a.cache_hit,
      days: a.days,
      day: a.day,
    },
    snapshot: {
      day: cur.day,
      read_at: cur.fetched_at ?? null,
      snapshot_url: snapshot.snapshot_url,
      pinned: Boolean(a.day),
    },
    days: a.days,
    assumptions_list: [...COST_ASSUMPTIONS_LIST, `days ${a.days}: total_usd = daily_usd x ${a.days}; monthly_usd stays daily_usd x 30`],
    pricing_rule: COST_PRICING_RULE,
    cheapest_posted_list,
    most_expensive,
    savings_percent,
    diem_to_stake_per_day,
    diem: {
      rule: COST_PRICING_RULE.diem,
      per_day: diem_to_stake_per_day,
      basis: ranked.cheapest ? { venue: ranked.cheapest.venue, daily_usd: ranked.cheapest.daily_usd } : null,
      note: diem_to_stake_per_day === null
        ? 'no venue prices this model on the stored day, so there is no daily bill to stake against'
        : `about ${diem_to_stake_per_day} staked DIEM covers the cheapest venue's daily bill of ${ranked.cheapest.daily_usd} USD (ceil of the daily cost; 1 staked DIEM buys about $1 a day of inference credit)`,
    },
    model: {
      slug: found.slug,
      name: found.name,
      key: found.key,
      model_page_url: `${base}/m/${encodeURIComponent(found.slug)}`,
      card_url: `${base}/card/cost/${encodeURIComponent(found.slug)}.png${q}`,
      card_svg_url: `${base}/card/cost/${encodeURIComponent(found.slug)}.svg${q}`,
      price_card_url: `${base}/card/model/${encodeURIComponent(found.slug)}.png`,
    },
    free_listing: freeRow,
    workload: wl.display,
    assumptions: COST_ASSUMPTIONS,
    venues: ranked.venues,
    ranking: ranked.ranking,
    venues_listed: ranked.ranking.length,
    cheapest: ranked.cheapest,
    priciest: ranked.priciest,
    saving: ranked.saving,
    cache: {
      hit: a.cache_hit,
      venues_with_cached_price: withCache,
      venues_without_cached_price: COST_VENUES.filter((v) => !withCache.includes(v)),
      cached_input_keys: COST_CACHE_KEYS,
      note: 'cached_input_usd_per_1m is the cached-input price the venue\'s posted list publishes, read from the stored snapshot row (Venice vc, OpenRouter oc, DeepInfra dc). AntSeed and Surplus publish none on the stored row, so they are priced on list input (input_basis "list"). A snapshot stored before v35 recorded no cached-input price: every venue then reads cached_input null and input_basis "list" — never $0.',
    },
    basis: COST_BASIS,
    note: COST_NOTE,
  };
  return payload;
}

// ── the page: GET /cost (mobile-first, self-contained: one embedded JSON blob + inline JS) ──
const COST_CSS = `<style>
.cf-form{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:10px 0 2px}
.cf-form label{display:block;font-size:11.5px;color:var(--dim);text-transform:uppercase;letter-spacing:.07em;font-weight:700;margin-bottom:4px}
.cf-form input,.cf-form select{width:100%;box-sizing:border-box;background:var(--panel2);border:1px solid var(--line);color:var(--txt);border-radius:10px;padding:9px 10px;font-size:14px;font-variant-numeric:tabular-nums}
.cf-form .full{grid-column:1 / -1}
.cf-table td,.cf-table th{font-variant-numeric:tabular-nums}
.cf-cheap{background:color-mix(in srgb,var(--accent) 12%,transparent);font-weight:600}
.cf-num{font-family:var(--mono);font-size:12.5px}
.cf-muted{color:var(--dim2)}
.cf-big{font-weight:700}
@media(min-width:620px){.cf-form{grid-template-columns:repeat(4,1fr)}.cf-form .full{grid-column:span 2}}
</style>`;

/** The data the /cost page embeds: the stored snapshot's popular-basket models with each venue's
 *  posted list price and published cached-input price (null when none — never 0). Pure. */
export function costPageData(snapshot) {
  const rows = Array.isArray(snapshot?.rows) ? snapshot.rows : [];
  const { basket } = selectBasket(rows, { minVenues: 1 });
  const byKey = rowsByKey(rows);
  const models = [];
  for (const m of basket) {
    const row = byKey.get(m.key);
    if (!row) continue;
    const prices = venuePrices(row);
    const venues = {};
    for (const v of COST_VENUES) {
      const p = prices[v];
      if (!p) { venues[v] = null; continue; }
      venues[v] = {
        input: round6(p.input_mu / 1e6),
        output: round6(p.output_mu / 1e6),
        cached_input: cachedInputFor(row, v, p.input_mu),
      };
    }
    models.push({ slug: m.slug, name: m.name, venues });
  }
  return {
    day: snapshot?.day ?? null,
    read_at: snapshot?.fetched_at ?? null,
    days: COST_DAYS,
    venues: COST_VENUES,
    labels: COST_VENUE_LABELS,
    defaults: COST_DEFAULTS,
    models,
  };
}

const usd = (n) => {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  const abs = Math.abs(v);
  if (abs === 0) return '$0.00';
  if (abs >= 1) return `$${v.toFixed(2)}`;
  if (abs >= 0.01) return `$${v.toFixed(4)}`;
  return `$${Number(v.toPrecision(3))}`;
};

/** The server-rendered rows of the cost table for one payload (the page's no-JS view and the
 *  default the inline script replaces). Pure. */
export function costRowsHtml(payload) {
  return (payload.venues ?? []).map((v) => {
    if (!v.listed) {
      return `<tr><td class="left cf-muted">—</td><td class="left"><span class="pill ${v.venue === 'venice' ? 'v' : v.venue === 'openrouter' ? 'o' : v.venue === 'antseed' ? 'a' : v.venue === 'deepinfra' ? 'd' : 's'}">${esc(v.venue)}</span></td><td class="cf-muted" colspan="6">not listed</td></tr>`;
    }
    const cheap = payload.cheapest && v.venue === payload.cheapest.venue && v.rank === 1;
    const tie = v.tied_with && v.tied_with.length ? ` (tied with ${esc(v.tied_with.join(', '))})` : '';
    const bill = v.total_usd === undefined || v.total_usd === null ? v.monthly_usd : v.total_usd;
    return `<tr class="${cheap ? 'cf-cheap' : ''}"><td class="left cf-num">${esc(String(v.rank ?? '—'))}</td><td class="left"><span class="pill ${v.venue === 'venice' ? 'v' : v.venue === 'openrouter' ? 'o' : v.venue === 'antseed' ? 'a' : v.venue === 'deepinfra' ? 'd' : 's'}">${esc(v.venue)}</span>${cheap ? ' <b>cheapest</b>' : ''}${tie}</td><td class="cf-num">${esc(p1m(v.input_usd_per_1m))}</td><td class="cf-num">${esc(p1m(v.output_usd_per_1m))}</td><td class="cf-num">${esc(v.cached_input_usd_per_1m === null ? 'not published' : p1m(v.cached_input_usd_per_1m))}</td><td class="left cf-num">${esc(v.input_basis)}</td><td class="cf-num">${esc(usd(v.daily_usd))}</td><td class="cf-num cf-big">${esc(usd(bill))}</td></tr>`;
  }).join('\n');
}

/** The inline script: recomputes the same arithmetic from the embedded JSON blob (no fetch, no
 *  external script). Renders the table, the summary line and the card / API links. */
export const COST_PAGE_SCRIPT = `<script>
(function(){
  var el = document.getElementById('cost-data'); if (!el) return;
  var DATA; try { DATA = JSON.parse(el.textContent); } catch (e) { return; }
  if (!DATA || !DATA.models || !DATA.models.length) return;
  var VENUES = DATA.venues, LABELS = DATA.labels, DAYS = DATA.days || 30;
  var sel = document.getElementById('cost-model');
  var callsEl = document.getElementById('cost-calls');
  var inEl = document.getElementById('cost-in');
  var outEl = document.getElementById('cost-out');
  var hitEl = document.getElementById('cost-hit');
  var daysEl = document.getElementById('cost-days');
  var totalHead = document.getElementById('cost-total-head');
  var diemEl = document.getElementById('cost-diem');
  var tbody = document.getElementById('cost-tbody');
  var sum = document.getElementById('cost-summary');
  var card = document.getElementById('cost-card-link');
  var api = document.getElementById('cost-api-link');
  var cacheNote = document.getElementById('cost-cache-note');
  function num(v, d) { var n = parseFloat(v); return isFinite(n) ? n : d; }
  function r6(n) { return Math.round(n * 1e6) / 1e6; }
  function money(n) {
    if (n === null || n === undefined || !isFinite(n)) return '—';
    if (n === 0) return '$0.00';
    var a = Math.abs(n);
    if (a >= 1) return '$' + n.toFixed(2);
    if (a >= 0.01) return '$' + n.toFixed(4);
    return '$' + Number(n.toPrecision(3));
  }
  function p1m(n) {
    if (n === null || n === undefined || !isFinite(n)) return '—';
    var a = Math.abs(n), d = a === 0 ? 2 : a < 0.01 ? 5 : a < 1 ? 4 : 2;
    var s = n.toFixed(d);
    if (s.indexOf('.') >= 0) s = s.replace(/(\\.\\d\\d\\d*?)0+$/, '$1');
    return '$' + s;
  }
  function pill(v) { var c = v === 'venice' ? 'v' : v === 'openrouter' ? 'o' : v === 'antseed' ? 'a' : v === 'deepinfra' ? 'd' : 's'; return '<span class="pill ' + c + '">' + (LABELS[v] || v) + '</span>'; }
  function esc(s) { return String(s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
  function compute(model, calls, tin, tout, hit, days) {
    var inDay = calls * tin, outDay = calls * tout;
    var cachedTok = inDay * hit, freshTok = inDay - cachedTok;
    var out = [];
    for (var i = 0; i < VENUES.length; i++) {
      var v = VENUES[i], p = model.venues[v];
      if (!p) { out.push({ venue: v, listed: false }); continue; }
      var useCache = p.cached_input !== null && p.cached_input !== undefined && hit > 0;
      var inCost = (useCache ? (freshTok * p.input + cachedTok * p.cached_input) : (inDay * p.input)) / 1e6;
      var outCost = (outDay * p.output) / 1e6;
      var daily = inCost + outCost;
      out.push({ venue: v, listed: true, input: p.input, output: p.output, cached: p.cached_input === undefined ? null : p.cached_input,
        basis: useCache ? 'cached' : 'list', daily: r6(daily), monthly: r6(daily * days) });
    }
    var listed = out.filter(function (x) { return x.listed; });
    listed.sort(function (a, b) { return (a.monthly - b.monthly) || (VENUES.indexOf(a.venue) - VENUES.indexOf(b.venue)); });
    var rank = 0, prev = null;
    for (var k = 0; k < listed.length; k++) {
      if (prev === null || Math.abs(listed[k].monthly - prev) > 1e-9) rank++;
      listed[k].rank = rank; prev = listed[k].monthly;
    }
    for (var j = 0; j < listed.length; j++) {
      listed[j].tied = listed.filter(function (o) { return o !== listed[j] && Math.abs(o.monthly - listed[j].monthly) <= 1e-9; }).map(function (o) { return o.venue; });
    }
    var unlisted = out.filter(function (x) { return !x.listed; });
    var all = listed.concat(unlisted);
    var maxR = listed.length ? listed[listed.length - 1].rank : 0;
    var cheap = listed.filter(function (x) { return x.rank === 1; });
    var pricey = listed.filter(function (x) { return x.rank === maxR; });
    return { rows: all, listed: listed, cheap: cheap, pricey: pricey };
  }
  function render() {
    var slug = sel ? sel.value : DATA.models[0].slug;
    var model = null;
    for (var i = 0; i < DATA.models.length; i++) if (DATA.models[i].slug === slug) model = DATA.models[i];
    if (!model) model = DATA.models[0];
    var calls = Math.max(0, num(callsEl && callsEl.value, DATA.defaults.calls_per_day));
    var tin = Math.max(0, num(inEl && inEl.value, DATA.defaults.tokens_in_per_call));
    var tout = Math.max(0, num(outEl && outEl.value, DATA.defaults.tokens_out_per_call));
    var hit = Math.min(1, Math.max(0, num(hitEl && hitEl.value, DATA.defaults.cache_hit)));
    var days = Math.min(365, Math.max(1, Math.round(num(daysEl && daysEl.value, DATA.days || 30))));
    var per = days === 30 ? 'a month' : 'for ' + days + ' days';
    var res = compute(model, calls, tin, tout, hit, days);
    var cheapVenue = res.cheap.length ? res.cheap[0].venue : null;
    if (totalHead) totalHead.textContent = 'total (' + days + 'd)';
    var html = '';
    for (var r = 0; r < res.rows.length; r++) {
      var v = res.rows[r];
      if (!v.listed) {
        html += '<tr><td class="left cf-muted">—</td><td class="left">' + pill(v.venue) + '</td><td class="cf-muted" colspan="6">not listed</td></tr>';
        continue;
      }
      var isCheap = v.venue === cheapVenue && v.rank === 1;
      var tie = v.tied && v.tied.length ? ' (tied with ' + esc(v.tied.join(', ')) + ')' : '';
      html += '<tr class="' + (isCheap ? 'cf-cheap' : '') + '"><td class="left cf-num">' + v.rank + '</td><td class="left">' + pill(v.venue) + (isCheap ? ' <b>cheapest</b>' : '') + tie + '</td><td class="cf-num">' + p1m(v.input) + '</td><td class="cf-num">' + p1m(v.output) + '</td><td class="cf-num">' + (v.cached === null ? 'not published' : p1m(v.cached)) + '</td><td class="left cf-num">' + v.basis + '</td><td class="cf-num">' + money(v.daily) + '</td><td class="cf-num cf-big">' + money(v.monthly) + '</td></tr>';
    }
    if (tbody) tbody.innerHTML = html;
    if (sum) {
      if (!res.cheap.length) sum.textContent = 'No venue lists a posted price for this model on the stored day.';
      else if (!res.pricey.length || res.listed.length < 2) sum.textContent = 'Cheapest: ' + LABELS[res.cheap[0].venue] + ' ' + money(res.cheap[0].monthly) + ' ' + per + '. Only one venue lists this model on the stored day, so there is no pricier venue to compare against.';
      else {
        var c = res.cheap[0], p = res.pricey[0];
        var save = r6(p.monthly - c.monthly);
        var pct = p.monthly > 0 ? Math.round((save / p.monthly) * 1000) / 10 : null;
        sum.textContent = 'Cheapest: ' + LABELS[c.venue] + ' ' + money(c.monthly) + ' ' + per + (res.cheap.length > 1 ? ' (tied with ' + res.cheap.slice(1).map(function (x) { return LABELS[x.venue]; }).join(', ') + ')' : '') + '. Saves ' + money(save) + ' ' + per + ' (' + (pct === null ? '—' : pct + '%') + ') against ' + LABELS[p.venue] + ' at ' + money(p.monthly) + '.';
      }
    }
    if (diemEl) {
      if (!res.cheap.length) diemEl.textContent = 'No venue prices this model on the stored day, so there is no daily bill to stake against.';
      else {
        var cd = res.cheap[0].daily;
        var stake = Math.max(1, Math.ceil(cd - 1e-9));
        diemEl.textContent = 'About ' + stake + ' staked DIEM covers the cheapest venue\\'s daily bill of ' + money(cd) + ' (ceil of the daily cost; 1 staked DIEM buys about $1 a day of inference credit).';
      }
    }
    var q = [];
    if (hit !== DATA.defaults.cache_hit) q.push('cache_hit=' + hit);
    if (calls !== DATA.defaults.calls_per_day) q.push('calls_per_day=' + calls);
    if (tin !== DATA.defaults.tokens_in_per_call) q.push('tokens_in=' + tin);
    if (tout !== DATA.defaults.tokens_out_per_call) q.push('tokens_out=' + tout);
    if (days !== (DATA.days || 30)) q.push('days=' + days);
    var qs = q.length ? '?' + q.join('&') : '';
    if (card) card.href = '/card/cost/' + encodeURIComponent(model.slug) + '.png' + qs;
    if (api) api.href = '/api/cost?model=' + encodeURIComponent(model.slug) + (q.length ? '&' + q.join('&') : '');
    if (cacheNote) {
      var withC = [];
      for (var m = 0; m < VENUES.length; m++) { var pv = model.venues[VENUES[m]]; if (pv && pv.cached_input !== null && pv.cached_input !== undefined) withC.push(LABELS[VENUES[m]] + ' ' + p1m(pv.cached_input)); }
      cacheNote.textContent = withC.length
        ? 'Cached-input price published on this stored day: ' + withC.join(', ') + ' per 1M tokens. AntSeed and Surplus publish none, so they are priced on list input.'
        : 'No cached-input price is recorded for this model on the stored day, so every venue is priced on its list input price.';
    }
  }
  var inputs = [sel, callsEl, inEl, outEl, hitEl, daysEl];
  for (var i = 0; i < inputs.length; i++) if (inputs[i]) { inputs[i].addEventListener('input', render); inputs[i].addEventListener('change', render); }
  render();
})();
</script>`;

/** GET /cost — the mobile-first cost estimator page. `cost` is the default model's costEstimate
 *  payload (or an { error } object: the page then renders the unavailable panel, never zeros);
 *  `data` is costPageData(snapshot) for the embedded JSON blob. Pure. */
export function costPageHtml({ cost = null, data = null, model = null, origin = '', fetchedAt = null } = {}) {
  const err = cost && cost.error ? String(cost.error) : (!cost ? 'no cost estimate on this read' : null);
  const when = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 16) : '—');
  const d = data && Array.isArray(data.models) && data.models.length ? data : null;
  const sel = model && d && d.models.some((m) => m.slug === model) ? model : (d ? d.models[0].slug : null);
  // v37: the horizon (days) and how the page words a bill: "a month" at 30 days, else "for N days".
  const cdays = Number.isFinite(Number(cost?.days)) && Number(cost?.days) >= 1 ? Math.min(COST_V37_DAYS_MAX, Math.round(Number(cost.days))) : COST_V37_DAYS_DEFAULT;
  const per = cdays === 30 ? 'a month' : `for ${cdays} days`;
  const blob = d ? JSON.stringify(d).replace(/</g, '\\u003c') : '{}';
  const body = err
    ? `<main class="wrap"><header class="pagehead"><h1>What a model costs to run, <em>cache included.</em></h1>
<p class="sub">Pick a model, a workload and the share of input tokens served from cache: the estimator prices every venue from the board's stored day snapshot, cheapest first.</p></header>
<section class="panel" id="unavailable"><p><span class="pill bad">unavailable</span> <span class="tiny muted">${esc(err)} — a cost estimate with no stored snapshot is unavailable, never a table of zeros.</span></p></section></main>`
    : `<main class="wrap">
<header class="pagehead">
  <h1>What a model costs to run, <em>cache included.</em></h1>
  <p class="sub">Calls per day, tokens in and out per call, and the share of input tokens served from cache: every venue priced from the board's stored day snapshot (${esc(cost.day)}), cheapest first. Posted list prices only — the Surplus live spot ask is never used, and AntSeed is one seller's ask.</p>
  <p class="tiny muted" id="cost-stamp">Read at ${esc(when(cost.read_at))} UTC · snapshot <a href="/api/prices?snapshot=${esc(cost.day)}" class="mono">/api/prices?snapshot=${esc(cost.day)}</a> · JSON <a href="/api/cost?model=${esc(sel ?? '')}" class="mono" id="cost-api-link">/api/cost?model=${esc(sel ?? '')}</a> · MCP tool <span class="mono">cost_to_run</span></p>
</header>
<section class="panel" id="workload">
  <h2 style="margin-top:0">The workload</h2>
  <div class="cf-form">
    <div class="full"><label for="cost-model">Model</label><select id="cost-model">${d.models.map((m) => `<option value="${esc(m.slug)}"${m.slug === sel ? ' selected' : ''}>${esc(m.name)}</option>`).join('')}</select></div>
    <div><label for="cost-calls">Calls / day</label><input id="cost-calls" type="number" min="1" step="1" value="${esc(String(cost.workload.calls_per_day))}" inputmode="numeric"></div>
    <div><label for="cost-in">Tokens in / call</label><input id="cost-in" type="number" min="0" step="100" value="${esc(String(cost.workload.tokens_in_per_call))}" inputmode="numeric"></div>
    <div><label for="cost-out">Tokens out / call</label><input id="cost-out" type="number" min="0" step="100" value="${esc(String(cost.workload.tokens_out_per_call))}" inputmode="numeric"></div>
    <div><label for="cost-hit">Cache hit (0–1)</label><input id="cost-hit" type="number" min="0" max="1" step="0.05" value="${esc(String(cost.workload.cache_hit))}" inputmode="decimal"></div>
    <div><label for="cost-days">Days</label><input id="cost-days" type="number" min="1" max="365" step="1" value="${esc(String(cost.days ?? COST_V37_DAYS_DEFAULT))}" inputmode="numeric"></div>
  </div>
  <p class="tiny muted" id="cost-cache-note">${esc((cost.cache?.venues_with_cached_price ?? []).length
    ? `Cached-input price published on this stored day: ${(cost.cache.venues_with_cached_price ?? []).map((v) => `${COST_VENUE_LABELS[v] ?? v} ${p1m((cost.venues.find((x) => x.venue === v) ?? {}).cached_input_usd_per_1m)}`).join(', ')} per 1M tokens. AntSeed and Surplus publish none, so they are priced on list input.`
    : 'No cached-input price is recorded for this model on the stored day, so every venue is priced on its list input price.')}</p>
</section>
<section class="panel" id="result">
  <h2 style="margin-top:0">The bill, cheapest first <span class="tiny muted">— ${esc(String(cost.days ?? 30))} days, USD</span></h2>
  <p class="sub" id="cost-summary">${esc(cost.cheapest
    ? (cost.venues_listed < 2
      ? `Cheapest: ${cost.cheapest.label} ${usd(cost.cheapest.monthly_usd)} ${per}. Only one venue lists this model on the stored day, so there is no pricier venue to compare against.`
      : `Cheapest: ${cost.cheapest.label} ${usd(cost.cheapest.monthly_usd)} ${per}${cost.cheapest.tied ? ` (tied with ${cost.cheapest.tied_with.map((v) => COST_VENUE_LABELS[v] ?? v).join(', ')})` : ''}. Saves ${usd(cost.saving?.monthly_usd)} ${per} (${cost.saving?.pct === null || cost.saving?.pct === undefined ? '—' : `${cost.saving.pct}%`}) against ${cost.priciest?.label ?? '—'} at ${usd(cost.priciest?.monthly_usd)}.`)
    : 'No venue lists a posted price for this model on the stored day.')}</p>
  <p class="sub" id="cost-diem">${esc(cost.diem?.note ?? 'no venue prices this model on the stored day, so there is no daily bill to stake against')}</p>
  <div class="scroll"><table class="cf-table" id="cost-table"><thead><tr><th>#</th><th class="left">venue</th><th>in / 1M</th><th>out / 1M</th><th>cached in</th><th class="left">input basis</th><th>daily</th><th id="cost-total-head">total (${esc(String(cdays))}d)</th></tr></thead>
<tbody id="cost-tbody">
${costRowsHtml(cost)}
</tbody></table></div>
  <p class="tiny muted">Prices are the board's posted list prices for the stored day: Venice, OpenRouter, DeepInfra, Surplus's reference list (its lowest provider, falling back to reference) and AntSeed's cheapest paid trusted listing — <b>AntSeed is one seller's ask</b>, not a posted list price. A venue that does not list the model is "not listed" (null, never $0). A cached-input price is applied to <span class="mono">cache_hit</span> of the input tokens only where the venue publishes one (Venice, OpenRouter, DeepInfra); otherwise every input token is priced at the list input price.</p>
  <p class="tiny muted">Picture of this estimate (drawn in code, 1200×630 PNG): <a href="/card/cost/${esc(cost.model.slug)}.png" id="cost-card-link" class="mono">/card/cost/${esc(cost.model.slug)}.png</a> · model page <a href="/m/${esc(cost.model.slug)}" class="mono">/m/${esc(cost.model.slug)}</a> · price card <a href="/card/model/${esc(cost.model.slug)}.png" class="mono">/card/model/${esc(cost.model.slug)}.png</a></p>
</section>
<section class="panel" id="rule">
  <h2 style="margin-top:0">How the estimate is computed</h2>
  <p class="tiny muted">${esc(COST_ASSUMPTIONS.formula)}.</p>
  <p class="tiny muted">${esc(COST_BASIS.cached_input)}. ${esc(COST_BASIS.input_basis)}.</p>
  <p class="tiny muted">${esc(COST_BASIS.ties)}. ${esc(COST_BASIS.saving)}.</p>
  <p class="tiny muted">${esc(COST_BASIS.missing)}. ${esc(COST_BASIS.spot_ask)}. Source: ${esc(COST_BASIS.source)}.</p>
  <p class="tiny muted" id="cost-rule-v37">${esc(COST_PRICING_RULE.posted_list)}. ${esc(COST_PRICING_RULE.antseed)}. ${esc(COST_PRICING_RULE.cache)}. ${esc(COST_PRICING_RULE.cheapest_posted_list)}. ${esc(COST_PRICING_RULE.savings_percent)}. ${esc(COST_PRICING_RULE.diem)}.</p>
  <p class="tiny muted">JSON: <a href="/api/cost?model=${esc(sel ?? '')}" class="mono">/api/cost</a> · <a href="/api-docs">/api-docs</a> · MCP tool <span class="mono">cost_to_run</span> on <a href="/mcp">/mcp</a> · <a href="/calculator">the workload calculator</a> · <a href="/finding">the day's finding</a>.</p>
</section>
</main>
<script type="application/json" id="cost-data">${blob}</script>
${COST_PAGE_SCRIPT}`;
  return pageShell({
    title: err ? 'Cost estimator — unavailable — inference price board' : `Cost to run ${cost.model.name} — cache-aware estimator — inference price board`,
    description: 'What a model costs to run per month across Venice, OpenRouter, AntSeed, DeepInfra and Surplus, cache-aware: calls per day, tokens in and out per call, and the share of input tokens served from cache, from the board\'s stored day snapshot.',
    active: 'cost',
    trail: [{ label: 'Cost' }],
    fetchedAt: cost?.read_at ?? fetchedAt,
    body,
    head: COST_CSS,
    noSearchScript: true,
  });
}

export const _internals = { round6, round1, labelOf, usd, numArg };
