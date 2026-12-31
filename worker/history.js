// worker/history.js — v38: the price-history endpoint behind the daily finding — GET /api/history.
//
// One named model, day by day, from the STORED day snapshots the board already keeps (D1 table
// `snapshots`, the same rows GET /api/prices?snapshot=<day> serves) — never a fresh upstream read
// and never a snapshot write, so the series, the /history page and the MCP tool price_history all
// read the same numbers a checker reads from the pinned snapshots.
//
// Arguments (query string on GET /api/history, MCP arguments on price_history, ?model=&days= on
// /history):
//   model   required; a slug in the stored snapshots (popular basket spellings resolve too)
//   days    default 30, CLAMPED to 7..90 (a number outside the range is clamped, never an error;
//           a non-number is 400). The window is the last `days` STORED day snapshots; any calendar
//           day inside that window with no stored snapshot is still a row in the series, marked
//           stored:false with every venue null and a missing_reason — never $0.
//
// Pricing rule — the board's posted-list rule, unchanged (v30/v32/v34/v36):
//   venice     snapshot `v`  [input, output] USD per 1M tokens, kind "list"
//   openrouter snapshot `o`                  kind "list"
//   deepinfra  snapshot `d`                  kind "list"
//   surplus    snapshot `p`  (surplus.lowest falling back to surplus.reference) kind "list"
//   antseed    snapshot `a`  ONE SELLER'S ASK (the cheapest paid trusted listing) kind "ask"
// The Surplus LIVE SPOT ASK (snapshot `x`) is never used. A free row (f === 1) is not a price.
// A venue that does not list the model on a day (no finite positive price for BOTH input and
// output) is "not listed": input and output are null with a missing_reason, never $0.
//
// Per day: { day, stored, read_at, coverage ("full" when the stored day lists the model on all
// five venues, else "partial"), listed_venues, venues { venice, openrouter, antseed, deepinfra,
// surplus: { input, output, kind, listed, missing_reason? } }, cheapest_posted_list (Venice,
// OpenRouter, DeepInfra, Surplus ONLY — AntSeed excluded — the lowest posted input price, ties
// counted), cheapest_including_asks (all five venues, AntSeed's ask included), missing_reason? }.
//
// Summary: the window (days, start, end, stored days, gap days), days_with_data,
// days_with_posted_list, the current cheapest posted list (and cheapest including asks), the
// number of stored days each venue was the cheapest posted list, the change of the cheapest
// posted-list input price over the window (newest stored day vs the FIRST stored day of the
// window; null with a reason when that first day does not list the model on a posted-list venue),
// venue_that_changed_cheapest (the most recent stored day whose cheapest posted-list venue set
// differs from the previous stored day with posted-list data, walking back from the newest day;
// null with a reason when it never changed), and spread_now (the most expensive posted-list venue
// vs the cheapest on the newest stored day, pct).
//
// Errors: a missing model is 400, an unknown model (not in any stored day of the read) is 404
// with known_slugs, no stored snapshot at all is 503 {"error": ...} — never zeros.

import { pageShell, esc } from './site.js';
import { p1m } from './pages.js';
import { compactKey } from './lib.js';
import { venuePrices, rowsByKey } from './basket-index.js';
import {
  LEADERBOARD_VENUES, LEADERBOARD_VENUE_LABELS, LEADERBOARD_SNAPSHOT_KEYS,
  LEADERBOARD_POSTED_LIST_VENUES, leaderboardSnapshotBlock,
} from './leaderboard.js';
import { resolveCostModel, knownSlugs } from './cost.js';

export const HISTORY_DAYS_DEFAULT = 30;
export const HISTORY_DAYS_MIN = 7;
export const HISTORY_DAYS_MAX = 90;
/** v38: the most calendar days the series may span (the window is the last `days` STORED days;
 *  a stored-day gap widens the calendar span — beyond this cap the series lists the stored days
 *  only, never thousands of empty rows). */
export const HISTORY_MAX_CALENDAR_DAYS = 400;

export const HISTORY_VENUES = LEADERBOARD_VENUES;
export const HISTORY_VENUE_LABELS = LEADERBOARD_VENUE_LABELS;
export const HISTORY_SNAPSHOT_KEYS = LEADERBOARD_SNAPSHOT_KEYS;
/** The posted list venues: Venice, OpenRouter, DeepInfra, Surplus (AntSeed is a seller ask). */
export const HISTORY_POSTED_LIST_VENUES = LEADERBOARD_POSTED_LIST_VENUES;
/** Chart colours, readable on the board's dark and light themes. */
export const HISTORY_VENUE_COLORS = {
  venice: '#a78bfa',
  openrouter: '#3b82f6',
  antseed: '#22c55e',
  deepinfra: '#ec4899',
  surplus: '#d97706',
};

/** The missing reasons a venue entry can carry — never $0 for any of them. */
export const HISTORY_MISSING = {
  no_snapshot: 'no snapshot stored for this UTC day',
  not_in_snapshot: 'the model is not in this day\'s stored snapshot',
  free: 'free listing (no paid price)',
  not_listed: 'the venue does not list this model on this day',
};

/** The pricing rule, carried in the JSON as `pricing_rule` / `basis` and printed on /history. */
export const HISTORY_BASIS = {
  prices: 'prices are USD per 1M tokens. Posted list prices are Venice (snapshot key v), OpenRouter (o), DeepInfra (d) and Surplus (p = surplus.lowest, the cheapest provider behind Surplus\'s reference matrix, falling back to surplus.reference when no lowest provider is listed). AntSeed (a) is ONE SELLER\'S ASK (the cheapest paid, trusted AntSeed listing at that read), not a posted list price: it is excluded from cheapest_posted_list and appears only in cheapest_including_asks (kind "ask") and in its own venues.antseed row (kind "ask")',
  spot_ask: 'the Surplus live spot ask (snapshot key x) is never used — it is a per-offer ask, not a posted list price',
  missing: 'a venue that does not list the model on a day (no finite positive price for both input and output, or a free $0 listing) is "not listed": input and output are null with a missing_reason, never $0; a calendar day in the window with no stored snapshot is a row with stored:false, every venue null and missing_reason "no snapshot stored for this UTC day"',
  coverage: 'coverage is "full" when the stored day lists the model on all five venues, else "partial" (including a day with no stored snapshot)',
  window: 'the window is the last `days` STORED day snapshots (days is clamped to 7..90, default 30); a calendar day inside the window with no stored snapshot is included as a gap row (stored:false) so a missing day is never drawn as a zero; the window spans at most 400 calendar days',
  change: 'cheapest_posted_list_change_over_window.pct = (newest stored day\'s cheapest posted-list input / the FIRST stored day of the window\'s cheapest posted-list input - 1) x 100, 1 decimal; it is null with a reason when the window has fewer than 2 stored days, when the first stored day of the window does not list the model on a posted-list venue, or when the newest stored day does not',
  venue_change: 'venue_that_changed_cheapest is the most recent stored day whose set of cheapest posted-list venues (ties counted) differs from the previous stored day that has posted-list data, walking back from the newest day; day is null with a reason when it never changed in the window',
  spread_now: 'spread_now.pct = (the most expensive posted-list input price on the newest stored day / the cheapest posted-list input price - 1) x 100, 1 decimal; null with a reason when fewer than two posted-list venues list the model on that day',
  source: 'the stored day snapshots only (D1 table snapshots) — the same rows GET /api/prices?snapshot=<day> serves; no fresh upstream read and no snapshot write',
};

export const HISTORY_NOTE =
  'the price history of one named model, day by day, from the board\'s stored day snapshots (no fresh upstream read): posted list prices for Venice, OpenRouter, DeepInfra and Surplus, AntSeed\'s seller ask kept apart, the cheapest posted list and the cheapest including asks per day, the change over the window, the day the cheapest posted-list venue last changed and the spread now. A venue that does not list the model is null with a missing_reason, never $0; a day with no stored snapshot is a row with stored:false, never a zero.';

const round6 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : null);
const round1 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
const labelOf = (venue) => HISTORY_VENUE_LABELS[venue] ?? venue;
const byDay = (a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Parse a numeric argument: missing/empty -> null (use the default), a non-number -> NaN. Pure. */
function numArg(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  const s = String(raw).trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

/** Parse the history arguments into { ok } or { err, extra? }. `days` is CLAMPED to 7..90 (default
 *  30): a number outside the range is clamped, a non-number is an error. Pure. */
export function parseHistoryArgs(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const model = r.model === null || r.model === undefined ? '' : String(r.model).trim();
  if (!model) {
    return {
      err: 'model is required: pass a model slug, e.g. /api/history?model=gemini-4-carbon',
      extra: { hint: 'model is required', example: '/api/history?model=gemini-4-carbon' },
    };
  }
  if (model.length > 120) return { err: 'model is too long (120 characters at most)' };
  const daysRaw = numArg(r.days);
  if (Number.isNaN(daysRaw)) {
    return {
      err: `days must be a number (got "${String(r.days).slice(0, 40)}"): values outside ${HISTORY_DAYS_MIN}..${HISTORY_DAYS_MAX} are clamped to the range`,
      extra: { hint: `default ${HISTORY_DAYS_DEFAULT}, clamped to ${HISTORY_DAYS_MIN}..${HISTORY_DAYS_MAX}` },
    };
  }
  const rounded = daysRaw === null ? HISTORY_DAYS_DEFAULT : Math.round(daysRaw);
  const days = Math.min(HISTORY_DAYS_MAX, Math.max(HISTORY_DAYS_MIN, rounded));
  return {
    ok: {
      model,
      days,
      requested_days: daysRaw === null ? null : daysRaw,
      clamped: daysRaw !== null && rounded !== days,
    },
  };
}

/** Every UTC calendar day from `start` to `end` inclusive, as YYYY-MM-DD strings (oldest first).
 *  Returns [] for malformed days or an inverted range; the list is capped at HISTORY_MAX_CALENDAR_DAYS
 *  (callers check the length before inserting gap rows). Pure. */
export function calendarDays(start, end) {
  if (typeof start !== 'string' || typeof end !== 'string' || !DAY_RE.test(start) || !DAY_RE.test(end)) return [];
  const t0 = Date.parse(`${start}T00:00:00Z`);
  const t1 = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0) return [];
  const out = [];
  for (let t = t0; t <= t1; t += 86400000) {
    if (out.length >= HISTORY_MAX_CALENDAR_DAYS) return out;
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/** The lowest venue among `listed` by input price (integer micro-dollars, so an exact tie is an
 *  exact tie), ties counted in board order. `fixedKind` overrides the kind ("posted_list" for the
 *  posted-list claim; null for the including-asks claim: "ask" when AntSeed wins, else
 *  "posted_list"). Returns null when `listed` is empty. Pure. */
function lowestVenue(venues, listed, fixedKind) {
  if (!listed.length) return null;
  let min = Infinity;
  for (const v of listed) {
    const mu = Math.round(venues[v].input * 1e6);
    if (mu < min) min = mu;
  }
  const tied = listed.filter((v) => Math.round(venues[v].input * 1e6) === min);
  const venue = tied[0];
  const kind = fixedKind ?? (venue === 'antseed' ? 'ask' : 'posted_list');
  return {
    venue,
    label: labelOf(venue),
    input: venues[venue].input,
    output: venues[venue].output,
    input_usd: venues[venue].input,
    output_usd: venues[venue].output,
    kind,
    tied: tied.length > 1,
    tied_with: tied.slice(1),
    venues: tied.slice(),
  };
}

const sameSet = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);

/** One day of the series: the five venue rows for the model on that stored day (or all null with a
 *  missing_reason when the day has no snapshot / the model is not in it / it is a free listing),
 *  the cheapest posted list (AntSeed excluded) and the cheapest including asks. `snap` is the stored
 *  day snapshot ({day, rows, fetched_at}) or null for a calendar gap. Never $0 for a missing price.
 *  Pure. */
export function historyDayEntry(day, snap, found) {
  let row = null;
  if (snap && Array.isArray(snap.rows)) {
    const byKey = rowsByKey(snap.rows);
    row = byKey.get(found.key) ?? byKey.get(compactKey(found.slug)) ?? null;
  }
  const free = row ? row.f === 1 : false;
  const prices = row && !free ? venuePrices(row) : {};
  const venues = {};
  const listedAll = [];
  const listedPosted = [];
  for (const venue of HISTORY_VENUES) {
    const kind = venue === 'antseed' ? 'ask' : 'list';
    const p = prices[venue];
    if (p) {
      venues[venue] = {
        input: round6(p.input_mu / 1e6),
        output: round6(p.output_mu / 1e6),
        kind,
        listed: true,
      };
      listedAll.push(venue);
      if (venue !== 'antseed') listedPosted.push(venue);
    } else {
      const missing_reason = !snap
        ? HISTORY_MISSING.no_snapshot
        : !row
          ? HISTORY_MISSING.not_in_snapshot
          : free
            ? HISTORY_MISSING.free
            : HISTORY_MISSING.not_listed;
      venues[venue] = { input: null, output: null, kind, listed: false, missing_reason };
    }
  }
  const entry = {
    day,
    stored: Boolean(snap),
    read_at: snap?.fetched_at ?? null,
    coverage: snap && listedAll.length === HISTORY_VENUES.length ? 'full' : 'partial',
    listed_venues: listedAll.length,
    venues,
    cheapest_posted_list: lowestVenue(venues, listedPosted, 'posted_list'),
    cheapest_including_asks: lowestVenue(venues, listedAll, null),
  };
  if (!snap) entry.missing_reason = HISTORY_MISSING.no_snapshot;
  else if (!row) entry.missing_reason = HISTORY_MISSING.not_in_snapshot;
  else if (free) entry.missing_reason = HISTORY_MISSING.free;
  return entry;
}

/** The whole price-history payload for one model from the stored day snapshots (oldest first).
 *  Returns the payload or { error, status, extra? }: 400 for a missing model / bad `days`, 404 for
 *  a model no stored day in the read holds (with known_slugs), 503 when no snapshot is stored.
 *  Never zeros. */
export function historySeries(snapshots, { model, days = HISTORY_DAYS_DEFAULT, origin = '', generatedAt = null } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const parsed = parseHistoryArgs({ model, days });
  if (parsed.err) return { error: parsed.err, status: 400, extra: parsed.extra ?? null };
  const a = parsed.ok;

  // the stored days, oldest first, one per UTC day (a later duplicate overrides), valid days only
  const byDayMap = new Map();
  for (const s of Array.isArray(snapshots) ? snapshots : []) {
    if (!s || typeof s.day !== 'string' || !DAY_RE.test(s.day) || !Array.isArray(s.rows)) continue;
    byDayMap.set(s.day, s);
  }
  const all = [...byDayMap.values()].sort(byDay);
  if (!all.length) {
    return { error: 'no snapshot: the price history is computed from the stored daily snapshots and no day snapshot is stored', status: 503 };
  }

  // resolve the model against the stored days, newest first: a model dropped from the newest
  // snapshot still has a history, and the model's key/slug come from the day that holds it
  let found = null;
  for (let i = all.length - 1; i >= 0 && !found; i--) {
    const hit = resolveCostModel(all[i].rows, a.model);
    if (hit) found = hit;
  }
  if (!found) {
    const known = knownSlugs(all[all.length - 1].rows);
    return {
      error: `no model matches "${String(a.model).slice(0, 60)}" in any of the ${all.length} stored day snapshot${all.length === 1 ? '' : 's'} read`,
      status: 404,
      extra: {
        hint: 'pass a model slug the stored snapshots list',
        known_slugs: known,
        example: `/api/history?model=${encodeURIComponent(known[0] ?? 'gemini-4-carbon')}`,
      },
    };
  }

  // the window: the last `days` stored day snapshots; calendar gaps inside the span become rows
  const windowSnaps = all.slice(Math.max(0, all.length - a.days));
  const snapByDay = new Map(windowSnaps.map((s) => [s.day, s]));
  const firstStored = windowSnaps[0].day;
  const lastStored = windowSnaps[windowSnaps.length - 1].day;
  const span = calendarDays(firstStored, lastStored);
  const useCalendar = span.length > 0 && span.length <= HISTORY_MAX_CALENDAR_DAYS;
  const dayList = useCalendar ? span : windowSnaps.map((s) => s.day);
  const entries = dayList.map((d) => historyDayEntry(d, snapByDay.get(d) ?? null, found));

  const storedEntries = entries.filter((d) => d.stored);
  const withAny = entries.filter((d) => d.listed_venues > 0);
  const withPosted = entries.filter((d) => d.cheapest_posted_list);
  const first = entries[0];
  const last = entries[entries.length - 1];

  // current: the newest stored day's two cheapest claims
  const current_cheapest_posted_list = last.cheapest_posted_list
    ? { ...last.cheapest_posted_list, day: last.day }
    : null;
  const current_cheapest_including_asks = last.cheapest_including_asks
    ? { ...last.cheapest_including_asks, day: last.day }
    : null;
  const current_reason = current_cheapest_posted_list
    ? null
    : (!last.stored
      ? `no snapshot is stored for ${last.day}`
      : `no posted-list venue lists ${found.slug} on the newest stored day (${last.day})`);

  // how many stored days each posted-list venue was the cheapest (ties count for every tied venue)
  const venueDays = {};
  for (const v of HISTORY_POSTED_LIST_VENUES) venueDays[v] = 0;
  for (const d of withPosted) for (const v of d.cheapest_posted_list.venues) venueDays[v] = (venueDays[v] ?? 0) + 1;

  // the cheapest posted-list input price over the window: newest stored day vs the FIRST stored day
  const firstPosted = first.cheapest_posted_list;
  const lastPosted = last.cheapest_posted_list;
  let change;
  if (storedEntries.length < 2) {
    change = {
      pct: null,
      from_day: null,
      to_day: last.day,
      reason: 'fewer than 2 stored day snapshots in the window: there is no earlier day to compare against',
    };
  } else if (!firstPosted) {
    change = {
      pct: null,
      from_day: first.day,
      to_day: last.day,
      reason: first.stored
        ? `the first stored day in the window (${first.day}) does not list ${found.slug} on a posted-list venue: no baseline to compare against`
        : `no snapshot is stored for the first day of the window (${first.day}): no baseline to compare against`,
    };
  } else if (!lastPosted) {
    change = {
      pct: null,
      from_day: first.day,
      to_day: last.day,
      reason: `the newest stored day (${last.day}) does not list ${found.slug} on a posted-list venue`,
    };
  } else {
    const pct = round1((lastPosted.input / firstPosted.input - 1) * 100);
    change = {
      pct,
      from_day: first.day,
      to_day: last.day,
      from_venue: firstPosted.venue,
      to_venue: lastPosted.venue,
      from_input_usd: firstPosted.input,
      to_input_usd: lastPosted.input,
      from_output_usd: firstPosted.output,
      to_output_usd: lastPosted.output,
      direction: pct > 0 ? 'rose' : pct < 0 ? 'cut' : 'unchanged',
      venue_changed: firstPosted.venue !== lastPosted.venue || !sameSet(firstPosted.venues, lastPosted.venues),
    };
  }

  // the day the cheapest posted-list venue last changed: walk back from the newest day
  let changedVenue = null;
  let prev = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const d = entries[i];
    if (!d.cheapest_posted_list) continue;
    const cur = { day: d.day, venues: d.cheapest_posted_list.venues.slice(), input: d.cheapest_posted_list.input };
    if (prev && !sameSet(cur.venues, prev.venues)) {
      // `prev` is the NEWER day (walking back from the newest day): the cheapest venue changed on
      // prev.day, from cur's venue set (the stored day before it that has posted-list data) to
      // prev's
      changedVenue = {
        day: prev.day,
        from_day: cur.day,
        from_venue: cur.venues[0],
        to_venue: prev.venues[0],
        from_venues: cur.venues,
        to_venues: prev.venues,
        from_input_usd: cur.input,
        to_input_usd: prev.input,
      };
      break;
    }
    prev = cur;
  }
  if (!changedVenue) {
    changedVenue = {
      day: null,
      reason: withPosted.length < 2
        ? 'fewer than two stored days in the window list the model on a posted-list venue: there is no change of cheapest venue to detect'
        : 'the cheapest posted-list venue did not change across the stored days in the window',
    };
  }

  // spread now: the most expensive posted-list venue vs the cheapest, on the newest stored day
  const nowPosted = HISTORY_POSTED_LIST_VENUES.filter((v) => last.venues[v]?.listed);
  let spread_now;
  if (nowPosted.length >= 2) {
    let minMu = Infinity;
    let maxMu = -Infinity;
    for (const v of nowPosted) {
      const mu = Math.round(last.venues[v].input * 1e6);
      if (mu < minMu) minMu = mu;
      if (mu > maxMu) maxMu = mu;
    }
    const cheapV = nowPosted.find((v) => Math.round(last.venues[v].input * 1e6) === minMu);
    const dearV = nowPosted.find((v) => Math.round(last.venues[v].input * 1e6) === maxMu);
    spread_now = {
      day: last.day,
      cheapest: { venue: cheapV, label: labelOf(cheapV), input_usd: last.venues[cheapV].input },
      most_expensive: { venue: dearV, label: labelOf(dearV), input_usd: last.venues[dearV].input },
      pct: round1((maxMu / minMu - 1) * 100),
      venues_listed: nowPosted.length,
    };
  } else {
    const only = nowPosted[0] ?? null;
    spread_now = {
      day: last.day,
      cheapest: only ? { venue: only, label: labelOf(only), input_usd: last.venues[only].input } : null,
      most_expensive: null,
      pct: null,
      venues_listed: nowPosted.length,
      reason: nowPosted.length === 1
        ? `only one posted-list venue (${labelOf(only)}) lists ${found.slug} on the newest stored day (${last.day}): there is no second posted-list price to compare`
        : `no posted-list venue lists ${found.slug} on the newest stored day (${last.day})`,
    };
  }

  const snapshot = {
    ...leaderboardSnapshotBlock(windowSnaps[windowSnaps.length - 1], { origin: base }),
    stored_days_read: all.length,
    stored_days_in_window: windowSnaps.length,
    window_start: firstStored,
    window_end: lastStored,
    fresh_read: false,
  };

  const summary = {
    requested_days: a.days,
    days_clamped: a.clamped,
    window_days: entries.length,
    window_start: first.day,
    window_end: last.day,
    stored_days: storedEntries.length,
    gap_days: entries.length - storedEntries.length,
    days_with_data: withAny.length,
    days_with_posted_list: withPosted.length,
    current_day: last.day,
    current_cheapest_posted_list,
    current_cheapest_including_asks,
    ...(current_reason ? { current_reason } : {}),
    venue_days_cheapest_posted_list: venueDays,
    cheapest_posted_list_change_over_window: change,
    venue_that_changed_cheapest: changedVenue,
    spread_now,
  };

  const q = `model=${encodeURIComponent(found.slug)}&days=${a.days}`;
  return {
    generated_at: generatedAt ?? new Date().toISOString(),
    slug: found.slug,
    model: {
      slug: found.slug,
      name: found.name,
      key: found.key,
      model_page_url: `${base}/m/${encodeURIComponent(found.slug)}`,
      page_url: `${base}/history?${q}`,
      api_url: `${base}/api/history?${q}`,
    },
    params: {
      model: a.model,
      slug: found.slug,
      days: a.days,
      requested_days: a.requested_days,
      clamped: a.clamped,
      days_min: HISTORY_DAYS_MIN,
      days_max: HISTORY_DAYS_MAX,
      days_default: HISTORY_DAYS_DEFAULT,
    },
    days: entries,
    summary,
    snapshot,
    source: {
      stored_data: 'D1 table snapshots — one stored snapshot per UTC day (the same rows GET /api/prices?snapshot=<day> serves)',
      fresh_read: false,
      note: 'computed from the stored day snapshots only: no upstream source was read and no snapshot was written for this answer',
      stored_days_read: all.length,
      stored_days_in_window: windowSnaps.length,
      snapshot_days: windowSnaps.map((s) => s.day),
    },
    pricing_rule: HISTORY_BASIS,
    basis: HISTORY_BASIS,
    note: HISTORY_NOTE,
  };
}

// ── the chart: a code-drawn inline SVG (no library, no external script) ──
// One line per posted-list venue (Venice, OpenRouter, DeepInfra, Surplus) of its INPUT price per 1M
// tokens over the stored days, plus AntSeed's seller ask as a dashed line (never mixed in with the
// posted list prices). Y is a log scale (inference prices span orders of magnitude). A day where a
// venue does not list the model — or a day with no stored snapshot — is a GAP in that line, never a
// point at zero: each contiguous run of days with a price is its own polyline (a single day is a dot).

const CHART_SANS = 'ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif';
const tickUsd = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return '$0';
  const abs = Math.abs(n);
  const d = abs === 0 ? 2 : abs < 0.01 ? 5 : abs < 0.1 ? 4 : abs < 1 ? 3 : abs < 10 ? 2 : abs < 100 ? 1 : 0;
  let s = n.toFixed(d);
  if (s.includes('.')) s = s.replace(/(\.\d\d\d*?)0+$/, '$1');
  return `$${s}`;
};

/** The price-history chart as an inline <svg> (viewBox 640×280, width 100% of its container).
 *  `days` is the historySeries payload's days array. Returns '' when no day in the window lists
 *  the model on any venue (the page then prints its own note). Pure. */
export function historyChartSvg(days, { width = 640, height = 280 } = {}) {
  const list = Array.isArray(days) ? days.filter((d) => d && typeof d.day === 'string' && d.venues && typeof d.venues === 'object') : [];
  if (!list.length) return '';
  const order = [...HISTORY_POSTED_LIST_VENUES, 'antseed'];
  const series = order.map((venue) => ({
    venue,
    color: HISTORY_VENUE_COLORS[venue] ?? '#8fa2b8',
    dashed: venue === 'antseed',
    values: list.map((d) => {
      const v = d.venues[venue];
      return v && v.listed === true && typeof v.input === 'number' && Number.isFinite(v.input) && v.input > 0 ? v.input : null;
    }),
  }));
  const all = series.flatMap((s) => s.values.filter((v) => v !== null));
  if (!all.length) return '';
  const minV = Math.min(...all);
  const maxV = Math.max(...all);
  let lo = minV / 1.6;
  let hi = maxV * 1.6;
  if (!(hi > lo)) { lo = minV / 2; hi = maxV * 2; }
  if (!(hi > lo)) return '';
  const W = width;
  const H = height;
  const padL = 58;
  const padR = 14;
  const padT = 28;
  const padB = 34;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const n = list.length;
  const x = (i) => (n === 1 ? padL + innerW / 2 : padL + (i / (n - 1)) * innerW);
  const logLo = Math.log10(lo);
  const logHi = Math.log10(hi);
  const y = (v) => padT + (1 - (Math.log10(v) - logLo) / (logHi - logLo)) * innerH;
  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(`Posted-list input price per venue for ${n} day${n === 1 ? '' : 's'}, USD per 1M tokens, log scale`)}" font-family="${CHART_SANS}" style="display:block;width:100%;height:auto;max-width:100%">`);
  out.push('<title>Posted-list input price per 1M tokens by UTC day (log scale); AntSeed is a seller ask, dashed</title>');
  out.push(`<text x="${padL}" y="16" fill="#8fa2b8" font-size="10.5">input, $ per 1M tokens · log scale</text>`);
  out.push(`<text x="${W - padR}" y="16" fill="#8fa2b8" font-size="10.5" text-anchor="end">${esc(`${list[0].day} → ${list[n - 1].day}`)}</text>`);
  for (let k = 0; k <= 3; k++) {
    const t = 10 ** (logLo + (k * (logHi - logLo)) / 3);
    const ty = y(t);
    out.push(`<line x1="${padL}" y1="${ty.toFixed(1)}" x2="${W - padR}" y2="${ty.toFixed(1)}" stroke="#8fa2b8" stroke-opacity="0.22" stroke-width="1"/>`);
    out.push(`<text x="${padL - 6}" y="${(ty + 3.5).toFixed(1)}" fill="#8fa2b8" font-size="10" text-anchor="end">${esc(tickUsd(t))}</text>`);
  }
  out.push(`<text x="${x(0).toFixed(1)}" y="${H - 12}" fill="#8fa2b8" font-size="10.5" text-anchor="${n === 1 ? 'middle' : 'start'}">${esc(list[0].day)}</text>`);
  if (n >= 3) {
    const mid = Math.floor((n - 1) / 2);
    out.push(`<text x="${x(mid).toFixed(1)}" y="${H - 12}" fill="#8fa2b8" font-size="10.5" text-anchor="middle">${esc(list[mid].day)}</text>`);
  }
  if (n >= 2) out.push(`<text x="${x(n - 1).toFixed(1)}" y="${H - 12}" fill="#8fa2b8" font-size="10.5" text-anchor="end">${esc(list[n - 1].day)}</text>`);
  for (const s of series) {
    let run = [];
    const flush = () => {
      if (run.length > 1) {
        out.push(`<polyline fill="none" stroke="${s.color}" stroke-width="${s.dashed ? 2 : 2.5}"${s.dashed ? ' stroke-dasharray="5 4"' : ''} stroke-linejoin="round" stroke-linecap="round" points="${run.join(' ')}"/>`);
      } else if (run.length === 1) {
        const [px, py] = run[0].split(',');
        out.push(`<circle cx="${px}" cy="${py}" r="2.6" fill="${s.color}"/>`);
      }
      run = [];
    };
    for (let i = 0; i < n; i++) {
      const v = s.values[i];
      if (v === null) { flush(); continue; }
      run.push(`${x(i).toFixed(1)},${y(v).toFixed(1)}`);
    }
    flush();
  }
  out.push('</svg>');
  return out.join('');
}

// ── the page: GET /history?model=<slug>&days=N (mobile-first, server-rendered, no script) ──
const HISTORY_CSS = `<style>
.hs-lines{margin:6px 0 4px;padding-left:18px;font-size:14px;line-height:1.55}
.hs-lines li{margin:4px 0}
.hs-window{font-size:12.5px;color:var(--dim);margin:8px 0 0;line-height:1.5}
.hs-pick{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0 0}
.hs-pick a{font-size:12px;padding:3px 9px;border:1px solid var(--line);border-radius:999px;color:var(--dim)}
.hs-pick a.on{color:var(--txt);border-color:var(--line2);font-weight:600}
.hs-chart svg{display:block;width:100%;height:auto}
.hs-legend{list-style:none;display:flex;flex-wrap:wrap;gap:10px;margin:8px 0 0;padding:0;font-size:12px;color:var(--dim)}
.hs-legend li{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.hs-legend i{display:inline-block;width:16px;height:3px;border-radius:2px}
.hs-legend i.ask{background:repeating-linear-gradient(90deg,#22c55e 0 5px,transparent 5px 8px)}
.hs-table td,.hs-table th{font-variant-numeric:tabular-nums;white-space:nowrap}
.hs-num{font-family:var(--mono);font-size:12px;text-align:right}
.hs-miss{color:var(--dim2)}
.hs-cheap{background:color-mix(in srgb,var(--accent) 14%,transparent);font-weight:650}
.hs-ask{background:color-mix(in srgb,var(--warn) 10%,transparent)}
.hs-gap td{opacity:.72}
.hs-days{padding-left:18px;margin:4px 0 0;font-size:13px;line-height:1.6}
</style>`;

const usdOr = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : p1m(Number(v)));
const venueName = (v) => HISTORY_VENUE_LABELS[v] ?? String(v ?? '');
const changeWord = (pct) => (pct > 0 ? 'rose' : pct < 0 ? 'fell' : 'was unchanged');

/** GET /history — mobile-first, self-contained (no script, no fetch): the plain-words summary, the
 *  code-drawn inline SVG chart of posted-list input price per venue (log scale, missing days are
 *  gaps), the table of the days inside an overflow-x:auto box, the pricing rule, a days picker and
 *  the links back to /m/<slug>, /cost, /finding, /mcp and the home page. `payload` is the
 *  historySeries payload or null; `error` is an { error, status } object or a string: an error
 *  renders the unavailable panel, never a table of zeros. */
export function historyPageHtml({ payload = null, error = null, origin = '', fetchedAt = null } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const errStr = error ? String(error.error ?? error) : (payload && payload.error ? String(payload.error) : (!payload ? 'no history payload on this read' : null));
  const when = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 16) : '—');
  const head = `<header class="pagehead">
  <h1>Price history, <em>day by day.</em></h1>
  <p class="sub">One named model's posted list price on Venice, OpenRouter, DeepInfra and Surplus over the board's stored day snapshots, with AntSeed's seller ask kept apart — the series behind the day's finding. No fresh read: every number is a stored day, the same rows <a href="/api/prices?snapshot=" class="mono">/api/prices?snapshot=&lt;day&gt;</a> serves.</p>
</header>`;

  if (errStr) {
    const body = `<main class="wrap">${head}
<section class="panel" id="unavailable">
  <p><span class="pill bad">unavailable</span> <span class="tiny muted">${esc(errStr)} — a price history with no stored snapshot is unavailable, never a table of zeros.</span></p>
  <p class="tiny muted">Links: <a href="/">the price board</a> · <a href="/finding">the day's finding</a> · <a href="/mcp">/mcp</a> · <a href="/api-docs">/api-docs</a></p>
</section></main>`;
    return pageShell({
      title: 'Price history — unavailable — inference price board',
      description: 'The stored-day price history of one named model across Venice, OpenRouter, AntSeed, DeepInfra and Surplus.',
      active: '',
      trail: [{ label: 'History' }],
      fetchedAt,
      body,
      head: HISTORY_CSS,
      noSearchScript: true,
    });
  }

  const p = payload;
  const s = p.summary;
  const slug = p.model.slug;
  const name = p.model.name ?? slug;
  const nDays = p.params.days;
  const q = `model=${encodeURIComponent(slug)}&days=${nDays}`;
  const cpl = s.current_cheapest_posted_list;
  const cia = s.current_cheapest_including_asks;
  const counts = Object.entries(s.venue_days_cheapest_posted_list ?? {})
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || HISTORY_POSTED_LIST_VENUES.indexOf(a[0]) - HISTORY_POSTED_LIST_VENUES.indexOf(b[0]));
  const topCount = counts.length ? counts[0][1] : 0;
  const topVenues = counts.filter(([, n]) => n === topCount).map(([v]) => venueName(v));
  const m = s.days_with_posted_list;

  const lineCurrent = cpl
    ? `cheapest posted list: <b>${esc(venueName(cpl.venue))}</b> ${esc(usdOr(cpl.input))} in / ${esc(usdOr(cpl.output))} out on ${esc(cpl.day)}${cpl.tied ? ` (tied with ${esc(cpl.tied_with.map(venueName).join(', '))})` : ''}`
    : `cheapest posted list: not listed on the newest stored day (${esc(s.current_day)})${s.current_reason ? ` — ${esc(s.current_reason)}` : ''}`;
  const lineAsks = cia
    ? `cheapest including asks: <b>${esc(venueName(cia.venue))}</b> ${esc(usdOr(cia.input))} in / ${esc(usdOr(cia.output))} out${cia.kind === 'ask' ? ' — AntSeed is one seller\'s ask, not a posted list price' : ''}`
    : null;
  const lineDays = counts.length
    ? `${esc(topVenues.join(' and '))} ${topVenues.length > 1 ? 'were' : 'was'} the cheapest posted list on <b>${topCount}</b> of ${m} stored day${m === 1 ? '' : 's'}${counts.length > 1 ? ` (${counts.map(([v, n]) => `${esc(venueName(v))} ${n}`).join(', ')})` : ''}`
    : 'no stored day in the window lists the model on a posted-list venue';
  const ch = s.cheapest_posted_list_change_over_window;
  const lineChange = ch.pct === null
    ? `change over the window: ${esc(ch.reason)}`
    : (ch.pct === 0
      ? `cheapest posted list was unchanged over the window: ${esc(usdOr(ch.from_input_usd))} on ${esc(ch.from_day)} (${esc(venueName(ch.from_venue))}) and ${esc(usdOr(ch.to_input_usd))} on ${esc(ch.to_day)} (${esc(venueName(ch.to_venue))})`
      : `cheapest posted list ${changeWord(ch.pct)} <b>${Math.abs(ch.pct)}%</b> over the window: ${esc(usdOr(ch.from_input_usd))} on ${esc(ch.from_day)} (${esc(venueName(ch.from_venue))}) to ${esc(usdOr(ch.to_input_usd))} on ${esc(ch.to_day)} (${esc(venueName(ch.to_venue))})`);
  const vc = s.venue_that_changed_cheapest;
  const lineVenueChange = vc.day
    ? `the cheapest posted-list venue last changed on <b>${esc(vc.day)}</b>: ${esc(venueName(vc.from_venue))} → ${esc(venueName(vc.to_venue))} (from ${esc(vc.from_day)}, ${esc(usdOr(vc.from_input_usd))} → ${esc(usdOr(vc.to_input_usd))})`
    : `cheapest posted-list venue change: ${esc(vc.reason)}`;
  const sp = s.spread_now;
  const lineSpread = sp.pct === null
    ? `spread now: ${esc(sp.reason)}`
    : `spread now: ${esc(venueName(sp.most_expensive.venue))} at ${esc(usdOr(sp.most_expensive.input_usd))} in is <b>${sp.pct}%</b> above the cheapest posted list (${esc(venueName(sp.cheapest.venue))} at ${esc(usdOr(sp.cheapest.input_usd))})`;
  const lineWindow = `${s.window_days} day${s.window_days === 1 ? '' : 's'} in the window (${esc(s.window_start)} → ${esc(s.window_end)}): ${s.stored_days} stored day snapshot${s.stored_days === 1 ? '' : 's'}${s.gap_days ? `, ${s.gap_days} day${s.gap_days === 1 ? '' : 's'} with no snapshot stored` : ''}; the model is listed on ${s.days_with_data} of them, on a posted-list venue on ${s.days_with_posted_list}`;

  const svg = historyChartSvg(p.days);
  const legend = `<ul class="hs-legend" id="history-legend">${[...HISTORY_POSTED_LIST_VENUES, 'antseed'].map((v) => `<li><i${v === 'antseed' ? ' class="ask"' : ` style="background:${HISTORY_VENUE_COLORS[v]}"`}></i>${esc(venueName(v))}${v === 'antseed' ? ' (ask)' : ''}</li>`).join('')}</ul>`;

  const cell = (d, v) => {
    const x = d.venues[v];
    if (!x || !x.listed) return `<td class="hs-num hs-miss" title="${esc(x?.missing_reason ?? HISTORY_MISSING.not_listed)}">—</td>`;
    const cls = [v === 'antseed' ? 'hs-ask' : '', d.cheapest_posted_list && d.cheapest_posted_list.venues.includes(v) ? 'hs-cheap' : ''].filter(Boolean).join(' ');
    return `<td class="hs-num${cls ? ` ${cls}` : ''}">${esc(usdOr(x.input))} / ${esc(usdOr(x.output))}</td>`;
  };
  const rows = p.days.map((d) => {
    const cheap = d.cheapest_posted_list
      ? `${esc(venueName(d.cheapest_posted_list.venue))}${d.cheapest_posted_list.tied ? ' (tie)' : ''}`
      : '—';
    const cov = !d.stored ? 'no snapshot' : (d.missing_reason ? 'not listed' : d.coverage);
    return `<tr${d.stored ? '' : ' class="hs-gap"'}><td class="left mono">${esc(d.day)}</td><td class="left tiny">${esc(cov)}</td>${HISTORY_VENUES.map((v) => cell(d, v)).join('')}<td class="left tiny">${cheap}</td></tr>`;
  }).join('\n');

  const pick = [7, 14, 30, 60, 90].map((n) => `<a href="/history?model=${encodeURIComponent(slug)}&days=${n}"${n === nDays ? ' class="on" aria-current="true"' : ''}>${n}d</a>`).join('');
  const blob = JSON.stringify({ slug: p.slug, params: p.params, summary: p.summary, snapshot: p.snapshot, days: p.days.length }).replace(/</g, '\\u003c');

  const body = `<main class="wrap">
${head}
<section class="panel" id="history-summary">
  <h2 style="margin-top:0">${esc(name)} <span class="tiny muted">— ${esc(slug)} · ${esc(String(s.window_days))} days, ${esc(String(s.stored_days))} stored</span></h2>
  <ul class="hs-lines" id="history-lines">
    <li>${lineCurrent}</li>
    ${lineAsks ? `<li>${lineAsks}</li>` : ''}
    <li>${lineDays}</li>
    <li>${lineChange}</li>
    <li>${lineVenueChange}</li>
    <li>${lineSpread}</li>
  </ul>
  <p class="hs-window" id="history-window">${lineWindow}</p>
  <p class="tiny muted" style="margin:8px 0 0">Read at ${esc(when(p.snapshot?.read_at ?? fetchedAt))} UTC from the stored day snapshots · snapshot <a href="/api/prices?snapshot=${esc(p.snapshot.day)}${p.snapshot.read_at ? `&amp;read_at=${encodeURIComponent(p.snapshot.read_at)}` : ''}" class="mono">/api/prices?snapshot=${esc(p.snapshot.day)}</a> · JSON <a href="/api/history?${esc(q)}" class="mono" id="history-api-link">/api/history?${esc(q)}</a> · MCP tool <span class="mono">price_history</span> on <a href="/mcp">/mcp</a></p>
  <div class="hs-pick" id="history-days-pick">days: ${pick}</div>
</section>
<section class="panel hs-chart" id="history-chart">
  <h2 style="margin-top:0">Posted-list input price by stored day <span class="tiny muted">— $ per 1M tokens, log scale, missing days are gaps</span></h2>
  ${svg || '<p class="tiny muted">No posted-list price for this model on any stored day in the window, so there is no line to draw.</p>'}
  ${legend}
  <p class="tiny muted">Each solid line is one posted-list venue's input price; the dashed line is AntSeed's seller ask, kept apart from posted list prices. A day where a venue does not list the model (or a day with no stored snapshot) breaks the line — it is never drawn at zero.</p>
</section>
<section class="panel" id="history-days">
  <h2 style="margin-top:0">The days <span class="tiny muted">— input / output, $ per 1M tokens</span></h2>
  <div class="scroll"><table class="hs-table" id="history-table">
    <thead><tr><th class="left">day</th><th class="left">cov.</th>${HISTORY_VENUES.map((v) => `<th class="left">${esc(venueName(v))}${v === 'antseed' ? ' <span class="tiny muted">ask</span>' : ''}</th>`).join('')}<th class="left">cheapest posted list</th></tr></thead>
    <tbody>
${rows}
    </tbody>
  </table></div>
  <p class="tiny muted">A dash is a venue that does not list the model that day, a free listing, or a day with no stored snapshot — never $0. AntSeed is one seller's ask, never a posted list price. The cheapest posted list excludes AntSeed; the cheapest including asks (in the JSON) includes it.</p>
</section>
<section class="panel" id="history-rule">
  <h2 style="margin-top:0">How this is computed</h2>
  <p class="tiny muted">${esc(HISTORY_BASIS.prices)}.</p>
  <p class="tiny muted">${esc(HISTORY_BASIS.spot_ask)}. ${esc(HISTORY_BASIS.missing)}.</p>
  <p class="tiny muted">${esc(HISTORY_BASIS.coverage)}. ${esc(HISTORY_BASIS.window)}.</p>
  <p class="tiny muted">${esc(HISTORY_BASIS.change)}. ${esc(HISTORY_BASIS.venue_change)}. ${esc(HISTORY_BASIS.spread_now)}.</p>
  <p class="tiny muted">Source: ${esc(HISTORY_BASIS.source)}.</p>
  <p class="tiny muted">Links: model page <a href="/m/${encodeURIComponent(slug)}" class="mono">/m/${esc(slug)}</a> · <a href="/cost?model=${encodeURIComponent(slug)}">what it costs to run</a> · <a href="/finding">the day's finding</a> · <a href="/mcp">/mcp</a> · <a href="/leaderboard">the venue leaderboard</a> · <a href="/">the price board</a> · <a href="/api-docs">/api-docs</a></p>
</section>
</main>
<script type="application/json" id="history-data">${blob}</script>`;

  return pageShell({
    title: `Price history of ${name} — posted list by stored day — inference price board`,
    description: `One named model's price day by day across Venice, OpenRouter, AntSeed, DeepInfra and Surplus, from the board's stored day snapshots: the cheapest posted list per day, the change over the window, the day the cheapest venue last changed and the spread now.`,
    active: '',
    trail: [{ label: 'History' }],
    fetchedAt: p.snapshot?.read_at ?? fetchedAt,
    body,
    head: HISTORY_CSS,
    noSearchScript: true,
  });
}

export const _internals = { round6, round1, labelOf, numArg, lowestVenue, sameSet, tickUsd, usdOr, changeWord };
