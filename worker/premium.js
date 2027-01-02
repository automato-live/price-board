// worker/premium.js — v52: the PREMIUM STREAK — how many consecutive stored days a venue has
// priced ABOVE the cheapest posted list price.
//
// v55: carried (stale) venue reads inside the streak. Asked on Farcaster: does a stale read reset
// the streak, or count as that day's price? It counts: the streak counts stored snapshot days, and
// a carried price still counts as that stored day's price. venueReadInfo(snap, venue, day) from
// worker/venue-reads.js is read for EVERY stored day in the window:
//   window.venue_days        one entry per stored day {day, read_at, read_date, fresh, stale,
//                            carried, carried_from_day, last_fresh_day, read_source}
//   row.streak_days_fresh    consecutive stored days ending on the latest stored day where the
//                            venue is above the cheapest AND that day's read is fresh === true
//   row.carried_days_in_streak / unrecorded_days_in_streak  days inside the current streak whose
//                            read was carried / had no usable read recorded (fresh null, never
//                            assumed fresh)
//   row.streak_basis         'fresh' when streak_days_fresh === streak_days; 'includes_carried'
//                            when carried_days_in_streak > 0; 'includes_unrecorded' when only
//                            unrecorded days are in it; else 'unknown'
//   summary                  venue_carried_days_in_window, venue_stale_days_in_window,
//                            venue_unrecorded_days_in_window, rows_with_carried_in_streak
//   stale_note               PREMIUM_STALE_NOTE. Every v52 field keeps its meaning.
//
// Computed ONLY from the stored daily snapshots (D1 table `snapshots`, the same rows GET
// /api/prices?snapshot=<day> serves and /api/history reads) — no fresh upstream read, no snapshot
// write. The window is the last `days` STORED day snapshots (default 14, clamped 2..90); the stored
// day list is used as it is, so a calendar day with no stored snapshot is never invented and never
// breaks a streak (only a stored day can).
//
// Posted-list venues ONLY: Venice (snapshot key v), OpenRouter (o), DeepInfra (d) and Surplus's
// reference list price (p = surplus.lowest falling back to surplus.reference). EXCLUDED: Surplus
// live SPOT asks (x), AntSeed seller asks (a, one seller's ask — not a posted list price) and free
// rows (f = 1, no paid price).
//
// Blend (the board's blend, on unrounded stored prices): blended = 0.75 x input + 0.25 x output
// (USD per 1M tokens). For each model priced on a posted-list venue on a stored day, the cheapest
// posted-list venue that day is the lowest blended price among the venues that price the model.
//
// A stored day is "above" for the target venue when the venue has a posted-list price that day AND
// venue_blend > cheapest_blend x 1.001 (0.1% tolerance: within 0.1% of the cheapest counts as the
// cheapest, not above it). streak_days = consecutive stored days ending on the latest stored day on
// which the venue is "above"; a stored day where the venue is not priced — or where it is the
// cheapest (within tolerance) — ends the streak. A missing price is null, never 0.
//
// Payload: version, generated_at, venue, days, window {from_day, to_day, stored_days}, summary
// {models_compared_latest_day, venue_cheapest_count, venue_above_cheapest_count,
// venue_above_cheapest_share, longest_streak {slug, streak_days, streak_start_day}, streaks_ge_2,
// streaks_ge_3}, rows sorted streak desc then latest_premium_pct desc (slug asc): each {slug, name,
// streak_days, streak_start_day, latest_premium_pct, cheapest_venue_latest, venue_latest {input,
// output, blend}, cheapest_latest {venue, input, output, blend}, days_priced_in_window}, ?n= default
// 50 max 200, blend_note and excluded_note. Rows are the models priced on a posted-list venue on
// the LATEST stored day (the comparison set the summary counts); ?venue= venice|openrouter|
// deepinfra|surplus (default venice); ?days= default 14, clamped 2..90.
//
// Errors: a bad venue / days / n is 400 {"error"}; no stored snapshot is 503 {"error"} — never zeros.

import { pageShell, esc } from './site.js';
import { p1m } from './pages.js';
import { compactKey } from './lib.js';
import {
  LEADERBOARD_POSTED_LIST_VENUES, LEADERBOARD_VENUE_LABELS, LEADERBOARD_SNAPSHOT_KEYS,
  priceMicro, leaderboardSnapshotBlock,
} from './leaderboard.js';
import { POPULAR_BASKET } from './basket-index.js';
import { venueReadInfo } from './venue-reads.js';

export const PREMIUM_VERSION = '59.0.0';
/** The posted-list venues compared: Venice, OpenRouter, DeepInfra and Surplus's reference list. */
export const PREMIUM_VENUES = LEADERBOARD_POSTED_LIST_VENUES;
export const PREMIUM_VENUE_LABELS = LEADERBOARD_VENUE_LABELS;
export const PREMIUM_SNAPSHOT_KEYS = LEADERBOARD_SNAPSHOT_KEYS;
export const PREMIUM_DEFAULT_VENUE = 'venice';
export const PREMIUM_DAYS_DEFAULT = 14;
export const PREMIUM_DAYS_MIN = 2;
export const PREMIUM_DAYS_MAX = 90;
/** The most stored days the route reads (the window can never be wider than this). */
export const PREMIUM_READ_DAYS = 120;
export const PREMIUM_N_DEFAULT = 50;
export const PREMIUM_N_MAX = 200;
/** 0.1% tolerance: within this of the cheapest counts as the cheapest, not above it. */
export const PREMIUM_TOLERANCE = 0.001;
export const PREMIUM_BLEND_WEIGHTS = { input: 0.75, output: 0.25 };

export const PREMIUM_BLEND_NOTE =
  'blended = 0.75 x input + 0.25 x output (USD per 1M tokens), computed on the unrounded stored prices; the cheapest posted-list venue on a stored day is the lowest blended price among Venice (snapshot key v), OpenRouter (o), DeepInfra (d) and Surplus\'s reference list price (p = surplus.lowest falling back to surplus.reference) for the venues that price the model that day';

export const PREMIUM_EXCLUDED_NOTE =
  'excluded from the comparison: Surplus live spot asks (snapshot key x — a per-offer ask, not a posted list price), AntSeed seller asks (snapshot key a — one seller\'s ask, not a posted list price) and free rows (f = 1 — no paid price); a venue with no finite positive input AND output price for a model on a stored day is not priced that day and its price is null, never 0';

export const PREMIUM_ABOVE_RULE =
  'a stored day is "above" for the venue when the venue has a posted-list price that day and venue_blended > cheapest_blended x 1.001 (0.1% tolerance: within 0.1% of the cheapest counts as the cheapest, not above it); streak_days counts consecutive STORED days ending on the latest stored day on which the venue is above — a stored day where the venue is not priced, or where it is the cheapest, ends the streak; a calendar day with no stored snapshot is never invented and never breaks a streak';

/** v55: how a carried (stale) or unrecorded venue read inside a streak is reported. */
export const PREMIUM_STALE_NOTE =
  'v55: the streak counts stored snapshot days, and a carried price still counts as that stored day\'s price, so a stale read does not reset the streak. streak_days_fresh is the consecutive stored days ending on the latest stored day on which the venue was above the cheapest on a FRESH read only (read on that snapshot day, neither stale nor carried). carried_days_in_streak counts the days of the current streak whose venue price was carried (read on an earlier day or flagged carried), and unrecorded_days_in_streak counts the days of the current streak with no usable read recorded (fresh null — never assumed fresh). streak_basis is "fresh" when every day of the streak was a fresh read (streak_days_fresh = streak_days), "includes_carried" when any day of it was carried, "includes_unrecorded" when its only non-fresh days were unrecorded, else "unknown"; a row with no current streak (streak_days 0) has an empty streak and is reported as "fresh". window.venue_days lists every stored day in the window with its venue read metadata {day, read_at, read_date, fresh, stale, carried, carried_from_day, last_fresh_day, read_source}.';

export const PREMIUM_NOTE =
  'the premium streak: how many consecutive stored days a venue has priced above the cheapest posted list price, from the board\'s stored daily snapshots only (no fresh upstream read). Posted list prices for Venice, OpenRouter, DeepInfra and Surplus\'s reference list; Surplus live spot asks, AntSeed seller asks and free rows are excluded. The blend is 0.75 x input + 0.25 x output. Rows are the models priced on a posted-list venue on the latest stored day, sorted by streak desc then latest premium % desc. A missing price is null, never 0.';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const round6 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : null);
const round4 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 1e4) / 1e4 : null);
const round1 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
const byDay = (a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0);
const labelOf = (venue) => PREMIUM_VENUE_LABELS[venue] ?? venue;

/** Parse a numeric argument: missing/empty -> null (use the default), a non-number -> NaN. Pure. */
function numArg(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  const s = String(raw).trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

/** Parse the premium arguments into { ok } or { err, extra? }. venue must be one of the posted-list
 *  venues (default venice); days is CLAMPED to 2..90 (default 14); n is CLAMPED to 1..200 (default
 *  50). A number outside the range is clamped, a non-number is an error. Pure. */
export function parsePremiumArgs(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const vRaw = r.venue === null || r.venue === undefined ? '' : String(r.venue).trim().toLowerCase();
  const venue = vRaw === '' ? PREMIUM_DEFAULT_VENUE : vRaw;
  if (!PREMIUM_VENUES.includes(venue)) {
    return {
      err: `venue must be one of ${PREMIUM_VENUES.join(', ')} (got "${String(r.venue).slice(0, 40)}"): only posted-list venues are compared`,
      extra: { hint: 'posted-list venues only', venues: PREMIUM_VENUES.slice(), default_venue: PREMIUM_DEFAULT_VENUE },
    };
  }
  const daysRaw = numArg(r.days);
  if (Number.isNaN(daysRaw)) {
    return { err: `days must be a number (got "${String(r.days).slice(0, 40)}"): values outside ${PREMIUM_DAYS_MIN}..${PREMIUM_DAYS_MAX} are clamped to the range` };
  }
  const daysRounded = daysRaw === null ? PREMIUM_DAYS_DEFAULT : Math.round(daysRaw);
  const days = Math.min(PREMIUM_DAYS_MAX, Math.max(PREMIUM_DAYS_MIN, daysRounded));
  const nRaw = numArg(r.n);
  if (Number.isNaN(nRaw)) {
    return { err: `n must be a number (got "${String(r.n).slice(0, 40)}"): values outside 1..${PREMIUM_N_MAX} are clamped to the range` };
  }
  const nRounded = nRaw === null ? PREMIUM_N_DEFAULT : Math.round(nRaw);
  const n = Math.min(PREMIUM_N_MAX, Math.max(1, nRounded));
  return {
    ok: {
      venue,
      days,
      requested_days: daysRaw,
      days_clamped: daysRaw !== null && daysRounded !== days,
      n,
      requested_n: nRaw,
      n_clamped: nRaw !== null && nRounded !== n,
    },
  };
}

/** The posted-list prices of one snapshot row: { venue: { input, output, blend } }. A venue is
 *  present only when BOTH sides are finite positive prices (priceMicro); a free row has none. The
 *  Surplus live spot ask (x) and the AntSeed ask (a) are never read. blend = 0.75*input + 0.25*
 *  output on the unrounded prices. Pure. */
export function postedVenueBlends(row) {
  const out = {};
  if (!row || typeof row !== 'object' || row.f === 1) return out;
  for (const venue of PREMIUM_VENUES) {
    const pair = row[PREMIUM_SNAPSHOT_KEYS[venue]];
    if (!Array.isArray(pair)) continue;
    const inMu = priceMicro(pair[0]);
    const outMu = priceMicro(pair[1]);
    if (inMu === null || outMu === null) continue;
    const input = inMu / 1e6;
    const output = outMu / 1e6;
    const blend = PREMIUM_BLEND_WEIGHTS.input * input + PREMIUM_BLEND_WEIGHTS.output * output;
    out[venue] = { input, output, blend };
  }
  return out;
}

/** The cheapest posted-list venue among a { venue: {input, output, blend} } map, ties going to the
 *  board's venue order (Venice, OpenRouter, DeepInfra, Surplus). null when the map is empty. Pure. */
export function cheapestPosted(prices) {
  let best = null;
  for (const venue of PREMIUM_VENUES) {
    const p = prices?.[venue];
    if (!p) continue;
    if (!best || p.blend < best.blend) best = { venue, input: p.input, output: p.output, blend: p.blend };
  }
  return best;
}

/** Is the venue's blend above the cheapest blend (more than 0.1% above, the tolerance)? Pure. */
export function isAboveCheapest(venueBlend, cheapestBlend, tolerance = PREMIUM_TOLERANCE) {
  if (!(typeof venueBlend === 'number' && Number.isFinite(venueBlend))) return false;
  if (!(typeof cheapestBlend === 'number' && Number.isFinite(cheapestBlend)) || cheapestBlend <= 0) return false;
  return venueBlend > cheapestBlend * (1 + tolerance);
}

/** The display name of a slug: the popular basket's name when the slug is a basket model, else the
 *  slug itself. Pure. */
export function premiumModelName(slug) {
  const s = String(slug ?? '');
  const k = compactKey(s);
  if (!k) return s;
  for (const entry of POPULAR_BASKET) {
    const names = [entry.name, ...(Array.isArray(entry.slugs) ? entry.slugs : [])];
    if (names.some((n) => compactKey(n) === k)) return entry.name;
  }
  return s;
}

/** Compare rows: streak desc, then latest_premium_pct desc (a null last), then slug asc. Pure. */
export function premiumRowOrder(a, b) {
  const sa = Number.isFinite(a?.streak_days) ? a.streak_days : 0;
  const sb = Number.isFinite(b?.streak_days) ? b.streak_days : 0;
  if (sa !== sb) return sb - sa;
  const pa = typeof a?.latest_premium_pct === 'number' && Number.isFinite(a.latest_premium_pct) ? a.latest_premium_pct : -Infinity;
  const pb = typeof b?.latest_premium_pct === 'number' && Number.isFinite(b.latest_premium_pct) ? b.latest_premium_pct : -Infinity;
  if (pa !== pb) return pb - pa;
  return String(a?.slug ?? '').localeCompare(String(b?.slug ?? ''));
}

/** The whole premium-streak payload from the stored day snapshots (oldest first). Returns the
 *  payload or { error, status, extra? }: 400 for a bad venue / days / n, 503 when no snapshot is
 *  stored. Never zeros. */
export function premiumStreaks(snapshots, args = {}, { origin = '', generatedAt = null } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const parsed = parsePremiumArgs(args);
  if (parsed.err) return { error: parsed.err, status: 400, extra: parsed.extra ?? null };
  const a = parsed.ok;
  const venue = a.venue;

  // the stored days, oldest first, one per UTC day (a later duplicate overrides), valid days only
  const byDayMap = new Map();
  for (const s of Array.isArray(snapshots) ? snapshots : []) {
    if (!s || typeof s.day !== 'string' || !DAY_RE.test(s.day) || !Array.isArray(s.rows)) continue;
    byDayMap.set(s.day, s);
  }
  const all = [...byDayMap.values()].sort(byDay);
  if (!all.length) {
    return { error: 'no snapshot: the premium streak is computed from the stored daily snapshots and no day snapshot is stored', status: 503 };
  }

  const windowSnaps = all.slice(Math.max(0, all.length - a.days));
  const storedDays = windowSnaps.map((s) => s.day);
  const latest = windowSnaps[windowSnaps.length - 1];
  const latestDay = latest.day;

  // v55: what each stored day in the window records about the venue's read — read_at, read_date,
  // fresh, stale, carried, carried_from_day, last_fresh_day, read_source (venueReadInfo: a venue
  // with no usable read recorded has fresh null, never assumed fresh).
  const venueDays = [];
  const dayRead = new Map(); // stored day -> venue_days entry
  for (const snap of windowSnaps) {
    const info = venueReadInfo(snap, venue, snap.day);
    const entry = {
      day: snap.day,
      read_at: info.read_at,
      read_date: info.read_date,
      fresh: info.fresh,
      stale: info.stale,
      carried: info.carried,
      carried_from_day: info.carried_from_day,
      last_fresh_day: info.last_fresh_day,
      read_source: info.read_source,
    };
    venueDays.push(entry);
    dayRead.set(snap.day, entry);
  }
  const carriedDaysInWindow = venueDays.filter((d) => d.carried === true).length;
  const staleDaysInWindow = venueDays.filter((d) => d.stale === true).length;
  const unrecordedDaysInWindow = venueDays.filter((d) => d.fresh === null).length;

  // per stored day: model key -> { slug, prices { venue: {input, output, blend} } }
  const perModel = new Map(); // key -> Map(day -> { slug, prices })
  const slugOf = new Map();
  for (const snap of windowSnaps) {
    const seen = new Set();
    for (const row of snap.rows) {
      if (!row || typeof row !== 'object') continue;
      const slug = String(row.s ?? '').trim();
      const key = (typeof row.k === 'string' && row.k) ? row.k : compactKey(slug);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const prices = postedVenueBlends(row);
      if (!Object.keys(prices).length) continue; // priced on no posted-list venue that day
      if (!perModel.has(key)) perModel.set(key, new Map());
      perModel.get(key).set(snap.day, { slug: slug || key, prices });
      slugOf.set(key, slug || key); // oldest -> newest: the newest stored slug wins
    }
  }

  // the comparison set: models priced on a posted-list venue on the latest stored day
  const latestOrder = [];
  const latestSeen = new Set();
  for (const row of latest.rows) {
    if (!row || typeof row !== 'object') continue;
    const slug = String(row.s ?? '').trim();
    const key = (typeof row.k === 'string' && row.k) ? row.k : compactKey(slug);
    if (!key || latestSeen.has(key)) continue;
    latestSeen.add(key);
    const dayMap = perModel.get(key);
    if (!dayMap || !dayMap.has(latestDay)) continue;
    latestOrder.push(key);
  }

  const rows = [];
  for (const key of latestOrder) {
    const dayMap = perModel.get(key);
    const slug = slugOf.get(key) ?? key;
    const latestEntry = dayMap.get(latestDay);
    const latestPrices = latestEntry.prices;
    const cheapest = cheapestPosted(latestPrices);
    const vLatest = latestPrices[venue] ?? null;

    // the streak: walk the stored days backwards from the latest stored day
    let streak = 0;
    let streakStart = null;
    for (let i = windowSnaps.length - 1; i >= 0; i--) {
      const day = windowSnaps[i].day;
      const entry = dayMap.get(day);
      if (!entry) break; // the model is priced on no posted-list venue that stored day
      const vp = entry.prices[venue];
      if (!vp) break; // the venue is not priced that stored day
      const cheap = cheapestPosted(entry.prices);
      if (!cheap) break;
      if (!isAboveCheapest(vp.blend, cheap.blend)) break; // the venue is the cheapest (within tolerance)
      streak += 1;
      streakStart = day;
    }

    // v55: the same walk on FRESH reads only — consecutive stored days ending on the latest
    // stored day where the venue is above the cheapest AND that day's venue read was fresh
    // (fresh === true; a carried, stale or unrecorded read is not fresh, never assumed fresh)
    let streakFresh = 0;
    for (let i = windowSnaps.length - 1; i >= 0; i--) {
      const day = windowSnaps[i].day;
      const entry = dayMap.get(day);
      if (!entry) break;
      const vp = entry.prices[venue];
      if (!vp) break;
      const cheap = cheapestPosted(entry.prices);
      if (!cheap) break;
      if (!isAboveCheapest(vp.blend, cheap.blend)) break;
      const rd = dayRead.get(day);
      if (!rd || rd.fresh !== true) break;
      streakFresh += 1;
    }

    // v55: how many of the days INSIDE the current streak came from a carried read or had no
    // usable read recorded (fresh null)
    let carriedInStreak = 0;
    let unrecordedInStreak = 0;
    for (let i = windowSnaps.length - 1; i >= windowSnaps.length - streak; i--) {
      const rd = dayRead.get(windowSnaps[i].day);
      if (!rd) continue;
      if (rd.carried === true) carriedInStreak += 1;
      if (rd.fresh === null) unrecordedInStreak += 1;
    }
    const streakBasis = streakFresh === streak
      ? 'fresh'
      : (carriedInStreak > 0
        ? 'includes_carried'
        : (unrecordedInStreak > 0 ? 'includes_unrecorded' : 'unknown'));

    let daysPriced = 0;
    for (const snap of windowSnaps) {
      const e = dayMap.get(snap.day);
      if (e && e.prices[venue]) daysPriced += 1;
    }

    const aboveLatest = vLatest !== null && cheapest !== null && isAboveCheapest(vLatest.blend, cheapest.blend);
    const cheapestLatest = vLatest !== null && cheapest !== null && !aboveLatest;
    const premiumPct = vLatest !== null && cheapest !== null && cheapest.blend > 0
      ? round1((vLatest.blend / cheapest.blend - 1) * 100)
      : null;

    rows.push({
      slug,
      name: premiumModelName(slug),
      streak_days: streak,
      streak_start_day: streakStart,
      latest_premium_pct: premiumPct,
      cheapest_venue_latest: cheapest?.venue ?? null,
      venue_latest: vLatest ? { input: round6(vLatest.input), output: round6(vLatest.output), blend: round6(vLatest.blend) } : null,
      cheapest_latest: cheapest
        ? { venue: cheapest.venue, input: round6(cheapest.input), output: round6(cheapest.output), blend: round6(cheapest.blend) }
        : null,
      days_priced_in_window: daysPriced,
      above_cheapest_latest: aboveLatest,
      is_cheapest_latest: cheapestLatest,
      streak_days_fresh: streakFresh,
      carried_days_in_streak: carriedInStreak,
      unrecorded_days_in_streak: unrecordedInStreak,
      streak_basis: streakBasis,
    });
  }

  rows.sort(premiumRowOrder);

  const modelsCompared = rows.length;
  const venueCheapest = rows.filter((r) => r.is_cheapest_latest).length;
  const venueAbove = rows.filter((r) => r.above_cheapest_latest).length;
  const venueNotPriced = rows.filter((r) => !r.venue_latest).length;
  const shareFrac = modelsCompared ? round4(venueAbove / modelsCompared) : null;
  const sharePct = modelsCompared ? round1((venueAbove / modelsCompared) * 100) : null;
  const top = rows[0] ?? null;
  const longest = top && top.streak_days > 0
    ? { slug: top.slug, name: top.name, streak_days: top.streak_days, streak_start_day: top.streak_start_day }
    : { slug: null, name: null, streak_days: 0, streak_start_day: null };
  const streaks2 = rows.filter((r) => r.streak_days >= 2).length;
  const streaks3 = rows.filter((r) => r.streak_days >= 3).length;
  const rowsWithCarriedInStreak = rows.filter((r) => r.carried_days_in_streak > 0).length;

  const returned = rows.slice(0, a.n);
  const q = `venue=${encodeURIComponent(venue)}&days=${a.days}&n=${a.n}`;

  return {
    version: PREMIUM_VERSION,
    generated_at: generatedAt ?? new Date().toISOString(),
    venue,
    venue_label: labelOf(venue),
    days: a.days,
    days_requested: a.requested_days,
    days_clamped: a.days_clamped,
    days_stored: storedDays.length,
    n: a.n,
    n_requested: a.requested_n,
    n_clamped: a.n_clamped,
    tolerance: PREMIUM_TOLERANCE,
    tolerance_pct: 0.1,
    window: {
      from_day: storedDays[0],
      to_day: latestDay,
      stored_days: storedDays.length,
      days: storedDays.slice(),
      venue_days: venueDays,
    },
    summary: {
      models_compared_latest_day: modelsCompared,
      venue_cheapest_count: venueCheapest,
      venue_above_cheapest_count: venueAbove,
      venue_above_cheapest_share: shareFrac,
      venue_above_cheapest_share_pct: sharePct,
      venue_not_priced_count: venueNotPriced,
      longest_streak: longest,
      streaks_ge_2: streaks2,
      streaks_ge_3: streaks3,
      latest_day: latestDay,
      venue_carried_days_in_window: carriedDaysInWindow,
      venue_stale_days_in_window: staleDaysInWindow,
      venue_unrecorded_days_in_window: unrecordedDaysInWindow,
      rows_with_carried_in_streak: rowsWithCarriedInStreak,
    },
    rows: returned,
    rows_total: modelsCompared,
    rows_returned: returned.length,
    blend_weights: { ...PREMIUM_BLEND_WEIGHTS },
    blend_note: PREMIUM_BLEND_NOTE,
    excluded_note: PREMIUM_EXCLUDED_NOTE,
    above_rule: PREMIUM_ABOVE_RULE,
    stale_note: PREMIUM_STALE_NOTE,
    pricing_rule: {
      kind: 'posted_list',
      venues: PREMIUM_VENUES.slice(),
      snapshot_keys: { ...PREMIUM_SNAPSHOT_KEYS },
      antseed: 'excluded: a seller ask, not a posted list price',
      surplus_spot: 'excluded: the live spot ask (key x) is never used',
      free_rows: 'excluded: a free row (f = 1) has no paid price',
      blend: 'blended = 0.75 x input + 0.25 x output',
      tolerance_pct: 0.1,
    },
    snapshot: leaderboardSnapshotBlock(latest, { origin: base }),
    read_at: latest.fetched_at ?? null,
    source: {
      snapshots: 'D1 table snapshots (the stored daily snapshots; the same rows GET /api/prices?snapshot=<day> serves)',
      fresh_read: false,
      stored_days_read: all.length,
      read_at: latest.fetched_at ?? null,
    },
    api_url: `${base}/api/premium?${q}`,
    page_url: `${base}/premium?venue=${encodeURIComponent(venue)}`,
    note: PREMIUM_NOTE,
  };
}

const PREMIUM_CSS = `<style>
.pr-lines{margin:6px 0 4px;padding-left:18px;font-size:14px;line-height:1.55}
.pr-lines li{margin:4px 0}
.pr-big{font-size:17px;font-weight:650;line-height:1.45;margin:6px 0 8px}
.pr-stat{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0 0}
.pr-stat div{flex:1 1 120px;min-width:110px;border:1px solid var(--line);border-radius:10px;padding:8px 10px}
.pr-stat b{display:block;font-size:18px;font-family:var(--mono);font-variant-numeric:tabular-nums}
.pr-stat span{font-size:11.5px;color:var(--dim)}
.pr-table{width:100%;border-collapse:collapse;font-size:13px}
.pr-table th,.pr-table td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
.pr-table td.num,.pr-table th.num{text-align:right;font-family:var(--mono);font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}
.pr-table td.nowrap{white-space:nowrap}
.pr-since{font-family:var(--mono);font-size:12px}
.pr-name a{font-weight:600}
.pr-slug{font-size:11px;color:var(--dim);font-family:var(--mono);word-break:break-all}
.pr-above{color:#ffb86b;font-weight:600}
.pr-cheap{color:#7ee787}
.pr-pick{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0 0}
.pr-pick a{font-size:12px;padding:3px 9px;border:1px solid var(--line);border-radius:999px;color:var(--dim)}
.pr-pick a.on{color:var(--txt);border-color:var(--line2);font-weight:600}
.pr-days{display:flex;flex-wrap:wrap;gap:5px;margin:10px 0 0}
.pr-day{font-family:var(--mono);font-size:11.5px;border:1px solid var(--line);border-radius:8px;padding:2px 6px;white-space:nowrap}
.pr-day.pr-day-carried{border-color:#ffb86b}
.pr-day.pr-day-unrecorded{border-style:dashed}
.pr-tag{font-family:var(--mono);font-size:10px;margin-left:4px;padding:0 4px;border-radius:6px;vertical-align:1px}
.pr-tag-carried{color:#ffb86b;border:1px solid #ffb86b}
.pr-tag-stale{color:#ffb86b;border:1px dashed #ffb86b}
.pr-tag-unrecorded{color:var(--dim);border:1px dashed var(--line2)}
.pr-basis{font-size:10.5px;color:var(--dim);font-family:var(--mono);white-space:normal;max-width:150px}
.pr-basis-carried{color:#ffb86b}
</style>`;

/** GET /premium — mobile-first, server-rendered (no script, no fetch): the one-line summary, the
 *  summary numbers, the streak table inside an overflow-x:auto box, the method note and links to the
 *  JSON endpoint /api/premium, /api-docs and the board. */
export function premiumPageHtml({ payload = null, error = null, origin = '', fetchedAt = null } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const when = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 16) : '—');
  const p = payload;
  const pct = (v) => (typeof v === 'number' && Number.isFinite(v) ? `${v > 0 ? '+' : ''}${v.toFixed(1)}%` : '—');

  let inner = '';
  if (!p) {
    const reason = error?.error ?? 'no stored snapshot to compute a premium streak from';
    inner = `<section class="panel" id="premium-summary">
  <h1 style="margin-top:0">Premium streak</h1>
  <p class="pr-big">The premium streak is unavailable right now: ${esc(reason)}.</p>
  <p class="tiny muted">It is computed only from the board's stored daily snapshots — a failed read is reported, never a page of zeros. Try again shortly.</p>
</section>`;
  } else {
    const s = p.summary ?? {};
    const lg = s.longest_streak ?? {};
    const venueLabel = p.venue_label ?? labelOf(p.venue);
    const models = Number.isFinite(s.models_compared_latest_day) ? s.models_compared_latest_day : 0;
    const above = Number.isFinite(s.venue_above_cheapest_count) ? s.venue_above_cheapest_count : 0;
    const shareTxt = typeof s.venue_above_cheapest_share_pct === 'number' ? ` (${s.venue_above_cheapest_share_pct}%)` : '';
    const streakLine = lg.streak_days > 0
      ? `longest current streak: ${esc(lg.name ?? lg.slug)} — ${lg.streak_days} stored day${lg.streak_days === 1 ? '' : 's'} above the cheapest, since ${esc(lg.streak_start_day ?? '—')}.`
      : 'no model is above the cheapest list today, so the longest current streak is 0 stored days.';
    const oneLine = `${esc(venueLabel)} is above the cheapest posted list on ${above} of ${models} model${models === 1 ? '' : 's'}${esc(shareTxt)}; ${streakLine}`;

    const rows = Array.isArray(p.rows) ? p.rows : [];
    const tableRows = rows.map((r) => {
      const prem = r.latest_premium_pct === null || r.latest_premium_pct === undefined
        ? '<span class="tiny muted">not priced</span>'
        : r.is_cheapest_latest
          ? `<span class="pr-cheap">${esc(pct(r.latest_premium_pct))} (cheapest)</span>`
          : `<span class="pr-above">${esc(pct(r.latest_premium_pct))}</span>`;
      const cheap = r.cheapest_venue_latest ? esc(PREMIUM_VENUE_LABELS[r.cheapest_venue_latest] ?? r.cheapest_venue_latest) : '—';
      // v55: a per-row basis note — were the days of this streak fresh reads, or did it lean on
      // carried / unrecorded reads? (a row with no current streak has an empty streak: no note)
      const streakDays = Number.isFinite(r.streak_days) ? r.streak_days : 0;
      const basis = typeof r.streak_basis === 'string' ? r.streak_basis : 'unknown';
      const freshDays = Number.isFinite(r.streak_days_fresh) ? r.streak_days_fresh : null;
      const carriedDays = Number.isFinite(r.carried_days_in_streak) ? r.carried_days_in_streak : 0;
      const unrecDays = Number.isFinite(r.unrecorded_days_in_streak) ? r.unrecorded_days_in_streak : 0;
      const basisBits = [];
      if (streakDays > 0) {
        basisBits.push(`basis: ${basis}`);
        if (carriedDays > 0) basisBits.push(`${carriedDays} carried day${carriedDays === 1 ? '' : 's'} in streak`);
        if (unrecDays > 0) basisBits.push(`${unrecDays} unrecorded day${unrecDays === 1 ? '' : 's'} in streak`);
        if (freshDays !== null && freshDays !== streakDays) basisBits.push(`fresh streak ${freshDays}`);
      }
      const basisNote = basisBits.length
        ? `<div class="pr-basis${carriedDays > 0 ? ' pr-basis-carried' : ''}" data-streak-basis="${esc(basis)}">${esc(basisBits.join(' · '))}</div>`
        : '';
      return `<tr>
<td class="pr-name"><a href="/m/${encodeURIComponent(r.slug)}">${esc(r.name ?? r.slug)}</a><div class="pr-slug">${esc(r.slug)}</div></td>
<td class="num">${esc(String(r.streak_days ?? 0))}${basisNote}</td>
<td class="nowrap"><span class="pr-since">${esc(r.streak_start_day ?? '—')}</span></td>
<td class="num">${prem}</td>
<td class="nowrap">${cheap}</td>
</tr>`;
    }).join('');
    const more = p.rows_total > rows.length
      ? `<p class="tiny muted">Showing the top ${rows.length} of ${p.rows_total} models compared on ${esc(p.window?.to_day ?? '')} (the JSON takes <span class="mono">n=</span> up to ${PREMIUM_N_MAX}).</p>`
      : '';
    // v55: the venue's read state for each stored day in the window — a carried day is tagged
    // "carried" next to its day (a stale-flagged day "stale", a day with no recorded read "no read")
    const vDays = Array.isArray(p.window?.venue_days) ? p.window.venue_days : [];
    const dayChips = vDays.map((d) => {
      const tags = [];
      if (d.carried === true) tags.push('<span class="pr-tag pr-tag-carried">carried</span>');
      if (d.stale === true) tags.push('<span class="pr-tag pr-tag-stale">stale</span>');
      if (d.fresh === null) tags.push('<span class="pr-tag pr-tag-unrecorded">no read</span>');
      const cls = d.carried === true ? ' pr-day-carried' : (d.fresh === null ? ' pr-day-unrecorded' : '');
      const title = d.read_at ? ` title="read ${esc(String(d.read_at))}"` : '';
      return `<span class="pr-day${cls}" data-day="${esc(String(d.day ?? ''))}"${title}>${esc(String(d.day ?? ''))}${tags.join('')}</span>`;
    }).join('');
    const daysStrip = vDays.length
      ? `<div class="pr-days" id="premium-venue-days"><span class="tiny muted">${esc(venueLabel)} read, stored day by stored day:</span> ${dayChips}</div>`
      : '';
    const carriedInWindow = Number.isFinite(s.venue_carried_days_in_window) ? s.venue_carried_days_in_window : 0;
    const picks = PREMIUM_VENUES.map((v) => `<a href="/premium?venue=${encodeURIComponent(v)}${p.days && p.days !== PREMIUM_DAYS_DEFAULT ? `&amp;days=${encodeURIComponent(String(p.days))}` : ''}"${v === p.venue ? ' class="on"' : ''}>${esc(labelOf(v))}</a>`).join('');
    const apiHref = `${base}/api/premium?venue=${encodeURIComponent(p.venue)}&days=${encodeURIComponent(String(p.days))}`;

    inner = `<section class="panel" id="premium-summary">
  <h1 style="margin-top:0">Premium streak <span class="tiny muted">— ${esc(venueLabel)}, last ${esc(String(p.days))} stored days</span></h1>
  <p class="pr-big" id="premium-oneline">${oneLine}</p>
  <div class="pr-stat" id="premium-stats">
    <div><b>${esc(String(models))}</b><span>models compared on ${esc(p.window?.to_day ?? '—')}</span></div>
    <div><b>${esc(String(s.venue_cheapest_count ?? 0))}</b><span>${esc(venueLabel)} is the cheapest</span></div>
    <div><b>${esc(String(above))}</b><span>${esc(venueLabel)} is above the cheapest</span></div>
    <div><b>${esc(String(s.streaks_ge_2 ?? 0))}</b><span>streaks of 2+ stored days</span></div>
    <div><b>${esc(String(s.streaks_ge_3 ?? 0))}</b><span>streaks of 3+ stored days</span></div>
    <div><b>${esc(String(carriedInWindow))}</b><span>carried ${esc(venueLabel)} read day${carriedInWindow === 1 ? '' : 's'} in window</span></div>
  </div>
  ${daysStrip}
  <p class="tiny muted" style="margin:8px 0 0">Window: ${esc(String(p.window?.stored_days ?? 0))} stored days, ${esc(p.window?.from_day ?? '—')} to ${esc(p.window?.to_day ?? '—')} · latest snapshot read ${esc(when(p.read_at))} UTC · generated ${esc(when(p.generated_at ?? fetchedAt))} UTC · JSON <a href="${esc(apiHref)}" class="mono" id="premium-api-link">/api/premium</a> · MCP tool <span class="mono">premium_streak</span> on <a href="/mcp">/mcp</a></p>
  <div class="pr-pick" id="premium-pick">venue: ${picks}</div>
</section>

<section class="panel" id="premium-table-panel">
  <h2 style="margin-top:0">The streaks <span class="tiny muted">— ${esc(venueLabel)} above the cheapest posted list, stored days in a row</span></h2>
  <div style="overflow-x:auto">
    <table class="pr-table" id="premium-table">
      <thead><tr><th>model</th><th class="num">streak (stored days)</th><th>since</th><th class="num">latest premium %</th><th>cheapest venue</th></tr></thead>
      <tbody>
${tableRows || '<tr><td colspan="5" class="tiny muted">No model is priced on a posted-list venue on the latest stored day.</td></tr>'}
      </tbody>
    </table>
  </div>
  ${more}
  <p class="tiny muted">A model's streak counts the stored days in a row, ending on the latest stored day, on which ${esc(venueLabel)} priced above the cheapest posted list by more than 0.1%. A stored day where ${esc(venueLabel)} is not priced, or where it is the cheapest (within 0.1%), ends the streak. A model not priced on ${esc(venueLabel)} today is shown with "not priced", never 0.</p>
  <p class="tiny muted" id="premium-basis-note">The basis note under a streak says whether its days were fresh reads: <span class="mono">fresh</span> (every day of the streak was read on that snapshot day), <span class="mono">includes_carried</span> (a day's price was carried from an earlier read), <span class="mono">includes_unrecorded</span> (a day had no usable read recorded — never assumed fresh) or <span class="mono">unknown</span> (a day was flagged stale without being carried). A carried price still counts as that stored day's price, so it does not reset the streak.</p>
</section>

<section class="panel" id="premium-method">
  <h2 style="margin-top:0">Method</h2>
  <ul class="pr-lines">
    <li><b>Blend.</b> ${esc(PREMIUM_BLEND_NOTE)}.</li>
    <li><b>What is excluded.</b> ${esc(PREMIUM_EXCLUDED_NOTE)}.</li>
    <li><b>Above the cheapest.</b> ${esc(PREMIUM_ABOVE_RULE)}.</li>
    <li id="premium-stale-note"><b>Carried (stale) reads.</b> ${esc(p.stale_note ?? PREMIUM_STALE_NOTE)}</li>
    <li><b>Stored days only.</b> The window is the last ${esc(String(p.days))} stored day snapshots (default ${PREMIUM_DAYS_DEFAULT}); a calendar day with no stored snapshot is never invented and never breaks a streak. The same rows <a href="/api/prices?snapshot=${esc(p.window?.to_day ?? '')}" class="mono">/api/prices?snapshot=${esc(p.window?.to_day ?? '')}</a> serves. No fresh upstream read. A missing price is null, never 0.</li>
  </ul>
  <p class="tiny muted">Links: <a href="/api/premium">/api/premium</a> (JSON, keyless) · <a href="/api-docs">/api-docs</a> · <a href="/">the price board</a> · <a href="/leaderboard">the venue leaderboard</a> · <a href="/history">price history</a> · <a href="/mcp">the MCP server</a></p>
</section>`;
  }

  const body = `<main class="wrap">
${inner}
</main>`;

  return pageShell({
    title: 'Premium streak — how many stored days a venue has priced above the cheapest posted list — inference price board',
    description: 'How many consecutive stored days Venice, OpenRouter, DeepInfra or Surplus has priced above the cheapest posted list price, model by model, from the board\'s stored daily snapshots (blended = 0.75 x input + 0.25 x output; Surplus live spot asks and AntSeed asks excluded).',
    active: '',
    trail: [{ label: 'Premium streak' }],
    fetchedAt: p?.generated_at ?? fetchedAt,
    body,
    head: PREMIUM_CSS,
    noSearchScript: true,
  });
}

export const _internals = { round6, round4, round1, labelOf, numArg };
