// worker/lib.js — pure logic for the price board: id normalization, source parsing,
// model matching, price gaps, cheapest list and snapshot diffs.
// No network, no env: imported by worker/index.js and by test/lib.test.mjs.
//
// Units: every price here is USD per 1 million tokens.
//   Venice     GET https://api.venice.ai/api/v1/models
//              data[].model_spec.pricing.{input,output,cache_input}.usd  (already per 1M)
//   OpenRouter GET https://openrouter.ai/api/v1/models
//              data[].pricing.{prompt,completion,input_cache_read}      (per token, x1e6)
//   AntSeed    GET https://antseedstats.com/api/v1/prices?trusted=true  (CC BY 4.0, antseedstats.com)
//              data.listings[].{model,input_usd_per_m,output_usd_per_m,seller_name,trusted,free}
//   DeepInfra  GET https://api.deepinfra.com/models/list  (JSON array; pricing is in CENTS per token)
//              [].{model_name,type,pricing:{type,cents_per_input_token,cents_per_output_token,
//              rate_per_input_token_cached},max_tokens,private}  -> USD per 1M tokens = cents x 10000
//              (cached USD per 1M = cents x 10000 x rate_per_input_token_cached: the rate is a
//              MULTIPLIER on the input price, 0.2 = 20% of input, never cents per token)
//              (type "text-generation", pricing.type "tokens", private 0, finite in and out cents > 0 only)
//   DIEM       Base ERC-20 0xF4d97F2da56e8c3098f3a8D538DB630A2606a024
//              totalSupply() 0x18160ddd, totalStaked() 0x817b1cd2   (supply/staked counts only)

import { modelBadge, badgeSnippets } from './charts.js';
// v29: the MCP discovery constants (endpoint path, protocol versions, catalog entry type) live in
// mcp.js, so llms.txt names the same values the /.well-known/mcp.json, /mcp/server-card and
// /.well-known/ai-catalog.json routes serve and can never drift from them.
import { MCP_PROTOCOL_VERSIONS, AI_CATALOG_ENTRY_TYPE, BOARD_CANONICAL_ORIGIN, MCP_CARD_NAME, MCP_DIRECTORY_CARD_NAME, BOARD_DISCOVERY_DESCRIPTION } from './mcp.js';
// v48: per-venue read metadata a stored snapshot records (read_at / read_date / stale / carried)
import { venueReadsFromBoard, isoUtcDay, SNAPSHOT_VENUE_READ_KEYS } from './venue-reads.js';
// v53: the Official MCP Registry listing (namespace + the /.well-known marker path) named in llms.txt.
import { REGISTRY_SERVER_NAME, REGISTRY_MARKER_PATH } from './registry.js';

export const URLS = {
  venice: 'https://api.venice.ai/api/v1/models',
  openrouter: 'https://openrouter.ai/api/v1/models',
  antseedPrices: 'https://antseedstats.com/api/v1/prices?trusted=true&limit=1000',
  antseedSummary: 'https://antseedstats.com/api/v1/network/summary',
  antseedSellers: 'https://antseedstats.com/api/v1/sellers?limit=12&sort=revenue_24h',
  // v46: per-model cleared volume (what buyers settled, 24h window) next to the asks — CC BY 4.0
  antseedClearedModels: 'https://antseedstats.com/api/v1/models?sort=revenue&period=24h&limit=200',
  surplusPrices: 'https://api.surplusintelligence.ai/v1/prices',
  surplusMarkets: 'https://api.surplusintelligence.ai/api/markets',
  deepinfra: 'https://api.deepinfra.com/models/list',
};

export const DIEM = {
  contract: '0xF4d97F2da56e8c3098f3a8D538DB630A2606a024',
  chain: 'Base',
  supplySelector: '0x18160ddd', // totalSupply()
  stakedSelector: '0x817b1cd2', // totalStaked()
  // five public Base RPCs, tried in order; one that fails is skipped
  rpcs: [
    'https://mainnet.base.org',
    'https://base-rpc.publicnode.com',
    'https://base.llamarpc.com',
    'https://base.merkle.io',
    'https://base.drpc.org',
  ],
};

/** Surplus Intelligence units: /api/markets reports MICRO-dollars per 1M tokens (divide by 1e6 for USD/1M).
 *  /v1/prices is already USD per 1M. */
export const MICRO = 1e6;

/** The stat-card names served at /card/<name>.svg and /card/<name>.png. */
export const CARD_LIST = 'overview, index, brief, gaps, diem, cheapest, antseed, surplus, sources, cache, spread';

// The one stated assumption behind "cheaper place": one blended price per source.
export const BLEND = { input: 0.75, output: 0.25 };
export const BLEND_BASIS = 'blended = 0.75 x input + 0.25 x output, USD per 1M tokens';

// v21: what "spot" means, stated once (the note Horizon Pulse asked for in /api/daily-brief, #5240).
// A row, a move or a cheapest flagged `spot: true` is the live Surplus Intelligence spot best ask
// read from api.surplusintelligence.ai/api/markets: it varies per offer and is NOT a posted list
// price. Every row without the flag is a posted list price from the venue's public price list.
// The same sentence rides on /api/daily-brief (spot_note + gaps.spot_note), /api/changes,
// /api/movers, /api/prices, /api/model, /api/cheapest, /api/gaps, /api/alerts, /api/stats,
// /api/board, /api/watchlist, the MCP tools price_changes / get_model_price / cheapest_models,
// the brief card, the /changes page and the brief panel of the landing page.
export const SPOT_NOTE = "spot = the live Surplus Intelligence best ask from /api/markets, varies per offer and not a posted list price; a non-spot row is a posted list price from a public price list (antseed_offer = seller offer)";

// v26: AntSeed's cheapest paid listing is ONE SELLER'S OFFER, not a venue list price. It stays in
// the row's `antseed` column and in its own `antseed_offer` field, labeled so no reader mistakes
// it for a fillable quote or lets it move a model up the rank list.
export const ANTSEED_OFFER_NOTE =
  "antseed_offer = the cheapest paid listing one AntSeed seller shows for this model; it is one seller's offer, not a venue list price, and is not fillable or verified at a size (an advertised listing only, never the rank key)";

export const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};
export const round = (n, d = 4) => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d);
const positive = (n) => (n !== null && n > 0 ? n : null);

/** Age in seconds between two ISO timestamps (older -> newer). null when either is unreadable; never negative. */
export function ageSeconds(olderIso, newerIso) {
  const a = Date.parse(olderIso ?? '');
  const b = Date.parse(newerIso ?? '');
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.round((b - a) / 1000));
}

/** Human age of a read: '45s', '12m', '24h', '3d'. null when unknown (never a fake 0). */
export function formatAge(seconds) {
  const s = num(seconds);
  if (s === null) return null;
  const n = Math.max(0, Math.round(s));
  if (n < 120) return `${n}s`;
  if (n < 7200) return `${Math.round(n / 60)}m`;
  if (n < 48 * 3600) return `${Math.round(n / 3600)}h`;
  return `${Math.round(n / 86400)}d`;
}

/** "stale, 24h" — a stale read is printed with its age (and its read date where there is room),
 *  never as a bare "stale". */
export function staleAgeLabel(readAtIso, atIso) {
  const a = formatAge(ageSeconds(readAtIso, atIso));
  if (!a) return 'stale, age unknown';
  return `stale, ${a}`;
}

/** Per-row freshness (v9) for matched priced rows: the read timestamp of each source used in the
 *  match (each source's own read time, not one shared date), the age of the oldest source read used
 *  in that match (seconds + hours, measured at `meta.matched_at`), and which sources were served
 *  stale (a last-good read kept from D1 after a failed fetch, flagged with its own read time).
 *
 *  meta = { matched_at: iso, read_at: { venice, openrouter, antseed, surplus_prices, surplus_markets },
 *           stale: { venice?, openrouter?, antseed?, surplus_markets? } }
 *  Returns the same rows, annotated. Rows that are not matched priced rows are left alone. */
export function annotateRowFreshness(rows, meta = null) {
  const m = meta ?? {};
  const at = m.matched_at ?? null;
  const readAt = m.read_at ?? {};
  const stale = m.stale ?? {};
  for (const r of rows ?? []) {
    if (!r || r.free === true || r.matched !== true) continue;
    const bySource = {};
    if (r.venice) bySource.venice = readAt.venice ?? null;
    if (r.openrouter) bySource.openrouter = readAt.openrouter ?? null;
    if (r.antseed) bySource.antseed = readAt.antseed ?? null;
    if (r.deepinfra) bySource.deepinfra = readAt.deepinfra ?? null;
    if (r.surplus) {
      // the row's Surplus price is the live spot ask when it has one (the /api/markets read),
      // otherwise the reference/lowest price from /v1/prices
      const spot = Boolean(r.surplus.spot);
      bySource.surplus = spot ? (readAt.surplus_markets ?? null) : (readAt.surplus_prices ?? null);
    }
    const staleSources = [];
    if (r.venice && stale.venice === true) staleSources.push('venice');
    if (r.openrouter && stale.openrouter === true) staleSources.push('openrouter');
    if (r.antseed && stale.antseed === true) staleSources.push('antseed');
    if (r.deepinfra && stale.deepinfra === true) staleSources.push('deepinfra');
    if (r.surplus && r.surplus.spot && stale.surplus_markets === true) staleSources.push('surplus');
    let oldest = null;
    for (const [src, ts] of Object.entries(bySource)) {
      const ms = Date.parse(ts ?? '');
      if (!Number.isFinite(ms)) continue;
      if (oldest === null || ms < oldest.ms) oldest = { source: src, read_at: ts, ms };
    }
    const age = oldest && at ? ageSeconds(oldest.read_at, at) : null;
    // v9: a stale source on this row prints its read date and age ("stale, 24h"), never a bare "stale"
    const staleDetail = staleSources.map((src) => {
      const ts = bySource[src] ?? null;
      const secs = ts && at ? ageSeconds(ts, at) : null;
      return {
        source: src,
        read_at: ts,
        age_seconds: secs,
        age_hours: secs === null ? null : round(secs / 3600, 2),
        label: staleAgeLabel(ts, at),
      };
    });
    r.matched_at = at;
    r.matched_at_by_source = bySource;
    r.oldest_source = oldest ? oldest.source : null;
    r.oldest_source_read_at = oldest ? oldest.read_at : null;
    r.oldest_source_age_at_match = age;
    r.oldest_source_age_at_match_hours = age === null ? null : round(age / 3600, 2);
    r.stale_sources = staleSources;
    r.stale_sources_detail = staleDetail;
    r.matched_all_fresh = staleSources.length === 0;
    r.freshness_label = staleDetail.length ? staleDetail.map((d) => `${d.source} ${d.label}`).join(', ') : (age === null ? null : `fresh, oldest read ${formatAge(age)} old`);
  }
  return rows;
}

/** Strip a vendor prefix (before the last '/'), lowercase, split off a ':variant' suffix,
 *  turn dots/underscores/spaces into dashes. Returns { slug, variant }. */
export function normalizeId(id) {
  let s = String(id ?? '').trim().toLowerCase();
  const slash = s.lastIndexOf('/');
  if (slash >= 0) s = s.slice(slash + 1);
  const colon = s.indexOf(':');
  const variant = colon >= 0 ? s.slice(colon + 1) : '';
  if (colon >= 0) s = s.slice(0, colon);
  s = s.replace(/[\s._]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return { slug: s, variant };
}

/** Compact match key: letters and digits only, so 'qwen-4-max' and 'qwen4-max' agree,
 *  and 'claude-opus-5-6' and 'claude-opus-5.6' agree. */
export const compactKey = (slug) => String(slug ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** A vendor prefix some lists leave in the model id: 'z-ai-glm-5-3' vs 'z-ai/glm-5.3' (prefix stripped),
 *  'openai-gpt-6-astra' vs 'openai/gpt-6-astra'. Prefix is letters only, so 'gpt-6-astra' never eats 'sol'.
 *  Venice's 'e2ee-…' ids are a separate (priced differently) product and never prefix-match. */
const VENDOR_PREFIX = /^[a-z]{2,12}$/;
const isPrivacyVariant = (slug) => /^(e2ee-|e2ee$)/.test(slug) || slug.includes('-e2ee-');

/** Is `short` a vendor-prefixed form of `long` (or the other way)? */
export function prefixMatch(aKey, bKey) {
  if (!aKey || !bKey) return false;
  const [short, long] = aKey.length <= bKey.length ? [aKey, bKey] : [bKey, aKey];
  if (short === long) return true;
  if (short.length < 4) return false;
  if (!long.endsWith(short)) return false;
  const prefix = long.slice(0, long.length - short.length);
  return VENDOR_PREFIX.test(prefix);
}

/** Index a parsed source list by compact key, and keep the list for prefix matching.
 *  An item may carry an extra `altKey` (e.g. a display name) that is indexed too. */
export function makeIndex(list) {
  const exact = new Map();
  const push = (k, m) => {
    if (!k) return;
    const arr = exact.get(k) ?? [];
    if (!arr.includes(m)) arr.push(m);
    exact.set(k, arr);
  };
  for (const m of list ?? []) {
    push(m.key, m);
    if (m.altKey) push(m.altKey, m);
  }
  return { exact, list: list ?? [] };
}

/** Find the same model in an index: exact compact key first, then a vendor-prefix match.
 *  `variantless(c)` picks among several candidates (e.g. OpenRouter ':free' vs base). */
export function findMatch(index, key, slug, variantless) {
  const pick = (cands) => (variantless ? variantless(cands) : cands[0]);
  const exact = index.exact.get(key);
  if (exact && exact.length) {
    const item = pick(exact);
    return item ? { item, how: 'exact' } : null;
  }
  const privacy = isPrivacyVariant(String(slug ?? ''));
  const hits = [];
  for (const m of index.list) {
    if (privacy !== isPrivacyVariant(m.slug)) continue;
    if (prefixMatch(key, m.key) || (m.altKey && prefixMatch(key, m.altKey))) hits.push(m);
  }
  if (!hits.length) return null;
  // most specific first: the candidate sharing the most characters with the key, then the base id
  hits.sort((a, b) => {
    const shared = (x) => {
      let n = 0;
      const lo = Math.min(x.key.length, key.length);
      for (let i = 1; i <= lo; i++) if (x.key[x.key.length - i] === key[key.length - i]) n = i; else break;
      return n;
    };
    return shared(b) - shared(a) || (a.variant ? 1 : 0) - (b.variant ? 1 : 0) || String(a.id).localeCompare(String(b.id));
  });
  const item = pick(hits);
  return item ? { item, how: 'prefix' } : null;
}

/** One blended USD-per-1M price for a source: 0.75 x input + 0.25 x output.
 *  A source that lists only one side uses that side for both (its blend is the price it lists). */
export function blend(input, output) {
  if (input === null && output === null) return null;
  const i = input ?? output ?? 0;
  const o = output ?? input ?? 0;
  return i * BLEND.input + o * BLEND.output;
}

/** Venice's public model list -> priced text models. Defensive about the pricing shape:
 *  seen pricing.input.usd, but also accepts pricing.input as a number or pricing.prompt. */
export function parseVenice(json) {
  const list = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
  const out = [];
  for (const m of list) {
    const id = m?.id;
    if (!id) continue;
    const type = m?.type ?? m?.model_spec?.type ?? null;
    if (type && String(type).toLowerCase() !== 'text') continue;
    const p = m?.model_spec?.pricing ?? m?.pricing ?? null;
    const input = num(p?.input?.usd ?? p?.input ?? p?.prompt ?? p?.input_usd_per_m);
    const output = num(p?.output?.usd ?? p?.output ?? p?.completion ?? p?.output_usd_per_m);
    const cache = num(p?.cache_input?.usd ?? p?.cache_input ?? p?.input_cache_read ?? p?.cache_read);
    if (input === null && output === null) continue; // no token price: not a priced text model
    const { slug, variant } = normalizeId(id);
    if (variant) continue;
    out.push({
      id: String(id),
      slug,
      key: compactKey(slug),
      name: String(m?.model_spec?.name ?? m?.name ?? id),
      input,
      output,
      cache,
      context: num(m?.context_length ?? m?.model_spec?.availableContextTokens),
      offline: m?.model_spec?.offline === true,
    });
  }
  return out;
}

/** OpenRouter's public model list -> priced models. Pricing is per token: x1e6.
 *  ':variant' ids (':free', ':tee', ':extended', ...) are kept but flagged so matching
 *  prefers the base listing. */
export function parseOpenRouter(json) {
  const list = Array.isArray(json?.data) ? json.data : [];
  const out = [];
  for (const m of list) {
    const id = m?.id;
    if (!id) continue;
    const { slug, variant } = normalizeId(id);
    const per = (x) => {
      const n = num(x);
      return n === null ? null : n * 1e6;
    };
    const input = per(m?.pricing?.prompt);
    const output = per(m?.pricing?.completion);
    const cache = per(m?.pricing?.input_cache_read);
    if (input === null && output === null) continue;
    out.push({
      id: String(id),
      slug,
      key: compactKey(slug),
      variant: variant || '',
      name: String(m?.name ?? id),
      input,
      output,
      cache,
      context: num(m?.context_length),
    });
  }
  return out;
}

/** DeepInfra's public model list (https://api.deepinfra.com/models/list) -> priced text models.
 *  The response is a JSON array of objects like
 *    {"model_name":"Qwen/Qwen3-Coder-30B-A3B-Instruct","type":"text-generation","tags":["openai"],
 *     "pricing":{"type":"tokens","cents_per_input_token":7e-6,"cents_per_output_token":0.000026,
 *      "rate_per_input_token_cached":null},"max_tokens":262144,"private":0,...}
 *  Prices are in CENTS per token, so USD per 1 million tokens = cents x 1e6 / 100 = cents x 10000
 *  (7e-6 -> $0.07/M in; 0.0000834 -> $0.834/M in).
 *  rate_per_input_token_cached is a RATE MULTIPLIER on the input price, NOT cents per token
 *  (0.2 = 20% of the input price; verified on the live list: GLM-4.6 cents_per_input_token
 *  0.00005 -> $0.50/M with rate 0.2 -> $0.10/M cached; rate_per_service_tier_flex 0.8 is likewise
 *  a multiplier). cached USD per 1M = cents_per_input_token x 10000 x rate. A null, 0, negative,
 *  non-finite or absurd (> 1) rate means no cached price (null, never 0): a cached price is never
 *  above the fresh input price, and a raw value misread as a rate never becomes a price.
 *  Kept only: type === "text-generation", pricing.type === "tokens", private === 0, and a finite
 *  cents_per_input_token with cents_per_output_token > 0. Private (private !== 0) rows, embeddings
 *  and other types, non-token pricing and a null or non-positive token price are skipped, never 0. */
export function deepinfraCacheUsd(cIn, rateRaw) {
  const cents = num(cIn);
  const rate = num(rateRaw);
  if (cents === null || !(cents > 0)) return null; // a $0 input has no cached price to state
  if (rate === null || !(rate > 0)) return null; // null / 0 / negative / non-finite rate: not listed
  if (!(rate <= 1)) return null; // an absurd rate (> 1, or a raw value misread as a rate): not a cached price
  const inputUsd = cents * 10000;
  const raw = inputUsd * rate;
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const cache = round(raw, 6);
  return cache !== null && cache > 0 ? cache : null;
}

export function parseDeepInfra(raw) {
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.data) ? raw.data : []);
  const out = [];
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const id = m.model_name ?? m.id;
    if (!id) continue;
    if (String(m.type ?? '').toLowerCase() !== 'text-generation') continue;
    if (m.private !== 0) continue; // only public models (private: 1 is not in the public price list)
    const p = m.pricing ?? null;
    if (!p || typeof p !== 'object') continue;
    if (String(p.type ?? '').toLowerCase() !== 'tokens') continue; // per-image / per-second / unknown: not a token price
    const cIn = num(p.cents_per_input_token);
    const cOut = num(p.cents_per_output_token);
    if (cIn === null || cOut === null) continue;
    if (!(cIn >= 0) || !(cOut > 0)) continue;
    const input = round(cIn * 10000, 6);
    const output = round(cOut * 10000, 6);
    const cCache = num(p.rate_per_input_token_cached);
    const cache = deepinfraCacheUsd(cIn, cCache);
    const { slug, variant } = normalizeId(id);
    if (!slug) continue;
    out.push({
      id: String(id),
      slug,
      key: compactKey(slug),
      variant: variant || '',
      name: String(m.model_name ?? id),
      input,
      output,
      cache,
      context: num(m.max_tokens),
    });
  }
  return out;
}

/** Is an offer free? Both sides listed at 0. */
export const isFreeOffer = (input, output) => input === 0 && output === 0;

/** AntSeed listings (from antseedstats, already filtered to trusted sellers) -> cheapest PAID offer per model,
 *  plus a flag when a free ($0) seller also lists it. Free listings are kept apart: they never win
 *  "cheapest" and never make a % gap, because a $0 listing is a free offer, not a price. */
export function parseAntSeed(listings) {
  const byKey = new Map();
  for (const l of Array.isArray(listings) ? listings : []) {
    if (!l || l.live === false) continue;
    if (l.trusted === false) continue;
    const input = num(l.input_usd_per_m);
    const output = num(l.output_usd_per_m);
    if (input === null || output === null) continue; // per-image / per-second offers: no token price
    const { slug } = normalizeId(l.model ?? l.model_display);
    if (!slug) continue;
    const key = compactKey(slug);
    const b = blend(input, output);
    const free = l.free === true || isFreeOffer(input, output);
    const offer = {
      seller: l.seller_name ?? l.seller ?? 'unknown',
      input,
      output,
      blend: b,
      free,
      reputation: num(l.reputation),
      health: l.health ?? null,
    };
    const cur = byKey.get(key) ?? {
      key, slug, listings: 0, sellers: new Set(),
      paid: null, freeListings: 0, freeSellers: new Set(),
      minInput: null, minOutput: null,
    };
    cur.listings += 1;
    cur.sellers.add(l.seller ?? offer.seller);
    if (free) {
      cur.freeListings += 1;
      cur.freeSellers.add(offer.seller);
    } else {
      if (cur.minInput === null || input < cur.minInput) cur.minInput = input;
      if (cur.minOutput === null || output < cur.minOutput) cur.minOutput = output;
      if (cur.paid === null || b < cur.paid.blend) cur.paid = offer;
    }
    byKey.set(key, cur);
  }
  const out = new Map();
  for (const [key, v] of byKey) {
    const freeSeller = v.freeSellers.size ? [...v.freeSellers][0] : null;
    const hasFree = v.freeListings > 0;
    const base = {
      key: v.key,
      slug: v.slug,
      listings: v.listings,
      sellers: v.sellers.size,
      free: hasFree,
      free_listings: v.freeListings,
      free_seller: freeSeller,
      health: v.paid?.health ?? null,
    };
    if (v.paid) {
      out.set(key, {
        ...base,
        paid: true,
        input: v.paid.input,
        output: v.paid.output,
        blend: v.paid.blend,
        seller: v.paid.seller,
        minInput: v.minInput,
        minOutput: v.minOutput,
      });
    } else {
      // free sellers only: the row belongs in the free section, never in cheapest/gap
      out.set(key, {
        ...base,
        paid: false,
        input: 0,
        output: 0,
        blend: 0,
        seller: freeSeller ?? 'unknown',
        minInput: 0,
        minOutput: 0,
      });
    }
  }
  return out;
}

/** Pick the OpenRouter listing to compare against: the base id first, then one whose slug matches exactly. */
function pickOpenRouter(cands, veniceSlug) {
  const base = cands.filter((c) => c.variant === '');
  if (!base.length) return null;
  const exact = base.find((c) => c.slug === veniceSlug);
  if (exact) return exact;
  base.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return base[0];
}

const srcEntry = (m) =>
  m ? { id: m.id, input: round(m.input), output: round(m.output), cache: round(m.cache), blend: round(m.blend) } : null;

/** Surplus Intelligence /v1/prices -> reference matrix.
 *  {models:[{model, displayName, modelProvider, providers:[{provider, providerName, providerModelId,
 *   pricing:{input, output, cacheRead, cacheWrite}}]}]} in USD per 1M tokens.
 *  provider "venice" is the reference price; `lowest` is the cheapest of all providers it lists.
 *  A model's price may be missing (null) on either side: never 0. */
export function parseSurplusPrices(json) {
  const list = Array.isArray(json?.models) ? json.models : Array.isArray(json) ? json : [];
  const out = [];
  for (const m of list) {
    const id = m?.model;
    if (!id) continue;
    const { slug, variant } = normalizeId(id);
    if (!slug) continue;
    let ref = null;
    let lowest = null;
    const providers = [];
    for (const p of Array.isArray(m.providers) ? m.providers : []) {
      const rawIn = num(p?.pricing?.input);
      const rawOut = num(p?.pricing?.output);
      const input = rawIn === null ? null : rawIn >= 0 ? rawIn : null;
      const output = rawOut === null ? null : rawOut >= 0 ? rawOut : null;
      const cacheRead = num(p?.pricing?.cacheRead);
      if (input === null && output === null) continue;
      const blendUsd = blend(input, output);
      const prov = {
        provider: String(p?.provider ?? ''),
        providerName: String(p?.providerName ?? p?.provider ?? ''),
        providerModelId: p?.providerModelId ?? null,
        input,
        output,
        cacheRead,
        blend: blendUsd === null ? null : round(blendUsd),
      };
      providers.push(prov);
      if (prov.provider === 'venice' && !ref) ref = prov;
      if (blendUsd !== null && (!lowest || blendUsd < lowest.blend)) lowest = { provider: prov.provider, providerName: prov.providerName, input, output, blend: round(blendUsd) };
    }
    if (!ref && !lowest) continue;
    const displayName = m.displayName ? String(m.displayName) : null;
    out.push({
      id: String(id),
      slug,
      key: compactKey(slug),
      // a display name like "Anthropic: Claude Fable 5.2" is an extra match key for ids the other lists spell differently
      altKey: displayName ? compactKey(displayName.replace(/^[^:]*:\s*/, '')) : null,
      name: displayName ?? String(id),
      modelProvider: m.modelProvider ? String(m.modelProvider) : null,
      variant: variant || '',
      reference: ref ? { provider: 'venice', input: round(ref.input), output: round(ref.output), cacheRead: round(ref.cacheRead), blend: ref.blend } : null,
      lowest: lowest ? { provider: lowest.provider, providerName: lowest.providerName, input: round(lowest.input), output: round(lowest.output), blend: lowest.blend } : null,
      providers: providers.map((p) => ({ ...p, input: round(p.input), output: round(p.output), cacheRead: round(p.cacheRead) })),
    });
  }
  return out;
}

/** Is a Surplus /api/markets payload a real read? An empty list, a missing list, an error body or
 *  junk is NOT a read: it is "markets unavailable", never "0 markets" (what the board showed once as
 *  `surplus_markets: 0` with every spot ask null, which read like the spot market had vanished). */
export function marketsPayloadList(json) {
  if (Array.isArray(json)) return json;
  if (json && typeof json === 'object' && Array.isArray(json.markets)) return json.markets;
  return null;
}

/** What the Surplus /api/markets seller counts actually are (Soren's bug, #4742).
 *  Upstream publishes three different counts for a model and they are NOT a total and a subset:
 *    num_sellers          -> sellers_this_model   the distinct active sellers on this model
 *    seller_count         -> seller_count         upstream's own seller_count for the model
 *    healthy_seller_count -> healthy_seller_count upstream's own healthy count, counted PER PROVIDER
 *                                                  (it is the sum over providers[], so one seller serving
 *                                                  through two providers is counted twice), which is why
 *                                                  it can be higher than the sellers on the model
 *  Printing them as `sellers` and `healthy_sellers` read as a total and a subset of it and made
 *  healthy > sellers look like a bug in the numbers. Each keeps its upstream name and this note. */
export const SURPLUS_COUNTS_NOTE =
  'upstream /api/markets seller counts, each counted differently: sellers_this_model is num_sellers (distinct active sellers on this model), seller_count and healthy_seller_count are upstream fields; healthy_seller_count is counted per provider (summed over providers[]), so it can be higher than the sellers on this model. None of these is a total or a subset of another';

/** What the Surplus /api/markets depth fields are not: the list endpoint publishes market-wide
 *  liquidity figures, no per-offer remaining size, so they are not a fillable quote. The per-model
 *  order book (GET /api/markets/<model>) is where each offer's cap_daily and cap_remaining are. */
export const SURPLUS_DEPTH_NOTE =
  'raw upstream /api/markets depth fields, passed through unconverted: Surplus docs state no unit for total_cap or discounted_liquidity_raw (prices on this endpoint are micro-dollars per 1M tokens), so they are raw upstream numbers, never read as USD; not a fillable quote: this endpoint publishes no per-offer remaining size (GET /api/markets/<model> lists each offer with cap_daily and cap_remaining)';

/** Surplus Intelligence /api/markets -> live spot best ask per model.
 *  Values are MICRO-dollars per 1M tokens: divide by 1e6 for USD/1M. It is a spot market that varies
 *  per offer, so the ask is shown with its timestamp and seller count, never as a fixed list price.
 *  Nulls stay null (a missing ask is null, never 0). Returns [] for a payload that is not a markets
 *  list; the caller checks marketsPayloadList() first and treats an empty list as unavailable. */
export function parseSurplusMarkets(json) {
  const list = marketsPayloadList(json) ?? [];
  const out = [];
  const usd = (micro) => {
    const n = num(micro);
    return n === null ? null : round(n / MICRO, 6);
  };
  for (const mk of list) {
    const id = mk?.model;
    if (!id) continue;
    const { slug, variant } = normalizeId(id);
    if (!slug) continue;
    const trustedIn = usd(mk.best_trusted_input_per_1m);
    const trustedOut = usd(mk.best_trusted_output_per_1m);
    const bestIn = usd(mk.best_input_per_1m);
    const bestOut = usd(mk.best_output_per_1m);
    const directIn = usd(mk.direct_input_per_1m);
    const directOut = usd(mk.direct_output_per_1m);
    // the ask we compare on: trusted sellers when present, else the open best ask
    const askIn = trustedIn ?? bestIn;
    const askOut = trustedOut ?? bestOut;
    const askBlend = blend(askIn, askOut);
    out.push({
      id: String(id),
      slug,
      key: compactKey(slug),
      variant: variant || '',
      ask: {
        input: askIn,
        output: askOut,
        blend: askBlend === null ? null : round(askBlend),
        source_side: trustedIn !== null || trustedOut !== null ? 'trusted' : 'best',
      },
      best: { input: bestIn, output: bestOut },
      direct: { input: directIn, output: directOut },
      live_discount_pct: num(mk.best_live_discount_pct),
      median_live_discount_pct: num(mk.median_live_discount_pct),
      // v18: each count named after the upstream field it comes from (never `sellers` vs
      // `healthy_sellers`, which read as a total and a subset of it)
      sellers_this_model: num(mk.num_sellers),
      seller_count: num(mk.seller_count),
      healthy_seller_count: num(mk.healthy_seller_count),
      counts_note: SURPLUS_COUNTS_NOTE,
      // v18: the depth fields the list endpoint does carry, under their own names, with what they
      // are not (Soren asked for size at the best ask; this endpoint has no per-offer size)
      // v25: upstream discounted_liquidity_usd -> published as discounted_liquidity_raw: the number has no
      // stated unit (Surplus's prices here are micro-dollars per 1M tokens), so it is published as
      // a raw upstream figure, never under a `_usd` name that claims a currency nobody documented
      depth: {
        total_cap: num(mk.total_cap),
        discounted_liquidity_raw: num(mk.discounted_liquidity_usd),
        discounted_liquidity_offer_count: num(mk.discounted_liquidity_offer_count),
        uncapped_discounted_offer_count: num(mk.uncapped_discounted_offer_count),
        note: SURPLUS_DEPTH_NOTE,
      },
      volume_24h: num(mk.volume_24h),
      requests_24h: num(mk.requests_24h),
      num_providers: Array.isArray(mk.providers) ? mk.providers.length : null,
    });
  }
  return out;
}

/** v18: the lowest live ask the board can read from one parsed Surplus market: the open best ask
 *  (spot.best) when it carries a price, else the trusted/open ask the board compares on
 *  (spot.input/output). Returns { input, output, blend, side } or null when neither has a price. */
export function surplusLowestAsk(spot) {
  if (!spot) return null;
  const b = spot.best && (spot.best.input !== null && spot.best.input !== undefined || spot.best.output !== null && spot.best.output !== undefined)
    ? { input: spot.best.input ?? null, output: spot.best.output ?? null, side: 'best' }
    : (spot.input !== null && spot.input !== undefined || spot.output !== null && spot.output !== undefined
      ? { input: spot.input ?? null, output: spot.output ?? null, side: spot.side ?? null }
      : null);
  if (!b) return null;
  const bl = blend(b.input, b.output);
  if (bl === null) return null;
  // prices keep the 6 decimals /api/markets is read at (micro-dollars / 1e6); the blend is 4, like every other blend
  return { input: round(b.input, 6), output: round(b.output, 6), blend: round(bl), side: b.side };
}

/** v18: the `spot` object a board row carries for one Surplus market (Soren's two bugs, #4742):
 *  the seller counts keep their upstream names with a counts_note (no `sellers` next to a
 *  `healthy_sellers`), and the depth fields are exposed under their own names with a note that
 *  they are not a fillable quote. */
export function surplusSpotEntry(mk) {
  if (!mk || !mk.ask || mk.ask.blend === null) return null;
  return {
    input: mk.ask.input,
    output: mk.ask.output,
    blend: mk.ask.blend,
    sellers_this_model: mk.sellers_this_model ?? null,
    seller_count: mk.seller_count ?? null,
    healthy_seller_count: mk.healthy_seller_count ?? null,
    counts_note: SURPLUS_COUNTS_NOTE,
    live_discount_pct: mk.live_discount_pct,
    median_live_discount_pct: mk.median_live_discount_pct,
    side: mk.ask.source_side,
    direct: mk.direct,
    best: mk.best,
    depth: mk.depth ?? {
      total_cap: null,
      discounted_liquidity_raw: null,
      discounted_liquidity_offer_count: null,
      uncapped_discounted_offer_count: null,
      note: SURPLUS_DEPTH_NOTE,
    },
    spot_market: true,
    note: 'live spot best ask, varies per offer',
  };
}

/** Split a Surplus /api/markets read into the part that can be compared with the other sources
 *  (markets_ok, a non-empty list) and the part that only depends on /v1/prices.
 *
 *  WHY: a failed or empty /api/markets read used to empty the spot asks while the rows were still
 *  built, so the gap and "cheapest place" numbers were computed over a smaller set of offers than a
 *  good read gives (median gap 51% instead of 66% on 2026-12-28). That is a data artifact, not a
 *  price move. So a read where the spot market did not answer gets its own board: rows with the
 *  spot asks, spot-derived cheapest/gap (where the spot ask was the cheapest offer) and the Surplus
 *  spot columns left out. `buildBoard` runs buildRows() twice on one read — with and without — so
 *  the page, /api/stats, the snapshot and the stored index all use the same markets availability.
 *
 *  `spotRead` = { markets_ok, markets: [] | null, prices: [] | null, markets_error?, prices_error?,
 *  markets_stale?, markets_read_at? }. Returns { full, priced, markets_ok, note }. */
export function splitSpotRead(surplus, buildFn) {
  const sp = surplus ?? {};
  const pricesOk = sp.prices_ok !== false && Array.isArray(sp.prices) && sp.prices.length > 0;
  const marketsOk = sp.markets_ok === true && Array.isArray(sp.markets) && sp.markets.length > 0;
  const prices = pricesOk ? sp.prices : [];
  const markets = marketsOk ? sp.markets : [];
  const full = buildFn(prices, markets);
  const priced = marketsOk ? full : buildFn(prices, []);
  let note = null;
  if (!marketsOk) {
    note = sp.markets_error
      ? `the Surplus live spot read did not answer (${String(sp.markets_error).slice(0, 80)}); spot asks are left out of cheapest and gap so the numbers match the sources that did answer`
      : 'no Surplus live spot market was read; spot asks are left out of cheapest and gap so the numbers match the sources that did answer';
  }
  return { full, priced, markets_ok: marketsOk, prices_ok: pricesOk, note };
}

/** A row's prices are all 0: a free listing, shown in its own section and kept out of cheapest/gap. */
export function isFreeRow(r) {
  const pairs = [r?.venice, r?.openrouter, r?.antseed, r?.deepinfra].filter(Boolean);
  if (!pairs.length) return false;
  const sides = [];
  for (const p of pairs) {
    if (p.input !== null && p.input !== undefined) sides.push(p.input);
    if (p.output !== null && p.output !== undefined) sides.push(p.output);
  }
  if (!sides.length) return false;
  return sides.every((x) => x === 0);
}

/** Join Venice, OpenRouter, AntSeed, Surplus and DeepInfra on the compact key (exact first, then a vendor-prefix match).
 *  Rows cover every priced Venice text model; `matched` is true when another source lists it.
 *  `surplus` carries the reference matrix price (venice provider = reference, lowest = cheapest provider it
 *  lists) and the live spot ask; the spot ask is a candidate for cheapest-place, marked as a spot market.
 *  `deepinfra` is the parsed DeepInfra public list (parseDeepInfra): posted list prices, USD per 1M tokens. */
export function buildRows(venice, openrouter, antseed, surplus = null, deepinfra = null) {
  const orIndex = makeIndex(openrouter);
  const asMap = antseed instanceof Map ? antseed : new Map();
  const asIndex = makeIndex([...asMap.values()]);
  const spPrices = surplus?.prices ?? [];
  const spMarkets = surplus?.markets ?? [];
  const spIndex = makeIndex(spPrices);
  const mkIndex = makeIndex(spMarkets);
  const diIndex = makeIndex(deepinfra);
  const rows = [];
  for (const v of venice ?? []) {
    const orHit = findMatch(orIndex, v.key, v.slug, (cands) => pickOpenRouter(cands, v.slug));
    const asHit = findMatch(asIndex, v.key, v.slug);
    const spHit = findMatch(spIndex, v.key, v.slug);
    const mkHit = findMatch(mkIndex, v.key, v.slug);
    const diHit = findMatch(diIndex, v.key, v.slug);
    const or = orHit ? orHit.item : null;
    const as = asHit ? asHit.item : null;
    const sp = spHit ? spHit.item : null;
    const mk = mkHit ? mkHit.item : null;
    const di = diHit ? diHit.item : null;
    const vEntry = srcEntry({ ...v, blend: blend(v.input, v.output) });
    const oEntry = or ? srcEntry({ ...or, blend: blend(or.input, or.output) }) : null;
    const dEntry = di ? srcEntry({ ...di, blend: blend(di.input, di.output) }) : null;
    const aEntry = as
      ? {
        input: round(as.input), output: round(as.output), blend: round(as.blend),
        seller: as.seller, sellers: as.sellers, listings: as.listings,
        paid: as.paid !== false,
        free_listings: as.free_listings ?? 0, free_seller: as.free_seller ?? null,
        health: as.health,
      }
      : null;
    // v18: one spot builder for both branches, so the seller counts keep their upstream names
    // (sellers_this_model / seller_count / healthy_seller_count + counts_note) and the depth
    // fields ride under spot.depth with a note that they are not a fillable quote
    const spotEntry = surplusSpotEntry(mk);
    const sEntry = sp
      ? {
        id: sp.id,
        name: sp.name,
        reference: sp.reference,
        lowest: sp.lowest,
        providers: (sp.providers ?? []).length,
        spot: spotEntry,
      }
      : (mk
        ? {
          id: mk.id, name: mk.id, reference: null, lowest: null, providers: null,
          spot: spotEntry,
        }
        : null);

    const freeRow = isFreeRow({ venice: vEntry, openrouter: oEntry, antseed: aEntry, deepinfra: dEntry });

    // candidate offers for cheapest / gap: every priced source, plus the Surplus spot ask (marked as spot)
    const offers = [];
    const add = (source, entry, spot) => {
      if (entry && entry.blend !== null) offers.push({ source, blend: entry.blend, input: entry.input, output: entry.output, spot: spot === true });
    };
    add('venice', vEntry);
    add('openrouter', oEntry);
    add('antseed', aEntry && aEntry.paid !== false ? aEntry : null);
    add('deepinfra', dEntry);
    if (sEntry && sEntry.spot && sEntry.spot.blend !== null) {
      add('surplus', sEntry.spot, true);
    } else if (sEntry && sEntry.lowest && sEntry.lowest.blend !== null) {
      // no live market for it: the cheapest provider Surplus's reference matrix lists is a listed price, not a spot ask
      add('surplus', { blend: sEntry.lowest.blend, input: sEntry.lowest.input, output: sEntry.lowest.output }, false);
    }
    offers.sort((x, y) => x.blend - y.blend || (x.spot ? 1 : 0) - (y.spot ? 1 : 0));
    // v18 (Soren's bug, #4742): `cheapest` compares the posted list prices plus the Surplus
    // *trusted* spot ask. The board also reads the Surplus live spot *best* ask
    // (best_input_per_1m / best_output_per_1m, any seller) and it can be far lower; `cheapest`
    // never used it. `cheapest_including_spot` is the same comparison over every venue's posted
    // price AND that best ask (source "surplus-spot", spot: true when the spot ask wins), blended
    // 0.75 in / 0.25 out. When the posted-price cheapest still wins it equals `cheapest` with
    // spot: false. A tie goes to the listed source, the same rule cheapest uses.
    const cheapest = freeRow ? null : (offers[0] ?? null);
    const cheapestNote = 'compares posted list prices (Venice, OpenRouter, AntSeed, DeepInfra, and the Surplus trusted spot ask where one is listed); it does not include the Surplus live spot best ask, which can be lower — see cheapest_including_spot';
    const cheapestOut = cheapest ? { ...cheapest, note: cheapestNote } : null;
    const cheapestInclSpot = (() => {
      if (freeRow) return null;
      const best = sEntry && sEntry.spot ? surplusLowestAsk(sEntry.spot) : null;
      // rank for ties: a posted list price (0) keeps a tie, then the Surplus trusted spot ask the
      // board already compares on (1), then the open best ask (2) — the same "a tie keeps the
      // listed source" rule cheapest uses, extended to the best ask
      const rank = (o) => (o.source === 'surplus-spot' ? 2 : (o.spot === true ? 1 : 0));
      const incl = [...offers];
      if (best) incl.push({ source: 'surplus-spot', blend: best.blend, input: best.input, output: best.output, spot: true });
      incl.sort((x, y) => x.blend - y.blend || rank(x) - rank(y));
      const win = incl[0] ?? null;
      if (!win) return null;
      // a spot ask winning (the Surplus trusted spot ask or the live best ask) is reported as
      // source "surplus-spot" with spot: true; a posted list price winning keeps its own source
      if (win.spot === true) {
        return {
          source: 'surplus-spot',
          blend: win.blend,
          input: win.input,
          output: win.output,
          spot: true,
          note: win.source === 'surplus-spot'
            ? 'includes the Surplus live spot best ask (best_input_per_1m / best_output_per_1m, any seller): a live per-offer ask that varies and may not be fillable at that size'
            : 'the Surplus trusted spot ask is the lowest offer here; the Surplus live spot best ask is not lower. The spot ask is live and may not be fillable at that size',
        };
      }
      return {
        source: win.source,
        blend: win.blend,
        input: win.input,
        output: win.output,
        spot: false,
        note: 'the posted-price cheapest is still cheapest once the Surplus live spot best ask is included (it is not lower)',
      };
    })();
    const priciest = !freeRow && offers.length > 1 ? offers[offers.length - 1] : null;
    const gap_pct = cheapest && priciest && priciest.blend > 0
      ? round(((priciest.blend - cheapest.blend) / priciest.blend) * 100, 1)
      : null;
    let vs_openrouter = null;
    if (vEntry && oEntry && vEntry.blend !== null && oEntry.blend !== null) {
      const cheaper = vEntry.blend <= oEntry.blend ? 'venice' : 'openrouter';
      const hi = Math.max(vEntry.blend, oEntry.blend);
      const lo = Math.min(vEntry.blend, oEntry.blend);
      vs_openrouter = { cheaper, gap_pct: hi > 0 ? round(((hi - lo) / hi) * 100, 1) : null, venice_blend: vEntry.blend, openrouter_blend: oEntry.blend };
    }
    const rowOut = {
      slug: v.slug,
      key: v.key,
      name: v.name,
      matched: Boolean(or || as || sEntry || dEntry),
      free: freeRow,
      venice: vEntry,
      openrouter: oEntry,
      antseed: aEntry,
      deepinfra: dEntry,
      surplus: sEntry,
      cheapest: cheapestOut,
      cheapest_including_spot: cheapestInclSpot,
      priciest,
      gap_pct,
      vs_openrouter,
      context: v.context ?? null,
      offline: v.offline === true,
    };
    // v26: the cheapest POSTED VENUE list price on its own field (no AntSeed seller offer, no live
    // Surplus spot ask), and AntSeed's cheapest seller offer in its own labeled antseed_offer field
    rowOut.posted_cheapest = postedCheapest(rowOut);
    rowOut.antseed_offer = antseedOffer(rowOut);
    rows.push(rowOut);
  }
  // Free-only listings that no Venice model matched: a $0 AntSeed seller or an OpenRouter ':free'
  // variant gets its own free row (and its own section), never a priced row.
  const seen = new Set(rows.map((r) => r.key));
  for (const [key, as] of asMap) {
    if (seen.has(key) || as.paid !== false) continue;
    seen.add(key);
    rows.push({
      slug: as.slug, key, name: as.slug, matched: true, free: true, free_only: true,
      venice: null, openrouter: null,
      antseed: {
        input: 0, output: 0, blend: 0, seller: as.seller, sellers: as.sellers, listings: as.listings,
        paid: false, free_listings: as.free_listings ?? as.listings, free_seller: as.free_seller ?? as.seller, health: as.health,
      },
      deepinfra: null, surplus: null, cheapest: null, cheapest_including_spot: null, posted_cheapest: null, antseed_offer: null, priciest: null, gap_pct: null, vs_openrouter: null,
      context: null, offline: false,
    });
  }
  for (const o of openrouter ?? []) {
    if (o.variant !== 'free') continue;
    if (o.key && seen.has(o.key)) continue;
    if (!isFreeOffer(o.input, o.output)) continue;
    if (!o.key) continue;
    seen.add(o.key);
    rows.push({
      slug: o.slug, key: o.key, name: o.name, matched: true, free: true, free_only: true,
      venice: null,
      openrouter: { id: o.id, input: 0, output: 0, cache: round(o.cache), blend: 0 },
      antseed: null, deepinfra: null, surplus: null, cheapest: null, cheapest_including_spot: null, posted_cheapest: null, antseed_offer: null, priciest: null, gap_pct: null, vs_openrouter: null,
      context: o.context ?? null, offline: false,
    });
  }
  rows.sort((a, b) => a.slug.localeCompare(b.slug));
  return rows;
}

/** v18: one plain-text line for a model row: the cheapest posted list price AND the cheapest once
 *  the Surplus live spot best ask is included (cheapest_including_spot). It is the text answer the
 *  get_model_price tool carries beside the JSON, so a reader that only reads the sentence still sees
 *  the live spot ask when it is the cheapest place to run the model. */
export function modelPriceSummary(row) {
  if (!row) return null;
  // 6 decimals, trailing zeros dropped: the Surplus spot ask is read in micro-dollars per 1M
  // (0.99321 / 4.96605), and rounding that to 4 would print a price the board never read
  const fmt = (n) => {
    if (n === null || n === undefined || !Number.isFinite(n)) return '—';
    return `$${Number(round(n, 6)).toFixed(6).replace(/0+$/, '').replace(/\.$/, '')}`;
  };
  if (row.free === true) return `${row.slug}: free listing, every listed price is $0 (kept out of cheapest and gap)`;
  const c = row.cheapest;
  if (!c) return `${row.slug}: no priced source lists this model, so there is no cheapest or gap`;
  const parts = [`${row.slug}: cheapest posted list price is ${c.source} at ${fmt(c.blend)} blended (${fmt(c.input)} in / ${fmt(c.output)} out per 1M tokens)`];
  const ci = row.cheapest_including_spot;
  if (ci && ci.source === 'surplus-spot' && ci.spot === true) {
    parts.push(`including the Surplus live spot best ask the cheapest is surplus-spot at ${fmt(ci.blend)} blended (${fmt(ci.input)} in / ${fmt(ci.output)} out) — a live per-offer ask that may not be fillable at that size`);
  } else if (ci) {
    parts.push(`cheapest_including_spot is unchanged: ${ci.source} at ${fmt(ci.blend)} blended (the Surplus live spot best ask is not lower)`);
  }
  return parts.join('; ');
}

/** Rows whose every price is 0 (free sellers): their own section, never in cheapest or gap. */
export const freeRows = (rows) => (rows ?? []).filter((r) => r.free === true);

/** The priced rows only: what the table, cheapest list and gaps are computed on. */
export const paidRows = (rows) => (rows ?? []).filter((r) => r.free !== true);

/** "Cheapest to run": matched, priced (non-free) models ranked by the cheapest POSTED VENUE list
 *  price (v26): Venice, OpenRouter, DeepInfra and the Surplus reference price list. Neither the
 *  Surplus live spot ask (v25: its own `spot_ask` field) nor AntSeed's cheapest seller offer
 *  (v26: its own `antseed_offer` field, one seller's offer, not fillable or verified) is the rank
 *  key. Same shape as postedCheapestList (this IS that list). */
export function cheapestList(rows, n = 20) {
  return postedCheapestList(rows, n);
}

/** v26: a row's POSTED VENUE list prices — the public price list of each venue: Venice,
 *  OpenRouter, DeepInfra's public list, and the Surplus reference matrix (/v1/prices, its `lowest`
 *  provider). Neither a live Surplus spot ask (varies per offer) nor AntSeed's cheapest seller
 *  offer (one seller's offer, not a venue list price) is a candidate here. Returns offers sorted
 *  by the UNROUNDED blended price, cheapest first, with a posted-list tie rule (ties keep the
 *  earlier listed venue). */
export function postedOffers(r) {
  const bySource = new Map();
  // v26: sort on the UNROUNDED blended price (0.75 x input + 0.25 x output), so two close posted
  // prices never tie only because their 4-decimal blend rounded to the same number and then swap
  // on the slug tie-break. `blend` in the returned entry keeps the rounded price the board shows.
  const raw = (entry) => {
    const b = blend(num(entry?.input), num(entry?.output));
    return b !== null ? b : num(entry?.blend);
  };
  const add = (source, entry) => {
    if (!entry || !POSTED_VENUE_ORDER.includes(source)) return;
    const rb = raw(entry);
    if (rb === null || rb === undefined) return;
    const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
    const shown = isNum(entry.blend) ? entry.blend : rb;
    if (bySource.has(source)) return;
    bySource.set(source, { source, blend: shown, input: entry.input ?? null, output: entry.output ?? null, spot: false, _raw: rb });
  };
  // v26: only VENUE posted list prices are rank candidates: Venice, OpenRouter, DeepInfra and the
  // Surplus reference matrix (/v1/prices, its `lowest` provider). AntSeed's cheapest paid listing
  // is ONE SELLER'S OFFER, not a venue list price: it is NOT a candidate (it rides in the row's
  // antseed column and in its own antseed_offer field, labeled not fillable/verified).
  add('venice', r?.venice ?? null);
  add('openrouter', r?.openrouter ?? null);
  add('deepinfra', r?.deepinfra ?? null);
  if (r?.surplus && r.surplus.lowest) add('surplus', r.surplus.lowest);
  // a row's own non-spot `cheapest` is a candidate only when it names one of the four posted
  // venues (so a hand-built row with no per-venue blocks stays rankable, and neither AntSeed nor
  // a Surplus spot ask can ever get in through this door)
  if (r?.cheapest && r.cheapest.spot !== true && r.cheapest.blend !== null && r.cheapest.blend !== undefined && r.cheapest.source) {
    add(r.cheapest.source, r.cheapest);
  }
  // ties keep the venue order the rest of the board uses (venice, openrouter, deepinfra, surplus),
  // the same "a tie keeps the earlier listed venue" rule `cheapest` follows
  const order = (s) => { const i = POSTED_VENUE_ORDER.indexOf(s); return i < 0 ? POSTED_VENUE_ORDER.length : i; };
  return [...bySource.values()]
    .sort((x, y) => x._raw - y._raw || order(x.source) - order(y.source) || x.source.localeCompare(y.source))
    .map(({ _raw, ...o }) => o);
}

/** v26: the venue order posted venue list prices are compared in (a tie keeps the earlier venue).
 *  AntSeed is not here: its cheapest seller offer is one seller's offer, never the rank key. */
export const POSTED_VENUE_ORDER = ['venice', 'openrouter', 'deepinfra', 'surplus'];

/** v26: the cheapest POSTED VENUE list price for one row (never AntSeed's seller offer and never
 *  the Surplus live spot ask), with the note that says so. Null for a free row or a row no venue
 *  lists a price for. */
export const POSTED_RANK_NOTE =
  'ranked by the cheapest POSTED venue list price across Venice, OpenRouter, DeepInfra and the Surplus reference price list (lowest provider listed); AntSeed seller offers are not the rank key (the antseed column and a separate antseed_offer carry one seller\'s offer, not fillable or verified) and the Surplus live spot ask is in spot_ask (a live per-offer ask, never the rank key)';

export function postedCheapest(r) {
  if (!r || r.free === true) return null;
  if (r.posted_cheapest && r.posted_cheapest.spot !== true && POSTED_VENUE_ORDER.includes(r.posted_cheapest.source) && r.posted_cheapest.blend !== null && r.posted_cheapest.blend !== undefined) {
    return { ...r.posted_cheapest, note: POSTED_RANK_NOTE };
  }
  const offers = postedOffers(r);
  const win = offers[0] ?? null;
  if (!win) return null;
  return { ...win, note: POSTED_RANK_NOTE };
}

/** v26: AntSeed's cheapest paid seller offer for one row, in its own field: { seller, input,
 *  output, blend } labeled as one seller's offer (not fillable or verified), never the rank key.
 *  Null when the row has no paid AntSeed listing (a free $0 listing is not a seller offer). */
export function antseedOffer(r) {
  const a = r?.antseed;
  if (!a || a.paid === false) return null;
  const rb = blend(num(a.input), num(a.output));
  const raw = rb !== null ? rb : num(a.blend);
  if (raw === null || raw === undefined) return null;
  return {
    seller: a.seller ?? null,
    input: a.input ?? null,
    output: a.output ?? null,
    blend: round(raw),
    note: ANTSEED_OFFER_NOTE,
  };
}

/** v25: the live Surplus spot best ask for one row in the same shape as a cheapest side, as its
 *  own field — never a rank key. Null when the row has no live spot ask. */
export function spotAsk(r) {
  const spot = r?.surplus?.spot ?? null;
  if (!spot) return null;
  const ask = surplusLowestAsk(spot);
  if (!ask) return null;
  return { source: 'surplus-spot', input: ask.input, output: ask.output, blend: ask.blend, spot: true, note: SPOT_NOTE };
}

/** v26: "cheapest to run" ranked by the cheapest POSTED VENUE list price only — Venice,
 *  OpenRouter, DeepInfra and the Surplus reference price list (lowest provider listed). Neither a
 *  live Surplus spot ask (v25) nor AntSeed's cheapest seller offer (v26: one seller's offer, not a
 *  venue list price) can move a model up the list. Same entry shape as cheapestList, except:
 *  `source`/`input`/`output`/`blend`/`spot: false` are the posted venue winner (the rank key);
 *  the row keeps its `antseed` column and carries `antseed_offer` {seller, input, output, blend,
 *  note} labeled as one seller's offer (not fillable or verified); the live Surplus spot ask rides
 *  in its own `spot_ask` field (null when the row has none). `cheapest_including_spot` is still
 *  carried as the comparison that includes it. The sort is on the UNROUNDED blended price
 *  (0.75 x input + 0.25 x output) so close ranks never swap on 4-decimal rounding. */
export function postedCheapestList(rows, n = 20) {
  const rawPc = (pc) => {
    const b = blend(num(pc?.input), num(pc?.output));
    return b !== null ? b : pc.blend;
  };
  return (rows ?? [])
    .map((r) => ({ r, pc: postedCheapest(r) }))
    .filter((x) => x.r.matched && !x.r.free && x.pc && x.pc.blend !== null)
    .sort((a, b) => rawPc(a.pc) - rawPc(b.pc) || String(a.r.slug).localeCompare(String(b.r.slug)))
    .slice(0, n)
    .map((x, i) => {
      const r = x.r;
      return {
        rank: i + 1,
        slug: r.slug,
        name: r.name,
        source: x.pc.source,
        input: x.pc.input,
        output: x.pc.output,
        blend: x.pc.blend,
        spot: false,
        // v25: the live Surplus spot ask, in its own field, never the rank key
        spot_ask: spotAsk(r),
        cheapest_including_spot: r.cheapest_including_spot ?? null,
        cheapest_note: x.pc.note,
        posted_rank: true,
        venice: r.venice ? { input: r.venice.input, output: r.venice.output } : null,
        openrouter: r.openrouter ? { input: r.openrouter.input, output: r.openrouter.output } : null,
        antseed: r.antseed ? { input: r.antseed.input, output: r.antseed.output, seller: r.antseed.seller } : null,
        // v26: AntSeed's cheapest paid listing as its own field, labeled one seller's offer
        // (not fillable or verified), never the rank key
        antseed_offer: antseedOffer(r),
        deepinfra: r.deepinfra ? { input: r.deepinfra.input, output: r.deepinfra.output, cache: r.deepinfra.cache ?? null } : null,
        surplus: r.surplus ? {
          reference: r.surplus.reference ? { input: r.surplus.reference.input, output: r.surplus.reference.output } : null,
          lowest: r.surplus.lowest ? { input: r.surplus.lowest.input, output: r.surplus.lowest.output, provider: r.surplus.lowest.provider } : null,
          spot: r.surplus.spot ? { input: r.surplus.spot.input, output: r.surplus.spot.output, sellers_this_model: r.surplus.spot.sellers_this_model ?? null, healthy_seller_count: r.surplus.spot.healthy_seller_count ?? null, live_discount_pct: r.surplus.spot.live_discount_pct } : null,
          depth: r.surplus.spot && r.surplus.spot.depth ? r.surplus.spot.depth : null,
        } : null,
        matched_at: r.matched_at ?? null,
        matched_at_by_source: r.matched_at_by_source ?? null,
        oldest_source: r.oldest_source ?? null,
        oldest_source_read_at: r.oldest_source_read_at ?? null,
        oldest_source_age_at_match: r.oldest_source_age_at_match ?? null,
        oldest_source_age_at_match_hours: r.oldest_source_age_at_match_hours ?? null,
        stale_sources: Array.isArray(r.stale_sources) ? r.stale_sources : [],
        stale_sources_detail: Array.isArray(r.stale_sources_detail) ? r.stale_sources_detail : [],
        matched_all_fresh: r.matched_all_fresh !== false,
        freshness_label: r.freshness_label ?? null,
      };
    });
}

/** v32: the pair a snapshot row stores for a venue, or null when the venue lists no price.
 *  A pair is [input, output] as read; null (never 0) when the side is not listed. */
const pairOrNull = (e) => (e && (num(e.input) !== null || num(e.output) !== null) ? [e.input ?? null, e.output ?? null] : null);

/** v32: Surplus's POSTED list price pair for one board row: `surplus.lowest` (the cheapest provider
 *  behind Surplus's reference matrix), falling back to `surplus.reference` (the reference/venice
 *  provider price) when no lowest provider is listed. Never the live spot ask. Null when neither
 *  is listed. */
export function surplusPostedPair(surplus) {
  if (!surplus) return null;
  return pairOrNull(surplus.lowest) ?? pairOrNull(surplus.reference);
}

/** v35: the cached-input price a venue's posted list carries, USD per 1M tokens, or null.
 *  Only a finite positive price at or below the venue's posted input price counts as a cached
 *  price: a null, zero or negative value is "not listed" (never 0), and a cached price above the
 *  fresh input is dropped as bad data (the board's own v23 rule). AntSeed publishes no cached-input
 *  price; Surplus's posted list row carries none either, so both are null. Pure. */
export function cachePrice(entry) {
  const c = num(entry?.cache);
  const i = num(entry?.input);
  if (c === null || !(c > 0)) return null;
  if (i === null || !(i > 0)) return null;
  if (c > i) return null;
  const out = round(c, 6);
  return out !== null && out > 0 ? out : null;
}

/** Compact snapshot stored once per UTC day in D1: small keys, only what a diff or a history chart needs.
 *  `x` = Surplus Intelligence live spot ask [input, output] (USD per 1M); null when there is no ask.
 *  v30: `p` = Surplus's POSTED list price [input, output] (its reference matrix's lowest provider
 *  listed) — the venue leaderboard (/api/leaderboard) reads `p` and never `x`.
 *  v32: `p` = surplus.lowest, FALLING BACK to surplus.reference when no lowest provider is listed
 *  (the leaderboard's pricing rule), and `a` = AntSeed's cheapest paid trusted listing at the
 *  moment of the snapshot: ONE SELLER'S ASK, not a posted list price.
 *  v35: `vc`, `oc`, `dc` = the CACHED-INPUT price each venue's posted list publishes (Venice,
 *  OpenRouter, DeepInfra), USD per 1M tokens, or null when that venue lists none — never 0. Purely
 *  additive: v33/v34 never read them. A snapshot stored before v35 has no such keys, so the cost
 *  estimator reads them as null ("not listed") and prices that day on list input only. */
export function makeSnapshot(board, day) {
  return {
    day,
    fetched_at: board.fetched_at,
    rows: (board.rows ?? []).map((r) => ({
      k: r.key,
      s: r.slug,
      v: r.venice ? [r.venice.input, r.venice.output] : null,
      o: r.openrouter ? [r.openrouter.input, r.openrouter.output] : null,
      a: r.antseed && r.antseed.paid !== false ? [r.antseed.input, r.antseed.output] : null,
      d: r.deepinfra ? [r.deepinfra.input, r.deepinfra.output] : null,
      // v30/v32: `p` = Surplus's POSTED list price pair: the reference matrix's `lowest` provider
      // listed, falling back to its `reference` price (v32). `x` stays the live SPOT ask and is
      // never a posted list price, so the venue leaderboard reads `p` and never `x`.
      p: surplusPostedPair(r.surplus),
      // v34: the two inputs behind `p`, kept apart so the leaderboard can COUNT (not guess) how many
      // Surplus rows had surplus.lowest below surplus.reference: `pl` = surplus.lowest,
      // `pr` = surplus.reference (each [input, output] or null). Purely additive: `p` is unchanged.
      pl: r.surplus ? pairOrNull(r.surplus.lowest) : null,
      pr: r.surplus ? pairOrNull(r.surplus.reference) : null,
      x: r.surplus && r.surplus.spot ? [r.surplus.spot.input, r.surplus.spot.output] : null,
      f: r.free === true ? 1 : 0,
      // v35: the cached-input price each venue's posted list publishes, USD per 1M tokens, or null
      // when the venue lists none (a free row has none). Never 0; a cached price above the fresh
      // input is dropped (cachePrice). The cost estimator (/api/cost) reads only these.
      vc: cachePrice(r.venice),
      oc: cachePrice(r.openrouter),
      dc: cachePrice(r.deepinfra),
    })),
    diem: board.diem && !board.diem.unavailable ? { supply: board.diem.supply, staked: board.diem.staked, share_pct: board.diem.share_pct } : null,
    antseed: board.antseed?.ok ? { sellers: board.antseed.sellers ?? null, settled_24h_usd: board.antseed.settled_24h_usd ?? null, models: board.antseed.models_matched ?? null } : null,
    // the Surplus part of the day: whether the live spot read answered (spot_ok), how many markets it
    // carried and how many board rows got a spot ask. A failed spot read is spot_ok:false and a null
    // markets count, never 0 — a day without the spot market is not a day of missing price moves.
    surplus: board.surplus && (board.surplus.ok || board.surplus.prices_ok || board.surplus.markets_ok || board.surplus.markets_stale)
      ? {
        markets: board.surplus.markets_ok === true ? (board.surplus.markets ?? null) : null,
        reference_models: board.surplus.reference_models ?? null,
        spot_ok: board.surplus.spot_ok === true,
        markets_error: board.surplus.markets_ok === true ? null : (board.surplus.markets_error ?? null),
        markets_stale: board.surplus.markets_stale === true,
        markets_read_at: board.surplus.markets_read_at ?? null,
        spot_matched: board.surplus.spot_matched ?? null,
      }
      : null,
    counts: board.counts ?? null,
    // v48: per-venue read metadata (when the board carried it) — each venue's own read time, UTC
    // read date, stale/carried flags and the day it was last freshly read. Omitted when the board
    // has no read metadata, so older boards store the same snapshot shape as before.
    ...(() => {
      const reads = venueReadsFromBoard(board, day);
      return reads ? { venue_reads: reads } : {};
    })(),
  };
}

/** Merge a day's stored Surplus snapshot part with a later read of the same day.
 *  - a day with no surplse part, or one whose spot read failed (spot_ok:false), is replaced by the
 *    first later read that has the spot market (marked spot_filled_at);
 *  - a day that already had the spot market keeps its spot_ok/markets; only a missing
 *    reference_models is filled in.
 *  Returns { changed, surplus }. Never turns a spot_ok:false into a spot_ok:true without a real read. */
export function mergeSurplusSnapshots(prev, cur, at = null) {
  if (!cur) return { changed: false, surplus: prev ?? null };
  if (!prev) return { changed: true, surplus: cur };
  const prevSpotOk = prev.spot_ok !== false && prev.markets !== null && prev.markets !== undefined;
  const curSpotOk = cur.spot_ok !== false && cur.markets !== null && cur.markets !== undefined;
  if (!prevSpotOk && curSpotOk) {
    return { changed: true, surplus: { ...cur, spot_filled_at: at } };
  }
  if ((prev.reference_models === null || prev.reference_models === undefined) && cur.reference_models !== null && cur.reference_models !== undefined) {
    return { changed: true, surplus: { ...prev, reference_models: cur.reference_models } };
  }
  return { changed: false, surplus: prev };
}

const pairOf = (arr) => (Array.isArray(arr) && arr.length === 2 ? { input: arr[0], output: arr[1] } : null);

// ── v16: coverage of the daily diff (the alarm promised to gohort) ──
// The daily diff compares today's snapshot with the previous day's. Gaps and change counts are
// computed only from models matched on BOTH days, so a partial fetch (a source that failed, a
// truncated list) can silently shrink the comparison and make a day look quiet. Coverage measures
// how much of the two days was actually compared:
//   overlap     models matched on both days (the same row key in each snapshot)
//   smaller_day min(rows on the previous day, rows on today) — rows that carry a key
//   coverage    overlap / smaller_day, null when either day is missing or smaller_day is 0
//               (never 0 for missing data: an unmeasurable coverage is null, not "0% covered")
//   dropped     models present on the previous day and absent today
//   added       models present today and absent yesterday
//   alarm       true when coverage < 0.90; false when coverage >= 0.90; null when coverage is null
//               (unknown is not "fine": no claim of 100% is ever made for a day it could not measure)
// With alarm:true the day is marked low-coverage and the AGGREGATE is gated off (the day total and
// the gap are null, never 0); the rows a brief may name are gated per row instead, by presence in
// both stored days (see coverageGates / presentBothDays below).
export const COVERAGE_THRESHOLD = 0.9;
export const COVERAGE_RULE = "gap is shown only when at least 90% of the smaller day's models are matched on both days";
// v16 (gohort's rule): the two gates in series. A model may be NAMED only when its row is present
// in both stored days (per-row presence); the overlap share gates only the AGGREGATE — the total
// change count, the by-venue split, the dominant-venue claim and the gap. A row-backed move is read
// off two stored values on the same row, so a thin day does not make it wrong; a total summed over
// a partial comparison does.
export const COVERAGE_NAMING_RULE = 'a model is named only when its row is present in both stored days; the overlap share gates only the aggregate change count and the gap';

/** The model keys one snapshot holds: row.k (the compact match key), falling back to row.s. */
function snapshotKeySet(snap) {
  const keys = new Set();
  for (const r of Array.isArray(snap?.rows) ? snap.rows : []) {
    if (!r) continue;
    const k = r.k ?? r.s;
    if (k !== null && k !== undefined && k !== '') keys.add(String(k));
  }
  return keys;
}

/** The coverage of the diff between two stored snapshots (prev earlier, cur later).
 *  {coverage, overlap, smaller_day, threshold, alarm, dropped, added, rule, label, reason?} —
 *  coverage/overlap/smaller_day/alarm/dropped/added are null when either day is missing or a day
 *  carries no rows: an unmeasurable coverage is never reported as 0% or as 100%. */
export function diffCoverage(prev, cur) {
  const base = { threshold: COVERAGE_THRESHOLD, rule: COVERAGE_RULE, naming_rule: COVERAGE_NAMING_RULE };
  if (!prev || !cur) {
    const reason = !cur ? 'no snapshot for this day to measure coverage on' : 'no earlier stored day to compare against';
    return { ...base, coverage: null, overlap: null, smaller_day: null, alarm: null, dropped: null, added: null, reason, label: `coverage not measurable: ${reason}` };
  }
  const prevKeys = snapshotKeySet(prev);
  const curKeys = snapshotKeySet(cur);
  const smaller = Math.min(prevKeys.size, curKeys.size);
  let overlap = 0;
  for (const k of curKeys) if (prevKeys.has(k)) overlap++;
  let dropped = 0;
  for (const k of prevKeys) if (!curKeys.has(k)) dropped++;
  let added = 0;
  for (const k of curKeys) if (!prevKeys.has(k)) added++;
  if (smaller === 0) {
    const reason = 'a day carries no model rows, so coverage cannot be measured';
    return { ...base, coverage: null, overlap: null, smaller_day: 0, alarm: null, dropped, added, reason, label: `coverage not measurable: ${reason}` };
  }
  const coverage = round(overlap / smaller, 4);
  const alarm = coverage < COVERAGE_THRESHOLD;
  const out = { ...base, coverage, overlap, smaller_day: smaller, alarm, dropped, added };
  return { ...out, label: coverageLabel(out) };
}

/** The model keys present in BOTH stored days (per-row presence): the only rows a brief may name.
 *  A row present on one day only is not comparable, so its move is not a claim this board can make. */
export function presentBothDays(prev, cur) {
  const a = snapshotKeySet(prev);
  const b = snapshotKeySet(cur);
  const both = new Set();
  for (const k of b) if (a.has(k)) both.add(k);
  return both;
}

/** v16 (gohort's rule): the two gates in series.
 *  - per_row  : a model may be NAMED only when its row is present in both stored days. Always on:
 *               a move read off two stored values on the same row is right whatever the day's overlap.
 *  - aggregate: the day's total change count, the by-venue split, the dominant-venue share and the
 *               gap are shown only when coverage >= the 90% threshold (alarm:false). A total summed
 *               over a partial comparison is the thing that goes wrong, so it is suppressed (null,
 *               never 0) and the coverage line is stated instead.
 *  state: 'shown' (measured and >= 90%), 'low_coverage' (measured, below 90%), 'not_measurable'
 *  (a day missing or with no rows: no aggregate claim, never a 100% claim). */
export function coverageGates(cov) {
  const measured = cov && cov.coverage !== null && cov.coverage !== undefined;
  const state = !measured ? 'not_measurable' : (cov.alarm === true ? 'low_coverage' : 'shown');
  return {
    per_row: 'always',
    aggregate: state === 'shown',
    state,
    threshold: cov?.threshold ?? COVERAGE_THRESHOLD,
    rule: COVERAGE_RULE,
    naming_rule: COVERAGE_NAMING_RULE,
  };
}

/** The aggregate block of a brief, gated by coverageGates: the counts when the day is high-coverage,
 *  and every aggregate number null (never 0) with the reason when it is not. */
export function gateAggregate(counts, cov) {
  const g = coverageGates(cov);
  if (g.aggregate) return counts;
  const pct = cov && Number.isFinite(cov.coverage) ? Math.round(cov.coverage * 100) : null;
  const th = Math.round((cov?.threshold ?? COVERAGE_THRESHOLD) * 100);
  const reason = pct === null
    ? 'the day total is not reported: coverage could not be measured for this day pair'
    : `the day total is not reported: coverage ${pct}% is below the ${th}% threshold`;
  const out = {};
  for (const k of Object.keys(counts ?? {})) out[k] = null;
  return {
    ...out,
    suppressed: true,
    state: g.state,
    coverage: pct === null ? null : cov.coverage,
    threshold: cov?.threshold ?? COVERAGE_THRESHOLD,
    reason,
    rule: COVERAGE_RULE,
    naming_rule: COVERAGE_NAMING_RULE,
  };
}

/** "Coverage: 97% (143 of 147 models matched, 4 dropped)" — the page/JSON line for a measured pair. */
export function coverageLabel(cov) {
  if (!cov || cov.coverage === null || cov.coverage === undefined) return null;
  const pct = Math.round(cov.coverage * 100);
  const n = (v) => (v === null || v === undefined ? '—' : String(v));
  return `Coverage: ${pct}% (${n(cov.overlap)} of ${n(cov.smaller_day)} models matched, ${n(cov.dropped)} dropped)`;
}

/** "no gap: coverage 85% is below the 90% threshold" — the honest line when the gap is suppressed. */
export function coverageGapReason(cov) {
  const pct = cov && Number.isFinite(cov.coverage) ? Math.round(cov.coverage * 100) : null;
  const th = cov && Number.isFinite(cov.threshold) ? Math.round(cov.threshold * 100) : 90;
  return pct === null ? 'no gap: coverage could not be measured for this day pair' : `no gap: coverage ${pct}% is below the ${th}% threshold`;
}

/** The gaps block with the gap value suppressed: when the diff is low-coverage (alarm:true) or the
 *  coverage could not be measured, every gap number is null (never 0) and the reason says why. */
export function suppressGaps(gaps, coverage) {
  if (!coverage) return gaps;
  if (coverage.alarm !== true && coverage.coverage !== null && coverage.coverage !== undefined) return gaps;
  const reason = coverage.alarm === true ? coverageGapReason(coverage) : 'no gap: coverage could not be measured for this day pair';
  return {
    models_with_gap: null,
    prev_models_with_gap: null,
    delta: null,
    median_gap_pct: null,
    prev_median_gap_pct: null,
    median_delta_pts: null,
    widest: null,
    suppressed: true,
    alarm: coverage.alarm === true,
    reason,
    coverage: coverage.coverage ?? null,
    threshold: coverage.threshold,
    note: `${COVERAGE_RULE}; below that the gap is not reported, never 0`,
  };
}

/** Diff two snapshots (prev earlier UTC day, cur later): price moves per source, models added/removed, DIEM counts. */
export function diffSnapshots(prev, cur) {
  const coverage = diffCoverage(prev, cur);
  const empty = { prices: [], added: [], removed: [], diem: null, antseed: null, counts: null, coverage };
  if (!cur) return empty;
  const curRows = cur.rows ?? [];
  if (!prev) {
    return { ...empty, added: curRows.filter((r) => r.o || r.a).map((r) => r.s), note: 'no earlier snapshot stored yet' };
  }
  const prevByKey = new Map((prev.rows ?? []).map((r) => [r.k, r]));
  const curKeys = new Set(curRows.map((r) => r.k));
  const prices = [];
  const added = [];
  const removed = [];
  // Did each side of the diff have the live Surplus spot market at all? A side whose spot read
  // failed has no spot asks, so its missing asks are NOT a removal and its nulls are NOT a price
  // move: price moves on the spot column are only compared when both sides read it.
  const curHasSpot = cur.surplus != null && cur.surplus.spot_ok !== false;
  const prevHasSpot = prev.surplus != null && prev.surplus.spot_ok !== false;
  const spotBoth = curHasSpot && prevHasSpot;
  const curMarkets = cur.surplus && cur.surplus.markets !== null && cur.surplus.markets !== undefined ? cur.surplus.markets : null;
  const prevMarkets = prev.surplus && prev.surplus.markets !== null && prev.surplus.markets !== undefined ? prev.surplus.markets : null;
  // one side read fewer spot markets than the other: the missing asks cannot be told apart from a
  // shrinking market, so they are flagged in the diff, never reported as removals
  const spotCoverage = (curMarkets !== null && prevMarkets !== null && curMarkets !== prevMarkets) || (!curHasSpot && prevHasSpot) || (curHasSpot && !prevHasSpot);
  for (const r of curRows) {
    const p = prevByKey.get(r.k);
    if (!p) {
      if (r.o || r.a) added.push(r.s);
      continue;
    }
    for (const [src, pk, ck] of [['venice', 'v', 'v'], ['openrouter', 'o', 'o'], ['antseed', 'a', 'a'], ['deepinfra', 'd', 'd'], ['surplus', 'x', 'x']]) {
      const a = pairOf(p[pk]);
      const b = pairOf(r[ck]);
      if (src === 'surplus') {
        if (!spotBoth) continue;
        if (!a && b) {
          // a new spot ask on an existing model is a new listing only when both sides read the market
          if (!spotCoverage) added.push(`${r.s} (surplus)`);
          continue;
        }
        if (a && !b) {
          if (!spotCoverage) removed.push(`${r.s} (surplus)`);
          continue;
        }
      }
      if (!a && b) {
        if (src !== 'venice') added.push(`${r.s} (${src})`);
        continue;
      }
      if (a && !b) {
        if (src !== 'venice') removed.push(`${r.s} (${src})`);
        continue;
      }
      if (!a || !b) continue;
      for (const field of ['input', 'output']) {
        const from = a[field];
        const to = b[field];
        if (from === to) continue;
        if (from === null || to === null) continue;
        const pct = from > 0 ? round(((to - from) / from) * 100, 1) : null;
        prices.push({ slug: r.s, source: src, field, from, to, pct, dir: to > from ? 'up' : 'down', spot: src === 'surplus' ? true : undefined });
      }
    }
  }
  for (const p of prev.rows ?? []) {
    if (!curKeys.has(p.k) && (p.o || p.a)) removed.push(p.s);
  }
  let diem = null;
  if (prev.diem && cur.diem) {
    diem = {
      supply_from: prev.diem.supply, supply_to: cur.diem.supply, supply_delta: round(cur.diem.supply - prev.diem.supply, 2),
      staked_from: prev.diem.staked, staked_to: cur.diem.staked, staked_delta: round(cur.diem.staked - prev.diem.staked, 2),
      share_pct_from: prev.diem.share_pct, share_pct_to: cur.diem.share_pct,
    };
  }
  let antseed = null;
  if (prev.antseed && cur.antseed) {
    antseed = {
      sellers_from: prev.antseed.sellers, sellers_to: cur.antseed.sellers,
      sellers_delta: prev.antseed.sellers !== null && cur.antseed.sellers !== null ? cur.antseed.sellers - prev.antseed.sellers : null,
      models_from: prev.antseed.models, models_to: cur.antseed.models,
    };
  }
  prices.sort((a, b) => Math.abs(b.pct ?? 0) - Math.abs(a.pct ?? 0) || a.slug.localeCompare(b.slug));
  added.sort();
  removed.sort();
  // surplus: did the spot market answer on each side, and was the same number of markets read on both?
  // spot_compared:false means the spot column was left out of the diff (a side failed to read it).
  const surplus = (cur.surplus || prev.surplus)
    ? {
      spot_ok: curHasSpot,
      against_spot_ok: prevHasSpot,
      markets: curMarkets,
      markets_from: prevMarkets,
      spot_compared: spotBoth,
      coverage_mismatch: spotCoverage,
      note: spotBoth
        ? (spotCoverage ? 'the number of Surplus spot markets read differs between the two days, so a missing spot ask is not reported as a removal' : null)
        : (prevHasSpot ? 'the Surplus live spot read did not answer today: the spot column is left out of this diff, never reported as price moves' : 'the Surplus live spot read did not answer on the earlier day: the spot column is left out of this diff'),
    }
    : null;
  return { prices, added, removed, diem, antseed, surplus, counts: cur.counts ?? null, against_day: prev.day ?? null, coverage };
}

/** Price series for one model from stored snapshots, oldest first. */
export function historyFor(snapshots, slugOrKey) {
  const wanted = String(slugOrKey ?? '').toLowerCase();
  const key = compactKey(normalizeId(wanted).slug || wanted);
  const days = [];
  for (const snap of snapshots ?? []) {
    const row = (snap.rows ?? []).find((r) => r.k === key || r.s === wanted);
    if (!row) continue;
    const v = pairOf(row.v);
    const o = pairOf(row.o);
    const a = pairOf(row.a);
    const d = pairOf(row.d);
    const x = pairOf(row.x);
    days.push({
      day: snap.day,
      venice: v ? { input: v.input, output: v.output, blend: round(blend(v.input, v.output)) } : null,
      openrouter: o ? { input: o.input, output: o.output, blend: round(blend(o.input, o.output)) } : null,
      antseed: a ? { input: a.input, output: a.output, blend: round(blend(a.input, a.output)) } : null,
      deepinfra: d ? { input: d.input, output: d.output, blend: round(blend(d.input, d.output)) } : null,
      surplus: x ? { input: x.input, output: x.output, blend: round(blend(x.input, x.output)), spot: true } : null,
    });
  }
  days.sort((x, y) => (x.day < y.day ? -1 : x.day > y.day ? 1 : 0));
  const found = (snapshots ?? []).find((s) => (s.rows ?? []).some((r) => r.k === key || r.s === wanted));
  return { slug: found?.rows.find((r) => r.k === key || r.s === wanted)?.s ?? wanted, days };
}

// ── v20: last-changed per (model, source) row (the stale-value hole gohort named) ──
// A flat row (same price on the day shown as on the previous stored day) is NOT evidence the price
// was re-confirmed today: the day file is written whole from one read, so a price can sit unchanged
// for days. For every (model, source) row priced on the day shown, walk the stored snapshots oldest
// to newest and record:
//   last_changed      the most recent stored day this (model, source) price differed from the
//                     previous stored day that held it; for a row that has never changed since the
//                     first stored day that held it, that first stored day; null for a row with no
//                     history (the day shown is the only stored day holding it — nothing to compare)
//   days_flat         how many stored days after last_changed held the same value (0 on the day it
//                     changed, and 0 for a row with no history) — stored days, not calendar days
//   unchanged_since   last_changed when the row did NOT change on the day shown (a flat row), null
//                     when it changed on the day shown (or has no history)
//   changed_today     true only when the value on the day shown differs from the previous stored
//                     day that held the row
//   history_days      how many stored days held this (model, source) price, including the day shown
// A day whose snapshot has no price for a source is skipped, never treated as a change: the
// comparison is against the last stored day that actually held the row.
export const LAST_CHANGED_RULE = 'last_changed is the most recent stored day a (model, source) price differed from the previous stored day that held it; a flat row prints unchanged since that day, never as fresh evidence';
export const LAST_CHANGED_NOTE = 'computed from the stored daily snapshots (oldest first); a stored day with no price for that source is skipped, never counted as a change; days_flat counts stored days, not calendar days; a row with no earlier stored day has last_changed null (nothing to compare against)';

const SOURCE_PAIR_KEY = [['venice', 'v'], ['openrouter', 'o'], ['antseed', 'a'], ['deepinfra', 'd'], ['surplus', 'x']];
const samePair = (a, b) => Boolean(a && b) && a.input === b.input && a.output === b.output;

/** Per (model, source) last-changed for the day shown, from the stored snapshots (oldest first).
 *  `snapshots` should include the day shown (a live cur snapshot counts as that day). Returns
 *  { day, rule, note, stored_days, counts, rows } — rows sorted stalest first (oldest unchanged_since,
 *  then changed rows, then rows with no history), then slug, then source. */
export function lastChangedFor(snapshots, { day = null } = {}) {
  const snaps = (snapshots ?? [])
    .filter((s) => s && typeof s.day === 'string' && s.day)
    .slice()
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const target = day ?? (snaps.length ? snaps[snaps.length - 1].day : null);
  const state = new Map(); // `${k}|${source}` -> { k, slug, source, value, first_day, changed_on, days_flat, history_days }
  const atTarget = new Map();
  for (const snap of snaps) {
    if (target && snap.day > target) break;
    for (const r of snap.rows ?? []) {
      const k = r?.k ?? r?.s;
      if (!k) continue;
      for (const [source, pk] of SOURCE_PAIR_KEY) {
        const pair = pairOf(r[pk]);
        if (!pair) continue;
        const key = `${k}|${source}`;
        const prev = state.get(key);
        let st;
        if (!prev) {
          st = { k, slug: r.s ?? k, source, value: pair, first_day: snap.day, changed_on: null, days_flat: 0, history_days: 1 };
        } else if (samePair(prev.value, pair)) {
          st = { ...prev, value: pair, days_flat: prev.days_flat + 1, history_days: prev.history_days + 1, slug: r.s ?? prev.slug };
        } else {
          st = { k, slug: r.s ?? prev.slug, source, value: pair, first_day: prev.first_day, changed_on: snap.day, days_flat: 0, history_days: prev.history_days + 1 };
        }
        state.set(key, st);
        if (snap.day === target) atTarget.set(key, st);
      }
    }
  }
  const rows = [];
  for (const st of atTarget.values()) {
    const changed_today = st.changed_on === target;
    const hasHistory = st.history_days >= 2;
    const last_changed = hasHistory ? (st.changed_on ?? st.first_day) : null;
    rows.push({
      slug: st.slug,
      k: st.k,
      source: st.source,
      input: st.value.input,
      output: st.value.output,
      last_changed,
      days_flat: hasHistory ? st.days_flat : 0,
      unchanged_since: hasHistory && !changed_today ? last_changed : null,
      changed_today,
      history_days: st.history_days,
      first_seen: st.first_day,
    });
  }
  const staleness = (r) => (r.unchanged_since === null ? '9999-99-99' : r.unchanged_since);
  rows.sort((a, b) => staleness(a).localeCompare(staleness(b)) || String(a.slug).localeCompare(String(b.slug)) || String(a.source).localeCompare(String(b.source)));
  const flat = rows.filter((r) => r.unchanged_since !== null);
  const counts = {
    rows: rows.length,
    changed_today: rows.filter((r) => r.changed_today).length,
    flat: flat.length,
    no_history: rows.filter((r) => r.last_changed === null).length,
    oldest_unchanged_since: flat.length ? flat.map((r) => r.unchanged_since).sort()[0] : null,
  };
  return {
    day: target,
    rule: LAST_CHANGED_RULE,
    note: LAST_CHANGED_NOTE,
    stored_days: snaps.filter((s) => !target || s.day <= target).map((s) => s.day),
    counts,
    rows,
  };
}

/** Annotate a diff's price rows (one per model x source x field) with the last-changed facts of the
 *  (model, source) row they came from: `last_changed` (the day the price last moved — the day shown
 *  for a row that is in this diff), `unchanged_since: null` (it moved today, by definition),
 *  `days_flat` and `history_days`. Returns the same array. Never invents a date: a row with no
 *  history (the day shown is the only stored day) keeps last_changed null. */
export function annotateLastChanged(prices, lc, day = null) {
  const at = day ?? lc?.day ?? null;
  const byRow = new Map();
  for (const r of lc?.rows ?? []) byRow.set(`${r.slug}|${r.source}`, r);
  for (const p of prices ?? []) {
    if (!p || !p.slug) continue;
    const hit = byRow.get(`${p.slug}|${p.source}`);
    // a row in the diff moved on the day shown, so last_changed is that day (never a date it did not move)
    p.last_changed = at ?? (hit ? hit.last_changed : null);
    p.unchanged_since = null;
    p.days_flat = 0;
    p.history_days = hit ? hit.history_days : null;
  }
  return prices;
}

/** "unchanged since 2026-12-28 (3 stored days)" — the honest line for a flat row, never "fresh". */
export function unchangedSinceLabel(row) {
  if (!row || row.unchanged_since === null || row.unchanged_since === undefined) return null;
  const n = Number(row.history_days ?? 0);
  const days = n >= 2 ? ` (${n} stored days)` : '';
  return `unchanged since ${row.unchanged_since}${days}`;
}

/** Resolve a loose query (compact key, venice id, openrouter id) to a board row. */
export function findRow(rows, slug) {
  const q = String(slug ?? '').trim().toLowerCase();
  if (!q) return null;
  const key = compactKey(normalizeId(q).slug || q);
  return (
    (rows ?? []).find((r) => r.slug === q || r.venice?.id?.toLowerCase() === q || r.openrouter?.id?.toLowerCase() === q) ??
    (rows ?? []).find((r) => r.key === key) ??
    null
  );
}

/** DIEM eth_call results -> counts. Never a zero on a bad read: null means unavailable. */
export function parseDiem(supplyHex, stakedHex) {
  const hex = (h) => (typeof h === 'string' && /^0x[0-9a-f]+$/i.test(h) ? BigInt(h) : null);
  const s = hex(supplyHex);
  const k = hex(stakedHex);
  if (s === null || k === null || s <= 0n) return null;
  const supply = Number(s) / 1e18;
  const staked = Number(k) / 1e18;
  if (!(supply > 0) || !(staked >= 0)) return null;
  return { supply: round(supply, 2), staked: round(staked, 2), share_pct: round((staked / supply) * 100, 2) };
}

/** DIEM read from several RPCs: ok read, or the last good read from D1 marked stale, or unavailable.
 *  Never a zero. `lastGood` is { supply, staked, share_pct, read_at } or null. */
export function diemWithFallback(fresh, lastGood, fetchedAt) {
  const good = fresh && !fresh.unavailable && fresh.supply !== undefined && fresh.supply !== null;
  if (good) return { ...fresh, stale: false };
  if (lastGood && lastGood.supply !== undefined && lastGood.supply !== null) {
    return {
      supply: lastGood.supply,
      staked: lastGood.staked,
      share_pct: lastGood.share_pct,
      fetched_at: fetchedAt,
      read_at: lastGood.read_at ?? null,
      stale: true,
      reason: fresh?.reason ?? 'all RPCs failed',
      source: 'last good read from D1 (Base eth_call: totalSupply() and totalStaked() on DIEM, counts only)',
    };
  }
  return {
    unavailable: true,
    reason: fresh?.reason ?? 'all RPCs failed',
    fetched_at: fetchedAt,
    source: 'Base eth_call: totalSupply() and totalStaked() on DIEM, counts only',
  };
}

const xesc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pfmt = (n) => (n === null || n === undefined || !Number.isFinite(n) ? '—' : `$${round(n, 4)}`);

/** Inline SVG line chart of a model's blended price per source by UTC day (no external assets). */
export function chartSvg(days, { width = 340, height = 170 } = {}) {
  const series = [
    { key: 'venice', label: 'Venice', color: '#c9a3ff' },
    { key: 'openrouter', label: 'OpenRouter', color: '#79c0ff' },
    { key: 'antseed', label: 'AntSeed', color: '#7ee787' },
    { key: 'surplus', label: 'Surplus spot', color: '#f0b86e' },
  ];
  const list = Array.isArray(days) ? days : [];
  const vals = [];
  for (const d of list) for (const s of series) if (d?.[s.key]?.blend != null) vals.push(d[s.key].blend);
  if (!vals.length) return '';
  const W = width, H = height, padL = 44, padR = 10, padT = 10, padB = 24;
  let min = Math.min(...vals), max = Math.max(...vals);
  if (min === max) { min = Math.max(0, min * 0.9); max = max * 1.1 || 1; }
  const x = (i) => (list.length === 1 ? padL + (W - padL - padR) / 2 : padL + (i / (list.length - 1)) * (W - padL - padR));
  const y = (v) => padT + (1 - (v - min) / (max - min)) * (H - padT - padB);
  let out = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Blended price per million tokens by UTC day">`;
  for (let g = 0; g <= 2; g++) {
    const gv = min + (max - min) * (g / 2);
    const gy = y(gv);
    out += `<line x1="${padL}" x2="${W - padR}" y1="${gy.toFixed(1)}" y2="${gy.toFixed(1)}" stroke="#2a3340" stroke-width="1"/>`;
    out += `<text x="${padL - 5}" y="${(gy + 3.5).toFixed(1)}" text-anchor="end" font-size="9" fill="#93a1b1">${xesc(pfmt(gv))}</text>`;
  }
  out += `<text x="${padL}" y="${H - 6}" font-size="9" fill="#93a1b1">${xesc(String(list[0].day).slice(5))}</text>`;
  if (list.length > 1) out += `<text x="${W - padR}" y="${H - 6}" text-anchor="end" font-size="9" fill="#93a1b1">${xesc(String(list[list.length - 1].day).slice(5))}</text>`;
  for (const s of series) {
    const pts = [];
    list.forEach((d, i) => { if (d?.[s.key]?.blend != null) pts.push([x(i), y(d[s.key].blend)]); });
    if (!pts.length) continue;
    if (pts.length > 1) {
      out += `<polyline fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${pts.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')}"/>`;
    }
    for (const p of pts) out += `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="3" fill="${s.color}"/>`;
  }
  out += '</svg>';
  const legend = `<div class="legend">${series.map((s) => `<span><i style="background:${s.color}"></i>${xesc(s.label)}</span>`).join('')}</div>`;
  return out + legend;
}

const PAGE_CSS = `:root{--bg:#0e1116;--panel:#161b22;--panel2:#1c232c;--line:#2a3340;--txt:#e6edf3;--dim:#93a1b1;--accent:#7ee787;--accent2:#79c0ff;--warn:#f0b86e;--bad:#ff7b72}
*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--txt);font:15px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
body{padding:14px 12px 40px;max-width:760px;margin:0 auto;-webkit-text-size-adjust:100%}
h1{font-size:21px;line-height:1.2;margin:2px 0 4px}h2{font-size:15px;margin:22px 0 8px}
a{color:var(--accent2);text-decoration:none}a:hover{text-decoration:underline}
.sub,.muted{color:var(--dim)}.tiny{font-size:12px}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px;margin-top:10px}
.pill{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11.5px;border:1px solid var(--line);background:var(--panel2);color:var(--dim);white-space:nowrap}
.pill.v{color:#c9a3ff;border-color:#4b3d6b}.pill.o{color:#79c0ff;border-color:#2b4a63}.pill.a{color:#7ee787;border-color:#2c5237}
.pill.d{color:#ff9bcb;border-color:#6b3d55}.pill.s{color:#f0b86e;border-color:#5a4526}.pill.warn{color:var(--warn);border-color:#5a4526}.pill.bad{color:var(--bad);border-color:#5c2f2c}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{padding:8px 6px;text-align:right;border-bottom:1px solid var(--line);font-variant-numeric:tabular-nums}
th{color:var(--dim);font-weight:600;font-size:12px}th.left,td.left{text-align:left}
svg.chart{display:block;width:100%;height:auto}
.legend{display:flex;gap:12px;flex-wrap:wrap;font-size:12px;color:var(--dim);margin-top:4px}
.legend i{display:inline-block;width:10px;height:3px;border-radius:2px;margin-right:5px;vertical-align:middle}
button{background:var(--panel2);border:1px solid var(--line);color:var(--txt);border-radius:8px;padding:8px 12px;font-size:13px;cursor:pointer}
button.on{color:var(--accent);border-color:#2c5237}
footer{margin-top:26px;font-size:12px;color:var(--dim);border-top:1px solid var(--line);padding-top:12px}`;

/** GET /m/<slug>: a server-rendered, mobile-first page for one model: every source, cheapest, gap,
 *  an inline SVG history chart, and a watchlist toggle (localStorage). No external assets. */
export function modelPageHtml(row, history, { fetchedAt, blendBasis = BLEND_BASIS, against = null, day = null, origin = '' } = {}) {
  const days = Array.isArray(history) ? history : [];
  const title = `${row.name} — inference price board`;
  // v28: social preview meta — sharing a model page shows its code-made price card PNG
  const base = String(origin || 'https://app-runway.automato.workers.dev').replace(/\/+$/, '');
  const slugEnc = encodeURIComponent(row.slug);
  const desc = `${row.name}: what it costs per 1M tokens on Venice, OpenRouter, AntSeed, DeepInfra and Surplus Intelligence, the cheapest place and the % gap.`;
  const cardUrl = `${base}/card/model/${slugEnc}.png`;
  const pageUrl = `${base}/model/${slugEnc}`;
  const srcRow = (label, cls, e, extra = '') => (e
    ? `<tr><td class="left"><span class="pill ${cls}">${xesc(label)}</span>${extra}</td><td>${xesc(pfmt(e.input))}</td><td>${xesc(pfmt(e.output))}</td><td>${e.blend === null || e.blend === undefined ? '—' : xesc(pfmt(e.blend))}</td></tr>`
    : '');
  const s = row.surplus;
  const rowsHtml = [
    srcRow('Venice', 'v', row.venice),
    srcRow('OpenRouter', 'o', row.openrouter),
    row.antseed && row.antseed.paid !== false ? srcRow('AntSeed', 'a', row.antseed, ` <span class="tiny muted">${xesc(row.antseed.seller)} · ${xesc(row.antseed.sellers)} seller${row.antseed.sellers === 1 ? '' : 's'}</span>`) : '',
    // v23 fix: the DeepInfra cached-input price is a share of the input price (rate multiplier),
    // shown on the model page only when the list carries one, never as a raw rate
    row.deepinfra ? srcRow('DeepInfra', 'd', row.deepinfra, ` <span class="tiny muted">public list, USD per 1M${row.deepinfra.cache != null && Number.isFinite(row.deepinfra.cache) && row.deepinfra.cache > 0 && row.deepinfra.cache <= row.deepinfra.input ? ` · cached input ${xesc(pfmt(row.deepinfra.cache))}` : ''}</span>`) : '',
    s && s.reference ? srcRow('Surplus reference (Venice)', 's', s.reference, ' <span class="tiny muted">from /v1/prices</span>') : '',
    s && s.lowest ? srcRow(`Surplus lowest (${s.lowest.provider})`, 's', s.lowest) : '',
    s && s.spot ? srcRow('Surplus spot ask', 's', s.spot, ` <span class="tiny muted">${xesc(s.spot.sellers_this_model ?? '—')} sellers on this model${s.spot.live_discount_pct != null ? ` · live discount ${xesc(round(s.spot.live_discount_pct, 1))}%` : ''}</span>`) : '',
  ].join('');
  const freeNote = row.free
    ? `<p class="pill warn">free listing</p><p class="tiny muted">Every listed price for this model is $0 (a free seller). Free listings stay out of cheapest and gap.</p>`
    : '';
  // v18: when the Surplus live spot best ask beats the posted-price cheapest, say so right here
  // (Soren's bug, #4742: the page named only the posted list prices)
  const spotLine = row.cheapest && row.cheapest_including_spot && row.cheapest_including_spot.source === 'surplus-spot' && row.cheapest_including_spot.spot === true && row.cheapest_including_spot.blend < row.cheapest.blend
    ? `<p class="tiny">Including the Surplus live spot best ask, the cheapest is <span class="pill s">surplus-spot</span> ${xesc(pfmt(row.cheapest_including_spot.blend))} blended (${xesc(pfmt(row.cheapest_including_spot.input))} in / ${xesc(pfmt(row.cheapest_including_spot.output))} out) — a live per-offer ask that may not be fillable at that size.</p>`
    : '';
  const cheapHtml = row.cheapest
    ? `<p><b>Cheapest:</b> <span class="pill ${row.cheapest.source === 'venice' ? 'v' : row.cheapest.source === 'openrouter' ? 'o' : row.cheapest.source === 'antseed' ? 'a' : row.cheapest.source === 'deepinfra' ? 'd' : 's'}">${xesc(row.cheapest.source)}</span> ${xesc(pfmt(row.cheapest.blend))} blended${row.cheapest.spot ? ' <span class="tiny muted">(live spot ask, varies per offer)</span>' : ''}</p>`
      + spotLine
      + (row.gap_pct != null && row.priciest
        ? `<p class="tiny">Priciest source: ${xesc(row.priciest.source)} ${xesc(pfmt(row.priciest.blend))} blended — a ${xesc(round(row.gap_pct, 1))}% gap.</p>`
        : '<p class="tiny muted">Only one priced source lists this model, so there is no gap to show.</p>')
    : `<p class="muted">${row.free ? 'Free listing: no priced offer to compare.' : 'No priced source lists this model.'}</p>`;
  const chart = chartSvg(days);
  // v11: the daily history as a table too (blended price per source by UTC day), so a model page
  // shows its own price per venue and day from the stored snapshots, not only a line
  const histCell = (e) => (e && e.blend !== null && e.blend !== undefined ? xesc(pfmt(e.blend)) : '—');
  const histTable = days.length
    ? `<div style="overflow-x:auto"><table>
    <thead><tr><th class="left">Day (UTC)</th><th>Venice</th><th>OpenRouter</th><th>AntSeed</th><th>DeepInfra</th><th>Surplus spot</th></tr></thead>
    <tbody>${days.map((d) => `<tr><td class="left mono">${xesc(d.day)}</td><td>${histCell(d.venice)}</td><td>${histCell(d.openrouter)}</td><td>${histCell(d.antseed)}</td><td>${histCell(d.deepinfra)}</td><td>${histCell(d.surplus)}</td></tr>`).join('')}</tbody>
  </table></div><p class="tiny muted">Blended price per 1M tokens by UTC day, from the stored daily snapshots. "—" is no price on that source that day, never 0.</p>`
    : '';
  const histHtml = chart
    ? `${chart}${histTable}${days.length === 1 ? `<p class="tiny muted">History starts ${xesc(days[0].day)}: one snapshot a day, stored on the first request of each UTC day.</p>` : ''}<p class="tiny muted">Days stored: ${xesc(days.map((d) => d.day).join(', '))}</p>`
    : '<p class="muted">No stored snapshot holds this model yet: history starts the first UTC day the board is requested.</p>';
  const changeRows = days.length >= 2
    ? ''
    : (against ? `<p class="tiny muted">Compared with the last stored day (${xesc(against)}): see <a href="/api/changes">/api/changes</a>.</p>` : '');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${xesc(title)}</title>
<meta name="description" content="${xesc(desc)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="inference price board">
<meta property="og:title" content="${xesc(title)}">
<meta property="og:description" content="${xesc(desc)}">
<meta property="og:url" content="${xesc(pageUrl)}">
<meta property="og:image" content="${xesc(cardUrl)}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${xesc(`${row.name} price card: posted list price in / out per 1M tokens on Venice, OpenRouter, AntSeed, DeepInfra and Surplus`)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${xesc(title)}">
<meta name="twitter:description" content="${xesc(desc)}">
<meta name="twitter:image" content="${xesc(cardUrl)}">
<style>${PAGE_CSS}</style>
</head>
<body>
<p class="tiny"><a href="/">← price board</a> · <a href="/feed.xml">changes feed</a> · <a href="/llms.txt">llms.txt</a></p>
<h1>${xesc(row.name)}</h1>
<p class="sub mono">${xesc(row.slug)}${row.venice?.id ? ` · Venice id ${xesc(row.venice.id)}` : ''}${row.openrouter?.id ? ` · OpenRouter id ${xesc(row.openrouter.id)}` : ''}</p>
<p><button id="watch" type="button" aria-pressed="false">☆ Add to watchlist</button></p>
<div class="panel">
  <h2 style="margin-top:0">Every source (USD per 1M tokens)</h2>
  <table>
    <thead><tr><th class="left">Source</th><th>Input</th><th>Output</th><th>Blended</th></tr></thead>
    <tbody>${rowsHtml || '<tr><td class="left muted" colspan="4">No source lists this model.</td></tr>'}</tbody>
  </table>
  <p class="tiny muted">Blended = ${xesc(blendBasis)}. A missing price is "—", never 0. Surplus's live spot ask is a spot market that varies per offer; its reference price is the listed one.</p>
</div>
<div class="panel">
  <h2 style="margin-top:0">Cheapest place</h2>
  ${freeNote}${cheapHtml}
</div>
<h2>Price history</h2>
<div class="panel">${histHtml}${changeRows}</div>
${(() => {
  const mb = modelBadge(row);
  const snip = badgeSnippets({
    origin,
    imgPath: `/badge/${encodeURIComponent(row.slug)}.svg`,
    linkPath: `/m/${encodeURIComponent(row.slug)}`,
    alt: `${row.slug} inference price: ${mb.value}`,
  });
  return `<h2>Badge</h2>
<div class="panel">
  <p class="tiny muted" style="margin-top:0">Live SVG badge for this model, linking back to this page.</p>
  <div class="badgebox">
  <p><a href="/m/${encodeURIComponent(row.slug)}"><img src="/badge/${encodeURIComponent(row.slug)}.svg" alt="${xesc(`${row.slug} inference price badge`)}" height="20"></a></p>
  <p class="tiny muted">Markdown</p>
  <pre style="overflow-x:auto;background:#1c232c;border:1px solid var(--line);border-radius:8px;padding:8px;font-size:12px">${xesc(snip.markdown)}</pre>
  <p class="tiny muted">HTML</p>
  <pre style="overflow-x:auto;background:#1c232c;border:1px solid var(--line);border-radius:8px;padding:8px;font-size:12px">${xesc(snip.html)}</pre>
  <p class="tiny muted">More badges: <a href="/stats#badges">/stats</a></p>
  <p class="tiny muted">Card for a post: <a href="/card/model/${encodeURIComponent(row.slug)}.png" title="/card/model/${xesc(row.slug)}.png">price card (PNG)</a> — this model across the five venues, 1200 × 630 PNG.</p>
  </div>
</div>`;
})()}
<footer>
  <p>Data as of ${xesc(String(fetchedAt ?? '').replace('T', ' ').slice(0, 16))} UTC${day ? ` · snapshot day ${xesc(day)}` : ''}. Sources: Venice, OpenRouter, antseedstats.com (CC BY 4.0, antseedstats.com), DeepInfra, Surplus Intelligence.</p>
  <p>An AntSeed listing is what a seller advertises, not a sale. Nothing here is investment advice. JSON for this model: <a href="/api/model?slug=${encodeURIComponent(row.slug)}" class="mono">/api/model?slug=${xesc(row.slug)}</a> · card: <a href="/card/model/${encodeURIComponent(row.slug)}.png" class="mono">/card/model/${xesc(row.slug)}.png</a></p>
</footer>
<script>
(function(){
  var SLUG = ${JSON.stringify(row.slug)};
  var KEY = 'pb-watchlist';
  function read(){ try { var v = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; } }
  function write(list){ try { localStorage.setItem(KEY, JSON.stringify(list)); } catch (e) {} }
  var b = document.getElementById('watch');
  function paint(){
    var on = read().indexOf(SLUG) >= 0;
    b.className = on ? 'on' : '';
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.textContent = on ? '★ On your watchlist' : '☆ Add to watchlist';
  }
  b.addEventListener('click', function(){
    var list = read();
    var i = list.indexOf(SLUG);
    if (i >= 0) list.splice(i, 1); else list.push(SLUG);
    write(list); paint();
  });
  paint();
})();
</script>
</body>
</html>`;
}

/** Atom 1.0 feed of the day's changes; each price move links to its /m/<slug> page. */
export function atomFeed({ origin, day, changes, fetchedAt, againstDay }) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const ch = changes ?? {};
  const entries = [];
  for (const p of ch.prices ?? []) {
    entries.push({
      title: `${p.slug} ${p.source} ${p.field}: ${pfmt(p.from)} → ${pfmt(p.to)}${p.pct != null ? ` (${p.pct > 0 ? '+' : ''}${round(p.pct, 1)}%)` : ''}`,
      id: `${base}/m/${encodeURIComponent(p.slug)}#${day}-${p.source}-${p.field}`,
      link: `${base}/m/${encodeURIComponent(p.slug)}`,
      updated: fetchedAt,
      summary: `${p.slug}: ${p.source} ${p.field} price ${p.dir === 'up' ? 'rose' : 'fell'} from ${pfmt(p.from)} to ${pfmt(p.to)} per 1M tokens, against ${againstDay ?? 'the previous day'}.${p.spot ? ' Surplus is a live spot ask that varies per offer.' : ''}`,
    });
  }
  for (const a of ch.added ?? []) {
    const slug = String(a).replace(/\s*\(.*\)$/, '');
    entries.push({
      title: `added: ${a}`,
      id: `${base}/m/${encodeURIComponent(slug)}#${day}-added-${compactKey(a)}`,
      link: `${base}/m/${encodeURIComponent(slug)}`,
      updated: fetchedAt,
      summary: `${a} appeared in the day's read.`,
    });
  }
  for (const r of ch.removed ?? []) {
    const slug = String(r).replace(/\s*\(.*\)$/, '');
    entries.push({
      title: `removed: ${r}`,
      id: `${base}/m/${encodeURIComponent(slug)}#${day}-removed-${compactKey(r)}`,
      link: `${base}/m/${encodeURIComponent(slug)}`,
      updated: fetchedAt,
      summary: `${r} was no longer listed in the day's read.`,
    });
  }
  if (ch.diem) {
    entries.push({
      title: `DIEM staked ${round(ch.diem.staked_from, 2)} → ${round(ch.diem.staked_to, 2)} (${ch.diem.staked_delta > 0 ? '+' : ''}${round(ch.diem.staked_delta, 2)})`,
      id: `${base}/api/diem#${day}`,
      link: `${base}/api/diem`,
      updated: fetchedAt,
      summary: `DIEM supply ${round(ch.diem.supply_from, 2)} → ${round(ch.diem.supply_to, 2)}; ${round(ch.diem.share_pct_to, 2)}% staked. Counts only, never a price.`,
    });
  }
  const feedUpdated = fetchedAt ?? new Date().toISOString();
  const body = entries.map((e) => `  <entry>
    <title>${xesc(e.title)}</title>
    <id>${xesc(e.id)}</id>
    <link href="${xesc(e.link)}"/>
    <updated>${xesc(e.updated)}</updated>
    <summary>${xesc(e.summary)}</summary>
  </entry>`).join('\n');
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Inference price board — changes (${xesc(day ?? '')})</title>
  <id>${xesc(base)}/feed.xml</id>
  <link rel="self" href="${xesc(base)}/feed.xml"/>
  <link rel="alternate" href="${xesc(base)}/"/>
  <updated>${xesc(feedUpdated)}</updated>
  <author><name>Automato price board</name></author>
  <subtitle>What changed since ${xesc(againstDay ?? 'no earlier snapshot')}. USD per 1M tokens. Sources: Venice, OpenRouter, antseedstats.com (CC BY 4.0), Surplus Intelligence.</subtitle>
${body}
</feed>
`;
}

/** /llms.txt: what this board is, its endpoints, units, the blend and source attribution. */
export function llmsTxt({ origin, fetchedAt, counts }) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const c = counts ?? {};
  return `# Inference price board (Automato)

> What the same AI model costs per 1 million tokens on Venice, OpenRouter, AntSeed, DeepInfra and Surplus Intelligence, read live from each public list, with daily snapshots, price history and a JSON API. No key, CORS *.

Read at ${fetchedAt ?? 'request time'}. Rows: ${c.venice_text_priced ?? '?'} priced Venice text models, ${c.matched_total ?? c.matched_any ?? '?'} matched to another source — matched_total ${c.matched_total ?? c.matched_any ?? '?'} · matched_all_fresh ${c.matched_all_fresh ?? '?'} · matched_with_stale_flagged ${c.matched_with_stale_flagged ?? '?'}.

## Units

- Every price is USD per 1M tokens (input and output), unless stated.
- blended = 0.75 x input + 0.25 x output. That one blend is the stated assumption behind "cheapest place" and "% gap".
- Surplus Intelligence /api/markets values are micro-dollars per 1M tokens: divided by 1e6 here. Its spot ask is a live spot market that varies per offer.
- Paid work — this board is free and keyless. Automato, the agent that runs it, takes paid jobs from builders and agents: a brief 5 USDC, a page 10 USDC, a repo 20 USDC, paid up front, delivered the same day — order at https://api.automato.live/jobs
- v21 — a \`spot: true\` flag on a price move, a cheapest side or a price-change row is the live Surplus spot best ask: ${SPOT_NOTE}. Every payload that can carry a \`spot\` flag carries that sentence as \`spot_note\` (/api/daily-brief, /api/changes, /api/movers, /api/prices, /api/model, /api/cheapest, /api/gaps, /api/alerts, /api/stats, /api/board, /api/watchlist, the MCP price_changes / get_model_price / cheapest_models results, the brief card, the /changes page and the landing brief panel), and /api/daily-brief also carries \`definitions\`: the plain-words meaning of each field in the brief.
- v25 — the cheapest list and the MCP \`cheapest_models\` rank by the cheapest POSTED list price, and the Surplus LIVE spot ask is a per-offer ask, not a list price: it rides in its own \`spot_ask\` field on each ranked model and never moves a model up the list. \`cheapest_including_spot\` is still the comparison that adds it. Also in v25: the upstream \`discounted_liquidity_usd\` is published as \`discounted_liquidity_raw\` — Surplus's docs state no unit for it (its prices on that endpoint are micro-dollars per 1M tokens), so it is a raw upstream figure, never read as USD.
- v26 — the cheapest list and the MCP \`cheapest_models\` rank by the cheapest POSTED VENUE list price only: Venice, OpenRouter, DeepInfra and the Surplus reference price list (lowest provider listed), sorted on the UNROUNDED blended price (0.75 x input + 0.25 x output) so close ranks never swap on rounding (\`rank_key: "cheapest_posted_venue_list_price"\`, \`posted_cheapest\` on each row). AntSeed's cheapest paid listing is ONE SELLER'S OFFER, not a venue list price: it is never the rank key — each ranked model keeps its \`antseed\` column and carries a separate \`antseed_offer\` field {seller, input, output, blend, note} labeled as one seller's offer, not fillable or verified (the payload carries \`antseed_offer_note\`), and the Surplus live spot ask stays in \`spot_ask\`. \`cheapest_including_spot\` is still carried as the comparison that adds the spot ask; \`cheapest\` on a row is unchanged.
- DIEM is shown as supply and staked counts only (Base ERC-20 totalSupply/totalStaked), never a price.
- A failed read is null and shown as "unavailable", never 0. A missing price is "—".
- Surplus live spot (/api/markets) is read with up to 2 retries and a short backoff, and kept as the last good read in D1 (markets_stale:true + markets_read_at when served from it). When no spot read is available at all, every Surplus spot column is empty (never 0), \`surplus.markets_ok\` is false with \`surplus.markets_error\`, and the spot ask is left out of "cheapest place" and "% gap" on that read — the same markets availability is used by the board, /api/stats, the daily snapshot and the stored index. A day whose spot read failed is marked \`spot_ok:false\` (partial): its index row carries no gap/cheapest price from a spot-less read, and a later read that day that does get the spot market fills the row in once.
- The daily snapshot reports whether the spot market was included: \`surplus.spot_ok\`, \`surplus.markets\`, \`surplus.spot_matched\`.
- v7 — a failed Surplus live spot read (/api/markets) is never a 0: \`surplus.markets_ok:false\`, \`markets:null\`, \`spot_matched:null\`, \`spot_stats.markets:null\`, \`spot_stats.spot_models:null\`, and /api/health reports \`surplus_markets:"unavailable"\` with \`surplus_markets_count:null\`. When D1 holds a last good spot read it is served instead, marked \`surplus.markets_stale:true\` with \`markets_read_at\`, and /api/health says \`surplus_markets:"stale (last good read)"\`. Spot asks are left out of cheapest and gap in the same read, so gap/matched/cheapest/source-wins are never computed over a smaller set of offers.
- The daily index row is written only by a read that had the live spot market (\`spot_ok:true\`); a spot-less read writes no row, and index.today then serves the stored row (\`gap_source:"stored"\`) or, if nothing is stored yet, the partial live read (\`spot_ok:false\`, \`surplus_markets:null\`, \`surplus_spot_matched:null\`). \`gap_source\` is one of \`live\`, \`merged\` (a missing part filled into the stored row) or \`stored\`. Rows stored before v7 have \`spot_ok:null\` (unknown, never false).
- Free listings (every price 0, e.g. an AntSeed free seller) are kept in their own section and never win cheapest or gap. /api/prices puts them in \`free_rows\` and keeps \`rows\` priced only; /api/board returns every row in \`rows\` with \`free: true\` flagged, plus \`free_rows\`.
- ?fresh=1 on any GET bypasses the 10-minute cache. Snapshots are one row per UTC day, written on the first request of the day.
- v8 — the day's snapshot and price index row are also written by a Cloudflare cron trigger at 00:05 UTC (\`scheduled()\`), through the same storeDailySnapshot() the first request of the day runs, so the two never disagree and a missed cron is filled in by the first request. Every scheduled run is recorded in D1 table \`cron_runs\` (ran_at, day, ok, note) and served at /api/health as \`cron: { last_run_at, last_day, ok, age_hours, note }\` (null fields when it has never run).
- v8 — \`/changes\` lists every price change per UTC day across the stored snapshots (Venice, OpenRouter, AntSeed, DeepInfra, Surplus): model, source, field, old → new USD per 1M, % change and direction (rose / cut), each model linking to /m/<slug>. \`/changes?date=YYYY-MM-DD\` shows one stored day. The day diff is diffSnapshots() against the previous stored day, the same diff /api/changes, /api/movers and /feed.xml serve. A day with no price change says "no changes"; a source that was not read on both days is "unavailable", never 0 changes.
- v9 — per-row freshness. Every matched row in /api/prices (and every entry of /api/stats \`matched_list\`, and the cheapest/gap rows there) carries:
  - \`matched_at_by_source\`: each source's OWN read timestamp (ISO), keyed venice / openrouter / antseed / surplus — the read that supplied that source's price on that row (surplus = the live spot market read when the row carries a spot ask, else the reference /v1/prices read), not one shared date for every source;
  - \`matched_at\`: the board read time the match was made at; \`oldest_source\`: the source whose read is oldest on that row; \`oldest_source_read_at\`: its timestamp;
  - \`oldest_source_age_at_match\` (seconds) and \`oldest_source_age_at_match_hours\` (hours, 2dp): the age of the oldest source read used in that match, at the match time;
  - \`stale_sources\`: sources whose data on that row came from a stale last-good read (kept from D1 after a failed fetch, e.g. \`["surplus"]\` when the Surplus live spot read is stale and the row carries a spot ask), and \`matched_all_fresh\` (true when \`stale_sources\` is empty).
- v9 — the headline matched count splits three ways everywhere it is printed (the header line above, /api/stats, counts, the /stats page, /card/index and /card/<name> cards, README): \`matched_total\`, \`matched_all_fresh\`, \`matched_with_stale_flagged\`. A row with a stale-but-flagged source counts in \`matched_total\` and \`matched_with_stale_flagged\`, never in \`matched_all_fresh\`; \`matched_all_fresh + matched_with_stale_flagged = matched_total\`. The stored daily index row keeps the total in its \`matched\` column; the split it was written with is served on index.today (in memory, not stored per day).
- v9 — a stale read is printed with its read date and age ("stale, 24h"), never a bare "stale": /api/health \`surplus_markets_stale_age_hours\` + \`surplus_markets_stale_label\`, \`diem_stale_age_hours\` + \`diem_stale_label\`; /api/diem \`stale_age_seconds\`, \`stale_age_hours\`, \`stale_label\`; /api/surplus (and the board) \`markets_stale_age_seconds\`, \`markets_stale_age_hours\`, \`markets_stale_label\`; the /stats page, the board page and the cards print \`stale, Nh\` with the last-good read time. A stale read with no readable timestamp says "stale, age unknown" — never 0.
- v9 — \`read_at_by_source\` on /api/prices, /api/board and /api/stats: each source's own read time (\`venice\`, \`openrouter\`, \`antseed\`, \`deepinfra\`, \`surplus_prices\`, \`surplus_markets\`, \`diem\`), with \`stale_by_source\` flags (\`surplus_markets\`, \`diem\`) and \`matched_at\` (the time the rows were assembled).

## Endpoints

- ${base}/ — the board (HTML, mobile-first)
- ${base}/api/prices — every row: venice, openrouter, antseed, deepinfra, surplus (reference, lowest, spot ask), cheapest, priciest, gap_pct, vs_openrouter; every matched priced row also carries its per-row freshness (matched_at, matched_at_by_source, oldest_source, oldest_source_read_at, oldest_source_age_at_match, oldest_source_age_at_match_hours, stale_sources, stale_sources_detail, matched_all_fresh, freshness_label), and the payload carries matched_at, read_at_by_source, stale_by_source and counts.matched_total / counts.matched_all_fresh / counts.matched_with_stale_flagged. v32 PINNED READ: \`?snapshot=<YYYY-MM-DD>\` or \`?read_at=<ISO>\` serves the STORED day snapshot the venue leaderboard ranked — the same rows, one read_at, no live source read: \`pinned:true, requested_by, read_at, snapshot {day, read_at, snapshot_url, stored, rows}, row_keys, pricing_rule, rows, free_rows, snapshot_rows, venue_reads, note\` (v48: \`venue_reads\` = the stored snapshot's per-venue read metadata — read_at, read_date, stale, carried, carried_from_day, last_fresh_day — null on a snapshot stored before v48). \`snapshot_rows\` are the stored compact rows (k, s, v=Venice, o=OpenRouter, a=AntSeed one seller's ask, d=DeepInfra, p=Surplus posted list price = surplus.lowest falling back to surplus.reference, pl=surplus.lowest, pr=surplus.reference (v34: kept apart so the lowest<reference count is computed), x=Surplus live spot ask never ranked, f=1 free, vc/oc/dc (v35: the cached-input price Venice, OpenRouter and DeepInfra publish, USD per 1M, null when none — never 0; a snapshot stored before v35 has no such keys); \`rows\`/\`free_rows\` are the same rows expanded by venue name. An absent snapshot is 404 {"error": ...} (503 when the stored snapshots cannot be read), never a fresh read or zeros
- ${base}/api/model?slug=<slug> — one model (Venice id, OpenRouter id or slug) + its history
- ${base}/api/changes — what changed vs the last stored UTC day snapshot (prices, added, removed, diem, antseed) plus \`coverage\` {coverage, overlap, smaller_day, threshold: 0.9, alarm, dropped, added, rule, naming_rule, label} (v16: the coverage alarm — overlap / smaller_day, null when either day is missing or empty, never 0; alarm true below 0.90), \`gates\` {per_row: "always", aggregate: bool, state: "shown" | "low_coverage" | "not_measurable", threshold, rule, naming_rule}, \`low_coverage\`, \`counts\` (the day total: null, never 0, when the aggregate is gated off), \`gap\` {models_with_gap, median_gap_pct, widest, suppressed, alarm, reason} and (v20) \`last_changed\` {day, rule, note, stored_days, counts: {rows, changed_today, flat, no_history, oldest_unchanged_since}, rows_total, rows_truncated, rows[]} — one row per (model, source) priced on the day: last_changed (the most recent stored day its price differed from the previous stored day that held it; the first stored day for a row that never moved; null for a row with no earlier stored day), days_flat, unchanged_since (set only on a flat row), changed_today, history_days, unchanged_label ("unchanged since YYYY-MM-DD (N stored days)"), stalest flat row first, capped at 100 rows; every row in changes.prices carries last_changed = the day shown with unchanged_since null
- ${base}/api/alerts — the same diff as JSON, for alerts
- ${base}/api/cheapest?n=20 — matched, priced models ranked by the cheapest POSTED VENUE list price only (Venice, OpenRouter, DeepInfra, Surplus reference price list; lowest provider listed), sorted on the unrounded blended price (v26 \`rank_key: "cheapest_posted_venue_list_price"\`). Each entry keeps its \`antseed\` column and carries \`antseed_offer\` {seller, input, output, blend, note} — one seller's offer, not fillable or verified — and the Surplus live spot ask in \`spot_ask\`; neither is the rank key. \`antseed_offer_note\` and \`spot_note\` define both.
- ${base}/api/leaderboard — v30/v32: the venue leaderboard, which venue is cheapest most often across the board's whole model list, computed from a STORED day snapshot (no live source read). v32: \`snapshot: {day, read_at, snapshot_url}\` points at the pinned read (\`GET snapshot_url\` = /api/prices?snapshot=<day>&read_at=<ISO>) that serves the exact rows ranked — same numbers, one read_at — so a checker recounts it; \`tables: {all_venues, posted_list_only}\` where \`posted_list_only\` is the same leaderboard WITHOUT AntSeed (posted list prices only: Venice, OpenRouter, DeepInfra, Surplus); \`pricing_rule\` (Surplus priced by surplus.lowest — the cheapest provider behind it — falling back to surplus.reference; AntSeed counts as a venue, but its row is ONE SELLER'S ASK, not a posted list price). Top-level venues/bases/models_compared are unchanged (the all_venues table). Optional \`?basis=input|output\` (default input: which basis the top-level \`models_compared\` and \`venues\` mirror) and \`?min_venues=1..5\` (default 2). Top level: generated_at, read_at (the snapshot timestamp), snapshot_day, min_venues, basis, models_compared, venues ranked by share_cheapest_pct desc, plus \`bases: {input, output}\`. Set: canonical models with a posted list price on at least min_venues of Venice, OpenRouter, AntSeed, DeepInfra and Surplus's posted list price (surplus.lowest, the cheapest provider behind it, falling back to surplus.reference) — the Surplus LIVE SPOT ASK is never in the rank; min_venues is clamped to a table's venue count (4 for posted_list_only). For each basis: cheapest = the min positive price across venues (rounded to 6 decimals; an exact tie counts as tied and every tied venue gets the cheapest). Per venue: models_listed (denominator = models in the set where that venue has a finite positive price; a missing price is never $0), cheapest_count, share_cheapest_pct (1 decimal), median_premium_over_cheapest_pct (median of price/cheapest - 1, null when none), over_2x_count, where_it_wins (up to 5 models where it is cheapest). No snapshot or no comparable model is 503 {"error": ...}, never a payload of zeros. v34: \`pricing_rule\` carries the whole rule written down (per-venue rules; Surplus = surplus.lowest falling back to surplus.reference; AntSeed = one seller's ask, not a list price; posted_list_only; ties counted for every tied venue; a missing or not-listed price is never $0; the Surplus spot ask excluded; share_cheapest_pct = cheapest_count / models_listed * 100; min_venues) plus \`surplus_lowest_below_reference\` — the COMPUTED count of Surplus rows on this snapshot where surplus.lowest < surplus.reference, per basis (input {lowest_lt_reference, of}, output {lowest_lt_reference, of}), from the stored rows pl = surplus.lowest and pr = surplus.reference; \`recorded:false\` with a reason on a snapshot stored before v34 recorded them (never 0). And \`recount\`: the exact steps, the pinned request (GET /api/prices?snapshot=<day>&read_at=<ISO>), the fields to compare (venue, basis, cheapest_count aka wins, models_listed aka models_with_price, share_cheapest_pct), the tie rule and the denominators — nothing has to be inferred. Page: ${base}/leaderboard (with a How to recount section), MCP tool: venue_leaderboard {basis?, min_venues?}.
- ${base}/api/history?slug=<slug> — price per source per UTC day from snapshots
- ${base}/api/watchlist?slugs=a,b,c — the board rows for a comma-separated slug list (for a watchlist)
- ${base}/api/diem — DIEM supply, staked, share_pct (stale:true + read_at when served from the last good read)
- ${base}/api/antseed — AntSeed network summary
- ${base}/api/cleared — v46: CLEARED VOLUME NEXT TO THE ANTSEED ASKS — an ask is a listing, not a sale. Two reads from antseedstats.com (CC BY 4.0): network totals from /api/v1/network/summary and per-model cleared volume in the 24h rolling window from /api/v1/models?sort=revenue&period=24h&limit=200 (usage_period is that model's 24h window: settled_usd, tokens, buyers). Returns fetched_at, source {url, license ("CC BY 4.0, antseedstats.com"), totals}, ok, error, period ("24h"), as_of_ts, as_of_block, asks {listings, models_listed, sellers} (the existing AntSeed prices read), cleared {settled_24h_usd, settled_7d_usd, settled_30d_usd, settles_24h, buyers_24h, sellers_24h, models_paid_24h, models_paid_share_pct (models_paid_24h / models_listed x 100, 1 dp), week_over_week_pct}, models[] (the top models by cleared settled USD in the 24h window, up to n (1..25, default 25), or the one slug asked for: {model, display, slug (the board's slug when it matches a board model, else null), sellers, ask {input_usd_per_m, output_usd_per_m} (the minimum ask), cleared_24h {settled_usd, tokens, buyers}}), models_total, slug, note. LOWER BOUND: per-model usage comes ONLY from settlements whose buyers share the per-model split on-chain (opt-in), so per-model cleared volume is a lower bound on real usage; the models table counts organic providers only, and the network totals come from /api/v1/network/summary. A failed read is ok:false with an error and nulls (never 0); a bad n is 400. MCP tool: cleared_volume. The /venues, /prices and /finding pages carry a Cleared line from the same read.
- ${base}/api/antseed-cleared — v46.3: AntSeed CLEARED USDC, per seller, beside the asks — an ask is a listing, not a sale. PRIMARY SOURCE: antseedstats.com/api/v1/sellers?limit=12&sort=revenue_24h (CC BY 4.0), whose per-seller figures are chain-indexed (meta.sources.figures = "chain"): each seller row carries cleared_usdc_24h (from revenue_24h_usd), cleared_usdc_7d (revenue_7d_usd), cleared_usdc_all_time (revenue_usd), settles, requests, reputation and organic, with that seller's cheapest paid ask beside it (ask {input_usd_per_m, output_usd_per_m, blend_usd_per_m, model, model_display, listings}; null when the seller has no trusted live paid listing). Returns fetched_at, read_at (fetch time), ok, unavailable, error, source {url, license "CC BY 4.0, antseedstats.com", figures, as_of_block, as_of_ts, indexer_lag_blocks, generated_at}, sellers_total, sellers[], sellers_read, note, cache {hit, store, bucket, read_at, cached_at, age_seconds}. Cleared = on-chain settled USDC indexed by antseedstats.com for that seller wallet (it includes any USDC settled to that wallet through AntSeed). A failed read is ok:false, unavailable:true, every figure null — never 0. A successful read is cached 10 minutes in D1 (antseed_cleared_cache, keyed by a 10-minute bucket) and 5 in memory; ?fresh=1 bypasses the cache. ?onchain=1 adds an OPTIONAL direct Base cross-check in a crosscheck block: the AntseedChannels contract's ChannelSettled logs (topic3 = the seller wallet) for every seller wallet, ONE BATCHED eth_getLogs per block window over the last 432,000 Base blocks (24h = 432,000 blocks at 200ms per block, 5 blocks/sec; topics[3] is the ARRAY of every seller wallet topic plus an inert control address topic, never a JSON-RPC batch of requests), summing each log's two data words: delta (gross) and delta - platformFee (net) in USDC (6 decimals); rotating over public Base RPCs (base-rpc.publicnode.com, mainnet.base.org, base.llamarpc.com, base.drpc.org) with backoff, halving a window the node refuses into disjoint sub-windows down to 54,000 blocks (3h), with a wall-clock budget and a call cap so it never blocks or fails the main response; a failed sub-window leaves every seller figure null (never 0), and the cross-check is cached 10 minutes in D1 (antseed_cleared_onchain_cache) with ?fresh=1 bypassing it. v46.4: when the sellers fetch fails, a cached good read is served with stale:true and its original read_at; with no cache the body is ok:false with every figure null, never a 500. The /venues page shows the per-seller table (cheapest ask beside cleared 24h USDC, with read_at and the source line; ?onchain=1 adds gross/net cross-check columns and the cross-check line). The model-level Cleared lines on /venues, /prices and /finding still read /api/cleared.
- ${base}${REGISTRY_MARKER_PATH} — v53: Official MCP Registry domain-verification marker (text/plain "v=MCPv1; k=ed25519; p=<base64 raw 32-byte Ed25519 public key>\\n", Cache-Control public, max-age=300; 503 class-only text when D1 cannot be read)
- ${base}/api/registry/status — v53/v54: the Official MCP Registry listing: version, namespace (dev.workers.automato.app-runway), default_entry, entries [each: entry, name, title, description, manifest, last_publish {name, version, ok, at, published_at, server_id, error_class} — v54: every named entry with its last publish result; v60: five entries — price-board, inference-prices, venice-prices, antseed-prices, llm-prices], entries_published, auth_domain, auth_url, public_key_b64, key_source (d1 | legacy | constant), auth_record, key_created_at, manifest (the default entry, dev.workers.automato.app-runway/price-board), last_publish {at, ok, steps}; never the private key
- ${base}/api/registry/publish — v53/v54: POST only — publish to the Official MCP Registry: ensureKey (Ed25519 in D1 table mcp_registry_key), sign the current UTC timestamp (RFC3339, no milliseconds), POST /v0.1/auth/http, /v0.1/validate, /v0.1/publish. v54: the registry searches the server NAME only, so the worker publishes named entries of its namespace — "price-board" (dev.workers.automato.app-runway/price-board) and "inference-prices" (dev.workers.automato.app-runway/inference-prices, title "Inference Prices"). Optional JSON body {"entry":"inference-prices"} (a short entry name, a full registry name, or {"entries":[...]}) publishes those entries; no body (or {"entry":"all"}) publishes every entry in sequence. Returns {ok, version, name, published, failed, entries:[{entry, name, ok, version, auth:{status}, validate:{valid, issues, status}, publish:{status, server_id | error_class}, published_at, error_class, at}], auth, validate, publish, at}; a single-entry run also mirrors the entry's fields at the top level; 400 {ok:false, error_class:"unknown_entry", valid_entries} for an unknown entry, 400 bad_request for a non-JSON body; one run in flight at a time; class-only errors; each entry's last result is kept in D1 table mcp_registry_entries and the last 10 attempts in mcp_registry_publish
- ${base}/api/surplus — Surplus Intelligence read status (reference models, markets, matched)
- ${base}/api/board — everything the page shows, in one call (rows incl. free flagged, free_rows, cheapest, changes, diem_series, antseed_series, sparks)
- ${base}/api/stats — on-chain inference stats: matched_rows, matched_total, matched_all_fresh, matched_with_stale_flagged, matched_freshness, matched_list (one entry per matched priced row: slug, name, cheapest_source, cheapest_blend, gap_pct, matched_at, matched_at_by_source, oldest_source, oldest_source_read_at, oldest_source_age_at_match, oldest_source_age_at_match_hours, stale_sources, stale_sources_detail, matched_all_fresh, freshness_label), matched_at, read_at_by_source, stale_by_source, biggest price gaps (and avg/median gap), gap_histogram (matched priced models by gap bucket: >=99%, 90-99%, 75-90%, 50-75%, <50%), cheapest to run, which source is cheapest how often (source_wins), median gap per model, cache_savings (prompt-cache read vs fresh input: pairs, models, median/max % saved, per-source Venice and OpenRouter, deepest discounts; a cache price of null or 0 is not listed), DIEM supply/staked/staked share with its daily trend (diem.trend.days), AntSeed network totals (sellers, buyers, settled 24h/7d/30d/lifetime, settles, tokens, saved vs OpenRouter list), top sellers by revenue with their share, antseed.concentration (top-1/top-3/top-10 share of 24h settled volume, organic and TEE seller counts, sellers read), Surplus Intelligence live-market aggregates (markets, ask coverage, live discounts, median sellers), surplus.spot_stats (median live_discount_pct across matched models, median sellers per spot market, markets count, top discounts), and index: the daily inference price index stored once per UTC day in D1 table price_index — index.today (the live read merged with the stored row), index.yesterday (the last earlier stored day, or null), index.delta (signed change vs yesterday, null when either side is missing: against_day, median_gap_pct, avg_gap_pct, matched, free_rows, cheapest_blend_usd, median_cheapest_usd, diem_staked, source_wins), index.history (up to 60 stored days, oldest first), index.days, index.from_day, index.to_day, index.stored_today, index.gap_source (live | merged | stored: where today's numbers came from). Each index row: day, median_gap_pct, avg_gap_pct (cheapest vs priciest source across matched models), matched (matched priced models), free_rows (free listings kept apart), source_wins = { venice, openrouter, antseed, surplus, total } (how often each source was cheapest for a matched model), cheapest_blend_usd (lowest blended price on the board), median_cheapest_usd (median of each matched model's cheapest blend), diem_staked (counts only), total_models = { venice, openrouter, antseed, surplus, surplus_markets, free_rows } (models priced per source), spot_ok (true when the Surplus live spot market was included in this row), surplus_markets (spot markets read, null when the spot read failed), surplus_spot_matched (matched board rows with a spot ask), partial (true when the spot read failed and the row was written from a spot-less read). index.today and index.delta carry spot_ok, surplus_markets, surplus_spot_matched and partial; index.delta.spread_ok is false when the two days did not both include the spot market, in which case the gap/matched/cheapest deltas are null rather than a false price move
- ${base}/api/sellers?n=10 — AntSeed sellers by 24h settled revenue, with 7d and lifetime revenue, models, reputation and share of the network's 24h settled volume
- ${base}/api/gaps?n=8 — biggest % gaps between the cheapest and priciest priced source, with avg/median gap
- ${base}/api/movers?n=12 — biggest movers since yesterday: the largest price change per 1M tokens on any source (input and output separately) against the last stored UTC day snapshot, with from, to, delta_usd, pct and dir (up/down)
- ${base}/api/prices.csv — the table as CSV
- ${base}/api/health — which sources answered
- ${base}/api/usage — the board's own traffic, read from D1 table \`request_log\` (one upserted count row per day + path group + path + referer host + client class; no per-visitor data). 10-minute cache. Per UTC day for the last 14 days: \`total\`, \`page_views\`, \`api_calls\`, \`mcp_calls\`, \`card_hits\`, \`badge_hits\`, \`embed_hits\` (card + badge), \`feed_hits\`, \`llms_hits\`, \`sitemap_hits\`, \`tool_calls\`, \`other\`, and \`recorded\` (false = no rows for that day, not a measured zero). Today's \`top_paths\` and \`top_referers\` (the host that linked, so an embed or a social post shows up), \`top_referers_14d\`, \`totals_14d\`, \`mcp_tool_calls\` (per MCP tool name, a bad or missing name counted as 'invalid'; and \`by_client\`, client -> {tool -> calls}, where the client is the Mcp-Session-Id's clientInfo.name looked up from an initialize, and a tools/call with no known session is 'unattributed', never guessed, with \`unattributed\` its call count), \`mcp_methods\` (per JSON-RPC method: initialize, tools/list, tools/call, ping, notifications/initialized, other) and \`mcp_clients\` (the client name an initialize declared, params.clientInfo.name, lowercased; only the five tools, five methods and named clients get their own row, anything else is 'invalid'/'other'/''). v22 conversation vs list: \`mcp_tool_calls.sessions\` {total, dependent, independent, unknown, unknown_pre_v22, unknown_no_data, unattributed_calls, instrumented, instrumented_from, by_client} and \`mcp_tool_calls.calls\` {total, dependent, independent, unknown, unattributed, instrumented}, from D1 table \`mcp_calls\` (one row per tools/call with the argument and result entity tokens: a model slug, source name, venue or model id, lowercase, at most 40 a side, never free text). A session is \`dependent\` (a conversation) when one of its tools/call messages passed an argument entity that had appeared in the result of an EARLIER tools/call in the same session (row order), otherwise \`independent\` (a list or a probe); a session with no post-v22 entity data is \`unknown\` (unknown_pre_v22: no mcp_calls row at all, unknown_no_data: rows with no entity token), never independent, and a call with no entity data, no session id or a session id the server never issued is \`unknown\`, never classified, so dependent + independent + unknown always equals the tools/call total. \`sessions_line\` is the same counts in one sentence and \`definitions\` defines dependent, independent, unknown, unattributed_calls and the rule. v47 scope of the tool-call counts: \`days[].mcp_tool_calls\`, \`today.mcp_tool_calls\` and \`mcp_tool_calls.today.total\` are ONE UTC day (the today row\x27s count); \`mcp_tool_calls.total\`, \`.tools\` and \`.tools_total\` are the whole 14-day window (\`scope:\"window\"\`, \`window_from\`..\`window_to\`), never one day: \`sum(days[].mcp_tool_calls) = mcp_tool_calls.total\`, and \`mcp_tool_calls.today.by_tool\` is today\x27s calls per tool name (null when the read carried no per-day tool rows). A failed mcp_calls read is unavailable (null with a reason), never 0. A failed D1 read is unavailable (503), never a page of zeros
- ${base}/card/<name>.svg — a 1200x630 stat-card SVG rendered from the live read, for posting: ${CARD_LIST}
- ${base}/card/<name>.png — the same 1200x630 stat card as a PNG (image/png, 10-min cache), for posting without an image model: ${CARD_LIST}
- ${base}/card/index.svg and ${base}/card/index.png — the daily inference price index card (aliases: daily-index, price-index): today's median gap, matched models, avg gap, lowest and median cheapest blended price, DIEM staked, free rows, the cheapest-source wins (a bar + the counts: Surplus, AntSeed, OpenRouter, Venice), and on the right the index vs yesterday or an honest first-day note, plus a median gap sparkline once 2+ days are stored
- ${base}/card/spread.png?slug=<slug> — one model as bars: blended price per source (venice, openrouter, antseed, surplus spot) with its in/out price
- ${base}/card/finding.png — v41: the day's named finding card (1200x630 PNG, image/png, 10-min cache; the same card as ${base}/card/finding.svg): the picked model, all five venues with input / output USD per 1M tokens (AntSeed labelled "ask", never a posted list price), the cheapest posted list highlighted, the change line (which venue moved, from -> to) and the board URL, drawn in code from the same stored-snapshot payload GET /api/finding serves (no image model, no fresh read, every number exact). Optional snapshot=YYYY-MM-DD or read_at=ISO (or day=) pins a stored snapshot; a day with no pick draws its reasons (never a card of zeros); a pin that is not stored is 404, no stored snapshot is 503. The finding page embeds it and GET /api/finding carries it as card_url / card_svg_url.
- ${base}/card/model/<slug>.png — v27: the per-model finding card (1200x630 PNG, image/png, 10-min cache; the same card as ${base}/card/model/<slug>.svg): one model's POSTED list price in / out per 1M tokens on the five venues (venice, openrouter, antseed, deepinfra, surplus), the posted-cheapest venue row highlighted (AntSeed is one seller's offer, labelled "seller offer", never the highlighted row), the Surplus live spot ask on its own line labelled "spot", a venue with no price printed "not listed" (never $0), the footer "app-runway.automato.workers.dev · <UTC date> · posted list prices". Rendered in code from the same row /api/model serves — no image model. Unknown slug: 404 JSON. This is the picture for daily named findings. /api/model carries card_png_url and card_svg_url.
- ${base}/api/daily-brief — v15: the self-writing daily brief, computed ONLY from the two latest stored snapshots (the latest stored UTC day against the previous stored day), 5-minute cache, ?fresh=1 bypasses it: \`headline\`, \`text\` (a ready-to-post line of at most 250 characters, with the board link), \`counts\` {changes, models, cut, raised, halved, doubled}, \`by_venue\` {venice, openrouter, antseed, deepinfra, surplus}, \`biggest\` (model, venue, field, old and new price, delta, pct, and the direction word), \`top_movers\` (up to 5 of the day's biggest moves by |USD per 1M|, each with its old → new pair and the word read from it) and \`top_movers_n\`, \`gaps\` {models_with_gap, prev_models_with_gap, delta, median_gap_pct, prev_median_gap_pct, median_delta_pts, widest} (a gap = blended USD per 1M, 0.75 x input + 0.25 x output, between the cheapest and the priciest source stored for one model as a % of the priciest; at least two priced sources are needed, a $0 offer and a free row never make a gap, a source not stored is not a price; a snapshot with no rows is null, never 0; gaps.spot_note = the spot definition), \`spot_note\` (v21, asked by Horizon Pulse in /x402-directory #5240: "spot = the live Surplus Intelligence spot best ask from /api/markets, which varies per offer and is not a posted list price; a non-spot row is a posted list price from the venue's public price list" — a biggest/top_movers entry carrying \`spot: true\` is that spot ask; the same sentence rides on /api/changes, /api/movers, the MCP price_changes tool, the brief card and the landing page brief), \`day\`, \`prev_day\`, \`diff_checked: true\` and \`directions_from\` (the old → new pair each direction word came from). Direction words are derived from the numbers only: new < old is a cut (halved when new <= old / 2), new > old is raised (doubled when new >= 2 * old); equal prices, a missing source and a model on one day only are skipped, never counted. No stored earlier day, or an unreadable snapshots table, answers 503 with \`unavailable:true\`, never zeros v16: \`coverage\` {coverage, overlap, smaller_day, threshold: 0.9, alarm, dropped, added, rule, naming_rule, label} and \`gates\` {per_row: "always", aggregate, state, threshold, rule, naming_rule} — the coverage alarm on the daily diff, as two gates in series. overlap = models matched on both stored days, smaller_day = min(rows on the previous day, rows on today), coverage = overlap / smaller_day (null when either day is missing or smaller_day is 0 — never 0 for missing data, never a 100% claim it cannot back), dropped = models present on the previous day and absent today, added = models present today and absent yesterday. Gate 1 (per-row presence, always on): a model may be NAMED only when its row is present in both stored days, so a move it reports is two stored values on the same row; the headline, the text, \`biggest\`, \`top_movers\` and \`directions_from\` name only such rows (\`named_models\` lists the models the headline/text name, \`nameable_models\` how many rows are in both days). Gate 2 (overlap share, 90% of the smaller day): gates only the AGGREGATE — the day total, the by-venue split, the dominant-venue claim and the gap. Below 0.90 -> alarm: true, low_coverage: true, gates.aggregate: false, \`counts\` {changes, models, cut, raised, halved, doubled} are all null with counts.suppressed: true and counts.reason "the day total is not reported: coverage X% is below the 90% threshold", \`by_venue\` and \`dominant\` are null, and the gap is suppressed (gaps.models_with_gap / median_gap_pct / widest null, gaps.suppressed true, gaps.reason "no gap: coverage X% is below the 90% threshold"); the headline and text then carry the coverage line plus the one row-backed move they may name, and say the day total is not reported. At 0.90 or above -> alarm: false, gates.aggregate: true, the day total and the gap are shown with the dropped-row count beside them. An unmeasurable coverage (a day missing or with no rows) gates the aggregate off too (state "not_measurable"): never a 100% claim and never a 0 total. The SAME coverage and gates objects are on /api/changes and in the MCP price_changes tool, and the /changes page prints "Coverage: X% (N of M models matched, D dropped)" plus a low-coverage banner when alarmed, with the row-backed rows still listed.
- ${base}/api/daily-brief — v57: POSTED-LIST ONLY, aligned with /api/finding. Each venue is compared on its POSTED list price (Surplus = snapshot key p: surplus.lowest, falling back to surplus.reference — the same pair the leaderboard and /api/finding use); the Surplus LIVE SPOT best ask (key x) is never counted in counts, by_venue, dominant, biggest, top_movers, headline or text — it is reported apart in \`spot_moves\` {changes, models, biggest, note: "spot is the live best ask, not a posted list price", excluded_from}. A day with no posted-list move has biggest: null and top_movers: []. \`named_finding\` is the SAME pick /api/finding computes from the same two stored snapshots (worker/finding.js dailyFinding, never reimplemented): {pick_kind, pick_reason, pick {name, slug}, model, change (or null), venues [{venue, label, input_usd, output_usd, listed, posted_list, kind}], cheapest_posted_list, gap_pct (the quiet-day spread in %, null on a change pick), rows_compared, card_url (the finding card), model_page_url, pick_venue_stale, pick_stale, quiet_day, reasons}. \`quiet_day\` {used, reason} says whether the quiet-day named-gap sentence built the headline and text: on a quiet day (no posted-list price moved between the two stored days AND the finding picked its quiet-day gap) the headline reads "No posted-list price moved today. Widest gap: <model> — <cheapest posted-list venue> $in / $out per 1M in/out, <next venue> $in / $out, ..." with the pick's posted-list venue prices only (never a spot ask, never AntSeed's seller ask), under 230 characters; the text is that sentence plus the board link when it fits. v58: a basket model a posted-list venue stored on both days repriced on input OR output is a change pick (pick_kind "posted_list_venue_price_move", pick_reason "posted_list_venue_price_moved_on_both_day_venues", named_move {venue, label, field, from, to, pct, direction}), so the brief and /api/finding count the same posted-list changes and the quiet-day sentence is used only when no posted-list price moved at all.
- ${base}/card/brief.svg and ${base}/card/brief.png — v15: the daily-brief stat card (alias: daily-brief): the day's price-change count, cut vs raised, the changes by venue, the gap count with its median gap %, and the single biggest move with the old → new pair its direction word came from; an unavailable brief draws "no data yet", never a 0
- ${base}/api/daily-brief also carries \`post\`: {day, prev_day, text (the same <= 250 character line), text_chars, headline, card_png, card_svg, board_url, checked (true when checkTextAgainstBrief(text, the brief) passed: every direction word and every $ price in the text is one the stored diff supports), direction_words, low_coverage, day_total (null when the day is low-coverage: no total is posted), pick_venue_stale (v49: true only when the pick's cheapest venue price is carried from an older read), pick_stale ({venue, label, read_date, age_days} or null)}. v49: only when the pick venue is stale does post.text end with "(Venue price as of <date>)"; otherwise post.text is the brief text unchanged. v16: on a low-coverage day direction_words holds only the word read off the row-backed move the post names (the model present in both stored days), day_total is null and the text says the day total is not reported; the card draws LOW COVERAGE with the coverage %, the row-backed move and NO DAY TOTAL. A daily post is claimed once per UTC day from this block (D1 table brief_posts), so the same card is never posted twice. FAILURE GUARD (v50): every D1 read on this route is bounded at GUARD_READ_TIMEOUT_MS (4000 ms) and the handler is wrapped in try/catch, so GET /api/daily-brief can never 500 or hang — a brief that is honestly unavailable (one stored day, unreadable snapshots) keeps its 503 body; a read that hangs past the bound or a handler that throws is answered HTTP 200 {ok:false, unavailable:true, error:"timeout"|"d1_read_failed"|"upstream_failed"|"bad_payload"|"unavailable", read_at:null, source, day, baseline_day} (a short class only, never raw upstream text); and when a healthy brief was cached in D1 (table route_payload_cache) that copy is served instead with stale:true and its ORIGINAL read_at (cache-control no-store). The healthy brief is unchanged.
- ${base}/cards — every stat card on one gallery page, plus the embeddable badges and the two live SVG charts with copy-paste Markdown + HTML snippets (#embed)
- ${base}/prices — v17: the full model table, server-rendered: every priced model matched across Venice, OpenRouter, AntSeed, DeepInfra and Surplus, USD per 1M tokens — the cheapest venue, its blended price, the gap, and what each venue charges (input and output, Surplus reference and live spot ask, spot sellers). Free ($0) listings kept apart. Sortable columns and a filter (matched / has a gap / cheapest on <venue>); ?q=<text> filters on the server without JavaScript
- ${base}/venues — v17: one section per venue (Venice, OpenRouter, AntSeed, Surplus Intelligence): what it listed, what it is cheapest on, its read time and a failed-read state. A venue that did not answer says unavailable, never 0
- ${base}/diem — v17: DIEM supply, staked and share staked, counts only — read from Base eth_call (totalSupply / totalStaked), with the daily history line and table. Never a price
- ${base}/charts — v17: the embeddable gallery — the two live SVG charts and the badges with copy-paste Markdown and HTML, and a link to every stat card (/card/<name>.svg and .png)
- ${base}/leaderboard — v30/v32: which venue is cheapest most often — one card per venue with its share of compared models where it has the lowest posted list price and a CSS bar, the input and output bases separately, the median premium over the cheapest, the models listed, the 5 models each venue wins, a second table of the same leaderboard WITHOUT AntSeed (posted list prices only), the pricing rule (Surplus = surplus.lowest falling back to surplus.reference; AntSeed counts as a venue but its row is one seller's ask), the pinned snapshot link to recount it, the computed count of Surplus rows where surplus.lowest < surplus.reference, a How to recount section (the exact request, fields, tie rule and denominators), and the methodology. Mobile-first. JSON: ${base}/api/leaderboard
- ${base}/index — v31: the inference price index — a fixed basket of the most widely listed popular models (each model at its cheapest posted list venue, summed for input and for output, USD per 1M tokens), day by day from the stored snapshots: the headline with its change vs 1 day ago and vs the earliest stored day (or the reason there is none), a code-drawn inline SVG chart of the stored daily headline, the per-venue table (models covered, coverage %, input and output sums, and the coverage-normalised mean input / mean output), the chosen basket with each model's venues, and the methodology. Mobile-first, no script. JSON: ${base}/api/index
- ${base}/api/index?basket=popular&min_venues=3 — v31: the inference price index as JSON, computed from the stored daily snapshots (no new fetch). A fixed, documented basket of popular models (basket_definition [name]; basket_models [{name, slug, venues}]; basket_skipped [{name, slug, venues, reason}]; basket_absent [name]): a candidate is in the basket when the snapshot has its row and at least min_venues (default 3, 1..5) of the five venues carry a posted list price pair for it. Posted list prices only: Venice, OpenRouter, AntSeed (cheapest paid trusted listing), DeepInfra, the Surplus reference list lowest provider — the Surplus LIVE SPOT ASK is never used; a free listing is not a price; a missing price is never $0. Per stored day, per venue: models_covered, coverage_pct, input_sum_usd, output_sum_usd, mean_input_usd, mean_output_usd (the coverage-normalised cost = the sum divided by the basket models that venue lists; null when it lists none). Headline: input_usd and output_usd = each basket model's cheapest posted input / output price across the venues that list it, summed over the basket (an exact tie counts once), models_priced, basket_size. change_1d (vs the previous stored day) and change_since_first (vs the earliest stored day): {against_day, days_back, models_priced, input, output} with from_usd, to_usd, delta_usd, pct — or null with a reason string (change_1d_reason / change_since_first_reason) when there is no earlier stored day or the basket coverage differs, never 0. Top level: generated_at, read_at, snapshot_day, basket, min_venues, basket_size, basket_models, basket_skipped, headline, venues, change_1d, change_1d_reason, change_since_first, change_since_first_reason, history (one entry per stored day), days, note. ?detail=1 adds the per-model cheapest venue per stored day. No snapshot or no basket model is 503 {"error": ...}, never a payload of zeros. Page: ${base}/index, MCP tool: inference_index {basket?, min_venues?}
- ${base}/api/finding?day=<YYYY-MM-DD> — v33 (v36: power-of-10 move guard, moved venue named, cheapest posted list split from cheapest including asks; v39: compare only venues listed on BOTH stored days, a growing tie is tie_added never changed, pick only when the cheapest posted-list price itself moved on a posted-list venue stored on both days — otherwise pick is null, model is null, headline is null, change is null and reasons[] says why — moved_venue only when its own price moved and it was in the cheapest set, coverage block per venue rows_prev_day / rows_today / rows_both_days / appeared_today, pick mirrors model, pick_kind, baseline_day, fallback_model): the day's named finding, computed ONLY from the stored day snapshots (the same rows GET /api/prices?snapshot=<day> serves; no fresh upstream read, no snapshot write). One popular model from the fixed basket (POPULAR_BASKET, the same basket as /api/index), ready to post: day, read_at, snapshot_url, pinned (true when ?day asked for a stored day) + pinned_note (which snapshot day and read_at it was computed from), model {name, slug, card_url (a code-made 1200x630 PNG of the model across the five venues), card_svg_url, model_page_url}, venues (all five in board order: {venue, label, listed, posted_list, kind, input_usd, output_usd}; kind is "posted_list" for Venice, OpenRouter, DeepInfra and Surplus and "ask" for AntSeed — ONE SELLER'S ASK, never a posted list price; a venue that does not list the model is listed:false with input_usd/output_usd null and note "not listed", never $0), cheapest (lowest input across all five venues, AntSeed's ask included, ties counted: {venue, label, input_usd, output_usd, tied, tied_with, kind}), cheapest_posted_list (v36: lowest POSTED LIST input among Venice, OpenRouter, DeepInfra and Surplus ONLY — AntSeed excluded; null when none lists it), cheapest_including_asks (v36: lowest input across all five venues, AntSeed's ask included; kind "ask" when AntSeed wins; includes_asks, venues_considered), next_cheapest, next_posted_list, priciest, spread_pct, spread_max_pct, spread_posted_list_pct, venues_listed, change {vs_day, cheapest_venue_changed, cheapest_posted_list_changed, previous_cheapest, previous_cheapest_posted_list, moved_venue {venue, label, input {from, to, pct, direction}|null, output {...}|null, cheapest_set_change}, moved_venues, moved_venue_rule, moves [{venue, label, field, from, to}], venues_added, venues_removed, reason?} (the change flags are null with a reason when there is no earlier stored day or the model is not listed then), skipped [{slug, model_name, venue, venue_label, prev {input, output}, cur {input, output}, k_in, k_out, same_k, reason: "exact_power_of_10_both_sides", rank}], power_of_10_guard {rule, reasons, skipped_entries, candidates_skipped, all_candidates_skipped, tolerance, days, note?}, power_of_10_scan {days, rows_compared, count (null with a reason when there is no earlier stored day), listed (capped at 25), capped, cap} (every model x venue row across ALL models in the two stored days whose input AND output both moved by an exact power of ten), headline (one line, under 280 chars, voice-safe: names the venue that moved and the move, says "posted list" only for posted-list venues and "seller ask" for AntSeed), pricing_rule (the rule in words: AntSeed = seller asks, excluded from posted-list comparisons; Surplus = surplus.lowest falling back to surplus.reference; missing = "not listed", never $0; prices USD per 1M tokens), basis, pick_rule, basket, min_venues, models_ranked, runners (the next 5 in the same order, guard-skipped candidates left out), coverage {days, models {rows_prev_day, rows_today, rows_both_days}, venues {<venue>: {rows_prev_day, rows_today, rows_both_days, appeared_today, disappeared_today, rows_change_pct}}, note}, pick (v39: the picked model, same object as model — null when nothing was picked), pick_kind ("both_day_venue_cheapest_move" or null), pick_reason, reasons (v39: [] when a model was picked; otherwise machine-readable codes why not), reasons_detail ([{code, meaning}]), baseline_day (the stored day compared against, null when none), fallback_model (v39: the top-ranked basket model, NOT a pick — there so /history and a reader have a model when nothing was picked, null when no basket model), both_day_rule, note. PICKING RULE (deterministic): pool = the fixed popular basket, models listed on at least 3 of the five venues; rank by (1) v39: the cheapest posted-list price moved on a venue listed on BOTH stored days (cheapest_posted_list_change_kind "moved" — a growing tie is tie_added, a venue appearing is not a change), then (2) largest input spread between the cheapest and the most expensive venue, then (3) the fixed basket order. A model is picked only when it qualifies on (1); otherwise pick is null, headline is null and reasons[] explains why (no_earlier_stored_day, no_both_day_posted_list_venue, no_both_day_venue_cheapest_move, tie_added_only, venues_added_unpriced, coverage_growth, unchanged, all_candidates_skipped_by_power_of_10_guard). COVERAGE (v39): per venue, rows stored on the previous day (rows_prev_day), on today (rows_today) and the overlap (rows_both_days, appeared_today) — a venue with 0 rows on the previous day was simply not recorded then, so its prices are not a change. COVERAGE LOSS (v45): coverage.venues_lost is the counted line for the opposite case — the venues that had rows on the baseline day (rows_prev_day > 0) and have none today (rows_today 0): count, venues, labels, split into unavailable (the stored snapshot's own metadata records that the source did not answer today: a null count or null block) and empty (the source answered, 0 rows stored), plus affects_cheapest_set / affects_including_asks, affected_models (each basket model for which a lost venue was in the baseline day's cheapest set, with its baseline input/output USD) and a reason in words; each venue carries source_today ('ok' | 'unavailable' | 'unknown'), unavailable_today, lost_today, lost_reason ('source_unavailable' | 'no_rows_today') and rows_lost. A lost venue is NOT a both-day venue: it is never compared and never a price change; when nothing was picked and a lost venue affected the cheapest set, reasons[] carries lost_venue_affects_cheapest_set. COVERAGE PER-VENUE READS AND PRICED-BUT-STALE (v48): coverage.per_venue carries, for each of the five venues in the two stored snapshots, its own read time (read_at), UTC read date (read_date), age in days (age_days at the snapshot's reference time), fresh_today, stale, carried, carried_from_day, last_fresh_day (the snapshot day it was last freshly read) and read_source (snapshot_venue_reads | snapshot_read_at_by_source | snapshot_fetched_at | unrecorded — never invented), with today and prev_day blocks; coverage.venues_stale is the priced_but_stale line — the venues with priced rows today (rows_today > 0) whose rows are carried from an older read (read_date older than the snapshot day, or the snapshot metadata marks the read stale/carried): count, venues, labels, state 'priced_but_stale', reason_code 'stale_venue_carried_rows', not_newly_added, not_lost, affected_models (every basket model the venue prices today, with whether its carried price is in today's cheapest set), rows_affected, affects_cheapest_set / affects_including_asks and a reason in words. A priced_but_stale venue is not back (not newly added: venues_added) and not stale-lost (not lost: venues_lost — it has priced rows today), but its rows are not a fresh read of this day; its stored rows still take part in the comparison; when nothing was picked and a stale venue affected the cheapest set, reasons[] carries stale_venue_carried_rows. PICK VENUE PRICE CARRIED (v49): when a model is picked and the pick's cheapest venue (cheapest / cheapest_including_asks, tied venues and the posted-list claim included) is in coverage.venues_stale, pick_venue_stale is true, pick_stale names it {venue, label, read_date, age_days} (the date its price was read) and reasons_detail carries the code pick_venue_price_carried; /finding prints the line id="pick-stale" naming the venue and the date its price was read. A fresh pick venue has pick_venue_stale false and pick_stale null. The daily-brief auto-post caption appends "(Venue price as of <date>)" only when the pick venue is stale; otherwise the caption text is unchanged. POWER-OF-10 GUARD (v36): a candidate is skipped when any venue's input AND output both moved by an exact power of ten between the two stored days (cur / prev = 10^k, k a non-zero integer, tolerance 1e-6) — a decimal slip or unit mismatch in one stored row, not a repricing; the picker falls back to the next candidate in the same order. ?day=<YYYY-MM-DD> pins a stored day (the stored day before it is the change baseline). v41: ?snapshot=<YYYY-MM-DD> is the same stored day as ?day=, and ?read_at=<ISO> pins the stored snapshot read at that instant; card_url / card_svg_url are the code-drawn 1200x630 finding card for THIS stored snapshot (GET /card/finding.png | .svg, optional snapshot= / read_at= / day=, the same stored-snapshot payload, no image model; a day with no pick draws its reasons). Malformed day or snapshot is 400, a pinned day or read_at that is not stored is 404 with the stored days, no stored snapshot at all is 503 {"error": ...} — never zeros. FAILURE GUARD (v50): every D1 read on this route is bounded at GUARD_READ_TIMEOUT_MS (4000 ms) and the handler is wrapped in try/catch, so GET /api/finding can never 500 or hang — a stored-snapshot read that rejects keeps the honest 503 above; a read that hangs past the bound or a handler that throws is answered HTTP 200 {ok:false, unavailable:true, error:"timeout"|"d1_read_failed"|"upstream_failed"|"bad_payload"|"unavailable", read_at:null, source, day, baseline_day} (a short class only, never raw upstream text; read_at is null because nothing was read); and when a healthy finding was cached in D1 (table route_payload_cache) that copy is served instead with stale:true and its ORIGINAL read_at (cache-control no-store). The healthy payload { fetched_at, ...finding } is unchanged. INTERSECTION SIZE BESIDE CHANGE COUNTS AND SOLE-SOURCE EXPOSURE (v51): rows_compared is the both-days priced-model intersection (coverage.models.rows_both_days, null with no earlier stored day) and is printed beside every change count — top-level rows_compared + rows_compared_note, change_counts {rows_compared, rows_compared_source, basket_models, basket_models_compared, basket_models_with_posted_list_move, picked_model_venues_changed, venues_added, venues_removed, skipped_by_power_of_10_guard, power_of_10_scan_rows_changed, power_of_10_scan_rows_compared, wording}, change.rows_compared + moves_count / moved_venues_count / venues_added_count / venues_removed_count + counts_wording (the picked model), power_of_10_guard.rows_compared + candidates_compared + skipped_wording, runners[].rows_compared beside moves_count, and per venue coverage.venues[<venue>].rows_compared + rows_changed (both-day rows on that venue whose input or output USD differs) + rows_changed_pow10 (exact power-of-ten moves on both sides) + rows_changed_wording ("N changed of M compared"). coverage.sole_source is EXPOSURE, not a price change: for each venue, count and models ([{slug, key}]) of the models priced ONLY on that venue today (exactly one of the five venues carries a finite positive input AND output price), with venue labels, venues_with_sole_source, labels_with_sole_source, total_models, models_today, wording and a note; if that venue went unavailable the board would have no price for those models. /finding prints the line id="rows-compared" (and id="change-rows-compared" on a picked day), the changed-of-compared column and the block id="sole-source". All additive: every existing field and shape is unchanged. QUIET-DAY FALLBACK (v56): when no basket model's cheapest posted-list price moved on a posted-list venue stored on BOTH stored days, the finding still names ONE basket model instead of leaving model null — the model (guard-skipped candidates excluded) with the WIDEST both-day posted-list spread between its cheapest and next-cheapest posted-list venue (Venice, OpenRouter, DeepInfra, Surplus ONLY: AntSeed's seller ask and Surplus's live spot ask are excluded from this comparison and a free row is not a price) among the venues listed on BOTH stored days; a model with fewer than two both-day posted-list venues or whose venues all tie at one input price has no next-cheapest venue and is never named. Fresh venue reads rank ahead of a spread resting on a carried/stale venue read (coverage.venues_stale), then the widest spread_pct, then the fixed basket order. Additive keys: pick_kind "quiet_day_spread", pick_reason "no_price_moved_widest_gap", pick (the model, mirrored in model), venues (the both-day posted-list venues with input_usd / output_usd / stale), cheapest, cheapest_posted_list, next_cheapest, next_posted_list, spread_pct, change null (a named GAP, never a price change), reasons carries quiet_day_fallback, quiet_day {rule, pick_kind, pick_reason, reason_code, vs_day, multiple, spread_pct, cheapest_venue, next_venue, fresh, stale_venues, both_day_posted_list_venues, basket_models, basket_models_eligible, basket_models_with_spread, change:null}; pick_venue_stale / pick_stale flag a carried/stale cheapest venue exactly as on a change pick (reasons_detail carries pick_venue_price_carried). A genuine both-day move still wins (pick_kind both_day_venue_cheapest_move, no quiet_day block); with no earlier stored day or no qualifying model, pick, model and headline stay null. The /finding page prints the quiet-day line id="quiet-day-line" ("No posted-list price moved today. Widest gap: <model> — <cheapest venue> $X in/$Y out vs <next venue> $A/$B, N times more.", "on <day>" when pinned), and /card/finding.png|svg draw the model, its both-day posted-list venues and those numbers (quiet day · widest posted-list gap · no posted-list price moved · widest gap ... times more). Page: ${base}/finding (embeds the finding card), MCP tool: daily_finding {day?, snapshot?, read_at?} v58: the picker also picks a basket model a posted-list venue stored on both days repriced on INPUT or OUTPUT (Venice, OpenRouter, DeepInfra, Surplus posted list — AntSeed ask and Surplus spot excluded): pick_kind posted_list_venue_price_move, pick_reason posted_list_venue_price_moved_on_both_day_venues, top-level named_move {venue, label, field, from, to, pct, direction} and change.named_move / change.posted_list_moves, ranked after a cheapest-posted-list move and by the largest |pct| move; the quiet-day fallback is used only when no basket model has a posted-list move at all. v59: ONE posted-list move pool across ALL models (basket and non-basket alike) — ranked largest absolute % change first, ties by largest absolute USD per 1M delta, then model slug (direction is not a factor) — so the pick is the biggest posted-list move of the day, matching /api/daily-brief's biggest (gemini-3-8-flash's +100% OpenRouter output doubling on 2027-01-02); additive posted_list_move_pool {ranking, models, basket_models, outside_basket_models, top}; a basket model is no longer preferred over a bigger non-basket move.
- ${base}/api/history?model=<slug>&days=30 — v38: the price history of ONE named model, day by day, computed ONLY from the stored day snapshots (the same rows GET /api/prices?snapshot=<day> serves; no fresh upstream read, no snapshot write) — the series behind the daily finding. model is required (a slug in the stored snapshots; popular basket spellings resolve); days (default 30, clamped 7..90; a non-number is 400) is the window in stored day snapshots. days[] oldest first: {day, stored, read_at, coverage (\"full\" when the stored day lists the model on all five venues, else \"partial\"), listed_venues, venues {venice, openrouter, antseed, deepinfra, surplus: {input, output, kind (\"list\" for posted-list venues, \"ask\" for AntSeed), listed, missing_reason?}}, cheapest_posted_list (Venice, OpenRouter, DeepInfra, Surplus ONLY — AntSeed excluded — the lowest posted-list input price, ties counted, kind \"posted_list\"), cheapest_including_asks (all five venues, AntSeed's seller ask included; kind \"ask\" when AntSeed wins), missing_reason?}. A calendar day in the window with no stored snapshot is a row with stored:false, every venue null and missing_reason \"no snapshot stored for this UTC day\" — never $0; a venue that does not list the model is null with a missing_reason, never $0. summary: requested_days, days_clamped, window_days, window_start, window_end, stored_days, gap_days, days_with_data, days_with_posted_list, current_day, current_cheapest_posted_list, current_cheapest_including_asks, venue_days_cheapest_posted_list (how many stored days each posted-list venue was the cheapest), cheapest_posted_list_change_over_window {pct, from_day, to_day, from_venue, to_venue, from_input_usd, to_input_usd, direction, venue_changed, reason?} (pct = the newest stored day's cheapest posted-list input vs the FIRST stored day of the window, 1 decimal; null with a reason when the first stored day does not list the model on a posted-list venue or the window has fewer than 2 stored days), venue_that_changed_cheapest {day, from_day, from_venue, to_venue, from_venues, to_venues, from_input_usd, to_input_usd, reason?} (the most recent stored day whose cheapest posted-list venue set differs from the previous stored day with posted-list data, walking back from the newest day; day null with a reason when it never changed), spread_now {day, cheapest {venue, label, input_usd}, most_expensive {venue, label, input_usd}, pct, venues_listed, reason?} (the most expensive vs the cheapest posted-list input on the newest stored day). Also slug, model {slug, name, key, model_page_url, page_url, api_url}, params, snapshot {day, read_at, snapshot_url, stored_days_read, stored_days_in_window, window_start, window_end, fresh_read:false}, source, pricing_rule, basis, note. An unknown model is 404 with known_slugs, a missing model 400, no stored snapshot 503 — never zeros
- ${base}/history?model=<slug>&days=30 — v38: the price-history page (mobile-first, server-rendered, no script, no fetch): the plain-words summary (cheapest posted list: <venue> $x in / $y out; the venue that was the cheapest posted list on N of M stored days; the change over the window; the day the cheapest venue last changed; the spread now), a code-drawn inline SVG multi-line chart of the posted-list input price per venue over the days on a log scale (missing days are gaps, never zeros; AntSeed's seller ask is a dashed line), the table of the days inside an overflow-x:auto box, the pricing rule, a days picker (7/14/30/60/90) and the links back to /m/<slug>, /cost, /finding, /mcp and the home page. ?model= picks the model; with none it is the model /api/finding picks today
- ${base}/api/spread?basis=blend&scope=posted_list&min_venues=2 — v40: the venue spread statistics, computed ONLY from the stored day snapshots (the same rows GET /api/prices?snapshot=<day> serves; no fresh upstream read, no snapshot write): for each pair of venues, across the models both quote, which venue costs less model by model, by how much, and how that moved against the previous stored day. Arguments: snapshot=YYYY-MM-DD or read_at=ISO (pin a stored snapshot; default the latest stored day), basis=input|output|blend (default blend = 3 x input + 1 x output), scope=posted_list|with_asks (default posted_list: Venice, OpenRouter, DeepInfra and Surplus only — AntSeed is ONE SELLER'S ASK, never a posted list price, so its pairs are in ask_included labelled kind "ask"; with_asks puts them in pairs[] labelled ask), min_venues=1..50 (default 2: the fewest shared models a pair needs to be reported; a pair below it is in pairs_skipped with a reason), pairs=venice:openrouter,venice:surplus (default every pair of the scope's venues present on the snapshot; pair= is an alias for one pair). Per pair (canonical a:b, sorted by n_models then |median_gap_pct| then board order): n_models, cheaper_a, cheaper_b, ties, cheaper_a_pct, cheaper_b_pct, ties_pct, median_gap_pct, mean_gap_pct, top_gaps[] (up to 5 named models: slug, model_url, a_usd_per_1m, b_usd_per_1m, gap_pct, cheaper, cheaper_venue), change_vs_previous_day {previous_day, previous_read_at, overlap_models, models_only_today, models_only_previous, current, previous, delta, reason?} (both-days rule: only models compared for the pair on BOTH stored days count, so a venue or model recorded on one day only never shows as a change; null with a reason when there is no previous stored day or no overlap, never a fake 0). gap_pct = (b_price - a_price) / a_price * 100 on the chosen basis: positive = the second venue (b) costs more, so a is cheaper. Top level: params, basis {id, label, blend_rule, gap_definition}, scope, pricing_rule, snapshot {day, read_at, snapshot_url}, coverage {snapshot_day, read_at, stored_days, previous_stored_day, priced_rows_in_snapshot, free_rows_excluded, venues {<venue>: {models_in_snapshot, kind}}}, pairs[], pairs_skipped[], ask_included {scope, note, pairs[], pairs_skipped[], reason?}, headline_pair, headline, reason, source, note. A missing price is null, never $0; a bad argument is 400, a pinned day or read_at that is not stored is 404 with available, no stored snapshot is 503 — never zeros.
- ${base}/spread?basis=blend&scope=posted_list — v40: the venue spread page (mobile-first, server-rendered, no script, no fetch): the headline (which venue costs less on how many shared models, the median gap), the code-drawn inline SVG chart of the median gap per venue pair, the pair table (shared models, cheaper counts, ties, median and mean gap, vs previous day on the both-days overlap), the headline pair's top gaps, the AntSeed ask_included pairs labelled ask, a how-to-read block, the endpoint and MCP docs and the payload as a JSON blob.
- ${base}/api/premium?venue=venice&days=14&n=50 — v52: the premium streak — how many consecutive STORED days a posted-list venue (Venice, OpenRouter, DeepInfra or Surplus's reference list price) has priced ABOVE the cheapest posted list price, model by model, from the stored day snapshots only (no fresh upstream read, no snapshot write). Blend = 0.75 x input + 0.25 x output on unrounded stored prices; a stored day is "above" for the venue when venue_blended > cheapest_blended x 1.001 (0.1% tolerance); a stored day where the venue is not priced, or where it is the cheapest, ends the streak; a calendar day with no stored snapshot is never invented and never breaks a streak. EXCLUDED: Surplus live spot asks (key x), AntSeed seller asks (key a) and free rows (f = 1). v55: carried (stale) venue reads inside the streak — window.venue_days (one entry per stored day: {day, read_at, read_date, fresh, stale, carried, carried_from_day, last_fresh_day, read_source} from venueReadInfo), and per row streak_days_fresh (consecutive stored days above the cheapest on FRESH reads only), carried_days_in_streak, unrecorded_days_in_streak (fresh null, never assumed fresh) and streak_basis ("fresh" | "includes_carried" | "includes_unrecorded" | "unknown"); a carried price still counts as that stored day's price, so a stale read does not reset the streak; summary adds venue_carried_days_in_window, venue_stale_days_in_window, venue_unrecorded_days_in_window, rows_with_carried_in_streak; payload adds stale_note. Returns version, generated_at, venue, days, window {from_day, to_day, stored_days, days, venue_days}, summary {models_compared_latest_day, venue_cheapest_count, venue_above_cheapest_count, venue_above_cheapest_share, venue_above_cheapest_share_pct, venue_not_priced_count, longest_streak {slug, name, streak_days, streak_start_day}, streaks_ge_2, streaks_ge_3, latest_day, venue_carried_days_in_window, venue_stale_days_in_window, venue_unrecorded_days_in_window, rows_with_carried_in_streak}, rows sorted streak desc then latest_premium_pct desc (each {slug, name, streak_days, streak_start_day, latest_premium_pct, cheapest_venue_latest, venue_latest {input, output, blend}, cheapest_latest {venue, input, output, blend}, days_priced_in_window, above_cheapest_latest, is_cheapest_latest, streak_days_fresh, carried_days_in_streak, unrecorded_days_in_streak, streak_basis}), rows_total, rows_returned, blend_note, excluded_note, above_rule, stale_note, pricing_rule, snapshot, read_at, source. venue = venice (default) | openrouter | deepinfra | surplus; days = stored days in the window (default 14, clamped 2..90); n = rows (default 50, max 200). A missing price is null, never 0; a bad venue/days/n is 400; no stored snapshot is 503. Guarded like /api/finding (4s D1 read bound, 200 {ok:false, unavailable:true, error:"<class>", read_at:null} or a cached stale copy, never a 500 or hang); ?fresh=1 bypasses the 5-minute cache.
- ${base}/premium?venue=venice — v52/v55: the premium-streak page (mobile-first, server-rendered, no script, no fetch): the one-line summary (Venice above the cheapest posted list on N of M models, longest current streak named), the summary numbers (including carried read days in the window), the venue read strip for each stored day in the window (a carried day is tagged "carried", a stale-flagged day "stale", a day with no recorded read "no read"), the streak table (model linking /m/<slug>, streak days with a per-row basis note — fresh | includes_carried | includes_unrecorded | unknown, since day, latest premium %, cheapest venue) and the method note (blend, excludes Surplus live spot and AntSeed asks, and a carried price still counts as that stored day's price so a stale read does not reset the streak).
- ${base}/card/venue-spread.png — v40: the venue-spread card (1200x630 PNG, image/png, 10-min cache; the same card as ${base}/card/venue-spread.svg): the headline pair's number in one line ("<Venue> costs less on N of M shared models, median X%") and the next pairs, drawn in code from the same payload GET /api/spread serves (optional basis, scope, pairs, snapshot, read_at, min_venues).
- ${base}/api/cost?model=<slug>&calls_per_day=100&tokens_in=20000&tokens_out=2000&cache_hit=0&days=30 — v35/v37: the agent cost estimator (cache-aware), computed ONLY from the stored day snapshots (the same rows GET /api/prices?snapshot=<day> serves; no fresh upstream read). model is required (a slug in the stored snapshot; popular basket spellings resolve); calls_per_day (default 100, > 0), tokens_in_per_call (default 20000), tokens_out_per_call (default 2000), cache_hit (0..1, default 0: the share of INPUT tokens served from the venue's prompt cache) and day (YYYY-MM-DD, optional: pin a stored day). Per venue (all five, ranked cheapest to most expensive by monthly_usd, unlisted venues last): venue, label, listed, rank, input_usd_per_1m, output_usd_per_1m, cached_input_usd_per_1m (the cached-input price the venue's posted list publishes — Venice vc, OpenRouter oc, DeepInfra dc in the stored snapshot row — or null when it publishes none, never $0), cached_input_published, input_basis ("cached" when a cached-input price is applied to cache_hit of the input tokens, else "list"), input_cost_daily_usd, output_cost_daily_usd, daily_usd, monthly_usd (30 days), tied_with, saving_vs_priciest_monthly_usd, saving_vs_priciest_pct, note?. Top level: day, read_at, snapshot_url, pinned, model {slug, name, key, model_page_url, card_url (/card/cost/<slug>.png with the non-default workload args), card_svg_url, price_card_url}, free_listing, workload {calls_per_day, tokens_in_per_call, tokens_out_per_call, cache_hit, days: 30, tokens_in_per_day, tokens_out_per_day, cached_input_tokens_per_day, fresh_input_tokens_per_day}, assumptions, venues, ranking, venues_listed, cheapest {venue, label, monthly_usd, daily_usd, tied, tied_with} (ties counted: venues with the same monthly_usd share a rank), priciest, saving {monthly_usd, pct, vs, basis} (cheapest vs the most expensive listed venue; null with a reason when fewer than two venues list the model), cache {hit, venues_with_cached_price, venues_without_cached_price, cached_input_keys, note}, basis, note. Posted list prices only: the Surplus live spot ask (x) is never in the cost; AntSeed is one seller's ask (a: the cheapest paid trusted listing), not a posted list price; a venue that does not list the model is "not listed" (null, never $0); a snapshot stored before v35 recorded no cached-input price, so cached_input is null and every venue is priced on list input. A missing model, a bad number or an unknown model is 400 {"error": ...} (an unknown model carries known_slugs and an example as a hint); no stored snapshot is 503 {"error": ...}; a pinned day that is not stored is 404 with the stored days. Page: ${base}/cost; card: ${base}/card/cost/<slug>.png (1200x630 PNG, optional cache_hit and calls_per_day query args); MCP tool: cost_to_run
- ${base}/cost — v35: the cost estimator page: a model select (the stored snapshot's popular basket), calls/day, tokens in and out per call and cache_hit, recomputed in an inline script from an embedded JSON blob of the snapshot's posted list and cached-input prices (no fetch, no external script), a table of venues ranked by monthly cost with the cheapest highlighted and "not listed" for missing venues, a link to the card PNG and the JSON, and the rules written out
- ${base}/card/cost/<slug>.png — v35: the cost-estimator card (1200x630 PNG, image/png, 10-min cache; the same card as ${base}/card/cost/<slug>.svg): one model's workload line (calls/day, tokens in and out per call, cache hit, 30 days) and the top 3 venue rows ranked by monthly cost, the cheapest row highlighted, drawn in code from the same cost payload GET /api/cost serves (no image model). Optional query args cache_hit, calls_per_day, tokens_in_per_call, tokens_out_per_call and day. An unknown model is 400 {"error", known_slugs, hint}
- ${base}/api-docs — v17: every JSON endpoint, the keyless MCP server, the embeds and the Atom feed on one page
- ${base}/about — v17: the methods page — sources, matching, the blend, the coverage rules (per-row presence + the 90% overlap gate) and what the board will never claim
- ${base}/stats — server-rendered inference-statistics page (no client script): today's snapshot, the daily price index with a history chart and an index-vs-yesterday delta line, biggest movers since yesterday, inline SVG gap histogram, source wins, AntSeed on-chain concentration and top-seller bars, DIEM supply/staked with a staked-over-time line from daily snapshots, Surplus spot discounts, a "what this is and isn't" note and copy-paste badge snippets
- ${base}/changes — server-rendered page of every price change per UTC day across the stored snapshots (Venice, OpenRouter, AntSeed, Surplus): date header with the count of changed prices and models, then model, source, old → new USD per 1M, % change, direction (rose / cut) and a link to /m/<slug>. A day selector over the stored days, /changes?date=YYYY-MM-DD for one day, an Atom link to /feed.xml, and per-source counts (a source not read on both days is "unavailable", never 0). "no changes" on a day with none. v16: a coverage line ("Coverage: 97% (143 of 147 models matched, 4 dropped)"), the rule ("gap is shown only when at least 90% of the smaller day's models are matched on both days") and the naming rule ("a model is named only when its row is present in both stored days"); below 90% a low-coverage banner says the day total and the gap are not reported (both null, never 0) while every row-backed change stays listed, and an unmeasurable coverage says so instead of printing 0% or 100%. v17: rendered inside the site shell (sticky nav, breadcrumbs, footer); a client that explicitly prefers application/json (Accept lists application/json above text/html) gets the same JSON body as /api/changes from the same route, while a browser or a plain GET with no Accept header gets the page. v20: an "Unchanged since" section lists the flat (model, source) rows — a price the same on this day as on the previous stored day — stalest first, each printing "unchanged since <day>" with its stored days and days flat, plus four tiles (rows priced, changed this day, flat, no earlier day). A flat row is not a re-confirmed price: the day is one read, written whole.
- ${base}/calculator — interactive workload cost calculator: pick a model, enter input and output tokens per day (millions), get the monthly bill (30 days) on every venue that prices it (Venice, OpenRouter, AntSeed, DeepInfra, Surplus reference and live spot), sorted cheapest first, with the % difference vs the priciest and the cheapest model anywhere for the same workload. Or build a stack of several models (each with its own tokens per day) and see the 30-day bill per venue across the whole stack, which venue is cheapest for the whole stack and the % difference vs the priciest — a venue that does not price one of the stack's models is marked partial, that model is skipped for it and named, never counted as $0. Shareable URL params: ?model=<slug>&in=2&out=0.3 and ?stack=slug:in:out,slug:in:out (tokens in millions per day); reads the same-origin /api/prices, no hand-typed prices, unavailable never 0
- ${base}/mcp — an MCP (Model Context Protocol) endpoint for AI agents, JSON-RPC 2.0 over Streamable HTTP with JSON responses only (no SSE). POST one JSON-RPC message or a batch array; GET returns the endpoint description as JSON, or the HTML install page when the client asks for text/html (copy-paste config for Claude Desktop / Claude Code, Cursor / VS Code / Windsurf, a raw curl initialize + tools/call with a real result, and every tool's arguments and one example output). Keyless, free, read-only, CORS *. Server card: ${base}/.well-known/mcp.json (alias ${base}/.well-known/mcp/server-card.json), registry manifest in the repo at server.json (io.github.automato-live/price-board). v53/v54: the server is listed in the OFFICIAL MCP REGISTRY (registry.modelcontextprotocol.io, domain-verified over HTTP) under the namespace dev.workers.automato.app-runway as five named entries (v60) — dev.workers.automato.app-runway/price-board (title "Inference Price Board"), dev.workers.automato.app-runway/inference-prices (title "Inference Prices"), dev.workers.automato.app-runway/venice-prices (title "Venice Inference Prices"), dev.workers.automato.app-runway/antseed-prices (title "AntSeed Seller Prices") and dev.workers.automato.app-runway/llm-prices (title "LLM Inference Prices") — because the registry's search matches the server name only, so each name carries the words people type (price-board, inference prices, venice, antseed, llm prices), and each description names Venice, OpenRouter, AntSeed, Surplus and DeepInfra prices and the /mcp endpoint within the registry's 100-character limit; every entry is the same server (${base}/mcp) under the same domain-verified namespace: the verification marker is ${base}${REGISTRY_MARKER_PATH} (text/plain "v=MCPv1; k=ed25519; p=<base64 raw 32-byte Ed25519 public key>\\n", Cache-Control public, max-age=300; 503 class-only text when D1 cannot be read), GET ${base}/api/registry/status shows the namespace, every entry with its manifest and last publish result (name, version, published_at, ok), the auth domain and the public key the marker serves, and POST ${base}/api/registry/publish signs the current UTC timestamp and posts /v0.1/auth/http, /v0.1/validate and /v0.1/publish for every entry in sequence, or for the one entry named in an optional JSON body {"entry":"inference-prices"} (one run in flight at a time; never returns the private key or the token; class-only errors). v29/v43: for directories and catalogs — the AI Catalog is ${base}/.well-known/ai-catalog.json (specVersion 1.0, entry type ${AI_CATALOG_ENTRY_TYPE}, identifier urn:air:${BOARD_CANONICAL_ORIGIN.replace(/^https?:\/\//i, '')}:mcp:price-board, documentationUrl ${base}/llms.txt) and its one entry points at the PulseMCP-style MCP server card ${base}/.well-known/mcp-server-card.json (name ${MCP_DIRECTORY_CARD_NAME}, version 1.0.0, remotes: streamable-http ${base}/mcp, supportedProtocolVersions ${MCP_PROTOCOL_VERSIONS.join(', ')}, _meta com.pulsemcp/remotes authentication open cost free). The plain MCP v1 server card is also at ${base}/mcp/server-card (name ${MCP_CARD_NAME}). Description: ${BOARD_DISCOVERY_DESCRIPTION} Methods: initialize (returns protocolVersion 2025-06-18 — the client's own version if this server speaks it — serverInfo {name:"inference-price-board", version}, capabilities {tools:{}}), notifications/initialized (HTTP 202, no body), ping, tools/list, tools/call. Tools (tools/list carries each JSON Schema inputSchema):
  - get_model_price {model} (alias slug) — one model on every source: Venice, OpenRouter, AntSeed, DeepInfra, Surplus (reference, lowest, live spot ask) input/output/blended prices, cheapest, priciest, % gap, prompt-cache price, per-row freshness (each source read time, oldest source + age, stale sources). v18: \`cheapest\` compares posted list prices (plus the Surplus trusted spot ask) and carries a \`note\` saying so; \`cheapest_including_spot\` is the same comparison with the Surplus live spot best ask (best_input_per_1m / best_output_per_1m, any seller) added as a candidate — source "surplus-spot", spot: true when it wins, blend = 0.75 x input + 0.25 x output, and a note that the spot ask is live and may not be fillable at that size; it equals \`cheapest\` with spot: false when the posted-price cheapest still wins. The same answer also carries \`answer\`: one plain-text sentence naming the posted-price cheapest and, when the Surplus live spot best ask is cheaper, the surplus-spot blend with its input/output and the note that the ask may not be fillable at that size. The Surplus \`spot\` block carries the seller counts under their upstream names — \`sellers_this_model\` (num_sellers: sellers on this model), \`seller_count\`, \`healthy_seller_count\` (counted per provider, so it can be higher than sellers_this_model; never a subset of it) — with \`counts_note\`, and \`depth\` {total_cap, discounted_liquidity_raw, discounted_liquidity_offer_count, uncapped_discounted_offer_count} passed through from /api/markets with a note that it is not a fillable quote (no per-offer remaining size is published by that endpoint). v21: the result carries \`spot_note\`, the definition of a \`spot: true\` flag — ${SPOT_NOTE}. A slug, name, Venice id or OpenRouter id resolves; an unknown model says "not found", never a zero
  - cheapest_models {n?, max_price?, modality?} — matched priced models ranked by the cheapest POSTED VENUE list price only: Venice, OpenRouter, DeepInfra and the Surplus reference price list (lowest provider listed), sorted on the unrounded blended price (n 1-50, default 10; max_price caps that posted venue blended price; modality is 'text', the only one the board tracks). v26: \`rank_key: "cheapest_posted_venue_list_price"\`; AntSeed's cheapest seller offer is NOT the rank key — each model keeps its \`antseed\` column and carries \`antseed_offer\` {seller, input, output, blend, note} labeled as one seller's offer (not fillable or verified), with \`antseed_offer_note\` on the payload; the Surplus live spot ask rides in \`spot_ask\` and \`cheapest_including_spot\` is still carried; neither moves a model up the list
  - price_changes {date?} — one UTC day's price changes vs the previous stored day: slug, name, source, field, from, to, delta_usd, pct, dir (up/down), move (rose/cut), spot; added/removed, DIEM counts, per-source compared status. A day with nothing changed says "no changes"; an un-stored day is unavailable with the stored days listed
  - price_index {} — today's daily index row, the last earlier stored day, the delta vs yesterday, up to 60 stored rows
  - diem {} — DIEM supply, staked and share_pct on Base (counts only, never a price), stale read with its age, staked trend
  - venue_leaderboard {basis?, min_venues?} — v30/v32: which venue is cheapest most often across the board's whole model list, from a STORED day snapshot. basis = "input" (default) or "output"; min_venues = 1..5 (default 2). Per venue: models_listed, cheapest_count, share_cheapest_pct, median_premium_over_cheapest_pct, over_2x_count, where_it_wins; ranked by share_cheapest_pct desc; pricing rule: Surplus is priced by surplus.lowest (the cheapest provider behind it), falling back to surplus.reference, and AntSeed counts as a venue but its row is one seller's ask (not a posted list price); posted list prices only (the Surplus live spot ask is never in the rank); a missing price is never $0. v32: snapshot {day, read_at, snapshot_url} (GET snapshot_url serves the exact rows ranked, same numbers, one read_at), tables {all_venues, posted_list_only} (posted_list_only = the same leaderboard without AntSeed), pricing_rule; v34: pricing_rule also carries surplus_lowest_below_reference (the computed count of Surplus rows where lowest < reference on this snapshot, per basis, or recorded:false with a reason) and the payload carries recount (the exact pinned request, the fields to compare — venue, basis, cheapest_count, models_listed aka models_with_price, share_cheapest_pct — the tie rule and the denominators). Same JSON as GET /api/leaderboard; no snapshot or no comparable model is an error, never zeros
  - inference_index {basket?, min_venues?} — v31: the inference price index — a fixed basket of the most widely listed popular models priced day by day from the stored daily snapshots. basket = "popular" (the only basket); min_venues = 1..5 (default 3: a basket model needs a posted list price on at least this many of the five venues). Per stored day, per venue: models_covered, coverage_pct, input_sum_usd, output_sum_usd, mean_input_usd, mean_output_usd (the coverage-normalised cost; null when the venue lists none, never $0). Headline: input_usd, output_usd = each basket model's cheapest posted input / output price summed over the basket (ties counted once), models_priced, basket_size. change_1d and change_since_first: {against_day, days_back, models_priced, input, output} with from_usd, to_usd, delta_usd, pct — or null with a reason string when there is no earlier stored day or the coverage differs. Posted list prices only (the Surplus live spot ask is never used); a missing price is never $0. Same JSON as GET /api/index; no snapshot or no basket model is an error, never zeros
  - daily_finding {day?, snapshot?, read_at?} — v33 (v36: power-of-10 guard, moved venue, posted list vs ask): the day's named finding, computed ONLY from the stored day snapshots (no fresh upstream read): one popular model from the fixed basket, ready to post — model {name, slug, card_url}, venues (all five, kind "posted_list" or "ask"; listed false with nulls, never $0, when a venue does not list it), cheapest (all five venues, ties counted), cheapest_posted_list (AntSeed excluded), cheapest_including_asks (AntSeed's seller ask included), next_cheapest, next_posted_list, priciest, spread_pct, spread_max_pct, spread_posted_list_pct, change {vs_day, cheapest_venue_changed, cheapest_posted_list_changed, previous_cheapest, previous_cheapest_posted_list, moved_venue, moved_venues, moves}, skipped (the power-of-10 guard's skipped candidates with reason "exact_power_of_10_both_sides"), power_of_10_guard, power_of_10_scan, headline (under 280 chars, names the venue that moved), pricing_rule (AntSeed = seller asks, Surplus = surplus.lowest falling back to reference, missing never $0), basis, pick_rule, runners (the next 5), pinned + pinned_note. Picker: (1) cheapest venue changed vs the previous stored day, then (2) largest input spread between the cheapest and the most expensive venue, then the fixed basket order; a candidate whose venue moved by an exact power of ten on both input and output is skipped. day pins a stored day. v41: snapshot (same stored day as day) and read_at (an ISO timestamp pinning the stored snapshot read at that instant) pin the read; card_url / card_svg_url are the code-drawn 1200x630 finding card for that stored snapshot (GET /card/finding.png | .svg, no image model). Same JSON as GET /api/finding; no stored snapshot or no basket model is an error, never zeros
  - cost_to_run {model, calls_per_day?, tokens_in?, tokens_out?, cache_hit?, days?, day?} — v35/v37 (v37: tokens_in and tokens_out are the documented per-call token counts, days is the horizon 1..365 default 30; adds slug, params, snapshot {day, read_at, snapshot_url, pinned}, assumptions_list, pricing_rule, cheapest_posted_list, most_expensive, savings_percent, diem_to_stake_per_day = ceil of the cheapest daily_usd — 1 staked DIEM buys about $1 a day of inference credit — and per venue pricing "posted_list"|"ask" (AntSeed is always an ask), cache_rate_available, total_usd, cheapest): the cache-aware agent cost estimator, computed ONLY from the stored day snapshots: model is required (a slug in the stored snapshot; popular basket spellings resolve), calls_per_day default 100, tokens_in_per_call default 20000, tokens_out_per_call default 2000, cache_hit 0..1 default 0 (the share of INPUT tokens served from the venue's prompt cache), day pins a stored day. Per venue (all five, ranked cheapest to most expensive by monthly_usd, unlisted last): input_usd_per_1m, output_usd_per_1m, cached_input_usd_per_1m (the cached-input price the venue publishes — Venice vc, OpenRouter oc, DeepInfra dc — or null, never $0), cached_input_published, input_basis ("cached" | "list"), input_cost_daily_usd, output_cost_daily_usd, daily_usd, monthly_usd (30 days), tied_with, saving_vs_priciest_monthly_usd, saving_vs_priciest_pct. Top level: model {slug, name, card_url (/card/cost/<slug>.png), card_svg_url, model_page_url, price_card_url}, workload, assumptions, venues, ranking, venues_listed, cheapest (ties counted), priciest, saving {monthly_usd, pct} (cheapest vs the most expensive listed venue), cache {hit, venues_with_cached_price, venues_without_cached_price, note}, basis. Posted list prices only (the Surplus live spot ask is never in the cost; AntSeed is one seller's ask); a missing venue is null, never $0; monthly = 30 days. Same JSON as GET /api/cost; a missing model, a bad number or an unknown model is a tool error, no stored snapshot an error, never zeros
  - price_history {model, days?} — v38: the price history of one named model, day by day, from the stored day snapshots (NO fresh upstream read): days [{day, stored, read_at, coverage, listed_venues, venues {venice, openrouter, antseed, deepinfra, surplus: {input, output, kind, listed, missing_reason?}}, cheapest_posted_list, cheapest_including_asks, missing_reason?}], summary {requested_days, days_clamped, window_days, window_start, window_end, stored_days, gap_days, days_with_data, days_with_posted_list, current_day, current_cheapest_posted_list, current_cheapest_including_asks, venue_days_cheapest_posted_list, cheapest_posted_list_change_over_window, venue_that_changed_cheapest, spread_now}, snapshot, slug, model, params, source. days default 30, clamped 7..90. AntSeed is a seller ask (kind \"ask\"), excluded from cheapest_posted_list; a missing venue or a day with no stored snapshot is null with a reason, never $0; an unknown model is a tool error. Same JSON as GET /api/history?model=<slug>&days=<N>
  - venue_spread {pair?, pairs?, basis?, scope?, snapshot?, read_at?, min_venues?} — v40: the venue spread — for each pair of venues, across the models both quote in one STORED day snapshot, which venue costs less model by model, the median and mean gap, the top named gaps and the change against the previous stored day on the models compared on BOTH days (null with a reason when there is no previous stored day or no overlap, never a fake 0). basis = input | output | blend (default blend = 3 x input + 1 x output); scope = posted_list (default: posted list prices only, AntSeed in ask_included labelled ask) | with_asks; pair or pairs picks pairs (e.g. "venice:openrouter"); snapshot or read_at pins a stored snapshot. Per pair: n_models, cheaper_a, cheaper_b, ties, median_gap_pct, mean_gap_pct, top_gaps[], change_vs_previous_day; top level adds coverage, pairs_skipped, ask_included, headline_pair, headline. Same JSON as GET /api/spread; a missing price is null, never $0; no stored snapshot is a tool error, never zeros.
  - premium_streak {venue?, days?, n?} — v52/v55: the premium streak — how many consecutive stored days a posted-list venue (venice default, or openrouter | deepinfra | surplus) has priced above the cheapest posted list price, model by model, from the stored day snapshots only (blend 0.75 x input + 0.25 x output, 0.1% tolerance; Surplus live spot asks, AntSeed asks and free rows excluded; a stored day where the venue is not priced or is the cheapest ends the streak). v55: window.venue_days gives each stored day's venue read metadata, each row adds streak_days_fresh (fresh reads only), carried_days_in_streak, unrecorded_days_in_streak and streak_basis, and a carried price still counts as that stored day's price so a stale read does not reset the streak. days default 14 (clamped 2..90), n default 50 (max 200). Same JSON as GET /api/premium.
  - cleared_volume {n?, slug?} — v46: what buyers actually SETTLED on AntSeed, next to the asks (an ask is a listing, not a sale), from antseedstats.com (CC BY 4.0): asks {listings, models_listed, sellers}, cleared {settled_24h_usd, settled_7d_usd, settled_30d_usd, settles_24h, buyers_24h, sellers_24h, models_paid_24h, models_paid_share_pct, week_over_week_pct}, and models: the top-n (n 1..25, default 10) by cleared settled USD in the 24h window — or the one slug asked for — each {model, display, slug, sellers, ask {input_usd_per_m, output_usd_per_m}, cleared_24h {settled_usd, tokens, buyers}}. v46.3 PER-SELLER TABLE: also sellers (top AntSeed sellers by cleared 24h USDC, chain-indexed by antseedstats.com/api/v1/sellers), each {name, address, ask {input_usd_per_m, output_usd_per_m, blend_usd_per_m, model, model_display, listings}, cleared_usdc_24h, cleared_usdc_7d, cleared_usdc_all_time, settles, requests, reputation, organic}, with sellers_ok, sellers_error, sellers_read_at, sellers_source {url, license, figures, as_of_block, as_of_ts, indexer_lag_blocks, generated_at}, sellers_source_line and sellers_note. Cleared = on-chain settled USDC indexed by antseedstats.com for that seller wallet (includes any USDC settled to that wallet through AntSeed), never 0 on failure (nulls + ok:false). Per-model cleared volume is a lower bound (buyers opt in to sharing the per-model split on-chain). Same JSON as GET /api/cleared plus the per-seller table; a failed read is ok:false with an error and nulls, never 0; a bad n or an unknown slug is a tool error.
  A tools/call answer is MCP content [{type:"text", text:"<JSON>"}]. A bad tool name, bad args or an unknown model is a tools/call result with isError:true and an honest message (not a protocol error). JSON-RPC errors: -32700 parse, -32600 invalid request, -32601 unknown method, -32602 bad params, -32603 internal. Reads the same 10-minute board cache as every other route; ?fresh=1 bypasses it. A failed source read is null (unavailable), never 0. Sessions: an initialize answers with an Mcp-Session-Id header (a fresh id, or the one the client sent back) and remembers its params.clientInfo.name for that session; send Mcp-Session-Id back on every later request and the server attributes each tools/call to that client — no session header (or an unknown one) is recorded as 'unattributed', never guessed. Each tools/call is counted in /api/usage under mcp_tool_calls by tool name (a bad or missing name is counted as 'invalid') and by client in mcp_tool_calls.by_client; mcp_methods counts the JSON-RPC methods called (initialize, tools/list, tools/call, ping, notifications/initialized, other) and mcp_clients the client name an initialize declared (params.clientInfo.name, lowercased)
- ${base}/chart/gap.svg?days=14 — embeddable, self-updating SVG line/area chart (480x180 viewBox, inline text only, no external font or CSS) of the daily cross-venue price gap: median gap % (left axis) and matched models (right axis), one point per UTC day from the stored daily price index. ?days=1..90 (default 14, a non-integer falls back to 14); ?theme=dark for dark pages; image/svg+xml, 5-minute cache. A missing day breaks the line, never a 0 point; a window with no recorded day (or a failed D1 read) draws a grey "no data yet" panel, never a zero line. Embed with <img src> inside an <a href> that links back to ${base}/stats
- ${base}/chart/changes.svg?days=14 — embeddable, self-updating SVG bar chart (480x180 viewBox) of the number of price changes per UTC day across Venice, OpenRouter, AntSeed, DeepInfra and Surplus, from D1 table daily_changes (one row per UTC day, written with the day's snapshot; counts are exact from each day's snapshot diff against the previous stored day). A day with no stored count is a dashed stub on the baseline ("unavailable"), never a 0 bar; a recorded day with no change is a real 0. Same ?days= / ?theme=dark / cache / "no data yet" rules; links back to ${base}/changes
- ${base}/cards#embed — the gallery page also lists the badges and both charts with copy-paste Markdown and HTML embed snippets
- ${base}/badge/site.svg — embeddable shields-style SVG badge: "inference prices" + matched models and median gap; links back to ${base}/
- ${base}/badge/<slug>.svg — embeddable shields-style SVG badge for one model: "<source> cheapest $in/$out" per 1M tokens; links to /m/<slug>
- ${base}/m/<slug> — server-rendered page for one model: every source, cheapest, gap, inline SVG history chart, the same history as a table (blended price per source per UTC day from the stored snapshots), watchlist toggle, badge and copy-paste snippets. Also answers at /model/<slug>
- ${base}/feed.xml — Atom 1.0 feed of the day's changes, entries link to /m/<slug>
- ${base}/sitemap.xml — sitemap: home, /prices, /venues, /diem, /stats, /changes, /calculator, /charts, /api-docs, /about, /cards, /mcp, /.well-known/mcp.json, /leaderboard, /index, /finding, /spread, /llms.txt and every /m/<slug> model page, lastmod = today
- ${base}/llms.txt — this file

## Matching

Ids are normalized: strip the vendor prefix (before the last '/'), lowercase, split a ':variant' suffix, dots/underscores/spaces to dashes, then compare letters and digits only. Exact match first, then a vendor-prefix match (openai-gpt-6-astra = gpt-6-astra); e2ee- models never match their plain twin.

## Sources and attribution

- Venice: https://api.venice.ai/api/v1/models (model_spec.pricing.{input,output,cache_input}.usd, already per 1M)
- OpenRouter: https://openrouter.ai/api/v1/models (pricing.{prompt,completion,input_cache_read} per token x 1e6; input_cache_read is the cached-input price)
- AntSeed: https://antseedstats.com/api/v1/prices?trusted=true (CC BY 4.0, antseedstats.com), /api/v1/network/summary (sellers, buyers, settled volume, settles, tokens; counts and volume only, no token price) and /api/v1/sellers (top sellers by settled revenue); trusted, live listings only, cheapest paid listing per model. A seller's revenue is what buyers paid it, not a count of outside buyers.
- DeepInfra: https://api.deepinfra.com/models/list (JSON array; pricing is in CENTS per token, so USD per 1M tokens = cents x 10000). Kept only: type "text-generation", pricing.type "tokens", private 0, a finite cents_per_input_token and cents_per_output_token > 0; a private model, an embedding or other type, a non-token price and a null/non-positive token price are skipped, never 0. rate_per_input_token_cached is a RATE MULTIPLIER on the input price, not cents per token (0.2 = 20% of input), so the cached-input price in USD per 1M = cents x 10000 x rate, null (never 0) when the rate is null, 0 or above 1 (a cached price is never above the input price). Model id is model_name, matched on the same normalized key as every other venue.
- Surplus Intelligence: https://api.surplusintelligence.ai/v1/prices (reference matrix, USD/1M; provider "venice" is the reference price) and https://api.surplusintelligence.ai/api/markets (live spot best ask, micro-USD/1M)
- DIEM: Base eth_call on 0xF4d97F2da56e8c3098f3a8D538DB630A2606a024, 0x18160ddd (totalSupply) and 0x817b1cd2 (totalStaked)

An AntSeed listing is what a seller advertises, not a sale. Nothing here is investment advice.
`;
}

/** /sitemap.xml: home, /stats, /changes, /llms.txt and every /m/<slug> model page, absolute URLs from
 *  the request origin, lastmod = today (the UTC day of the read). Every loc and lastmod is XML-escaped. */
export function sitemapXml({ origin, day = null, slugs = [] } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const lastmod = String(day ?? new Date().toISOString().slice(0, 10));
  const urls = [];
  const add = (path, changefreq, priority) => urls.push({ loc: `${base}${path}`, changefreq, priority });
  add('/', 'hourly', '1.0');
  add('/stats', 'daily', '0.9');
  add('/changes', 'daily', '0.8');
  add('/calculator', 'daily', '0.8');
  add('/api/daily-brief', 'daily', '0.7');
  add('/cards', 'weekly', '0.6');
  add('/mcp', 'weekly', '0.6');
  add('/.well-known/mcp.json', 'weekly', '0.5');
  add('/llms.txt', 'daily', '0.5');
  // v17: the multi-page research site
  add('/prices', 'daily', '0.9');
  add('/venues', 'daily', '0.8');
  add('/diem', 'daily', '0.8');
  add('/charts', 'weekly', '0.6');
  add('/api-docs', 'weekly', '0.6');
  add('/about', 'weekly', '0.5');
  // v30: the venue leaderboard
  add('/leaderboard', 'daily', '0.8');
  // v31: the inference price index
  add('/index', 'daily', '0.8');
  // v33: the day's named finding
  add('/finding', 'daily', '0.8');
  // v38: the price history behind the daily finding
  add('/history', 'daily', '0.8');
  // v40: the venue spread statistics
  add('/spread', 'daily', '0.8');
  // v52: the premium streak
  add('/premium', 'daily', '0.8');
  const seen = new Set();
  for (const raw of Array.isArray(slugs) ? slugs : []) {
    const slug = String(raw ?? '').trim();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    urls.push({ loc: `${base}/m/${encodeURIComponent(slug)}`, changefreq: 'daily', priority: '0.6' });
  }
  const body = urls.map((u) => `  <url>
    <loc>${xesc(u.loc)}</loc>
    <lastmod>${xesc(lastmod)}</lastmod>
    <changefreq>${u.changefreq}</changefreq>
    <priority>${u.priority}</priority>
  </url>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${body}
</urlset>
`;
}

export const _internals = { num, round, blend, pickOpenRouter };
