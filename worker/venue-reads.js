// worker/venue-reads.js — v48: per-venue read metadata for the stored day snapshots.
//
// Asked on Farcaster: a consumer reading /api/finding wants to see WHEN each venue's numbers were
// last actually fetched, and to be warned when a venue's priced rows today are carried from an
// older read instead of a fresh read of the snapshot day.
//
// This module is pure (no I/O):
//   SNAPSHOT_VENUE_READ_KEYS  the five venues: venice, openrouter, antseed, deepinfra, surplus
//   isoUtcDay(iso)            UTC calendar day (YYYY-MM-DD) of an ISO timestamp, null if unreadable
//   venueReadsFromBoard(board, day)
//                             the snapshot's `venue_reads` metadata built from the board payload's
//                             read_at_by_source / stale_by_source (or a board that already carries
//                             venue_reads): per venue {read_at, read_date, stale, carried,
//                             carried_from_day, last_fresh_day}. A venue with no recorded read has
//                             read_at null, never a made-up date. Returns null when the board
//                             carries no read metadata at all, so the snapshot shape is unchanged
//                             for boards without it.
//   venueReadInfo(snap, venue, day, {refAt})
//                             what a STORED snapshot records about a venue's read: read_at,
//                             read_date, age_days (at the snapshot's own reference time), fresh,
//                             stale, carried, carried_from_day, last_fresh_day, read_source.
//
// The evidence order in venueReadInfo (never invented):
//   1. snap.venue_reads[venue]            (v48 snapshot metadata; a bare ISO string = read_at)
//   2. snap.read_at_by_source[<key>]      (board-style per-source read) + snap.stale_by_source
//   3. snap.fetched_at                    (the snapshot's own read time — the day's whole read)
//   4. nothing recorded                   (read_at null, read_source 'unrecorded', fresh/stale null)
//
// A venue's read is CARRIED when its read_date is older than the snapshot day or the metadata marks
// it carried; STALE when the metadata flags the source stale. fresh = read on the snapshot day and
// neither stale nor carried. age_days = days between the read and the snapshot's own reference
// time (fetched_at, else the snapshot day's end), clamped >= 0, rounded to 2 decimals.

export const SNAPSHOT_VENUE_READ_KEYS = ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus'];

/** board read_at_by_source / stale_by_source keys behind each venue. */
const BOARD_READ_KEYS = {
  venice: ['venice'],
  openrouter: ['openrouter'],
  antseed: ['antseed'],
  deepinfra: ['deepinfra'],
  surplus: ['surplus_prices', 'surplus_markets', 'surplus'],
};

/** UTC calendar day (YYYY-MM-DD) of an ISO timestamp; null when unreadable. Pure. */
export function isoUtcDay(iso) {
  const ms = Date.parse(iso ?? '');
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

const isoMs = (iso) => {
  const ms = Date.parse(iso ?? '');
  return Number.isFinite(ms) ? ms : null;
};
const round2 = (n) => Math.round(n * 100) / 100;
const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

/** v48: the per-venue read metadata a stored snapshot records — each venue's own read time
 *  (read_at), its UTC read date (read_date), whether the source was flagged stale
 *  (stale_by_source) or carried a last-good read, and the snapshot day it was last freshly read.
 *  Read from the board payload's read_at_by_source / stale_by_source (or a board that already
 *  carries venue_reads). A venue with no recorded read is null for read_at / read_date, never a
 *  made-up date. Returns null when the board carries no read metadata at all, so older boards
 *  produce exactly the snapshot shape they did before (no new key).
 *
 *  Mapping of the board's read_at_by_source keys to the five venues: surplus -> surplus_prices
 *  (falling back to surplus_markets / surplus) — the posted-list price the finding and the
 *  leaderboard read (snapshot key p). */
export function venueReadsFromBoard(board, day) {
  const b = board && typeof board === 'object' ? board : null;
  if (!b) return null;
  const hasVenueReads = b.venue_reads && typeof b.venue_reads === 'object';
  const hasBySource = b.read_at_by_source && typeof b.read_at_by_source === 'object';
  const hasStale = b.stale_by_source && typeof b.stale_by_source === 'object';
  if (!hasVenueReads && !hasBySource && !hasStale) return null;
  const bySrc = hasBySource ? b.read_at_by_source : {};
  const staleSrc = hasStale ? b.stale_by_source : {};
  const pickStr = (...vals) => {
    for (const v of vals) {
      if (typeof v === 'string' && v) return v;
      if (v && typeof v === 'object' && typeof v.read_at === 'string' && v.read_at) return v.read_at;
    }
    return null;
  };
  const pickStale = (...vals) => {
    let seen = false;
    for (const v of vals) {
      if (typeof v === 'boolean') { seen = true; if (v) return true; }
      else if (v && typeof v === 'object' && typeof v.stale === 'boolean') { seen = true; if (v.stale) return true; }
    }
    return seen ? false : null;
  };
  const dayStr = day ? String(day) : null;
  const out = {};
  for (const venue of SNAPSHOT_VENUE_READ_KEYS) {
    const vr = hasVenueReads ? b.venue_reads[venue] : undefined;
    let readAt = null;
    let explicitStale = null;
    let explicitCarried = null;
    let explicitCarriedFrom = null;
    if (hasVenueReads) {
      if (typeof vr === 'string') readAt = vr || null;
      else if (vr && typeof vr === 'object') {
        readAt = typeof vr.read_at === 'string' && vr.read_at ? vr.read_at : null;
        if (typeof vr.stale === 'boolean') explicitStale = vr.stale;
        if (typeof vr.carried === 'boolean') explicitCarried = vr.carried;
        if (isDay(vr.carried_from_day)) explicitCarriedFrom = vr.carried_from_day;
      }
    }
    let chosenKey = null;
    if (hasBySource) {
      const keys = BOARD_READ_KEYS[venue] ?? [venue];
      for (const k of keys) {
        const str = pickStr(bySrc[k]);
        if (str) { readAt = str; chosenKey = k; break; }
      }
    }
    let stale = explicitStale;
    if (stale === null && hasStale) {
      // the stale flag belongs to the read that supplied this venue's time (so a stale
      // surplus_markets spot read never marks the posted-list surplus_prices read stale)
      const keys = chosenKey ? [chosenKey] : (BOARD_READ_KEYS[venue] ?? [venue]);
      for (const k of keys) {
        const flag = pickStale(staleSrc[k]);
        if (flag !== null) { stale = flag; break; }
      }
    }
    const readDate = readAt ? isoUtcDay(readAt) : null;
    const older = readDate !== null && dayStr !== null && readDate < dayStr;
    const carried = explicitCarried === true || older;
    const carriedFromDay = carried ? (explicitCarriedFrom ?? (older ? readDate : null)) : null;
    out[venue] = {
      read_at: readAt,
      read_date: readDate,
      stale: stale === true,
      carried,
      carried_from_day: carriedFromDay,
      last_fresh_day: carried ? carriedFromDay : readDate,
    };
  }
  return out;
}

/** v48: what a STORED snapshot records about when a venue's numbers were actually fetched. Pure.
 *  Returns { venue, snapshot_day, read_at, read_date, age_days, age_at, fresh, stale, carried,
 *  carried_from_day, last_fresh_day, read_source }.
 *
 *  fresh: true = read on the snapshot day and neither flagged stale nor carried; false = carried
 *         (read_date older than the snapshot day, or marked carried) or flagged stale; null = no
 *         read recorded (never assumed fresh).
 *  stale: the snapshot metadata's own stale flag for the venue (true / false / null).
 *  carried: true = read_date older than the snapshot day or the metadata marks it carried;
 *           false = a read is recorded on/after the snapshot day and not marked carried; null unknown.
 *  age_days: days between the venue's read and the snapshot's reference time (refAt / fetched_at,
 *            else the snapshot day's end), clamped >= 0, 2 decimals; null when no read time.
 *  last_fresh_day: UTC day of the read that supplied these rows — the snapshot day the venue was
 *            last freshly read (equals the snapshot day when fresh, an older day when carried).
 *  read_source: 'snapshot_venue_reads' | 'snapshot_read_at_by_source' | 'snapshot_fetched_at' |
 *            'unrecorded'. */
export function venueReadInfo(snap, venue, day, { refAt = null } = {}) {
  const s = snap && typeof snap === 'object' ? snap : null;
  const dayStr = day ? String(day) : null;
  let readAt = null;
  let readDate = null;
  let staleFlag = null;
  let carriedFlag = null;
  let carriedFrom = null;
  let explicitLastFresh = null;
  let source = 'unrecorded';

  const vr = s && s.venue_reads && typeof s.venue_reads === 'object' ? s.venue_reads[venue] : undefined;
  if (vr !== undefined && vr !== null) {
    source = 'snapshot_venue_reads';
    if (typeof vr === 'string') readAt = vr || null;
    else if (typeof vr === 'object') {
      if (typeof vr.read_at === 'string' && vr.read_at) readAt = vr.read_at;
      if (isDay(vr.read_date)) readDate = vr.read_date;
      if (typeof vr.stale === 'boolean') staleFlag = vr.stale;
      if (typeof vr.carried === 'boolean') carriedFlag = vr.carried;
      if (isDay(vr.carried_from_day)) carriedFrom = vr.carried_from_day;
      if (isDay(vr.last_fresh_day)) explicitLastFresh = vr.last_fresh_day;
    }
  } else if (s && s.read_at_by_source && typeof s.read_at_by_source === 'object') {
    const keys = BOARD_READ_KEYS[venue] ?? [venue];
    let chosenKey = null;
    for (const k of keys) {
      const v = s.read_at_by_source[k];
      const str = typeof v === 'string' && v ? v : (v && typeof v === 'object' && typeof v.read_at === 'string' && v.read_at ? v.read_at : null);
      if (str) { readAt = str; chosenKey = k; source = 'snapshot_read_at_by_source'; break; }
    }
    if (source === 'snapshot_read_at_by_source' && s.stale_by_source && typeof s.stale_by_source === 'object') {
      // the stale flag belongs to the read that supplied this venue's time: a stale
      // surplus_markets spot read never marks the posted-list surplus_prices read stale
      const staleKeys = chosenKey ? [chosenKey] : keys;
      for (const k of staleKeys) {
        const sv = s.stale_by_source[k];
        const flag = typeof sv === 'boolean' ? sv : (sv && typeof sv === 'object' && typeof sv.stale === 'boolean' ? sv.stale : null);
        if (flag !== null) { staleFlag = flag; break; }
      }
    }
  }
  if (source === 'unrecorded' && s && typeof s.fetched_at === 'string' && s.fetched_at) {
    readAt = s.fetched_at;
    source = 'snapshot_fetched_at';
  }

  if (readDate === null && readAt) readDate = isoUtcDay(readAt);
  if (readDate === null && explicitLastFresh) readDate = explicitLastFresh;

  const sameDay = readDate !== null && dayStr !== null && readDate === dayStr;
  const older = readDate !== null && dayStr !== null && readDate < dayStr;
  const carried = carriedFlag === true || older
    ? true
    : (carriedFlag === false || sameDay || (readDate !== null && dayStr !== null && readDate > dayStr)
      ? false
      : null);
  const stale = staleFlag === true ? true : (staleFlag === false ? false : null);
  let fresh = null;
  if (carried === true || stale === true) fresh = false;
  else if (sameDay && carried === false) fresh = true;
  else if (readDate !== null) fresh = false;

  const carriedFromDay = carried === true ? (carriedFrom ?? (older ? readDate : null)) : null;
  const lastFreshDay = carried === true
    ? (explicitLastFresh ?? carriedFromDay ?? readDate ?? null)
    : (readDate ?? explicitLastFresh ?? null);

  const refIso = refAt && isoMs(refAt) !== null
    ? refAt
    : (s && typeof s.fetched_at === 'string' && isoMs(s.fetched_at) !== null
      ? s.fetched_at
      : (s && typeof s.read_at === 'string' && isoMs(s.read_at) !== null ? s.read_at : null));
  const ageAt = refIso ?? (dayStr ? `${dayStr}T23:59:59.999Z` : null);
  const readMs = isoMs(readAt);
  const refMs = isoMs(ageAt);
  const age_days = readMs !== null && refMs !== null ? round2(Math.max(0, (refMs - readMs) / 86400000)) : null;

  return {
    venue,
    snapshot_day: dayStr,
    read_at: readAt,
    read_date: readDate,
    age_days,
    age_at: ageAt,
    fresh,
    stale,
    carried: carried === true ? true : (carried === false ? false : null),
    carried_from_day: carriedFromDay,
    last_fresh_day: lastFreshDay,
    read_source: source,
  };
}
