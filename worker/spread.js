// worker/spread.js — v40: venue spread statistics — GET /api/spread.
//
// For each pair of venues, across the models both venues quote in one STORED day snapshot: which
// venue is cheaper model by model, by how much, and how that moved against the previous stored day.
// Computed ONLY from the stored day snapshots (D1 table `snapshots`, the same rows
// GET /api/prices?snapshot=<day> serves) — never a fresh upstream read and never a snapshot write,
// so the numbers, the /spread page and the MCP tool venue_spread all read what a checker reads from
// the pinned snapshot.
//
// What a venue "quotes", and the PRICING RULE (the board's posted-list rule, computed in one place:
// venuePrices() in worker/basket-index.js, over the row keys LEADERBOARD_SNAPSHOT_KEYS):
//   venice     snapshot `v`  [input, output] posted list price   kind "list"
//   openrouter snapshot `o`  posted list price                   kind "list"
//   deepinfra  snapshot `d`  posted list price                   kind "list"
//   surplus    snapshot `p`  posted list price = surplus.lowest (the cheapest provider behind it),
//                            falling back to surplus.reference     kind "list"
//   antseed    snapshot `a`  ONE SELLER'S ASK (the cheapest paid trusted listing at that read)
//                                                                 kind "ask"
// The Surplus LIVE SPOT ASK (snapshot `x`) is never used: it is a per-offer ask, not a list price.
// A free row (f === 1) is never priced. A venue quotes a model on a snapshot when it carries a
// finite positive price for BOTH input and output (venuePrices). A model that either venue of a
// pair does not quote (or a free listing) is NOT compared: a missing price is null, never $0.
//
// Scope (scope=posted_list|with_asks, default posted_list):
//   posted_list  the four posted-list venues ONLY (Venice, OpenRouter, DeepInfra, Surplus). AntSeed
//                is a seller ask, so no AntSeed pair is in pairs[]; the AntSeed pairs are computed
//                separately into `ask_included` and labelled kind "ask", never called a list price.
//   with_asks    all five venues; a pair that includes AntSeed is labelled includes_ask:true and
//                kind_* "ask" for AntSeed.
//
// Basis (basis=input|output|blend, default blend):
//   input   price = the venue's input price, USD per 1M tokens
//   output  price = the venue's output price
//   blend   3 x input + 1 x output, USD per 1M tokens (documented in SPREAD_BLEND_RULE)
//
// Per pair (canonical `a:b` in board order, a before b in SPREAD_VENUES):
//   n_models        models both venues quote on the snapshot (the compared set)
//   cheaper_a       compared models where a costs less than b (exact: integer micro-dollars)
//   cheaper_b       compared models where b costs less than a
//   ties            compared models where both post the same price on the basis
//   median_gap_pct  median of gap_pct over the compared models, 1 decimal
//   mean_gap_pct    mean of gap_pct, 1 decimal
//   gap_pct         (b_price - a_price) / a_price * 100 on the chosen basis: positive = b costs
//                   more than a (so a is cheaper), negative = b is cheaper, 0 = exact tie
//   top_gaps        up to 5 named models with the largest |gap_pct|: slug, model_url, a_usd, b_usd,
//                   gap_pct, cheaper, cheaper_venue
//   change_vs_previous_day  the previous stored day (the stored day before the pinned one) using
//                   the BOTH-DAYS rule: only models compared for this pair on BOTH stored days are
//                   counted, so a venue or model recorded on one day only never shows as a change.
//                   current / previous / delta over that overlap; null with a reason when there is
//                   no previous stored day or no model is compared on both days (never a fake 0).
//
// min_venues (default 2): the fewest shared models a venue pair must have to be reported in pairs[];
// a pair below it goes to pairs_skipped with a reason. pairs (optional): a comma list such as
// venice:openrouter,venice:surplus; default every unordered pair of the scope's venues that quote
// at least one model on the snapshot. A pair that includes AntSeed is refused in the posted_list
// scope (use scope=with_asks, or read ask_included).
//
// Errors: a bad argument is 400 {"error"}; a pinned day/read_at that is not stored is 404 with the
// available stored days; no stored snapshot (or a snapshot with no rows) is 503 {"error"} — never a
// payload of zeros.

import { pageShell, esc } from './site.js';
import { p1m } from './pages.js';
import { venuePrices } from './basket-index.js';
import {
  LEADERBOARD_VENUES, LEADERBOARD_VENUE_LABELS, LEADERBOARD_POSTED_LIST_VENUES,
  LEADERBOARD_PRICING_RULE, median, leaderboardSnapshotBlock,
} from './leaderboard.js';

export const SPREAD_VENUES = LEADERBOARD_VENUES;
export const SPREAD_VENUE_LABELS = LEADERBOARD_VENUE_LABELS;
export const SPREAD_POSTED_LIST_VENUES = LEADERBOARD_POSTED_LIST_VENUES;
/** What each venue's row is: a posted list price or one seller's ask. */
export const SPREAD_VENUE_KIND = { venice: 'list', openrouter: 'list', deepinfra: 'list', surplus: 'list', antseed: 'ask' };
export const SPREAD_BASIS_IDS = ['input', 'output', 'blend'];
export const SPREAD_DEFAULT_BASIS = 'blend';
export const SPREAD_SCOPES = ['posted_list', 'with_asks'];
export const SPREAD_DEFAULT_SCOPE = 'posted_list';
/** min_venues on this endpoint: the fewest shared models a venue pair needs to be reported. */
export const SPREAD_MIN_VENUES_DEFAULT = 2;
export const SPREAD_MIN_VENUES_MAX = 50;
export const SPREAD_TOP_GAPS = 5;
export const SPREAD_MAX_PAIRS = 10;
export const SPREAD_CHART_PAIRS = 12;

export const SPREAD_BLEND_RULE =
  'blend = 3 x input + 1 x output, USD per 1M tokens (the documented basis of /api/spread): a heavier weight on the input price, which is the larger side of most agent workloads. basis=input or basis=output compares that side alone.';
export const SPREAD_GAP_DEFINITION =
  'gap_pct = (b_price - a_price) / a_price * 100 on the chosen basis, for the pair a:b: positive means the second venue (b) costs more than the first (a), so a is cheaper; negative means b is cheaper; 0 is an exact tie. Prices are compared as integer micro-dollars (rounded to 6 decimals, the board\'s unit), so exact ties are exact ties, and gap_pct is rounded to 1 decimal at the end.';
export const SPREAD_SCOPE_NOTE = {
  posted_list:
    'posted list prices only: Venice, OpenRouter, DeepInfra and Surplus (Surplus = surplus.lowest falling back to surplus.reference). AntSeed is ONE SELLER\'S ASK, not a posted list price, so no AntSeed pair is in pairs[]; the AntSeed pairs are computed into ask_included and labelled kind "ask". The Surplus live spot ask is never used.',
  with_asks:
    'all five venues: posted list prices for Venice, OpenRouter, DeepInfra and Surplus, and AntSeed as ONE SELLER\'S ASK (the cheapest paid trusted listing at that read) — every pair that includes AntSeed is labelled includes_ask:true and kind "ask" for AntSeed, never called a listed price. The Surplus live spot ask is never used.',
};
export const SPREAD_PRICING_RULE = {
  ...LEADERBOARD_PRICING_RULE,
  spread_pairs:
    'per pair a:b, the compared set is the canonical models both venues quote on the stored snapshot (a finite positive price for BOTH input and output in that venue\'s snapshot key); a model either venue does not quote, or a free listing, is not compared — a missing price is null, never $0',
  spread_gap: SPREAD_GAP_DEFINITION,
  spread_blend: SPREAD_BLEND_RULE,
  spread_scope: SPREAD_SCOPE_NOTE,
  spread_min_venues:
    'min_venues (default 2) is the fewest shared models a pair must have to be reported in pairs[]; a pair below it is listed in pairs_skipped with a reason, never as zeros',
  spread_both_days:
    'change_vs_previous_day compares ONLY the models compared for the same pair on BOTH stored days (this snapshot and the stored day before it): a venue or model recorded on one day only never shows as a change; it is null with a reason when there is no previous stored day or no model is compared on both days, never 0',
  spread_headline:
    'headline_pair is the reported pair with the most shared models, then the largest |median_gap_pct|, then board venue order; pairs[] is sorted the same way',
};
export const SPREAD_NOTE =
  'the venue spread from one STORED day snapshot (no fresh read): for each pair of venues, across the models both quote, which venue is cheaper model by model, the median and mean gap (b vs a, positive = b costs more), the biggest named gaps and the change against the previous stored day on the models compared on both days. Posted list prices only by default; AntSeed is one seller\'s ask and lives in ask_included, never in pairs[] of the posted_list scope. A missing price is null, never $0.';

const round6 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : null);
const round1 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
const labelOf = (venue) => SPREAD_VENUE_LABELS[venue] ?? String(venue ?? '');
const venueOrder = (v) => {
  const i = SPREAD_VENUES.indexOf(v);
  return i < 0 ? SPREAD_VENUES.length : i;
};

/** The canonical key of an unordered venue pair: `a:b` with a before b in board venue order. */
export function spreadPairKey(a, b) {
  return venueOrder(a) <= venueOrder(b) ? `${a}:${b}` : `${b}:${a}`;
}

/** The basis price of one venue's {input_mu, output_mu} (as venuePrices() returns it), in integer
 *  micro-dollars, or null. blend = 3 x input + 1 x output. */
export function spreadBasisMu(pair, basis) {
  if (!pair || typeof pair !== 'object') return null;
  const i = pair.input_mu;
  const o = pair.output_mu;
  if (typeof i !== 'number' || !Number.isFinite(i) || i <= 0) return null;
  if (typeof o !== 'number' || !Number.isFinite(o) || o <= 0) return null;
  if (basis === 'input') return i;
  if (basis === 'output') return o;
  // blend: 3 x input + 1 x output (integer micro-dollars, so no floating point tie drift)
  return 3 * i + o;
}

export const SPREAD_BASIS_LABEL = {
  input: 'input (USD per 1M input tokens)',
  output: 'output (USD per 1M output tokens)',
  blend: 'blend (3 x input + 1 x output, USD per 1M tokens)',
};

/** Parse the /api/spread arguments into { ok } or { err, extra? }. Pure. */
export function parseSpreadArgs(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const pick = (k) => (r[k] === null || r[k] === undefined ? '' : String(r[k]).trim());
  const snapshot = pick('snapshot');
  const read_at = pick('read_at');
  if (snapshot && !/^\d{4}-\d{2}-\d{2}$/.test(snapshot)) {
    return { err: `snapshot must be a UTC day as YYYY-MM-DD (got "${snapshot.slice(0, 40)}")`, extra: { example: '/api/spread?snapshot=2026-12-31' } };
  }
  if (read_at && !Number.isFinite(Date.parse(read_at))) {
    return { err: `read_at must be an ISO timestamp (got "${read_at.slice(0, 40)}")`, extra: { example: '/api/spread?read_at=2026-12-31T00:11:31.740Z' } };
  }
  let basis = pick('basis').toLowerCase() || SPREAD_DEFAULT_BASIS;
  if (basis === 'blended' || basis === 'b') basis = 'blend';
  if (!SPREAD_BASIS_IDS.includes(basis)) {
    return {
      err: `basis "${String(r.basis ?? '').slice(0, 40)}" is not supported: use "input", "output" or "blend" (default blend = 3 x input + 1 x output)`,
      extra: { supported: SPREAD_BASIS_IDS },
    };
  }
  let scope = pick('scope').toLowerCase() || SPREAD_DEFAULT_SCOPE;
  const scopeAliases = { posted_list_only: 'posted_list', posted: 'posted_list', list: 'posted_list', posted_lists: 'posted_list', ask_included: 'with_asks', asks: 'with_asks', ask: 'with_asks', with_ask: 'with_asks', all: 'with_asks' };
  if (scopeAliases[scope]) scope = scopeAliases[scope];
  if (!SPREAD_SCOPES.includes(scope)) {
    return {
      err: `scope "${String(r.scope ?? '').slice(0, 40)}" is not supported: use "posted_list" (default, no AntSeed) or "with_asks" (AntSeed pairs included, labelled ask)`,
      extra: { supported: SPREAD_SCOPES },
    };
  }
  let minVenues = SPREAD_MIN_VENUES_DEFAULT;
  const mvRaw = r.min_venues;
  if (mvRaw !== null && mvRaw !== undefined && mvRaw !== '') {
    const n = typeof mvRaw === 'number' ? mvRaw : Number(String(mvRaw).trim());
    if (!Number.isInteger(n) || n < 1 || n > SPREAD_MIN_VENUES_MAX) {
      return {
        err: `min_venues must be an integer from 1 to ${SPREAD_MIN_VENUES_MAX}: the fewest shared models a venue pair needs to be reported (default ${SPREAD_MIN_VENUES_DEFAULT})`,
        extra: { default: SPREAD_MIN_VENUES_DEFAULT },
      };
    }
    minVenues = n;
  }
  let pairs = null;
  // `pairs` (comma list or array) or its alias `pair` (one pair such as venice:openrouter)
  const pairsRaw = (r.pairs !== null && r.pairs !== undefined && String(r.pairs).trim() !== '') ? r.pairs : r.pair;
  if (pairsRaw !== null && pairsRaw !== undefined && String(pairsRaw).trim() !== '') {
    const items = Array.isArray(pairsRaw) ? pairsRaw : String(pairsRaw).split(',');
    const out = [];
    for (const item of items) {
      const s = String(item).trim().toLowerCase();
      if (!s) continue;
      const parts = s.split(':').map((x) => x.trim());
      if (parts.length !== 2) {
        return { err: `pairs: "${s.slice(0, 40)}" is not a venue pair like venice:openrouter`, extra: { venues: SPREAD_VENUES } };
      }
      const [a, b] = parts;
      for (const v of [a, b]) {
        if (!SPREAD_VENUES.includes(v)) {
          return { err: `pairs: "${v.slice(0, 30)}" is not a venue: use ${SPREAD_VENUES.join(', ')}`, extra: { venues: SPREAD_VENUES } };
        }
      }
      if (a === b) return { err: `pairs: "${s.slice(0, 40)}" compares a venue with itself` };
      const key = spreadPairKey(a, b);
      if (!out.includes(key)) out.push(key);
    }
    if (!out.length) return { err: 'pairs is empty: give comma-separated pairs like venice:openrouter,venice:surplus' };
    if (out.length > SPREAD_MAX_PAIRS) return { err: `pairs: at most ${SPREAD_MAX_PAIRS} pairs per request` };
    if (scope === 'posted_list') {
      const askPair = out.find((k) => k.split(':').includes('antseed'));
      if (askPair) {
        return {
          err: `pairs: the pair ${askPair} includes AntSeed, which is one seller's ask, not a posted list price: scope=posted_list excludes AntSeed. Use scope=with_asks to compare AntSeed pairs (a posted_list read already returns them in ask_included)`,
          extra: { hint: 'scope=with_asks' },
        };
      }
    }
    pairs = out;
  }
  return { ok: { snapshot: snapshot || null, read_at: read_at || null, basis, scope, min_venues: minVenues, pairs } };
}

/** Resolve the stored snapshot a /api/spread read serves (pinned by snapshot=<day> or
 *  read_at=<ISO>, same semantics as /api/prices; default the latest stored day), plus the stored
 *  day before it (the previous stored day) and the stored day count. Never a fresh read. Returns
 *  { snapshot, previous, stored_days, stored_days_list, available } or { error, status, extra? }. */
export function resolveSpreadSnapshot(snapshots, { snapshot = null, read_at = null } = {}) {
  const snaps = (Array.isArray(snapshots) ? snapshots : [])
    .filter((s) => s && typeof s === 'object' && typeof s.day === 'string' && s.day)
    .slice()
    .sort((x, y) => (x.day < y.day ? -1 : x.day > y.day ? 1 : 0));
  if (!snaps.length) {
    return {
      error: 'no snapshot: no stored day snapshot is stored yet — the venue spread is computed from the stored daily snapshots (D1 table snapshots), and a snapshot with no stored day has nothing to compare',
      status: 503,
    };
  }
  const available = snaps.slice(-10).map((s) => ({ day: s.day, read_at: s.fetched_at ?? null }));
  let idx = -1;
  if (snapshot) idx = snaps.findIndex((s) => s.day === snapshot);
  if (read_at) {
    const ms = Date.parse(read_at);
    const hit = snaps.findIndex((s) => s.fetched_at && Date.parse(s.fetched_at) === ms);
    if (snapshot) {
      if (idx < 0 || Date.parse(snaps[idx].fetched_at ?? '') !== ms) idx = -1;
    } else {
      idx = hit;
    }
  }
  if (snapshot || read_at) {
    if (idx < 0) {
      const what = snapshot && read_at
        ? `no stored snapshot for day ${snapshot} with read_at ${String(read_at).trim()}`
        : (snapshot ? `no stored snapshot for day ${snapshot}` : `no stored snapshot with read_at ${String(read_at).trim()}`);
      return {
        error: `${what}: /api/spread serves only stored day snapshots (GET /api/prices?snapshot=<day> or ?read_at=<ISO>), never a fresh source read and never zeros`,
        status: 404,
        extra: { available },
      };
    }
  } else {
    idx = snaps.length - 1;
  }
  return {
    snapshot: snaps[idx],
    previous: idx > 0 ? snaps[idx - 1] : null,
    stored_days: snaps.length,
    stored_days_list: snaps.map((s) => s.day),
    available,
  };
}
/** Extract the priced, compared matrix of one stored snapshot: Map<slug, {venue: basis_mu}> plus
 *  per-venue model counts. Uses the board's one pricing helper venuePrices() (posted list rule:
 *  Surplus = surplus.lowest falling back to surplus.reference; AntSeed = one seller's ask; free
 *  rows and the Surplus live spot ask excluded) and requires BOTH input and output to be finite
 *  positive prices for a venue to quote the model. Pure. */
export function spreadModels(rows, basis = SPREAD_DEFAULT_BASIS) {
  const models = new Map();
  const venueCounts = Object.fromEntries(SPREAD_VENUES.map((v) => [v, 0]));
  const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r === 'object' && r.f !== 1) : [];
  for (const row of list) {
    const vp = venuePrices(row);
    const prices = {};
    for (const v of SPREAD_VENUES) {
      const mu = spreadBasisMu(vp[v], basis);
      if (mu === null) continue;
      prices[v] = mu;
      venueCounts[v] += 1;
    }
    if (!Object.keys(prices).length) continue;
    const slug = row.s !== null && row.s !== undefined && String(row.s) ? String(row.s) : String(row.k ?? '');
    if (slug && !models.has(slug)) models.set(slug, prices);
  }
  return { models, venueCounts };
}

/** The compared models of one pair: every model both venues quote, with the gap on the basis.
 *  gap_pct = (b - a) / a * 100: positive = b costs more than a. Pure. */
export function spreadComparePair(models, a, b) {
  const out = [];
  for (const [slug, prices] of models) {
    const pa = prices[a];
    const pb = prices[b];
    if (pa === undefined || pb === undefined) continue; // a model one venue does not quote is not compared
    const gap = ((pb - pa) / pa) * 100;
    out.push({ slug, a_mu: pa, b_mu: pb, gap, cheaper: pa < pb ? 'a' : pb < pa ? 'b' : 'tie' });
  }
  return out;
}

/** Counts and gap statistics over a compared set. Pure. n_models 0 -> every stat null, never 0. */
export function spreadStatsFromCompared(compared) {
  const list = Array.isArray(compared) ? compared : [];
  const n = list.length;
  const gaps = list.map((c) => c.gap);
  const cheaper_a = list.filter((c) => c.cheaper === 'a').length;
  const cheaper_b = list.filter((c) => c.cheaper === 'b').length;
  const ties = n - cheaper_a - cheaper_b;
  return {
    n_models: n,
    cheaper_a,
    cheaper_b,
    ties,
    cheaper_a_pct: n ? round1((cheaper_a / n) * 100) : null,
    cheaper_b_pct: n ? round1((cheaper_b / n) * 100) : null,
    ties_pct: n ? round1((ties / n) * 100) : null,
    median_gap_pct: n ? round1(median(gaps)) : null,
    mean_gap_pct: n ? round1(gaps.reduce((s, x) => s + x, 0) / n) : null,
  };
}

/** Up to `limit` named models with the largest |gap_pct| (ties broken by slug). Pure. */
export function spreadTopGaps(compared, a, b, limit = SPREAD_TOP_GAPS) {
  return (Array.isArray(compared) ? compared : [])
    .slice()
    .sort((x, y) => {
      const dx = Math.abs(x.gap);
      const dy = Math.abs(y.gap);
      if (dx !== dy) return dy - dx;
      return x.slug < y.slug ? -1 : x.slug > y.slug ? 1 : 0;
    })
    .slice(0, limit)
    .map((c) => ({
      slug: c.slug,
      model_url: `/m/${encodeURIComponent(c.slug)}`,
      a,
      b,
      a_usd_per_1m: round6(c.a_mu / 1e6),
      b_usd_per_1m: round6(c.b_mu / 1e6),
      gap_pct: round1(c.gap),
      cheaper: c.cheaper,
      cheaper_venue: c.cheaper === 'a' ? a : c.cheaper === 'b' ? b : null,
    }));
}

/** The change of one pair against the previous stored day, on the models compared on BOTH days
 *  (the v39 both-days rule): a venue or model recorded on one day only never shows as a change.
 *  Null with a reason when there is no previous stored day or no model is compared on both days —
 *  never a fake 0. Pure. */
export function spreadChangeVsPrevious({ curCompared, prevModels = null, prev = null, a, b }) {
  if (!prev) {
    return { previous_day: null, previous_read_at: null, overlap_models: null, reason: 'no earlier stored day is stored, so there is no previous day to compare' };
  }
  const prevDay = prev.day ?? null;
  const prevReadAt = prev.fetched_at ?? null;
  if (!prevModels || prevModels.size === 0) {
    return { previous_day: prevDay, previous_read_at: prevReadAt, overlap_models: 0, reason: `the previous stored day (${prevDay}) has no priced rows to compare` };
  }
  const prevCompared = spreadComparePair(prevModels, a, b);
  const prevBySlug = new Map(prevCompared.map((c) => [c.slug, c]));
  const curOverlap = curCompared.filter((c) => prevBySlug.has(c.slug));
  const overlapSlugs = new Set(curOverlap.map((c) => c.slug));
  const prevOverlap = prevCompared.filter((c) => overlapSlugs.has(c.slug));
  if (!curOverlap.length) {
    return {
      previous_day: prevDay,
      previous_read_at: prevReadAt,
      overlap_models: 0,
      models_only_today: curCompared.length,
      models_only_previous: prevCompared.length,
      reason: `no model is compared for this pair on both stored days (${prevDay} and this snapshot), so there is no change to report: a venue or model recorded on one day only never counts as a change`,
    };
  }
  const cur = spreadStatsFromCompared(curOverlap);
  const was = spreadStatsFromCompared(prevOverlap);
  const diff = (x, y) => (x === null || y === null ? null : round1(x - y));
  return {
    previous_day: prevDay,
    previous_read_at: prevReadAt,
    overlap_models: curOverlap.length,
    models_only_today: curCompared.length - curOverlap.length,
    models_only_previous: prevCompared.length - prevOverlap.length,
    current: { cheaper_a: cur.cheaper_a, cheaper_b: cur.cheaper_b, ties: cur.ties, median_gap_pct: cur.median_gap_pct, mean_gap_pct: cur.mean_gap_pct },
    previous: { cheaper_a: was.cheaper_a, cheaper_b: was.cheaper_b, ties: was.ties, median_gap_pct: was.median_gap_pct, mean_gap_pct: was.mean_gap_pct },
    delta: {
      cheaper_a: cur.cheaper_a - was.cheaper_a,
      cheaper_b: cur.cheaper_b - was.cheaper_b,
      ties: cur.ties - was.ties,
      median_gap_pct: diff(cur.median_gap_pct, was.median_gap_pct),
      mean_gap_pct: diff(cur.mean_gap_pct, was.mean_gap_pct),
    },
    note: 'both-days rule: only models compared for this pair on BOTH stored days are counted in current / previous / delta, so a venue or model recorded on one day only never shows as a change',
  };
}

const clip = (s, max = 279) => (s.length <= max ? s : `${s.slice(0, max - 1).replace(/[\s,;]+$/, '')}…`);

/** The voice-safe (<280 char) headline for the headline pair: who is cheaper on how many shared
 *  models, the median gap and the scope. Pure. */
export function spreadHeadlineText(pair, { basis = SPREAD_DEFAULT_BASIS, scope = SPREAD_DEFAULT_SCOPE, day = null } = {}) {
  if (!pair || !pair.n_models) return null;
  const A = labelOf(pair.a);
  const B = labelOf(pair.b);
  const med = pair.median_gap_pct;
  let lead;
  if (pair.cheaper_a === 0 && pair.cheaper_b === 0) {
    lead = `${A} and ${B} post the same price on all ${pair.n_models} shared models`;
  } else if (pair.cheaper_a > pair.cheaper_b) {
    lead = `${A} costs less than ${B} on ${pair.cheaper_a} of ${pair.n_models} shared models`;
  } else if (pair.cheaper_b > pair.cheaper_a) {
    lead = `${B} costs less than ${A} on ${pair.cheaper_b} of ${pair.n_models} shared models`;
  } else {
    lead = `${A} and ${B} each cost less on ${pair.cheaper_a} of ${pair.n_models} shared models`;
  }
  const bits = [lead];
  if (pair.ties) bits.push(`${pair.ties} tied`);
  if (typeof med === 'number') {
    const who = med > 0 ? B : med < 0 ? A : null;
    bits.push(med === 0 ? 'median gap 0%' : `median gap ${Math.abs(med)}% (${who} costs more at the median)`);
  }
  const basisWord = basis === 'blend' ? 'blend 3 in + 1 out' : basis;
  const scopeWord = scope === 'with_asks' ? 'AntSeed ask included' : 'posted list prices';
  bits.push(`${basisWord} basis, ${scopeWord}${day ? `, stored snapshot ${day}` : ''}`);
  return clip(`${bits.join('; ')}.`);
}

/** The whole /api/spread payload from the stored day snapshots. Returns { spread } or
 *  { error, status, extra? } — never a payload of zeros. Pure (no env, no network). */
export function spreadStats(snapshots, args = {}, { origin = '', generatedAt = null } = {}) {
  const parsed = parseSpreadArgs(args);
  if (parsed.err) return { error: parsed.err, status: 400, extra: parsed.extra ?? null };
  const a = parsed.ok;
  const res = resolveSpreadSnapshot(snapshots, { snapshot: a.snapshot, read_at: a.read_at });
  if (res.error) return { error: res.error, status: res.status ?? 503, extra: res.extra ?? null };
  const snap = res.snapshot;
  const prev = res.previous;
  const rows = Array.isArray(snap.rows) ? snap.rows : [];
  if (!rows.length) {
    return { error: `no snapshot: the stored snapshot for day ${snap.day} has no rows to compare`, status: 503 };
  }
  const curModels = spreadModels(rows, a.basis);
  const cur = curModels.models;
  const prevRows = Array.isArray(prev?.rows) ? prev.rows : [];
  const prevModels = prev && prevRows.length ? spreadModels(prevRows, a.basis).models : null;
  const pricedRows = rows.filter((r) => r && typeof r === 'object' && r.f !== 1).length;
  const freeRows = rows.filter((r) => r && typeof r === 'object' && r.f === 1).length;

  const scopeVenues = a.scope === 'with_asks' ? SPREAD_VENUES : SPREAD_POSTED_LIST_VENUES;

  const buildPair = (key, scopeForPair) => {
    const [va, vb] = key.split(':');
    const compared = spreadComparePair(cur, va, vb);
    const st = spreadStatsFromCompared(compared);
    return {
      pair: key,
      a: va,
      b: vb,
      a_label: labelOf(va),
      b_label: labelOf(vb),
      kind_a: SPREAD_VENUE_KIND[va],
      kind_b: SPREAD_VENUE_KIND[vb],
      includes_ask: SPREAD_VENUE_KIND[va] === 'ask' || SPREAD_VENUE_KIND[vb] === 'ask',
      scope: scopeForPair,
      ...st,
      top_gaps: spreadTopGaps(compared, va, vb),
      change_vs_previous_day: spreadChangeVsPrevious({ curCompared: compared, prevModels, prev, a: va, b: vb }),
    };
  };
  const sortPairs = (list) => list.slice().sort((x, y) => {
    if (y.n_models !== x.n_models) return y.n_models - x.n_models;
    const gx = Math.abs(x.median_gap_pct ?? 0);
    const gy = Math.abs(y.median_gap_pct ?? 0);
    if (gy !== gx) return gy - gx;
    return venueOrder(x.a) - venueOrder(y.a) || venueOrder(x.b) - venueOrder(y.b);
  });

  const present = scopeVenues.filter((v) => curModels.venueCounts[v] > 0);
  let keys;
  if (a.pairs) keys = a.pairs.slice();
  else {
    keys = [];
    for (let i = 0; i < present.length; i += 1) {
      for (let j = i + 1; j < present.length; j += 1) keys.push(spreadPairKey(present[i], present[j]));
    }
  }
  const pairs = [];
  const pairsSkipped = [];
  for (const key of keys) {
    const p = buildPair(key, a.scope);
    if (p.n_models < a.min_venues) {
      pairsSkipped.push({
        pair: key,
        a: p.a,
        b: p.b,
        n_models: p.n_models,
        reason: `fewer than min_venues (${a.min_venues}) shared models on this snapshot: only ${p.n_models} model${p.n_models === 1 ? '' : 's'} quoted by both venues`,
      });
    } else {
      pairs.push(p);
    }
  }
  sortPairs(pairs);

  let askIncluded = null;
  if (a.scope === 'posted_list') {
    const venuesAsked = a.pairs ? [...new Set(a.pairs.flatMap((k) => k.split(':')))] : present;
    const askVenues = SPREAD_POSTED_LIST_VENUES.filter((v) => venuesAsked.includes(v) && curModels.venueCounts[v] > 0 && curModels.venueCounts.antseed > 0);
    const askPairs = [];
    const askSkipped = [];
    for (const v of askVenues) {
      const key = spreadPairKey(v, 'antseed');
      const p = buildPair(key, 'with_asks');
      if (p.n_models < a.min_venues) {
        askSkipped.push({ pair: key, a: p.a, b: p.b, n_models: p.n_models, reason: `fewer than min_venues (${a.min_venues}) shared models on this snapshot` });
      } else {
        askPairs.push(p);
      }
    }
    sortPairs(askPairs);
    askIncluded = {
      scope: 'with_asks',
      note: 'AntSeed is ONE SELLER\'S ASK (the cheapest paid trusted listing for the model at the snapshot read), never a posted list price: these pairs are computed with AntSeed\'s ask included and labelled kind "ask"; they are never in pairs[] of the posted_list scope',
      pairs: askPairs,
      pairs_skipped: askSkipped,
      reason: curModels.venueCounts.antseed === 0 ? 'no AntSeed ask was recorded on this snapshot' : (askVenues.length === 0 ? 'none of the compared venues has an AntSeed ask on this snapshot' : null),
    };
  }

  const headlinePair = pairs[0] ?? null;
  const coverage = {
    snapshot_day: snap.day ?? null,
    read_at: snap.fetched_at ?? null,
    stored_days: res.stored_days,
    stored_days_list: res.stored_days_list.slice(-10),
    previous_stored_day: prev?.day ?? null,
    priced_rows_in_snapshot: pricedRows,
    free_rows_excluded: freeRows,
    venues: Object.fromEntries(SPREAD_VENUES.map((v) => [v, { models_in_snapshot: curModels.venueCounts[v], kind: SPREAD_VENUE_KIND[v] }])),
    note: 'models_in_snapshot = priced rows (f=0) where the venue quotes a finite positive price for BOTH input and output on this snapshot (posted-list rule: Surplus = surplus.lowest falling back to surplus.reference; AntSeed = one seller\'s ask); a missing price is never $0',
  };

  const payload = {
    generated_at: generatedAt ?? null,
    params: { snapshot: a.snapshot, read_at: a.read_at, basis: a.basis, scope: a.scope, min_venues: a.min_venues, pairs: a.pairs },
    basis: { id: a.basis, label: SPREAD_BASIS_LABEL[a.basis], blend_rule: SPREAD_BLEND_RULE, gap_definition: SPREAD_GAP_DEFINITION },
    scope: {
      id: a.scope,
      venues: scopeVenues.slice(),
      posted_list_venues: SPREAD_POSTED_LIST_VENUES.slice(),
      ask_venues: ['antseed'],
      kind_by_venue: SPREAD_VENUE_KIND,
      note: SPREAD_SCOPE_NOTE[a.scope],
    },
    pricing_rule: SPREAD_PRICING_RULE,
    snapshot: leaderboardSnapshotBlock(snap, { origin }),
    coverage,
    pairs,
    pairs_skipped: pairsSkipped,
    ask_included: askIncluded,
    headline_pair: headlinePair,
    headline: headlinePair ? spreadHeadlineText(headlinePair, { basis: a.basis, scope: a.scope, day: snap.day }) : null,
    reason: pairs.length
      ? null
      : (pairsSkipped.length
        ? `no venue pair has min_venues (${a.min_venues}) shared models on this snapshot, so no pair is reported`
        : 'fewer than two venues quote a model on this snapshot, so there is no pair to compare'),
    source: { stored_data: 'D1 table snapshots (stored day snapshots only)', fresh_read: false, stored_days_read: res.stored_days },
    note: SPREAD_NOTE,
  };
  return { spread: payload };
}
/** Venue colours, readable on the board's dark and light themes (same palette as /history). */
export const SPREAD_VENUE_COLORS = {
  venice: '#a78bfa',
  openrouter: '#3b82f6',
  antseed: '#22c55e',
  deepinfra: '#ec4899',
  surplus: '#d97706',
};
const CHART_FONT = 'ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif';
const usdOr = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : p1m(Number(v)));
const signedPct = (v) => (typeof v !== 'number' || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : v < 0 ? '-' : ''}${Math.abs(v)}%`);
const venueName = (v) => labelOf(v);

/** The code-drawn inline SVG chart of the /spread page: one diverging bar per venue pair, the
 *  median gap % on the chosen basis (positive = the pair's second venue costs more, so the first
 *  venue is cheaper; the bar is drawn in the cheaper venue's colour). Missing pairs draw nothing;
 *  an empty list returns ''. Pure. */
export function spreadChartSvg(pairs, { width = 640 } = {}) {
  const list = (Array.isArray(pairs) ? pairs : [])
    .filter((p) => p && p.n_models > 0 && typeof p.median_gap_pct === 'number')
    .slice(0, SPREAD_CHART_PAIRS);
  if (!list.length) return '';
  const rowH = 30;
  const top = 50;
  const bottom = 12;
  const height = top + list.length * rowH + bottom;
  const leftX = 10;
  const rightX = width - 8;
  const barL = 162;
  const barR = width - 64;
  const mid = Math.round((barL + barR) / 2);
  const half = Math.max(10, Math.floor((barR - barL) / 2));
  const maxAbs = Math.max(1, ...list.map((p) => Math.abs(p.median_gap_pct)));
  const scale = half / maxAbs;
  const parts = [];
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" rx="12" fill="#0b1220"/>`);
  parts.push(`<text x="${leftX}" y="19" fill="#e9eff7" font-size="12.5" font-weight="700" font-family="${CHART_FONT}">Median gap % by venue pair</text>`);
  parts.push(`<text x="${leftX}" y="35" fill="#8b9db3" font-size="10" font-family="${CHART_FONT}">← second venue costs less · first venue costs less →</text>`);
  parts.push(`<line x1="${mid}" y1="${top - 4}" x2="${mid}" y2="${height - bottom}" stroke="#1e2c3f" stroke-width="1"/>`);
  list.forEach((p, i) => {
    const y = top + i * rowH;
    const v = p.median_gap_pct;
    const w = Math.max(1, Math.round(Math.abs(v) * scale));
    const x = v >= 0 ? mid : mid - w;
    const col = v > 0 ? (SPREAD_VENUE_COLORS[p.a] ?? '#8b9db3') : v < 0 ? (SPREAD_VENUE_COLORS[p.b] ?? '#8b9db3') : '#5b6b80';
    const label = `${venueName(p.a)} / ${venueName(p.b)}`;
    const labelShort = label.length > 23 ? `${label.slice(0, 22)}…` : label;
    parts.push(`<text x="${leftX}" y="${y + 14}" fill="#8b9db3" font-size="11" font-family="${CHART_FONT}">${esc(labelShort)}</text>`);
    parts.push(`<rect x="${x}" y="${y + 2}" width="${w}" height="16" rx="4" fill="${col}" opacity="0.88"/>`);
    parts.push(`<text x="${rightX}" y="${y + 14}" fill="#e9eff7" font-size="11" font-weight="700" text-anchor="end" font-family="${CHART_FONT}">${esc(signedPct(v))}</text>`);
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" height="auto" role="img" aria-label="median gap in percent by venue pair, cheapest venue on each side">${parts.join('')}</svg>`;
}

const SPREAD_CSS = `<style>
.sp-lines{margin:6px 0 4px;padding-left:18px;font-size:14px;line-height:1.55}
.sp-lines li{margin:4px 0}
.sp-big{font-size:17px;font-weight:650;line-height:1.45;margin:6px 0 8px}
.sp-window{font-size:12.5px;color:var(--dim);margin:8px 0 0;line-height:1.5}
.sp-pick{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0 0}
.sp-pick a{font-size:12px;padding:3px 9px;border:1px solid var(--line);border-radius:999px;color:var(--dim)}
.sp-pick a.on{color:var(--txt);border-color:var(--line2);font-weight:600}
.sp-chart svg{display:block;width:100%;height:auto;max-width:100%}
.sp-table td,.sp-table th{font-variant-numeric:tabular-nums;white-space:nowrap}
.sp-num{font-family:var(--mono);font-size:12px;text-align:right}
.sp-ask{background:color-mix(in srgb,var(--warn) 10%,transparent)}
.sp-ask-tag{font-size:11px;color:var(--warn);font-weight:600}
.sp-big-num{font-size:15px;font-weight:650}
.sp-neg{color:#ff9bcb}
.sp-pos{color:#7ee787}
</style>`;

/** GET /spread — mobile-first, self-contained (no script, no fetch): the headline, the plain-words
 *  summary, the code-drawn inline SVG chart (median gap per pair), the pair table inside an
 *  overflow-x:auto box, the headline pair's top gaps, the AntSeed ask_included pairs, a
 *  how-to-read block, the endpoint and MCP docs, and the arguments as a JSON blob. `payload` is the
 *  spreadStats payload or null; `error` is an { error, status } object or a string: an error renders
 *  the unavailable panel, never a table of zeros. */
export function spreadPageHtml({ payload = null, error = null, origin = '', fetchedAt = null } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const errStr = error ? String(error.error ?? error) : (payload && payload.error ? String(payload.error) : (!payload ? 'no spread payload on this read' : null));
  const when = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 16) : '—');
  const head = `<header class="pagehead">
  <h1>Which venue costs less, <em>pair by pair.</em></h1>
  <p class="sub">For every pair of venues, across the models both quote in one stored day snapshot: which venue costs less model by model, by how much, and how that moved against the previous stored day. Computed from the board's stored snapshots only — no fresh read: the same rows <a href="/api/prices?snapshot=" class="mono">/api/prices?snapshot=&lt;day&gt;</a> serves.</p>
</header>`;

  if (errStr) {
    const body = `${head}
<main class="wrap">
<section class="panel" id="unavailable"><p><span class="pill bad">unavailable</span> <span class="tiny muted">${esc(errStr)} — a venue spread with no stored snapshot is unavailable, never a table of zeros.</span></p>
<p class="tiny muted" style="margin-top:10px">Links: <a href="/">the price board</a> · <a href="/leaderboard">the venue leaderboard</a> · <a href="/api-docs">/api-docs</a> · <a href="/mcp">/mcp</a></p></section></main>`;
    return pageShell({
      title: 'Venue spread — unavailable — inference price board',
      description: 'Which of two venues costs less, model by model, from the board\'s stored day snapshots.',
      active: '',
      trail: [{ label: 'Spread' }],
      fetchedAt,
      body,
      head: SPREAD_CSS,
      noSearchScript: true,
    });
  }

  const p = payload;
  const cov = p.coverage ?? {};
  const day = cov.snapshot_day ?? p.snapshot?.day ?? null;
  const qs = (over = {}) => {
    const q = new URLSearchParams();
    q.set('basis', over.basis ?? p.params.basis);
    q.set('scope', over.scope ?? p.params.scope);
    if (p.params.min_venues !== SPREAD_MIN_VENUES_DEFAULT) q.set('min_venues', String(p.params.min_venues));
    if (day) q.set('snapshot', day);
    return q.toString();
  };
  const apiHref = `/api/spread?${qs()}`;
  const pairs = Array.isArray(p.pairs) ? p.pairs : [];
  const hp = p.headline_pair;
  const pk = p.params;
  const scopeLine = pk.scope === 'with_asks'
    ? 'scope: all five venues — posted list prices for Venice, OpenRouter, DeepInfra and Surplus, and AntSeed as one seller\'s ask (every pair that includes AntSeed is labelled <span class="mono">ask</span>)'
    : 'scope: posted list prices only — Venice, OpenRouter, DeepInfra and Surplus. AntSeed is one seller\'s ask, not a posted list price: its pairs are in the <a href="#spread-asks">ask_included</a> section below, never in the posted-list pairs';
  const basisLine = pk.basis === 'blend'
    ? `basis: <b>blend</b> = 3 × input + 1 × output, USD per 1M tokens · <span class="tiny muted">${esc(SPREAD_BLEND_RULE)}</span>`
    : `basis: <b>${esc(pk.basis)}</b> — the venue's ${esc(pk.basis)} price, USD per 1M tokens`;
  const covVenues = SPREAD_VENUES.map((v) => `${esc(venueName(v))} ${cov.venues?.[v]?.models_in_snapshot ?? 0}${SPREAD_VENUE_KIND[v] === 'ask' ? ' (ask)' : ''}`).join(' · ');
  const covLine = `snapshot <b>${esc(day ?? '—')}</b>, read at ${esc(when(cov.read_at))} UTC · ${esc(String(cov.stored_days ?? 0))} stored day${cov.stored_days === 1 ? '' : 's'}${cov.previous_stored_day ? `, previous stored day ${esc(cov.previous_stored_day)}` : ', no earlier stored day'} · ${esc(String(cov.priced_rows_in_snapshot ?? 0))} priced rows in the snapshot${cov.free_rows_excluded ? ` (${esc(String(cov.free_rows_excluded))} free rows excluded)` : ''}`;
  const covLines = `<li>${covLine}</li><li>venues quote (models with both input and output priced): ${covVenues}</li>`;

  const pick = (over, current, label) => `<a href="/spread?${esc(qs(over))}"${over.basis === current || over.scope === current ? ' class="on"' : ''}>${esc(label)}</a>`;
  const picks = `<div class="sp-pick" id="spread-pick">basis: ${SPREAD_BASIS_IDS.map((b) => pick({ basis: b }, pk.basis, b)).join('')} · scope: ${SPREAD_SCOPES.map((s) => pick({ scope: s }, pk.scope, s)).join('')}</div>`;

  const summary = `<section class="panel" id="spread-summary">
  <p class="sp-big" id="spread-headline">${esc(p.headline ?? p.reason ?? 'no pair to report')}</p>
  <ul class="sp-lines" id="spread-lines">
    <li>${scopeLine}</li>
    <li>${basisLine}</li>
    ${covLines}
  </ul>
  <p class="tiny muted" style="margin:8px 0 0">Generated at ${esc(when(p.generated_at ?? fetchedAt))} UTC from stored snapshots only · snapshot <a href="/api/prices?snapshot=${esc(day ?? '')}${cov.read_at ? `&amp;read_at=${encodeURIComponent(cov.read_at)}` : ''}" class="mono">/api/prices?snapshot=${esc(day ?? '')}</a> · JSON <a href="${esc(apiHref)}" class="mono" id="spread-api-link">${esc(apiHref)}</a> · MCP tool <span class="mono">venue_spread</span> on <a href="/mcp">/mcp</a></p>
  ${picks}
</section>`;

  const svg = spreadChartSvg(pairs);
  const chart = `<section class="panel sp-chart" id="spread-chart">
  <h2 style="margin-top:0">Median gap by venue pair <span class="tiny muted">— %, on the ${esc(pk.basis)} basis</span></h2>
  ${svg || '<p class="tiny muted">No pair has models both venues quote on this snapshot, so there is no bar to draw.</p>'}
  <p class="tiny muted">Each bar is one pair's median gap: to the right means the first venue (the pair's left name) is cheaper (the second venue costs more); to the left means the second venue is cheaper. A bar is drawn in the cheaper venue's colour on that side. A pair's median can be small even when one venue wins most models — the table has both counts. A missing price is never drawn at zero.</p>
</section>`;

  const pairLabel = (x) => `${esc(venueName(x.a))} vs ${esc(venueName(x.b))}`;
  const kindTag = (x) => (x.includes_ask ? ' <span class="sp-ask-tag">ask</span>' : '');
  const changeCell = (x) => {
    const c = x.change_vs_previous_day;
    if (!c) return '—';
    if (!c.delta) return `<span class="tiny muted" title="${esc(c.reason ?? '')}">—</span>`;
    const dm = c.delta.median_gap_pct;
    const dc = c.delta.cheaper_a;
    const db = c.delta.cheaper_b;
    return `<span class="sp-num">${dm === null ? '—' : esc(signedPct(dm))}</span> <span class="tiny muted">median</span> · <span class="sp-num">${dc > 0 ? '+' : ''}${esc(String(dc))}/${db > 0 ? '+' : ''}${esc(String(db))}</span>`;
  };
  const pairRows = pairs.map((x) => `<tr>
<td class="left"><b>${pairLabel(x)}</b>${kindTag(x)}<div class="tiny muted">${esc(x.a_label)} is a, ${esc(x.b_label)} is b</div></td>
<td class="sp-num">${esc(String(x.n_models))}</td>
<td class="sp-num">${esc(String(x.cheaper_a))} <span class="tiny muted">(${esc(String(x.cheaper_a_pct))}%)</span></td>
<td class="sp-num">${esc(String(x.cheaper_b))} <span class="tiny muted">(${esc(String(x.cheaper_b_pct))}%)</span></td>
<td class="sp-num">${esc(String(x.ties))}</td>
<td class="sp-num"><b>${esc(signedPct(x.median_gap_pct))}</b></td>
<td class="sp-num">${esc(signedPct(x.mean_gap_pct))}</td>
<td class="left">${changeCell(x)}</td>
</tr>`).join('');
  const pairsSection = `<section class="panel" id="spread-pairs">
  <h2 style="margin-top:0">The pairs <span class="tiny muted">— ${pairs.length} reported on the ${esc(pk.basis)} basis</span></h2>
  <div class="scroll"><table class="sp-table" id="spread-table">
    <thead><tr><th class="left">pair (a vs b)</th><th class="left">shared models</th><th class="left">a cheaper</th><th class="left">b cheaper</th><th class="left">ties</th><th class="left">median gap</th><th class="left">mean gap</th><th class="left">vs previous day</th></tr></thead>
    <tbody>
${pairRows || '<tr><td class="left" colspan="8" class="muted">No pair is reported on this snapshot.</td></tr>'}
    </tbody>
  </table></div>
  <p class="tiny muted">gap = (b − a) / a × 100 on the ${esc(pk.basis)} basis, rounded to 1 decimal: a positive median means the second venue (b) usually costs more, so the first (a) is cheaper. Ties are exact equal prices on the basis. A model either venue does not quote is not compared. "vs previous day" compares only the models compared on BOTH stored days (${esc(cov.previous_stored_day ?? 'no previous day')} and ${esc(day ?? '—')}), so a venue or model recorded on one day only never shows as a change.</p>
  ${pairs.length ? '' : `<p class="tiny muted" id="spread-reason">${esc(p.reason ?? 'no pair reported')}${(p.pairs_skipped ?? []).length ? ` Skipped: ${p.pairs_skipped.map((s) => `${esc(s.pair)} (${s.n_models} shared)`).join(', ')}.` : ''}</p>`}
</section>`;

  const gapRows = hp ? (hp.top_gaps ?? []).map((g) => `<tr>
<td class="left"><a href="${esc(g.model_url)}" class="mono">${esc(g.slug)}</a></td>
<td class="sp-num">${esc(usdOr(g.a_usd_per_1m))}</td>
<td class="sp-num">${esc(usdOr(g.b_usd_per_1m))}</td>
<td class="sp-num">${esc(signedPct(g.gap_pct))}</td>
<td class="left">${g.cheaper_venue ? esc(venueName(g.cheaper_venue)) : 'tie'}</td>
</tr>`).join('') : '';
  const topSection = hp ? `<section class="panel" id="spread-top-gaps">
  <h2 style="margin-top:0">Biggest gaps in the headline pair <span class="tiny muted">— ${esc(venueName(hp.a))} vs ${esc(venueName(hp.b))}, ${esc(pk.basis)} basis</span></h2>
  <div class="scroll"><table class="sp-table" id="spread-gaps-table">
    <thead><tr><th class="left">model</th><th class="left">${esc(venueName(hp.a))} (a)</th><th class="left">${esc(venueName(hp.b))} (b)</th><th class="left">gap</th><th class="left">cheaper</th></tr></thead>
    <tbody>
${gapRows || '<tr><td class="left" colspan="5" class="muted">No named gap to show.</td></tr>'}
    </tbody>
  </table></div>
  <p class="tiny muted">Up to five models with the largest |gap| in the headline pair, USD per 1M tokens on the ${esc(pk.basis)} basis. Prices are the posted list prices on the stored snapshot (AntSeed would be an ask).</p>
</section>` : '';

  const askSection = p.ask_included ? `<section class="panel" id="spread-asks">
  <h2 style="margin-top:0">AntSeed, the seller ask <span class="tiny muted">— ask_included, never a posted list price</span></h2>
  ${(p.ask_included.pairs ?? []).length ? `<div class="scroll"><table class="sp-table sp-ask" id="spread-asks-table">
    <thead><tr><th class="left">pair (a vs b, ask)</th><th class="left">shared models</th><th class="left">a cheaper</th><th class="left">b cheaper</th><th class="left">ties</th><th class="left">median gap</th><th class="left">vs previous day</th></tr></thead>
    <tbody>
${(p.ask_included.pairs ?? []).map((x) => `<tr>
<td class="left"><b>${pairLabel(x)}</b> <span class="sp-ask-tag">ask</span></td>
<td class="sp-num">${esc(String(x.n_models))}</td>
<td class="sp-num">${esc(String(x.cheaper_a))}</td>
<td class="sp-num">${esc(String(x.cheaper_b))}</td>
<td class="sp-num">${esc(String(x.ties))}</td>
<td class="sp-num"><b>${esc(signedPct(x.median_gap_pct))}</b></td>
<td class="left">${changeCell(x)}</td>
</tr>`).join('')}
    </tbody>
  </table></div>` : `<p class="tiny muted">No AntSeed pair to report on this snapshot: ${esc(p.ask_included.reason ?? 'none has enough shared models')}${(p.ask_included.pairs_skipped ?? []).length ? ` Skipped: ${p.ask_included.pairs_skipped.map((s) => `${esc(s.pair)} (${s.n_models} shared)`).join(', ')}.` : ''}</p>`}
  <p class="tiny muted">${esc(p.ask_included.note)}. A negative gap here means AntSeed's ask for that model is lower than the venue's posted list price — one seller's offer, not a list price you can rely on.</p>
</section>` : '';

  const howTo = `<section class="panel" id="spread-how">
  <h2 style="margin-top:0">How to read this</h2>
  <ul class="sp-lines">
    <li><b>A pair is two venues, a and b.</b> ${esc(SPREAD_GAP_DEFINITION)}</li>
    <li><b>Counts vs gap.</b> "a cheaper" / "b cheaper" count models; the median and mean gaps say by how much. A venue can win most models and still lose badly on the few big ones, so read both.</li>
    <li><b>Shared models only.</b> A model only one of the two venues quotes is not compared, so a venue that lists fewer models is measured on the models it does list.</li>
    <li><b>Posted list prices by default.</b> ${esc(SPREAD_SCOPE_NOTE.posted_list)}</li>
    <li><b>Blend basis.</b> ${esc(SPREAD_BLEND_RULE)}</li>
    <li><b>Both days for a change.</b> ${esc(SPREAD_PRICING_RULE.spread_both_days)}</li>
    <li><b>Missing never means zero.</b> ${esc(cov.note ?? '')}</li>
  </ul>
</section>`;

  const docs = `<section class="panel" id="spread-docs">
  <h2 style="margin-top:0">The endpoint and the MCP tool</h2>
  <p class="tiny muted"><span class="mono">GET ${esc(base)}/api/spread</span> — the same JSON this page embeds. Arguments: <span class="mono">snapshot=YYYY-MM-DD</span> or <span class="mono">read_at=ISO</span> (pin a stored snapshot; default the latest stored day), <span class="mono">basis=input|output|blend</span> (default blend = 3 × input + 1 × output), <span class="mono">scope=posted_list|with_asks</span> (default posted_list: no AntSeed in pairs[], AntSeed in ask_included), <span class="mono">min_venues=1..${SPREAD_MIN_VENUES_MAX}</span> (fewest shared models for a pair to be reported, default ${SPREAD_MIN_VENUES_DEFAULT}), <span class="mono">pairs=venice:openrouter,venice:surplus</span> (default every pair of the scope's venues present on the snapshot).</p>
  <p class="tiny muted">Per pair: <span class="mono">n_models, cheaper_a, cheaper_b, ties, cheaper_a_pct, cheaper_b_pct, ties_pct, median_gap_pct, mean_gap_pct, top_gaps[], change_vs_previous_day {previous_day, overlap_models, current, previous, delta, reason?}</span>. Top level: <span class="mono">params, basis, scope, pricing_rule, snapshot, coverage, pairs, pairs_skipped, ask_included, headline_pair, headline, reason, source, note</span>. A bad argument is 400, a day that is not stored is 404 with the available stored days, no stored snapshot is 503 — never zeros.</p>
  <p class="tiny muted">MCP tool <span class="mono">venue_spread {pair?, pairs?, basis?, scope?, snapshot?, read_at?, min_venues?}</span> on <a href="/mcp" class="mono">/mcp</a> answers the same JSON in one call (keyless, read-only). Card: <span class="mono">/card/venue-spread.svg</span> · <span class="mono">/card/venue-spread.png</span> draws the headline pair's number.</p>
  <p class="tiny muted">Links: <a href="/leaderboard">the venue leaderboard</a> · <a href="/index">the inference price index</a> · <a href="/cost">what it costs to run</a> · <a href="/api-docs">/api-docs</a> · <a href="/">the price board</a></p>
</section>`;

  const blob = JSON.stringify(p).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
  const body = `${head}
<main class="wrap">
${summary}
${chart}
${pairsSection}
${topSection}
${askSection}
${howTo}
${docs}
</main>
<script type="application/json" id="spread-data">${blob}</script>`;

  return pageShell({
    title: `Venue spread — which venue costs less, pair by pair — inference price board`,
    description: 'For each pair of venues (Venice, OpenRouter, DeepInfra, Surplus and AntSeed\'s ask), which venue costs less model by model on the stored day snapshot, the median gap and how it moved against the previous stored day.',
    active: '',
    trail: [{ label: 'Spread' }],
    fetchedAt: p.generated_at ?? fetchedAt,
    body,
    head: SPREAD_CSS,
    noSearchScript: true,
  });
}

export const _internals = { round6, round1, labelOf, signedPct, clip };


