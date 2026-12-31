// worker/leaderboard.js — v30/v32: the venue leaderboard.
//
// Which venue is cheapest most often, across the board's whole model list, computed from a STORED
// day snapshot (makeSnapshot(board, UTC day): the compact rows keyed by the canonical model key `k`
// — the exact matrix a checker can re-fetch at GET /api/prices?snapshot=<day> or ?read_at=<ISO>).
//
// What is compared (posted list prices ONLY), and the PRICING RULE (v32):
//   venice     snapshot `v`  [input, output] — Venice's posted list price
//   openrouter snapshot `o`  — OpenRouter's posted list price
//   antseed    snapshot `a`  — AntSeed counts as a venue, but its row is ONE SELLER'S ASK (the
//                              cheapest paid trusted listing for the model at that read), NOT a
//                              posted list price; a free listing is null
//   deepinfra  snapshot `d`  — DeepInfra's posted list price
//   surplus    snapshot `p`  — Surplus is priced by surplus.lowest (the cheapest provider behind
//                              it), falling back to surplus.reference when no lowest provider is
//                              listed (v32)
// The Surplus LIVE SPOT ASK (snapshot `x`) is never a rank input: it is a per-offer spot ask, not a
// posted list price (the v25 rule), so it is left out of the set, the denominators and the cheapest.
//
// v34: THE RULE WRITTEN DOWN, COMPUTED NOT INFERRED (from Ines's recount on New Eden #6392, who
// matched the leaderboard exactly from /api/prices?snapshot=2026-12-31 but had to infer the Surplus
// and AntSeed rules):
//   - makeSnapshot v34 stores the two inputs behind `p` apart: `pl` = surplus.lowest, `pr` =
//     surplus.reference, so the payload can COUNT the rows where lowest < reference
//     (surplusLowestBelowReference(rows) → pricing_rule.surplus_lowest_below_reference; null with a
//     reason on a snapshot stored before v34, never 0).
//   - pricing_rule carries the full rule: per-venue rules, the Surplus lowest→reference fallback,
//     AntSeed = one seller's ask (not a list price), posted_list_only, ties counted, missing never
//     $0, spot excluded, the share formula and min_venues.
//   - `recount` (leaderboardRecount) carries the exact pinned request (GET /api/prices?snapshot=<day>
//     &read_at=<ISO>), the fields to compare (venue, basis, cheapest_count, models_listed aka
//     models_with_price, share_cheapest_pct), the tie rule and the denominators; the /leaderboard
//     page prints the same steps in a "How to recount" section.
//
// v32: TWO TABLES, computed from the same rows:
//   tables.all_venues       all five venues (the v30 table; also the top-level `venues` / `bases`)
//   tables.posted_list_only the same leaderboard WITHOUT AntSeed — posted list prices only
//                           (Venice, OpenRouter, DeepInfra, Surplus)
//
// A canonical model is in the compared set for a basis (input, output — separately) when at least
// min_venues (default 2) of the five venues carry a finite positive price for that basis. A missing,
// empty, zero or negative price is NOT a price (never $0): the venue is simply not listed on that
// model for that basis and stays out of its own denominator.
//
// cheapest = the lowest of the venues' prices rounded to 6 decimals (compared as integer
// micro-dollars, so exact ties are exact ties). Every venue tied at the cheapest gets the win.
//
// Per venue, per basis:
//   models_listed                  models in the set where this venue has a finite positive price
//                                  (the share's denominator)
//   cheapest_count                 models where this venue is (tied) cheapest
//   share_cheapest_pct             cheapest_count / models_listed * 100, 1 decimal; null when the
//                                  venue lists none of the compared models (never 0%)
//   median_premium_over_cheapest_pct  median over the venue's listed models of (price/cheapest - 1)
//                                  as a percentage, 1 decimal; null when none
//   over_2x_count                  listed models where the venue's price is more than 2x the cheapest
//   where_it_wins                 up to 5 models where the venue is (tied) cheapest
// Venues are ranked by share_cheapest_pct desc (a venue with no listed model last), then median
// premium asc, then models_listed desc.
//
// No snapshot or no comparable model is an error (the route answers 503 {"error": ...}), NEVER a
// payload of zeros.

import { pageShell, esc } from './site.js';
import { p1m, pct1 } from './pages.js';

/** The five venues, in the board's own order. */
export const LEADERBOARD_VENUES = ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus'];
export const LEADERBOARD_VENUE_LABELS = { venice: 'Venice', openrouter: 'OpenRouter', antseed: 'AntSeed', deepinfra: 'DeepInfra', surplus: 'Surplus' };
/** v32: the posted-list-only table's venue set — the same leaderboard WITHOUT AntSeed. */
export const LEADERBOARD_POSTED_LIST_VENUES = ['venice', 'openrouter', 'deepinfra', 'surplus'];
/** The snapshot row key each venue's POSTED list price pair lives in. `x` (the Surplus live spot
 *  ask) is deliberately NOT here: the spot ask is never a rank input. */
export const LEADERBOARD_SNAPSHOT_KEYS = { venice: 'v', openrouter: 'o', antseed: 'a', deepinfra: 'd', surplus: 'p' };
export const LEADERBOARD_BASES = ['input', 'output'];
export const LEADERBOARD_BASIS_INDEX = { input: 0, output: 1 };
export const LEADERBOARD_MIN_VENUES = 2;
export const LEADERBOARD_WHERE_WINS = 5;
/** v32: the pricing rule, written into the JSON response and the /leaderboard page. */
export const LEADERBOARD_PRICING_RULE = {
  venice: 'Venice: its posted list price for the model (snapshot key v, [input, output] USD per 1M tokens)',
  openrouter: 'OpenRouter: its posted list price for the model (snapshot key o)',
  deepinfra: 'DeepInfra: its posted list price for the model (snapshot key d)',
  surplus: 'Surplus is priced by surplus.lowest (the cheapest provider behind it: the lowest provider Surplus\'s reference matrix lists for the model, snapshot key p), falling back to surplus.reference (the reference price) when no lowest provider is listed; the Surplus live spot ask (snapshot key x) is never in the rank',
  antseed: 'AntSeed counts as a venue, but its row is ONE SELLER\'S ASK (the cheapest paid, trusted AntSeed listing for the model at that read, snapshot key a) — not a posted list price; the posted_list_only table ranks the same leaderboard without AntSeed',
  ties: 'the cheapest is the lowest price across the venues that list the model; an exact tie counts for every tied venue',
  missing: 'a missing, empty, zero or negative price is not a price (never $0); a venue that does not list a model shows "not listed", never 0%',
  // v34: the rest of the rule, written down so a checker never has to infer it (Ines #6392)
  posted_list_only: 'the same leaderboard computed with AntSeed excluded: posted list prices only (Venice, OpenRouter, DeepInfra, Surplus priced by surplus.lowest falling back to surplus.reference) — tables.posted_list_only',
  spot: 'the Surplus live spot ask (snapshot key x) is never a rank input, never in the compared set and never in a denominator',
  share: 'share_cheapest_pct = cheapest_count / models_listed * 100, rounded to 1 decimal; models_listed is the denominator (the models in the compared set where that venue has a finite positive price for the basis)',
  min_venues: 'a canonical model is compared on a basis (input, output — separately) only when at least min_venues venues carry a finite positive price for it (default 2; posted_list_only clamps min_venues to its four venues)',
  surplus_lowest_below_reference_rule: 'per basis: of = the rows carrying a Surplus posted price (p) on that basis; lowest_recorded = the rows where surplus.lowest and surplus.reference are both recorded; lowest_lt_reference = the rows among them where lowest < reference. Computed from the stored snapshot rows (pl = surplus.lowest, pr = surplus.reference); recorded:false with a reason on a snapshot stored before v34 recorded them (never 0)',
};
export const LEADERBOARD_NOTE =
  'posted list prices only: Venice, OpenRouter and DeepInfra posted list prices; Surplus priced by surplus.lowest (the cheapest provider behind it), falling back to surplus.reference when no lowest provider is listed; AntSeed counts as a venue, but its row is one seller\'s ask (the cheapest paid trusted listing), not a posted list price, so tables.posted_list_only ranks the same leaderboard without AntSeed; the Surplus live spot ask is never in the rank; a model is compared on a basis when at least min_venues venues list a finite positive price for it (min_venues is clamped to the venues a table has); a missing price is never $0; exact ties all count as cheapest; share_cheapest_pct = cheapest_count / models_listed';
export const LEADERBOARD_TABLE_LABELS = {
  all_venues: 'all five venues (Venice, OpenRouter, AntSeed, DeepInfra, Surplus)',
  posted_list_only: 'posted list prices only (no AntSeed: Venice, OpenRouter, DeepInfra, Surplus)',
};

const round6 = (n) => Math.round(n * 1e6) / 1e6;
const round1 = (n) => Math.round(n * 10) / 10;

/** A finite positive price in integer micro-dollars (round to 6 decimals), or null. An empty,
 *  null, NaN, zero or negative value is NOT a price. */
export function priceMicro(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const mu = Math.round(value * 1e6);
  return mu > 0 ? mu : null;
}

/** Median of an array of numbers, or null when empty. The mean of the two middle values for an
 *  even count. */
export function median(values) {
  const a = (values ?? []).filter((v) => typeof v === 'number' && Number.isFinite(v)).slice().sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

/** Parse a min_venues value (query string or MCP argument): default 2, an integer from 1 to 5.
 *  Returns { ok: true, value } or { ok: false, error }. */
export function parseMinVenues(raw, def = LEADERBOARD_MIN_VENUES) {
  if (raw === null || raw === undefined || raw === '') return { ok: true, value: def };
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 1 || n > LEADERBOARD_VENUES.length) {
    return { ok: false, error: `min_venues must be an integer from 1 to ${LEADERBOARD_VENUES.length}` };
  }
  return { ok: true, value: n };
}

/** One basis (input or output) of the leaderboard over snapshot rows. Pure. Never throws on a
 *  malformed row: a row with no usable price just is not in the set.
 *  v32: `venueList` is the table's venue set (default: the five venues). The posted_list_only
 *  table passes LEADERBOARD_POSTED_LIST_VENUES (no AntSeed). */
export function leaderboardBasis(rows, basis, minVenues = LEADERBOARD_MIN_VENUES, venueList = LEADERBOARD_VENUES) {
  const idx = basis === 'output' ? 1 : 0;
  const venueListUse = Array.isArray(venueList) && venueList.length ? venueList : LEADERBOARD_VENUES;
  const acc = new Map(venueListUse.map((v) => [v, {
    venue: v, models_listed: 0, cheapest_count: 0, premiums: [], over_2x_count: 0, wins: [],
  }]));
  let compared = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.f === 1) continue; // a free ($0) listing is a free offer, not a posted price
    const prices = new Map();
    for (const venue of venueListUse) {
      const pair = row[LEADERBOARD_SNAPSHOT_KEYS[venue]];
      if (!Array.isArray(pair)) continue;
      const mu = priceMicro(pair[idx]);
      if (mu !== null) prices.set(venue, mu);
    }
    if (prices.size < minVenues) continue;
    compared += 1;
    let cheapest = Infinity;
    for (const mu of prices.values()) if (mu < cheapest) cheapest = mu;
    const winners = [];
    for (const [venue, mu] of prices) if (mu === cheapest) winners.push(venue);
    const slug = row.s ?? (row.k === undefined || row.k === null ? '' : String(row.k));
    for (const [venue, mu] of prices) {
      const a = acc.get(venue);
      a.models_listed += 1;
      const premiumPct = (mu / cheapest - 1) * 100;
      a.premiums.push(premiumPct);
      if (mu === cheapest) {
        a.cheapest_count += 1;
        a.wins.push({ slug, price: round6(mu / 1e6), tied: winners.length > 1, tied_with: winners.filter((v) => v !== venue) });
      }
      if (mu > 2 * cheapest) a.over_2x_count += 1;
    }
  }
  const venues = venueListUse.map((venue) => {
    const a = acc.get(venue);
    const listed = a.models_listed;
    const share = listed > 0 ? round1((a.cheapest_count / listed) * 100) : null;
    const med = a.premiums.length ? round1(median(a.premiums)) : null;
    const wins = a.wins.slice().sort((x, y) => (x.slug < y.slug ? -1 : x.slug > y.slug ? 1 : 0)).slice(0, LEADERBOARD_WHERE_WINS);
    return {
      venue,
      models_listed: listed,
      cheapest_count: a.cheapest_count,
      share_cheapest_pct: share,
      median_premium_over_cheapest_pct: med,
      over_2x_count: a.over_2x_count,
      where_it_wins: wins,
    };
  });
  // rank: share desc (a venue with no listed model last), then median premium asc, then listed desc
  const order = (v) => venueListUse.indexOf(v);
  venues.sort((x, y) => {
    const xs = x.share_cheapest_pct;
    const ys = y.share_cheapest_pct;
    if (xs === null && ys !== null) return 1;
    if (ys === null && xs !== null) return -1;
    if (xs !== null && ys !== null && xs !== ys) return ys - xs;
    const xm = x.median_premium_over_cheapest_pct;
    const ym = y.median_premium_over_cheapest_pct;
    if (xm === null && ym !== null) return 1;
    if (ym === null && xm !== null) return -1;
    if (xm !== null && ym !== null && xm !== ym) return xm - ym;
    if (x.models_listed !== y.models_listed) return y.models_listed - x.models_listed;
    return order(x.venue) - order(y.venue);
  });
  venues.forEach((v, i) => { v.rank = v.models_listed > 0 ? i + 1 : null; });
  return { basis, models_compared: compared, venues };
}

/** v32: the snapshot block of the leaderboard payload — the exact stored day snapshot ranked, and
 *  the pinned URL that serves its rows again (GET /api/prices?snapshot=<day>&read_at=<ISO>). */
export function leaderboardSnapshotBlock(snapshot, { origin = '', snapshotUrl = null } = {}) {
  const day = snapshot?.day ?? null;
  const readAt = snapshot?.fetched_at ?? null;
  const base = String(origin ?? '').replace(/\/+$/, '');
  const q = day ? `snapshot=${encodeURIComponent(day)}${readAt ? `&read_at=${encodeURIComponent(readAt)}` : ''}` : (readAt ? `read_at=${encodeURIComponent(readAt)}` : '');
  const url = snapshotUrl ?? (q ? `${base}/api/prices?${q}` : null);
  return { day, read_at: readAt, snapshot_url: url, stored: true, rows: Array.isArray(snapshot?.rows) ? snapshot.rows.length : 0 };
}

/** v34: how many Surplus rows on this snapshot had surplus.lowest BELOW surplus.reference, per
 *  basis, computed from the stored snapshot rows (pl = surplus.lowest, pr = surplus.reference —
 *  makeSnapshot v34). Pure.
 *  Per basis:  of                 rows carrying a Surplus posted price (p) for that basis — the
 *                                 same rows the leaderboard's surplus denominator counts (f=0 only)
 *              lowest_recorded    rows where BOTH pl and pr carry a finite positive price
 *              lowest_lt_reference rows among them where lowest < reference
 *  so lowest_lt_reference <= lowest_recorded <= of. A snapshot stored before v34 recorded pl/pr is
 *  recorded:false with null counts and a reason (never 0: an unrecorded count is not a count of 0). */
export function surplusLowestBelowReference(rows) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r === 'object') : [];
  const recorded = list.some((r) => 'pl' in r || 'pr' in r);
  if (!recorded) {
    return {
      recorded: false,
      basis: 'per basis: of = rows with a Surplus posted price on that basis; lowest_lt_reference = rows where surplus.lowest and surplus.reference are both recorded and lowest < reference',
      rows: list.length,
      surplus_rows_with_posted_price: null,
      input: null,
      output: null,
      note: 'this snapshot was stored before v34 recorded surplus.lowest (pl) and surplus.reference (pr) separately: the count is unavailable here and is computed from the next stored day — never reported as 0',
    };
  }
  const acc = {
    input: { lowest_lt_reference: 0, of: 0, lowest_recorded: 0 },
    output: { lowest_lt_reference: 0, of: 0, lowest_recorded: 0 },
  };
  let withPosted = 0;
  for (const r of list) {
    if (r.f === 1) continue; // a free listing is never ranked
    const p = Array.isArray(r.p) ? r.p : null;
    const pl = Array.isArray(r.pl) ? r.pl : null;
    const pr = Array.isArray(r.pr) ? r.pr : null;
    let anyPosted = false;
    for (const [basis, i] of [['input', 0], ['output', 1]]) {
      const posted = p ? priceMicro(p[i]) : null;
      if (posted !== null) { acc[basis].of += 1; anyPosted = true; }
      const lo = pl ? priceMicro(pl[i]) : null;
      const ref = pr ? priceMicro(pr[i]) : null;
      if (lo === null || ref === null) continue;
      acc[basis].lowest_recorded += 1;
      if (lo < ref) acc[basis].lowest_lt_reference += 1;
    }
    if (anyPosted) withPosted += 1;
  }
  return {
    recorded: true,
    basis: 'per basis: of = rows with a Surplus posted price on that basis (the same rows the leaderboard\'s surplus denominator counts, f=0 only); lowest_recorded = rows where surplus.lowest and surplus.reference are both recorded on that basis; lowest_lt_reference = rows among them where lowest < reference',
    rows: list.length,
    surplus_rows_with_posted_price: withPosted,
    input: acc.input,
    output: acc.output,
    note: 'computed from the stored snapshot rows (pl = surplus.lowest, pr = surplus.reference): lowest_lt_reference <= lowest_recorded <= of; a row whose Surplus price came from the reference fallback (no lowest provider) is in of but never counts as lowest < reference',
  };
}

/** v34: HOW TO RECOUNT — the exact steps, request, fields, tie rule and denominators a checker needs
 *  to get the same venue leaderboard numbers from the pinned snapshot, without inferring anything
 *  (Ines #6392 recounted /api/leaderboard from /api/prices?snapshot=2026-12-31 and matched exactly,
 *  but had to infer the Surplus rule and the AntSeed rule). Built from the same snapshot block the
 *  leaderboard response carries, so the URL, the day and the read_at are always the ranked ones. */
export function leaderboardRecount(snapshot, { origin = '', snapshotUrl = null, minVenues = LEADERBOARD_MIN_VENUES, basis = 'input' } = {}) {
  const snap = leaderboardSnapshotBlock(snapshot, { origin, snapshotUrl });
  const url = snap.snapshot_url;
  const plMin = Math.min(minVenues, LEADERBOARD_POSTED_LIST_VENUES.length);
  return {
    snapshot_day: snap.day,
    read_at: snap.read_at,
    snapshot_url: url,
    leaderboard_url: '/api/leaderboard',
    request: { method: 'GET', url, snapshot: snap.day, read_at: snap.read_at },
    rows_to_use: 'snapshot_rows from the pinned read (f=0 priced rows only; f=1 free rows are never ranked), or rows[].posted (the same five pairs by venue name)',
    price_keys: { ...LEADERBOARD_SNAPSHOT_KEYS },
    compare_paths: {
      all_venues: { input: 'bases.input.venues[]', output: 'bases.output.venues[]' },
      posted_list_only: { input: 'tables.posted_list_only.bases.input.venues[]', output: 'tables.posted_list_only.bases.output.venues[]' },
    },
    compare_fields: [
      { field: 'venue', means: 'the venue id: venice, openrouter, antseed, deepinfra, surplus (posted_list_only: the same four without antseed)' },
      { field: 'basis', means: 'input or output — each scored separately; compare input with input and output with output' },
      { field: 'cheapest_count', means: 'how many compared models this venue is (tied) cheapest on for that basis', aka: 'wins' },
      { field: 'models_listed', means: 'the denominator: how many compared models this venue carries a finite positive posted price for on that basis', aka: 'models_with_price' },
      { field: 'share_cheapest_pct', means: 'cheapest_count / models_listed * 100, rounded to 1 decimal; null (never 0) when models_listed is 0' },
    ],
    denominators: {
      models_listed: 'models_listed = the models in the compared set where this venue has a finite positive posted price for that basis — the share\'s denominator (a missing, empty, zero or negative price is not a price: the venue is not listed on that model and stays out of its own denominator)',
      models_compared: 'models_compared = canonical models where at least min_venues venues carry a finite positive posted price for that basis (all_venues: min_venues of the five; posted_list_only: min_venues clamped to its four venues)',
      share_cheapest_pct: 'share_cheapest_pct = cheapest_count / models_listed * 100, rounded to 1 decimal (null, never 0, when models_listed is 0)',
    },
    tie_rule: 'cheapest = the lowest posted price across the venues that list the model for that basis, compared as integer micro-dollars (prices rounded to 6 decimals); an exact tie counts for EVERY tied venue — ties are counted, never split or broken',
    venue_sets: { all_venues: LEADERBOARD_VENUES.slice(), posted_list_only: LEADERBOARD_POSTED_LIST_VENUES.slice() },
    min_venues: { all_venues: minVenues, posted_list_only: plMin },
    basis,
    steps: [
      `1. GET ${url} — the pinned read of the stored day snapshot the leaderboard ranked (one read_at, no fresh source read).`,
      '2. Take snapshot_rows with f=0 only (f=1 is a free $0 listing and is never ranked), or the same rows as rows[].posted; each row\'s five posted pairs are venice = v, openrouter = o, antseed = a, deepinfra = d, surplus = p (p is already surplus.lowest, falling back to surplus.reference; the spot ask x is never used).',
      '3. For each basis separately (input = pair[0], output = pair[1]): keep a model when at least min_venues of that table\'s venues carry a finite positive price for it; convert prices to integer micro-dollars (round to 6 decimals); cheapest = the minimum; every venue at the minimum gets cheapest_count +1; every venue with a price gets models_listed +1.',
      '4. share_cheapest_pct = cheapest_count / models_listed * 100, rounded to 1 decimal (null, never 0, when models_listed is 0).',
      '5. Compare venue by venue and basis by basis: bases.input.venues / bases.output.venues for all_venues, tables.posted_list_only.bases.input.venues / .output.venues for posted_list_only.',
      '6. Every field must match exactly (venue, basis, cheapest_count, models_listed, share_cheapest_pct). A mismatch means a different snapshot, basis, min_venues or venue set — check the pinned URL, ?basis= and ?min_venues= first.',
    ],
    note: 'recount block (v34): the exact request, rows, fields, tie rule and denominators behind the venue leaderboard, so a checker gets the same numbers without inferring any rule',
  };
}

/** The whole leaderboard payload from a STORED snapshot ({day, fetched_at, rows}). Either the
 *  payload or { error, status: 503 } when there is no snapshot or no comparable model (never
 *  zeros). `basis` picks which basis the top-level `models_compared` and `venues` mirror (default
 *  input); `bases` always carries both.
 *
 *  v32: the payload also carries
 *    snapshot     {day, read_at, snapshot_url, stored, rows} — the exact matrix ranked, re-fetchable
 *    tables       {all_venues, posted_list_only} — the v30 table and the same table WITHOUT AntSeed
 *                 (posted list prices only: Venice, OpenRouter, DeepInfra, Surplus)
 *    pricing_rule LEADERBOARD_PRICING_RULE (Surplus = surplus.lowest falling back to reference;
 *                 AntSeed counts as a venue but its row is one seller's ask)
 *  v34: pricing_rule also carries surplus_lowest_below_reference (the computed count of Surplus rows
 *  where lowest < reference on this snapshot), and the payload carries `recount` (the exact pinned
 *  request, fields, tie rule and denominators). No existing number changes.
 *  The top-level `models_compared`, `venues` and `bases` are unchanged (the all_venues table). */
export function venueLeaderboard(snapshot, { minVenues = LEADERBOARD_MIN_VENUES, basis = 'input', generatedAt = null, origin = '', snapshotUrl = null } = {}) {
  const mv = parseMinVenues(minVenues);
  if (!mv.ok) return { error: mv.error, status: 400 };
  if (basis !== 'input' && basis !== 'output') return { error: 'basis must be "input" or "output"', status: 400 };
  if (!snapshot || !Array.isArray(snapshot.rows) || snapshot.rows.length === 0) {
    return { error: 'no snapshot: the leaderboard is computed from the board snapshot and this read has no rows to compare', status: 503 };
  }
  const input = leaderboardBasis(snapshot.rows, 'input', mv.value);
  const output = leaderboardBasis(snapshot.rows, 'output', mv.value);
  const chosen = basis === 'output' ? output : input;
  if (chosen.models_compared === 0) {
    return {
      error: `no comparable model: no canonical model has a posted list price on ${mv.value} or more of the five venues in this snapshot`,
      status: 503,
    };
  }
  // v32: the same leaderboard WITHOUT AntSeed (posted list prices only). min_venues is clamped to
  // the table's venue count (4) so min_venues=5 still compares the four posted-list venues.
  const plMin = Math.min(mv.value, LEADERBOARD_POSTED_LIST_VENUES.length);
  const plInput = leaderboardBasis(snapshot.rows, 'input', plMin, LEADERBOARD_POSTED_LIST_VENUES);
  const plOutput = leaderboardBasis(snapshot.rows, 'output', plMin, LEADERBOARD_POSTED_LIST_VENUES);
  const plChosen = basis === 'output' ? plOutput : plInput;
  const basesOf = (i, o) => ({
    input: { models_compared: i.models_compared, venues: i.venues },
    output: { models_compared: o.models_compared, venues: o.venues },
  });
  const allVenuesTable = {
    table: 'all_venues',
    label: LEADERBOARD_TABLE_LABELS.all_venues,
    venues_included: LEADERBOARD_VENUES.slice(),
    venues_excluded: [],
    min_venues: mv.value,
    available: true,
    basis,
    models_compared: chosen.models_compared,
    venues: chosen.venues,
    bases: basesOf(input, output),
  };
  const postedTable = {
    table: 'posted_list_only',
    label: LEADERBOARD_TABLE_LABELS.posted_list_only,
    venues_included: LEADERBOARD_POSTED_LIST_VENUES.slice(),
    venues_excluded: ['antseed'],
    min_venues: plMin,
    min_venues_requested: mv.value,
    available: plChosen.models_compared > 0,
    basis,
    models_compared: plChosen.models_compared,
    venues: plChosen.venues,
    bases: basesOf(plInput, plOutput),
    note: plChosen.models_compared > 0
      ? 'the same leaderboard without AntSeed: posted list prices only (Venice, OpenRouter, DeepInfra, Surplus priced by surplus.lowest, falling back to reference)'
      : `no comparable model without AntSeed: no canonical model has a posted list price on ${plMin} or more of the four posted-list venues in this snapshot`,
  };
  return {
    generated_at: generatedAt ?? new Date().toISOString(),
    read_at: snapshot.fetched_at ?? null,
    snapshot_day: snapshot.day ?? null,
    min_venues: mv.value,
    basis,
    models_compared: chosen.models_compared,
    venues: chosen.venues,
    bases: basesOf(input, output),
    snapshot: leaderboardSnapshotBlock(snapshot, { origin, snapshotUrl }),
    tables: { all_venues: allVenuesTable, posted_list_only: postedTable },
    // v34: the static rule strings PLUS the computed Surplus count on this snapshot (surplus.lowest
    // below surplus.reference), so the rule is checked, not inferred.
    pricing_rule: {
      ...LEADERBOARD_PRICING_RULE,
      surplus_lowest_below_reference: surplusLowestBelowReference(snapshot.rows),
    },
    // v34: how to recount: the exact pinned request, fields, tie rule and denominators.
    recount: leaderboardRecount(snapshot, { origin, snapshotUrl, minVenues: mv.value, basis }),
    note: LEADERBOARD_NOTE,
  };
}

const LB_CSS = `<style>
.lb-read{display:flex;flex-direction:column;gap:2px;margin:0 0 6px}
.lb-read .k{font-size:11px;text-transform:uppercase;letter-spacing:.09em;color:var(--dim);font-weight:700}
.lb-read .t{font-size:clamp(22px,7vw,34px);font-weight:760;letter-spacing:-.02em;line-height:1.08;font-variant-numeric:tabular-nums}
.lb-cards{display:grid;grid-template-columns:1fr;gap:12px;margin-top:10px}
.lb-card{background:linear-gradient(180deg,var(--panel),var(--bg2));border:1px solid var(--line);border-radius:var(--r);padding:12px 12px 10px;min-width:0}
.lb-card .top{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.lb-card .rank{font-size:12px;color:var(--dim);font-weight:700}
.lb-card .name{font-size:17px;font-weight:740;letter-spacing:-.01em}
.lb-card .share{margin-left:auto;font-size:22px;font-weight:760;font-variant-numeric:tabular-nums;line-height:1}
.lb-bar{height:10px;border-radius:999px;background:var(--panel2);border:1px solid var(--line);overflow:hidden;margin:9px 0 8px}
.lb-bar i{display:block;height:100%;background:linear-gradient(90deg,var(--accent2),var(--accent));border-radius:999px}
.lb-card .meta{font-size:12.5px;color:var(--dim);line-height:1.5;margin:0}
.lb-card .wins{font-size:12.5px;color:var(--dim);line-height:1.6;margin:6px 0 0;word-break:break-word}
.lb-card .wins a{font-family:var(--mono);font-size:12px}
.lb-null{font-size:12.5px;color:var(--dim)}
@media(min-width:720px){.lb-cards{grid-template-columns:1fr 1fr}}
</style>`;

/** GET /leaderboard — mobile-first (fits 390px): the snapshot read time in large type, one card per
 *  venue with its share and a CSS bar, the input and the output basis, the median premium and the
 *  models listed, the 5 models each venue wins, and the methodology. `lb` is the venueLeaderboard
 *  payload, or null/an { error } when the leaderboard is unavailable (the page says so, never 0). */
export function leaderboardPageHtml({ lb = null, origin = '', fetchedAt = null } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const repo = 'https://github.com/automato-live/price-board';
  const readAt = lb?.read_at ?? fetchedAt ?? null;
  const when = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 16) : '—');
  const err = lb && lb.error ? String(lb.error) : (!lb ? 'no leaderboard payload on this read' : null);

  const card = (v) => {
    const label = LEADERBOARD_VENUE_LABELS[v.venue] ?? v.venue;
    const share = v.share_cheapest_pct;
    const bar = share === null ? '' : `<div class="lb-bar" aria-hidden="true"><i style="width:${Math.max(0, Math.min(100, share))}%"></i></div>`;
    const shareTxt = share === null ? 'not listed' : `${share}%`;
    const wins = v.where_it_wins.length
      ? `Wins: ${v.where_it_wins.map((w) => `<a href="/m/${encodeURIComponent(w.slug)}">${esc(w.slug)}</a> ${esc(p1m(w.price))}${w.tied ? ' (tied)' : ''}`).join(' · ')}`
      : 'Wins: none in this snapshot';
    return `<div class="lb-card">
<div class="top"><span class="rank">${v.rank === null ? '—' : `#${v.rank}`}</span><span class="name">${esc(label)}</span><span class="share">${esc(shareTxt)}</span></div>
${bar}
<p class="meta">cheapest on <b>${esc(String(v.cheapest_count))}</b> of <b>${esc(String(v.models_listed))}</b> models it lists${v.models_listed === 0 ? ' (no posted list price in this snapshot)' : ''} · median premium over the cheapest <b>${v.median_premium_over_cheapest_pct === null ? '—' : esc(pct1(v.median_premium_over_cheapest_pct))}</b> · <b>${esc(String(v.over_2x_count))}</b> cost over 2× the cheapest</p>
<p class="wins">${wins}</p>
</div>`;
  };

  const basisBlock = (basis, label, blurb, table = null) => {
    const b = table ? table?.bases?.[basis] : lb?.bases?.[basis];
    if (!b) return '';
    const isPosted = table && table.table === 'posted_list_only';
    const id = isPosted ? `posted-${basis}` : `basis-${basis}`;
    const minV = isPosted ? (table.min_venues ?? lb.min_venues) : lb.min_venues;
    const venuesN = isPosted ? (table.venues_included?.length ?? 4) : LEADERBOARD_VENUES.length;
    const who = isPosted ? 'the four posted-list venues (AntSeed left out)' : 'the five venues';
    const head = isPosted ? `${label} — posted list prices only (no AntSeed)` : label;
    return `<section class="panel" id="${esc(id)}">
<h2 style="margin-top:0">${esc(head)} <span class="lb-null">— ${esc(blurb)}</span></h2>
<p class="tiny muted">${esc(String(b.models_compared))} canonical models with a posted list price on ${esc(String(minV))}+ of ${esc(who)}${b.models_compared === 0 ? ' (none on this basis in this snapshot)' : ''}.</p>
<div class="lb-cards">${b.venues.map(card).join('\n')}</div>
</section>`;
  };

  const posted = lb?.tables?.posted_list_only ?? null;
  const snap = lb?.snapshot ?? null;
  const snapPath = snap?.snapshot_url ? String(snap.snapshot_url).replace(base, '') : null;
  const rule = lb?.pricing_rule ?? LEADERBOARD_PRICING_RULE;
  // v34: the computed Surplus lowest-vs-reference count on this snapshot (never a made-up 0)
  const sbr = rule && typeof rule.surplus_lowest_below_reference === 'object' && rule.surplus_lowest_below_reference !== null
    ? rule.surplus_lowest_below_reference : null;
  const surplusCountLine = sbr && sbr.recorded
    ? `on this snapshot <b>${esc(String(sbr.input?.lowest_lt_reference ?? 0))}</b> of <b>${esc(String(sbr.input?.of ?? 0))}</b> Surplus rows had surplus.lowest below surplus.reference on input (${esc(String(sbr.input?.lowest_recorded ?? 0))} recorded both) and <b>${esc(String(sbr.output?.lowest_lt_reference ?? 0))}</b> of <b>${esc(String(sbr.output?.of ?? 0))}</b> on output (${esc(String(sbr.output?.lowest_recorded ?? 0))} recorded both); <b>${esc(String(sbr.surplus_rows_with_posted_price ?? 0))}</b> rows carry a Surplus posted price. ${esc(String(sbr.note ?? ''))}`
    : (sbr && sbr.note ? esc(String(sbr.note)) : 'not recorded on this snapshot');
  const rc = lb?.recount ?? null;

  const body = `<main class="wrap">
<header class="pagehead">
  <h1>Which venue is <em>cheapest most often.</em></h1>
  <p class="sub">Across every canonical model the board compares, per venue: how many posted list prices it is the lowest on, its share, its median premium over the cheapest, and the models it wins. USD per 1M tokens, from the board's day snapshot.</p>
</header>
${err ? `<section class="panel" id="unavailable"><p><span class="pill bad">unavailable</span> <span class="tiny muted">${esc(err)} — a leaderboard with no snapshot is unavailable, never a page of zeros.</span></p></section>` : `
<section class="panel" id="read">
  <p class="lb-read"><span class="k">Snapshot read</span><span class="t">${esc(when(readAt))} UTC</span></p>
  <p class="tiny muted">Snapshot day ${esc(lb.snapshot_day ?? '—')} · ${esc(String(lb.models_compared))} models compared on the ${esc(lb.basis)} basis · at least ${esc(String(lb.min_venues))} venues per model · generated ${esc(when(lb.generated_at))} UTC.</p>
  ${snap && snapPath ? `<p class="tiny muted">Recount it: the exact matrix ranked is the stored day snapshot, served again at <a class="mono" href="${esc(snapPath)}">${esc(snapPath)}</a> (same rows, one read_at: ${esc(when(snap.read_at))} UTC).</p>` : ''}
</section>
${basisBlock('input', 'Input prices', 'USD per 1M input tokens')}
${basisBlock('output', 'Output prices', 'USD per 1M output tokens')}
<section class="panel" id="posted-list-only">
<h2 style="margin-top:0">Posted list prices only <span class="lb-null">— the same leaderboard without AntSeed</span></h2>
<p class="tiny muted">${posted && posted.available === false ? esc(posted.note ?? 'no comparable model without AntSeed in this snapshot') : esc(posted?.note ?? 'AntSeed counts as a venue in the table above, but its row is one seller\'s ask, not a posted list price: this table ranks the four posted-list venues only (Venice, OpenRouter, DeepInfra, Surplus).')}</p>
</section>
${posted ? basisBlock('input', 'Input prices', 'USD per 1M input tokens', posted) : ''}
${posted ? basisBlock('output', 'Output prices', 'USD per 1M output tokens', posted) : ''}
<section class="panel" id="pricing-rule">
<h2 style="margin-top:0">Pricing rule</h2>
<ul class="tiny muted">
<li><b>Surplus</b>: ${esc(rule.surplus ?? '')}</li>
<li><b>AntSeed</b>: ${esc(rule.antseed ?? '')}</li>
<li><b>Venice / OpenRouter / DeepInfra</b>: each venue's posted list price (snapshot keys v, o, d).</li>
<li><b>Posted list prices only</b>: ${esc(rule.posted_list_only ?? '')}.</li>
<li><b>Spot ask excluded</b>: ${esc(rule.spot ?? '')}.</li>
<li><b>Ties and missing prices</b>: ${esc(rule.ties ?? '')}; ${esc(rule.missing ?? '')}.</li>
<li><b>Denominator</b>: ${esc(rule.share ?? '')}.</li>
<li><b>Compared set</b>: ${esc(rule.min_venues ?? '')}.</li>
<li><b>Surplus lowest vs reference</b>: ${surplusCountLine}</li>
</ul>
</section>
${rc ? `<section class="panel" id="recount">
<h2 style="margin-top:0">How to recount</h2>
<p class="tiny muted">Every number above is computed from one stored day snapshot, and the exact request, rows, fields, tie rule and denominators are written down here (also in the JSON as <span class="mono">recount</span>) — nothing has to be inferred.</p>
<ol class="tiny muted">
${(rc.steps ?? []).map((s) => `<li>${esc(s)}</li>`).join('\n')}
</ol>
<p class="tiny muted"><b>Request</b>: <span class="mono">${esc(rc.request?.method ?? 'GET')} ${esc(rc.snapshot_url ?? '')}</span> · <b>snapshot day</b> ${esc(rc.snapshot_day ?? '—')} · <b>read_at</b> ${esc(when(rc.read_at))} UTC · <b>fields to compare</b>: ${esc((rc.compare_fields ?? []).map((f) => f.field).join(', '))} · <b>tie rule</b>: ${esc(rc.tie_rule ?? '')}.</p>
<p class="tiny muted"><b>Denominators</b>: <span class="mono">models_listed</span> (models priced on that venue, per basis) = ${esc(rc.denominators?.models_listed ?? '')}. <span class="mono">models_compared</span> = ${esc(rc.denominators?.models_compared ?? '')}. <span class="mono">share_cheapest_pct</span> = ${esc(rc.denominators?.share_cheapest_pct ?? '')}.</p>
</section>` : ''}`}
<section class="panel" id="method">
<h2 style="margin-top:0">Methodology</h2>
<ul class="tiny muted">
<li><b>Posted list prices only</b>: Venice, OpenRouter, DeepInfra (each its public list), Surplus Intelligence's posted list priced by <span class="mono">surplus.lowest</span> (the cheapest provider behind it), falling back to <span class="mono">surplus.reference</span>; and AntSeed, which counts as a venue, but whose row is ONE SELLER'S ASK (its cheapest paid trusted listing for the model), not a posted list price. Prices are USD per 1M tokens, rounded to 6 decimals.</li>
<li><b>Two or more venues</b>: a canonical model counts on a basis (input, output — separately) only when at least ${esc(String(lb?.min_venues ?? LEADERBOARD_MIN_VENUES))} of the five venues carry a finite positive price for it. A model listed on one venue only is left out. The posted-list-only table applies the same min_venues, clamped to the four venues it has.</li>
<li><b>Ties</b>: the cheapest is the lowest price across the venues that list the model; an exact tie counts as tied and every tied venue gets the win.</li>
<li><b>Spot excluded</b>: the Surplus live spot ask is a per-offer spot market, not a posted list price, so it is never in the rank, the set or the denominators.</li>
<li><b>Missing is never $0</b>: a missing, empty, zero or negative price is not a price. A venue that does not list a model stays out of its own denominator (models listed), and a venue with no listed model shows "not listed", never 0%.</li>
<li><b>Shares and premiums</b>: share_cheapest_pct = cheapest_count / models_listed × 100 (1 decimal). Median premium over the cheapest = the median, over the models the venue lists, of price / cheapest − 1 as a percentage (null when none). Over 2× counts the venue's listed models that cost more than twice the cheapest.</li>
<li><b>Source = the stored day snapshot</b>: every number is computed by the board's own code from a stored day snapshot (<span class="mono">makeSnapshot</span>, canonical row keys), the exact matrix served again at <span class="mono">GET /api/prices?snapshot=&lt;day&gt;</span> or <span class="mono">?read_at=&lt;ISO&gt;</span> (one read_at, no fresh source read). Read at ${esc(when(readAt))} UTC.</li>
</ul>
<p class="tiny muted">JSON: <a href="/api/leaderboard" class="mono">/api/leaderboard</a> · per model: <a href="/prices">/prices</a> · per venue: <a href="/venues">/venues</a> · what a named model costs to run: <a href="/cost">/cost</a> · API docs: <a href="/api-docs">/api-docs</a> · MCP for agents: <a href="/mcp">/mcp</a> · code: <a href="${esc(repo)}">github.com/automato-live/price-board</a>.</p>
</section>
</main>`;

  return pageShell({
    title: 'Leaderboard — which venue is cheapest most often — inference price board',
    description: 'Which AI inference venue is the cheapest most often: Venice, OpenRouter, AntSeed, DeepInfra and Surplus, ranked by the share of compared models where each has the lowest posted list price.',
    active: 'leaderboard',
    trail: [{ label: 'Leaderboard' }],
    fetchedAt: readAt,
    body,
    head: LB_CSS,
    noSearchScript: true,
  });
}
