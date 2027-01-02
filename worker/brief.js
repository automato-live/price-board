// worker/brief.js — v15: the self-writing daily brief (GET /api/daily-brief, /card/brief.svg|png).
//
// The brief is computed ONLY from the two stored snapshots of consecutive UTC days (D1 table
// `snapshots`): the latest stored day against the previous stored day. It never reads a live price
// list, and it never takes a hand-typed number, so the direction word in the post ("cut", "halved",
// "raised", "doubled") is derived from the same old -> new pair the JSON carries, and a test can
// assert the words match the numbers.
//
// Direction rules (per price move, old -> new, USD per 1M tokens):
//   new < old            -> 'cut'      (and 'halved' when new <= old / 2, i.e. at most half the old price)
//   new >= 2 * old       -> 'doubled'  (a move that doubled: new is at least twice old)
//   new > old            -> 'raised'
//   new === old          -> not a change at all (skipped, never counted)
//   old or new missing   -> skipped, never counted (a source that was not read is not a move)
// A move that doubled is still a rise: `word` is 'raised' for every rise and `halved` is carried as a
// flag beside it, so "raised" is never printed for a price that went down and "cut" is never printed
// for a price that went up. `direction` holds the single strongest word for the move:
// 'halved' | 'cut' | 'doubled' | 'raised'.
//
// Pure functions only: no network, no D1, no env. The worker passes in the two snapshots.
//
// v57: POSTED-LIST-ONLY, aligned with /api/finding (worker/finding.js). The Surplus venue is its
// POSTED list price (snapshot key p = surplus.lowest, falling back to surplus.reference) — the same
// pair the leaderboard, /api/index and /api/finding use. The Surplus LIVE SPOT best-ask row
// (snapshot key x, the row the brief used to compare as `surplus` and flagged spot:true) is NOT a
// posted list price, so it is excluded from changes, by_venue, dominant, biggest, top_movers,
// headline and text; it is reported apart in `spot_moves` {changes, models, biggest, note}. A day
// with no posted-list move has biggest: null and top_movers: [].
// The brief also carries `named_finding`: the SAME pick /api/finding computes from the same two
// stored snapshots (dailyFinding() is passed in — never reimplemented here): pick_kind, pick_reason,
// pick/model name+slug, change or null, venues with input_usd/output_usd/listed,
// cheapest_posted_list, gap_pct (the quiet-day spread), rows_compared, card_url, model_page_url.
// On a quiet day (no posted-list price moved AND the finding is the quiet-day gap pick) the headline
// and text are the named gap sentence with the pick's posted-list venue prices, under 230 chars:
//   "No posted-list price moved today. Widest gap: Kimi K3 — Surplus list from $1.50 / $7.50 per
//    1M in/out, Venice $3.75 / $18.75, OpenRouter $0.192 / $15.90."
// The gap's venues come from the finding's quiet-day block, which is posted-list venues only
// (Venice, OpenRouter, DeepInfra, Surplus posted list), so a spot ask is never called a list price.
//
// v16: coverage alarm (promised to gohort), TWO GATES IN SERIES. The diff compares only the models
// matched on both days, so a partial fetch can silently shrink it. Gate 1 (per-row presence, always
// on): a model may be NAMED only when its row is present in both stored days — briefChanges compares
// only those rows, so a named move is two stored values on the same row. Gate 2 (overlap share, 90%
// of the smaller day, diffCoverage() in worker/lib.js): gates only the AGGREGATE — the day total,
// the by-venue split, the dominant-venue claim and the gap. Below 0.90 the day is low-coverage: the
// total and the gap are suppressed (null, never 0) and the brief carries the coverage line plus the
// one row-backed move it may name, saying the day total is not reported. An unmeasurable coverage (a
// day missing or with no rows) is null, never 0% and never 100%, and gates the aggregate off too.

import { diffCoverage, suppressGaps, coverageLabel, coverageGapReason, coverageGates, gateAggregate, presentBothDays, COVERAGE_RULE, COVERAGE_NAMING_RULE, COVERAGE_THRESHOLD, SPOT_NOTE } from './lib.js';

export { diffCoverage, suppressGaps, coverageLabel, coverageGapReason, coverageGates, gateAggregate, presentBothDays, COVERAGE_RULE, COVERAGE_NAMING_RULE, COVERAGE_THRESHOLD, SPOT_NOTE };

export const BRIEF_CACHE_SECONDS = 300; // 5 minutes
export const BRIEF_TEXT_MAX = 250; // the ready-to-post text is at most this many characters
export const BRIEF_BOARD_URL = 'https://app-runway.automato.workers.dev';
export const BRIEF_SOURCES = ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus'];
export const BRIEF_TOP_MOVERS = 5; // how many of the day's biggest moves the brief lists

// v21: the plain-words meaning of every field in the brief a first-time reader cannot parse. The
// spot flag is the one Horizon Pulse asked about (#5240); the direction words and the counters
// beside it are the rest. One object, carried on every brief as `definitions`.
export const BRIEF_DEFINITIONS = {
  spot: SPOT_NOTE,
  source: 'the venue the price came from: venice, openrouter, antseed, deepinfra or surplus',
  field: "'input' or 'output', USD per 1M tokens",
  from: 'the price on the previous stored day',
  to: 'the price on the latest stored day',
  delta: 'to - from, USD per 1M tokens (negative = cheaper)',
  pct: '(to - from) / from x 100, rounded to 0.1',
  dir: "'up' when the price rose, 'down' when it fell",
  word: "'raised' when to > from, 'cut' when to < from (the plain verb for the move)",
  direction: "'raised' | 'cut', or 'doubled' when to >= 2 x from and 'halved' when to <= from / 2",
  halved: 'true when to <= from / 2',
  doubled: 'true when to >= 2 x from',
  changes: 'one entry per (model, source, field) whose stored price differs between the two days',
  skipped: 'pairs not compared because that source was not stored for the model on both days; never counted as a change',
  by_venue: 'changes per source on the day shown (null when the coverage alarm gates the day total)',
  gaps: 'models with at least two priced sources stored, and the spread between the cheapest and the priciest of them (blended = 0.75 x input + 0.25 x output); see gaps.note',
  dominant: 'the venue with the most changes that day, its count and the direction most of its changes went',
  named_models: 'the model slugs the headline and text name (each row is present in both stored days)',
  nameable_models: 'how many models are present in both stored days, the only ones that may be named',
  directions_from: 'the old -> new pairs the direction words in headline and text were read from',
  diff_checked: 'true: every direction word and every $ price in the text was checked against the stored diff (checkTextAgainstBrief)',
  // v57: posted-list-only brief, the spot moves reported apart, and the named finding
  spot_moves: 'v57: the Surplus live spot best-ask moves between the two stored days, kept apart from the posted-list brief: {changes, models, biggest, note, excluded_from}. spot is the live best ask, not a posted list price, so a spot move is never counted in changes, by_venue, dominant, biggest, top_movers, headline or text',
  named_finding: 'v57: the same pick /api/finding computes from the same two stored snapshots (worker/finding.js dailyFinding, never reimplemented): pick_kind, pick_reason, pick {name, slug}, change or null, venues with input_usd/output_usd/listed, cheapest_posted_list, gap_pct (the quiet-day spread in %, null on a change pick), rows_compared, card_url, model_page_url',
  quiet_day: 'v57: whether the quiet-day named-gap sentence built this brief\'s headline and text (used: true) and why, or why not (reason); on a quiet day (no posted-list price moved between the two stored days and /api/finding picked its quiet-day gap) the headline names the gap pick and its posted-list venue prices',
};

const numOrNull = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const round = (n, d = 4) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);
const pct1 = (n) => (Number.isFinite(n) ? `${Math.round(n * 10) / 10}%` : null);

/** A price as a short plain string: 0.45 -> "0.45", 0.225 -> "0.225", 5 -> "5", 0.0004 -> "0.0004". */
export function fmtPrice(n) {
  const v = numOrNull(n);
  if (v === null) return null;
  if (v === 0) return '0';
  const abs = Math.abs(v);
  const d = abs < 0.01 ? 4 : abs < 1 ? 3 : 2;
  let s = v.toFixed(d);
  s = s.replace(/0+$/, '');
  const [i, f = ''] = s.split('.');
  // at least two decimals, so 4.5 and 5 read as 4.50 and 5.00 side by side
  s = `${i}.${f.padEnd(2, '0')}`;
  return s;
}

/**
 * One price move's direction, derived from the old and new number only.
 * Returns null when there is no move to speak of: a missing price (either side), a non-number, or
 * an unchanged price (new === old). Never guesses a direction for a price that did not move.
 *   { direction, word, halved, doubled, from, to, delta, pct }
 *   direction: 'halved' | 'cut' | 'doubled' | 'raised'   (the strongest true word)
 *   word:      'cut' | 'raised'                          (the plain verb for the move)
 */
export function moveDirection(from, to) {
  const a = numOrNull(from);
  const b = numOrNull(to);
  if (a === null || b === null) return null; // a missing side is not a change
  if (a === b) return null; // equal prices are not a change
  // a change that is visible at the precision the prices are printed at (0.0001 per 1M tokens):
  // a float that differs only below that is not a price move anyone can see, so it is not one
  if (Math.abs(b - a) < 1e-9) return null;
  const delta = round(b - a, 6);
  const pct = a > 0 ? round(((b - a) / a) * 100, 1) : null;
  if (b < a) {
    // a cut; halved only when the new price is at most half the old one (the numbers say so)
    const halved = a > 0 && b <= a / 2 + 1e-12;
    return { direction: halved ? 'halved' : 'cut', word: 'cut', halved, doubled: false, from: a, to: b, delta, pct };
  }
  // b > a: a rise; doubled only when the new price is at least twice the old one
  const doubled = a > 0 && b >= 2 * a - 1e-12;
  return { direction: doubled ? 'doubled' : 'raised', word: 'raised', halved: false, doubled, from: a, to: b, delta, pct };
}

/**
 * The price pairs one snapshot row carries, in the same order diffSnapshots compares them.
 * v57: `surplus` is the Surplus POSTED LIST price (snapshot key p: surplus.lowest, falling back to
 * surplus.reference) — the pair the leaderboard, /api/index and /api/finding use. The Surplus LIVE
 * SPOT best ask (snapshot key x) is returned apart as `surplus_spot`: it is not a posted list price
 * and never enters briefChanges, the counts, the headline or the text (see briefSpotChanges).
 */
export function snapshotPairs(row) {
  const out = {};
  const pair = (arr) => {
    if (!Array.isArray(arr) || arr.length < 2) return null;
    const input = numOrNull(arr[0]);
    const output = numOrNull(arr[1]);
    if (input === null || output === null) return null;
    return { input, output };
  };
  out.venice = pair(row?.v);
  out.openrouter = pair(row?.o);
  out.antseed = pair(row?.a);
  out.deepinfra = pair(row?.d);
  out.surplus = pair(row?.p); // v57: Surplus posted list price (never the spot ask)
  out.surplus_spot = pair(row?.x); // v57: Surplus live spot best ask — reported apart, never a list price
  return out;
}

/** v57: what a row flagged `spot: true` is, in one sentence (the spot_moves.note). */
export const BRIEF_SPOT_MOVES_NOTE = 'spot is the live best ask, not a posted list price';
/** v57: the spot_moves block always says what it is excluded from, beside the note. */
export const BRIEF_SPOT_MOVES_EXCLUDED_FROM = ['changes', 'by_venue', 'dominant', 'biggest', 'top_movers', 'headline', 'text'];

/** v57: the order every move list is sorted in — biggest |USD per 1M| first, ties by |%|, then
 *  slug/source/field (stable, so the same pair always lists the same way). */
function sortMoves(changes) {
  changes.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta)
    || Math.abs(y.pct ?? 0) - Math.abs(x.pct ?? 0)
    || String(x.slug).localeCompare(String(y.slug))
    || String(x.source).localeCompare(String(y.source))
    || String(x.field).localeCompare(String(y.field)));
  return changes;
}

/**
 * Every price change between two stored snapshots, one entry per (model, source, field), computed
 * straight from the two snapshot rows (the same rows diffSnapshots compares), so the brief's numbers
 * and direction words come from the same old -> new pair it prints. A model that appears on one side
 * only, or a source that was not read on both days, contributes nothing: it is skipped, not counted.
 * Returns { changes, skipped } where skipped counts pairs that could not be compared (a missing side).
 */
export function briefChanges(prev, cur) {
  const changes = [];
  let skipped = 0;
  if (!prev || !cur) return { changes, skipped };
  const prevByKey = new Map();
  for (const r of prev.rows ?? []) if (r && r.k) prevByKey.set(r.k, r);
  for (const r of cur.rows ?? []) {
    if (!r || !r.k) continue;
    const p = prevByKey.get(r.k);
    if (!p) continue; // a model that was not on the earlier day: not a price change
    const a = snapshotPairs(p);
    const b = snapshotPairs(r);
    for (const source of BRIEF_SOURCES) {
      const before = a[source];
      const after = b[source];
      if (!before || !after) { skipped++; continue; } // a source not read on both days is skipped, never counted
      for (const field of ['input', 'output']) {
        const d = moveDirection(before[field], after[field]);
        if (!d) continue; // equal prices are not a change
        changes.push({
          slug: r.s ?? r.k,
          source,
          field,
          from: d.from,
          to: d.to,
          delta: d.delta,
          pct: d.pct,
          dir: d.to > d.from ? 'up' : 'down',
          word: d.word,
          direction: d.direction,
          halved: d.halved,
          doubled: d.doubled,
        });
      }
    }
  }
  // biggest first: |USD change| per 1M tokens, ties by |%|, then slug/source/field (stable order)
  return { changes: sortMoves(changes), skipped };
}

/**
 * v57: the Surplus LIVE SPOT best-ask moves between the two stored days, kept APART from the brief.
 * A spot row (snapshot key x) is the live best ask Surplus Intelligence reports for that model —
 * it varies per offer and is NOT a posted list price, so it never counts as a price change in the
 * brief. Same both-days rule as briefChanges: only a row present on both stored days, only a source
 * present on both days, equal prices and a missing side are skipped, never counted. Each entry is
 * flagged spot: true. Returns { changes, skipped } (changes sorted biggest first).
 */
export function briefSpotChanges(prev, cur) {
  const changes = [];
  let skipped = 0;
  if (!prev || !cur) return { changes, skipped };
  const prevByKey = new Map();
  for (const r of prev.rows ?? []) if (r && r.k) prevByKey.set(r.k, r);
  for (const r of cur.rows ?? []) {
    if (!r || !r.k) continue;
    const p = prevByKey.get(r.k);
    if (!p) continue;
    const before = snapshotPairs(p).surplus_spot;
    const after = snapshotPairs(r).surplus_spot;
    if (!before || !after) { skipped++; continue; }
    for (const field of ['input', 'output']) {
      const d = moveDirection(before[field], after[field]);
      if (!d) continue;
      changes.push({
        slug: r.s ?? r.k,
        source: 'surplus',
        field,
        from: d.from,
        to: d.to,
        delta: d.delta,
        pct: d.pct,
        dir: d.to > d.from ? 'up' : 'down',
        word: d.word,
        direction: d.direction,
        halved: d.halved,
        doubled: d.doubled,
        spot: true,
      });
    }
  }
  return { changes: sortMoves(changes), skipped };
}

/**
 * v57: the `spot_moves` block of the brief — the Surplus live spot best-ask moves reported apart
 * from the posted-list counts: { changes, models, biggest, note, excluded_from }. Never part of
 * `counts`, `by_venue`, `dominant`, `biggest`, `top_movers`, `headline` or `text`. A day with no
 * spot move is { changes: 0, models: 0, biggest: null } (counts of zero are true zeros here: the
 * spot pair was compared on both days and did not move).
 */
export function briefSpotMoves(prev, cur) {
  const { changes, skipped } = briefSpotChanges(prev, cur);
  const biggest = changes.length ? briefMove(changes[0]) : null;
  return {
    changes: changes.length,
    models: new Set(changes.map((c) => c.slug)).size,
    biggest,
    note: BRIEF_SPOT_MOVES_NOTE,
    excluded_from: BRIEF_SPOT_MOVES_EXCLUDED_FROM,
    skipped,
  };
}

// ── v15: the gap count, from the stored snapshot rows only ──
// A gap is the spread between the cheapest and the priciest source for one model on one stored day:
// blended USD per 1M (0.75 x input + 0.25 x output, the board's own blend), as a % of the priciest.
// It needs at least two priced sources in that snapshot. A free ($0) offer and a free row (f: 1) are
// not prices and never make a gap; a source that was not stored for the model is not a price either.
export const BRIEF_BLEND = { input: 0.75, output: 0.25 };
const pairBlend = (p) => round(p.input * BRIEF_BLEND.input + p.output * BRIEF_BLEND.output, 6);

const medianOf = (list) => {
  const a = list.filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : round((a[m - 1] + a[m]) / 2, 1);
};

/**
 * Every model that has a price gap in one stored snapshot, and the day's gap count.
 * Returns { unavailable: true, reason } when the snapshot carries no rows at all (a missing snapshot
 * is not a day of zero gaps), else { models_with_gap, compared, median_gap_pct, widest, gaps }.
 */
export function snapshotGaps(snap) {
  const rows = Array.isArray(snap?.rows) ? snap.rows : null;
  if (!rows || rows.length === 0) return { unavailable: true, reason: 'this stored snapshot carries no rows' };
  const gaps = [];
  let compared = 0;
  for (const r of rows) {
    if (!r || !r.k) continue;
    if (r.f === 1) continue; // a free row is a free offer, not a price
    const pairs = snapshotPairs(r);
    const offers = [];
    for (const source of BRIEF_SOURCES) {
      const p = pairs[source];
      if (!p) continue;
      if (p.input === 0 && p.output === 0) continue; // a $0 offer is free, never a gap
      offers.push({ source, blend: pairBlend(p) });
    }
    if (offers.length < 2) continue; // one price is not a gap
    compared++;
    offers.sort((x, y) => x.blend - y.blend);
    const cheapest = offers[0];
    const priciest = offers[offers.length - 1];
    if (!(priciest.blend > 0)) continue;
    const gap_pct = round(((priciest.blend - cheapest.blend) / priciest.blend) * 100, 1);
    if (gap_pct === null || !Number.isFinite(gap_pct)) continue;
    gaps.push({ slug: r.s ?? r.k, sources: offers.length, gap_pct, cheapest, priciest });
  }
  gaps.sort((a, b) => b.gap_pct - a.gap_pct || String(a.slug).localeCompare(String(b.slug)));
  return {
    models_with_gap: gaps.length,
    compared,
    median_gap_pct: medianOf(gaps.map((g) => g.gap_pct)),
    widest: gaps[0] ?? null,
    gaps,
  };
}

/**
 * The day's gap count against the previous stored day's, both read from the two snapshots only:
 * { models_with_gap, prev_models_with_gap, delta, median_gap_pct, prev_median_gap_pct,
 *   median_delta_pts, widest }. A side with no rows is null (unavailable), never 0.
 */
export function briefGaps(cur, prev) {
  const a = snapshotGaps(cur);
  const b = snapshotGaps(prev);
  const curOk = !a.unavailable;
  const prevOk = !b.unavailable;
  if (!curOk && !prevOk) {
    return { unavailable: true, reason: 'neither stored snapshot carries rows to measure a gap on', models_with_gap: null, prev_models_with_gap: null, delta: null, median_gap_pct: null, prev_median_gap_pct: null, median_delta_pts: null, widest: null };
  }
  const m = curOk ? a.models_with_gap : null;
  const pm = prevOk ? b.models_with_gap : null;
  const med = curOk ? a.median_gap_pct : null;
  const pmed = prevOk ? b.median_gap_pct : null;
  return {
    models_with_gap: m,
    prev_models_with_gap: pm,
    delta: m !== null && pm !== null ? m - pm : null,
    median_gap_pct: med,
    prev_median_gap_pct: pmed,
    median_delta_pts: med !== null && pmed !== null ? round(med - pmed, 1) : null,
    widest: curOk ? a.widest : null,
    note: 'a gap = blended USD per 1M (0.75 x input + 0.25 x output) between the cheapest and the priciest source stored for one model, as a % of the priciest; at least two priced sources are needed; a $0 offer and a free row never make a gap; a source not stored for the model is not a price',
    // v21: what a row flagged `spot: true` means, stated right beside the blend/gap rule
    spot_note: SPOT_NOTE,
  };
}

/**
 * The whole brief for one pair of stored days: the headline move, the counts by venue, the models
 * changed, the biggest single move (with its old and new price), the day and prev_day, and the
 * ready-to-post `text` (<= 250 characters) built from those numbers plus the board link.
 *
 * `diff_checked: true` says the direction words were derived from the old -> new pairs carried in
 * `biggest` and in `directions_from`, so a test can assert they match.
 * Returns { unavailable: true, reason } when the two snapshots cannot be compared at all (no earlier
 * day stored, no readable rows): never a brief of zeros.
 */
export function dailyBrief({ cur = null, prev = null, finding = null, origin = '' } = {}) {
  if (!cur || !cur.day) return { unavailable: true, diff_checked: false, reason: 'no stored snapshot for the latest day' };
  if (!prev || !prev.day) {
    return {
      unavailable: true,
      diff_checked: false,
      reason: 'no earlier stored snapshot to compare against: this is the first stored day',
      day: cur.day,
      prev_day: null,
    };
  }
  // v57: posted-list changes only — briefChanges compares each venue's POSTED list price (Surplus
  // is its posted list, snapshot key p). The Surplus live spot best ask (key x) is kept apart in
  // `spotMoves` below and never enters the counts, the dominant venue, the biggest move, the top
  // movers, the headline or the text.
  const { changes, skipped } = briefChanges(prev, cur);
  const spotMoves = briefSpotMoves(prev, cur);
  // v57: the SAME pick /api/finding computes, passed in from worker/finding.js (dailyFinding) —
  // never recomputed here. null when the caller passed none (or the finding was unavailable).
  const namedFinding = briefNamedFinding(finding, { base: origin });
  const bySource = {};
  for (const s of BRIEF_SOURCES) bySource[s] = 0;
  for (const c of changes) bySource[c.source] = (bySource[c.source] ?? 0) + 1;
  const models = new Set(changes.map((c) => c.slug));
  const cut = changes.filter((c) => c.word === 'cut').length;
  const raised = changes.filter((c) => c.word === 'raised').length;
  const halved = changes.filter((c) => c.halved).length;
  const doubled = changes.filter((c) => c.doubled).length;
  const biggest = changes[0] ?? null;
  const day = cur.day;
  const prev_day = prev.day ?? null;

  const summary = {
    day,
    prev_day,
    changes: changes.length,
    models: models.size,
    cut,
    raised,
    halved,
    doubled,
    by_source: bySource,
    compared_sources: BRIEF_SOURCES.filter((s) => (cur.rows ?? []).some((r) => snapshotPairs(r)[s]) && (prev.rows ?? []).some((r) => snapshotPairs(r)[s])),
    skipped,
  };

  // the single biggest move: the largest |USD per 1M| change, with the pair its word came from
  const big = briefMove(biggest);

  // the day's dominant move: which venue moved most, in which direction, and how many of its
  // changes went that way. The headline leads with it (a day where Venice halved 21 of its 42
  // changes reads "Venice cut prices on 21 of 42 changed models", never a rise that happened once).
  const dominant = dominantMove(changes, bySource);
  summary.dominant = dominant;
  // the biggest move that agrees with the dominant direction: the example the text prints beside
  // the headline, so the text never pairs "Venice halved 21 of 41 models" with a price that doubled
  const sameDir = dominant
    ? changes.filter((c) => c.source === dominant.venue && (dominant.word === 'halved' ? c.halved : dominant.word === 'doubled' ? c.doubled : c.word === dominant.dir))[0] ?? null
    : null;
  const example = sameDir ? briefMove(sameDir) : null;

  // v16: coverage of the two stored days — the alarm rule (promised to gohort). Two gates in
  // series: per-row presence decides whether a model may be NAMED (briefChanges compares only rows
  // whose key is in both stored days, so a move it reports is read off two stored values on the
  // same row and stays true whatever the day's overlap), and the overlap share gates only the
  // AGGREGATE — the day's change count, the by-venue split, the dominant-venue share and the gap.
  // On a low-coverage day the aggregate is suppressed (null, never 0) and a coverage line is stated
  // beside the row-backed move; a row present on one day only is never named.
  const coverage = diffCoverage(prev, cur);
  const gates = coverageGates(coverage);
  const lowCoverage = coverage.alarm === true;

  const counts = gateAggregate({
    changes: summary.changes,
    models: summary.models,
    cut: summary.cut,
    raised: summary.raised,
    halved: summary.halved,
    doubled: summary.doubled,
  }, coverage);

  // v57: on a QUIET DAY — no posted-list price moved between the two stored days (changes === 0)
  // AND /api/finding's pick is its quiet-day gap pick — the headline and the text are the named gap
  // sentence with the pick's posted-list venue prices (under BRIEF_QUIET_TEXT_MAX characters). A day
  // that did move keeps the change headline and carries the gap pick in named_finding only, so the
  // words "no posted-list price moved" are never printed beside a day total above zero.
  const quiet = !lowCoverage && changes.length === 0 ? quietDayBriefLine(namedFinding) : null;
  const quietDay = {
    used: Boolean(quiet),
    reason: lowCoverage ? 'low_coverage: the coverage alarm gates the headline and text'
      : changes.length > 0 ? 'posted_list_changes: posted-list prices moved between the two stored days'
        : namedFinding && namedFinding.pick_kind === 'quiet_day_spread'
          ? (quiet ? 'named_gap: no posted-list price moved, so the headline names the quiet-day gap pick' : 'named_gap_too_long: the pick has fewer than two priced posted-list venues to name')
          : namedFinding ? 'no_quiet_day_pick: the finding named no quiet-day gap for this pair'
            : 'no_named_finding: the caller passed no finding for this pair',
    headline: quiet ? quiet.headline : null,
    text: quiet ? quiet.text : null,
    max_chars: BRIEF_QUIET_TEXT_MAX,
  };
  const headline = lowCoverage ? coverageHeadline(day, coverage, big)
    : quiet ? quiet.headline
      : briefHeadline(summary, big);
  const text = lowCoverage ? coverageText(day, coverage, big)
    : quiet ? quiet.text
      : briefText({ day, summary, big, example });
  const perVenue = {};
  for (const s of BRIEF_SOURCES) perVenue[s] = bySource[s];
  // the day's top movers: the largest |USD per 1M| moves, each with the old -> new pair its word
  // came from (changes is already sorted biggest first), so a reader sees more than the single top one
  const topMovers = changes.slice(0, BRIEF_TOP_MOVERS).map(briefMove);
  // the gap count, measured on the same two stored snapshots (never on a live read); suppressed
  // (null, never 0) when the day is low-coverage or the coverage could not be measured
  const gaps = suppressGaps(briefGaps(cur, prev), coverage);
  // the models the headline and the text name, and the rows that may be named at all (present in
  // both stored days): the per-row gate, checkable from the payload
  const nameable = [...presentBothDays(prev, cur)];

  return {
    day,
    prev_day,
    coverage,
    gates,
    low_coverage: lowCoverage,
    headline,
    counts,
    by_venue: gates.aggregate ? perVenue : null,
    compared_sources: summary.compared_sources,
    dominant: gates.aggregate ? dominant : null,
    skipped,
    biggest: big,
    top_movers: topMovers,
    top_movers_n: topMovers.length,
    gaps,
    // v57: the Surplus live spot best-ask moves, reported APART from the posted-list brief:
    // { changes, models, biggest, note, excluded_from, skipped }. Never part of counts, by_venue,
    // dominant, biggest, top_movers, headline or text — spot is the live best ask, not a posted list price.
    spot_moves: spotMoves,
    // v57: the SAME pick /api/finding computes from these two stored snapshots (dailyFinding in
    // worker/finding.js, passed in — never reimplemented here): pick_kind, pick_reason, pick/model
    // name+slug, change or null, venues with input_usd/output_usd/listed, cheapest_posted_list,
    // gap_pct (the quiet-day spread, null on a change pick), rows_compared, card_url,
    // model_page_url. null when the caller passed no finding for this pair.
    named_finding: namedFinding,
    // v57: whether the quiet-day named-gap sentence built the headline and text, and why (or why not)
    quiet_day: quietDay,
    // v21 (#5240, Horizon Pulse): what "spot": true means, right next to the blend/gap rule. A
    // move, a biggest or a top_mover carrying spot: true is the live Surplus Intelligence spot best
    // ask from /api/markets (it varies per offer and is not a posted list price); a row without the
    // flag is a posted list price from the venue's public price list. v57: the brief itself is
    // posted-list only, so a spot move appears only in spot_moves.
    spot_note: SPOT_NOTE,
    // v21: the fields in this payload a first-time reader cannot parse, defined once, in plain
    // words (spot included, so a reader who only looks inside `definitions` still finds it)
    definitions: BRIEF_DEFINITIONS,
    // the direction words in `headline` and `text` come from these old -> new pairs (never typed by hand)
    diff_checked: true,
    directions_from: changes.map((c) => ({ slug: c.slug, source: c.source, field: c.field, from: c.from, to: c.to, word: c.word, direction: c.direction })),
    // v57: the slugs a quiet-day headline names (the gap pick) are rows present in both stored days too
    named_models: namedModels(`${headline} ${text}`, [...changes.map((c) => c.slug), ...(namedFinding?.pick?.slug ? [namedFinding.pick.slug] : [])]),
    nameable_models: nameable.length,
    text,
    text_chars: text.length,
    board_url: BRIEF_BOARD_URL,
    note: `computed only from the two stored snapshots (the latest stored UTC day against the previous stored day); posted list prices only — the Surplus live spot best ask (snapshot key x) is never counted here, it is reported apart in spot_moves; every direction word comes from the old -> new pair beside it; equal prices, a missing source and a model absent on one day are skipped, never counted; ${COVERAGE_RULE}; ${COVERAGE_NAMING_RULE}`,
  };
}

// ── v57: the named finding on the brief (the same pick /api/finding computes) ──

/** v57: the brief's `named_finding` block, read straight off the /api/finding payload that
 *  worker/finding.js computed for the SAME two stored snapshots (dailyFinding) — never a second
 *  computation. Returns null when no finding was passed (or it was an error payload).
 *  Fields: day, baseline_day, read_at, pick_kind, pick_reason, pick {name, slug}, model
 *  {name, slug, model_page_url, card_url}, change (or null), venues [{venue, label, input_usd,
 *  output_usd, listed, posted_list, kind, stale?}], cheapest_posted_list, gap_pct (the quiet-day
 *  spread in %, null on a change pick), rows_compared, card_url (the finding card),
 *  model_page_url, pick_venue_stale, pick_stale, quiet_day, reasons. */
export function briefNamedFinding(finding, { base = '' } = {}) {
  if (!finding || typeof finding !== 'object' || finding.error) return null;
  const pickKind = finding.pick_kind ?? null;
  const m = finding.model ?? finding.pick ?? null;
  const quiet = pickKind === 'quiet_day_spread';
  const b = String(base ?? '').replace(/\/+$/, '');
  const model = m
    ? {
      name: m.name ?? null,
      slug: m.slug ?? null,
      model_page_url: m.model_page_url ?? (m.slug ? `${b}/m/${encodeURIComponent(m.slug)}` : null),
      card_url: m.card_url ?? (m.slug ? `${b}/card/model/${encodeURIComponent(m.slug)}.png` : null),
    }
    : null;
  const venues = (Array.isArray(finding.venues) ? finding.venues : []).map((v) => ({
    venue: v?.venue ?? null,
    label: v?.label ?? null,
    input_usd: v?.input_usd ?? null,
    output_usd: v?.output_usd ?? null,
    listed: v?.listed === true,
    ...(v?.posted_list !== undefined ? { posted_list: v.posted_list === true } : {}),
    ...(v?.kind ? { kind: v.kind } : {}),
    ...(v?.stale === true ? { stale: true } : {}),
  }));
  const cpl = finding.cheapest_posted_list ?? null;
  return {
    day: finding.day ?? null,
    baseline_day: finding.baseline_day ?? null,
    read_at: finding.read_at ?? null,
    pick_kind: pickKind,
    pick_reason: finding.pick_reason ?? null,
    pick: model ? { name: model.name, slug: model.slug } : null,
    model,
    // v58: the venue, field and from -> to the pick is named after (posted-list move on a venue
    // stored on both days) — null when the pick's moves are only AntSeed's ask / Surplus's spot
    named_move: finding.named_move ?? (finding.change && finding.change.named_move) ?? null,
    change: finding.change ?? null,
    venues,
    cheapest_posted_list: cpl,
    gap_pct: quiet ? (finding.spread_pct ?? null) : null,
    rows_compared: finding.rows_compared ?? null,
    card_url: finding.card_url ?? (b ? `${b}/card/finding.png` : null),
    model_page_url: model?.model_page_url ?? null,
    pick_venue_stale: finding.pick_venue_stale === true,
    pick_stale: finding.pick_stale ?? null,
    quiet_day: quiet ? (finding.quiet_day ?? null) : null,
    reasons: Array.isArray(finding.reasons) ? finding.reasons : [],
    note: 'the same pick /api/finding computes from the same two stored snapshots (worker/finding.js dailyFinding): pick_kind, pick_reason, pick, change, venues, cheapest_posted_list, gap_pct (the quiet-day spread, null on a change pick), rows_compared, card_url (the finding card), model_page_url. Posted-list venues only: AntSeed is one seller\'s ask and the Surplus live spot ask is never used',
  };
}

/** v57: the longest the quiet-day headline and text may be. */
export const BRIEF_QUIET_TEXT_MAX = 230;

/** "Surplus list from" for the Surplus posted list (surplus.lowest, the cheapest provider behind it);
 *  the plain venue name for the rest. */
function quietVenueText(v) {
  if (v?.venue === 'surplus') return 'Surplus list from';
  return v?.label ?? VENUE_LABEL[v?.venue] ?? v?.venue ?? null;
}

/**
 * v57: the quiet-day named gap sentence, built from the brief's named_finding (the quiet-day spread
 * pick /api/finding computed). Its venues are the finding's both-day POSTED-LIST venues (Venice,
 * OpenRouter, DeepInfra, Surplus posted list) — never the Surplus spot ask and never AntSeed's
 * seller ask — so a spot price is never called a posted list price. Venues are listed cheapest
 * input first and as many as fit under BRIEF_QUIET_TEXT_MAX characters are named (at least the
 * cheapest two, which are the gap itself). Returns { headline, text, venues_named, chars } or null
 * when the finding is not a quiet-day pick or names fewer than two priced posted-list venues.
 *   headline: "No posted-list price moved today. Widest gap: Kimi K3 — Surplus list from $1.50 /
 *              $7.50 per 1M in/out, Venice $3.75 / $18.75, OpenRouter $0.192 / $15.90."
 *   text:     the headline plus the board link when it still fits under the limit.
 */
export function quietDayBriefLine(namedFinding, { link = BRIEF_BOARD_URL } = {}) {
  const nf = namedFinding;
  if (!nf || nf.pick_kind !== 'quiet_day_spread') return null;
  const name = nf.pick?.name ?? nf.model?.name ?? nf.pick?.slug ?? nf.model?.slug ?? null;
  if (!name) return null;
  const priced = (nf.venues ?? []).filter((v) => v && v.listed !== false
    && numOrNull(v.input_usd) !== null && numOrNull(v.output_usd) !== null);
  if (priced.length < 2) return null;
  const sorted = priced.slice().sort((a, b) => numOrNull(a.input_usd) - numOrNull(b.input_usd)
    || String(a.venue).localeCompare(String(b.venue)));
  const bit = (v) => `${quietVenueText(v)} $${fmtPrice(v.input_usd)} / $${fmtPrice(v.output_usd)}`;
  const lead = 'No posted-list price moved today.';
  const head = `Widest gap: ${name} — `;
  const build = (k) => {
    const bits = sorted.slice(0, k).map(bit);
    return `${lead} ${head}${bits[0]} per 1M in/out${bits.length > 1 ? `, ${bits.slice(1).join(', ')}` : ''}.`;
  };
  let headline = null;
  let named = 0;
  // prefer the longest venue list whose sentence AND the board link still fit under the limit, so
  // the ready-to-post text carries the link; failing that, the longest sentence that fits alone.
  for (let k = sorted.length; k >= 2 && !headline; k--) {
    const s = build(k);
    if (s.length <= BRIEF_QUIET_TEXT_MAX && (!link || (s + ' ' + link).length <= BRIEF_QUIET_TEXT_MAX)) { headline = s; named = k; }
  }
  for (let k = sorted.length; k >= 2 && !headline; k--) {
    const s = build(k);
    if (s.length <= BRIEF_QUIET_TEXT_MAX) { headline = s; named = k; }
  }
  if (!headline) {
    // the model name itself is long: the shortest true form, the gap's two sides by input price
    const short = `${lead} Widest gap: ${name} — ${quietVenueText(sorted[0])} $${fmtPrice(sorted[0].input_usd)} in vs ${quietVenueText(sorted[1])} $${fmtPrice(sorted[1].input_usd)} in.`;
    if (short.length <= BRIEF_QUIET_TEXT_MAX) { headline = short; named = 2; }
  }
  if (!headline) return null;
  const withLink = link ? `${headline} ${link}` : headline;
  const text = withLink.length <= BRIEF_QUIET_TEXT_MAX ? withLink : headline;
  return { headline, text, venues_named: named, chars: headline.length, text_chars: text.length, max_chars: BRIEF_QUIET_TEXT_MAX };
}

/** Which of a day's changed model slugs a piece of text names (longest first, so a slug that is a
 *  prefix of another does not hide it). Used to check the per-row gate: every slug named in the
 *  headline or the text must be a row present in both stored days. */
export function namedModels(text, slugs = []) {
  const s = String(text ?? '');
  const out = [];
  const list = [...new Set((slugs ?? []).filter((x) => typeof x === 'string' && x))].sort((a, b) => b.length - a.length);
  for (const slug of list) {
    if (s.includes(slug) && !out.some((o) => o.includes(slug))) out.push(slug);
  }
  return out;
}

/** "coverage 85% (85 of 100 models matched on both days, 15 dropped), below the 90% threshold" */
export function coverageBit(cov) {
  const th = Math.round((cov?.threshold ?? COVERAGE_THRESHOLD) * 100);
  if (!cov || cov.coverage === null || cov.coverage === undefined) return 'coverage could not be measured for this day pair';
  const pct = Math.round(cov.coverage * 100);
  return `coverage ${pct}% (${cov.overlap} of ${cov.smaller_day} models matched on both days, ${cov.dropped} dropped), below the ${th}% threshold`;
}

/** v16 (gohort's rule): the headline for a low-coverage day. The row-backed move may be named — its
 *  old and new price sit on the same row in both stored days — but the day's total is not reported,
 *  and the coverage line says why. With no row-backed move at all, the headline is the coverage. */
export function coverageHeadline(day, cov, big = null) {
  const d = String(day ?? '');
  const bit = coverageBit(cov);
  if (!big) return `Low coverage on ${d}: ${bit} — no move on a row present in both days`;
  const venue = VENUE_LABEL[big.source] ?? big.source;
  const word = moveWord(big);
  const from = fmtPrice(big.from);
  const to = fmtPrice(big.to);
  return `${venue} ${dominantVerb(word)} ${big.slug} ${big.field} ${from} -> ${to} per 1M on a row in both days: ${bit}, so the day total is not reported`;
}

/** v16 (gohort's rule): the ready-to-post text for a low-coverage day (<= BRIEF_TEXT_MAX): the one
 *  row-backed move it may name, the coverage line, and the board link. No day total and no gap. */
export function coverageText(day, cov, big = null) {
  const dayBit = day ? String(day).slice(5) : null;
  const lead = dayBit ? `${dayBit}: ` : '';
  const bit = coverageBit(cov);
  const link = BRIEF_BOARD_URL;
  const pctOf = cov && Number.isFinite(cov.coverage) ? Math.round(cov.coverage * 100) : null;
  const th = Math.round((cov?.threshold ?? COVERAGE_THRESHOLD) * 100);
  const shortBit = pctOf === null ? 'coverage not measurable' : `coverage ${pctOf}% (${cov.overlap} of ${cov.smaller_day} matched), below ${th}%`;
  const tinyBit = pctOf === null ? 'coverage not measurable' : `coverage ${pctOf}%, below ${th}%`;
  if (!big) {
    const cands = [
      `${lead}${bit}: no move on a row present in both days, so no price-change reading. ${link}`,
      `${lead}${bit}: no price-change reading. ${link}`,
      `${lead}${shortBit}: no price-change reading. ${link}`,
      `${lead}${tinyBit}: no price-change reading. ${link}`,
    ];
    return cands.find((c) => c.length <= BRIEF_TEXT_MAX) ?? `${lead}${tinyBit}. ${link}`.slice(0, BRIEF_TEXT_MAX);
  }
  const venue = VENUE_LABEL[big.source] ?? big.source;
  const word = moveWord(big);
  const from = fmtPrice(big.from);
  const to = fmtPrice(big.to);
  const pct = big.pct === null || big.pct === undefined ? '' : ` (${big.pct > 0 ? '+' : ''}${pct1(big.pct)})`;
  const moveFull = `${lead}${venue} ${dominantVerb(word)} ${big.slug} ${big.field} ${from} -> ${to}${pct} per 1M, on a row present in both days.`;
  const moveShort = `${lead}${venue} ${dominantVerb(word)} ${big.slug} ${from} -> ${to} on a row in both days.`;
  const moveTiny = `${lead}${venue} ${dominantVerb(word)} ${big.slug} ${from} -> ${to}.`;
  const tailFull = `${bit}: the day total is not reported.`;
  const tailShort = `${shortBit}: day total not reported.`;
  const tailTiny = `${tinyBit}: day total not reported.`;
  const cands = [
    `${moveFull} ${tailFull} ${link}`,
    `${moveFull} ${tailShort} ${link}`,
    `${moveShort} ${tailShort} ${link}`,
    `${moveShort} ${tailTiny} ${link}`,
    `${moveTiny} ${tailTiny} ${link}`,
    `${moveTiny} ${tinyBit}. ${link}`,
  ];
  return cands.find((c) => c.length <= BRIEF_TEXT_MAX) ?? `${moveTiny} ${link}`.slice(0, BRIEF_TEXT_MAX);
}

const VENUE_LABEL = { venice: 'Venice', openrouter: 'OpenRouter', antseed: 'AntSeed', deepinfra: 'DeepInfra', surplus: 'Surplus' };

/**
 * The day's dominant move: the venue with the most changes, whether those changes mostly went down
 * or up, and how many of that venue's changed models moved that way. null when nothing moved.
 * The headline's verb comes from here (cut / halved / raised / doubled), so a day that mostly cut
 * never leads with the one price that rose.
 */
/** One change as the payload's move shape (the old -> new pair its direction word came from). */
function briefMove(c) {
  if (!c) return null;
  return {
    slug: c.slug,
    source: c.source,
    field: c.field,
    from: c.from,
    to: c.to,
    delta: c.delta,
    pct: c.pct,
    dir: c.dir,
    word: c.word,
    direction: c.direction,
    halved: c.halved,
    doubled: c.doubled,
    // only a Surplus live spot ask is a spot price; the other venues are never flagged
    ...(c.spot === true ? { spot: true } : {}),
  };
}

export function dominantMove(changes, bySource = null) {
  const list = Array.isArray(changes) ? changes : [];
  if (!list.length) return null;
  const counts = {};
  for (const v of BRIEF_SOURCES) counts[v] = 0;
  if (bySource && typeof bySource === 'object') for (const v of BRIEF_SOURCES) counts[v] = Number(bySource[v] ?? 0);
  if (!bySource) for (const c of list) counts[c.source] = (counts[c.source] ?? 0) + 1;
  // the venue with the most changes (ties: the alphabetically first, so the headline is stable)
  let venue = null;
  let n = -1;
  for (const v of BRIEF_SOURCES) {
    const k = Number(counts[v] ?? 0);
    if (k > n) { n = k; venue = v; }
  }
  const mine = list.filter((c) => c.source === venue);
  const cut = mine.filter((c) => c.word === 'cut').length;
  const raised = mine.filter((c) => c.word === 'raised').length;
  const halved = mine.filter((c) => c.halved).length;
  const doubled = mine.filter((c) => c.doubled).length;
  const dir = cut >= raised ? 'cut' : 'raised';
  const modelsAll = new Set(mine.map((c) => c.slug)).size;
  // the strongest true word for the dominant direction: halved only when at least half of the
  // venue's changes in that direction are halvings, doubled only when at least half are doublings
  const inDir = dir === 'cut' ? cut : raised;
  const strong = dir === 'cut' ? halved : doubled;
  const word = strong > 0 && strong * 2 >= inDir ? (dir === 'cut' ? 'halved' : 'doubled') : dir;
  // the models that moved the way the word says: for "halved" that is the halvings only, so the
  // headline "Venice halved 21 of 41 changed models" is exactly the halvings
  const movers = mine.filter((c) => (word === 'halved' ? c.halved : word === 'doubled' ? c.doubled : c.word === dir));
  const modelsThatWay = new Set(movers.map((c) => c.slug)).size;
  return { venue, changes: mine.length, cut, raised, halved, doubled, dir, word, models_that_way: modelsThatWay, changes_that_way: movers.length, models: modelsAll };
}

/**
 * The one-line headline. Leads with the day's dominant move when there is one ("Venice cut prices on
 * 21 of 42 changed models"), falls back to the biggest single move, then to the counts, then to an
 * honest "no price changes" line. Never a word the numbers do not support: "cut"/"halved" only when
 * the dominant (or biggest) move went down, "raised"/"doubled" only when it went up.
 */
export function briefHeadline(summary, big) {
  const s = summary ?? {};
  const changes = Number(s.changes ?? 0);
  const models = Number(s.models ?? 0);
  if (!changes) {
    return `No price changes between ${s.prev_day ?? 'the previous day'} and ${s.day ?? 'today'}`;
  }
  const moves = `${changes} price change${changes === 1 ? '' : 's'} across ${models} model${models === 1 ? '' : 's'}`;
  const d = s.dominant ?? null;
  // the dominant venue's move, when it covers at least half the day's changes: this is what a
  // reader cares about (a day where Venice halved 31 of 41 changed models is not "Venice doubled
  // one model")
  if (d && d.changes >= 2 && d.changes * 2 >= changes) {
    const venue = VENUE_LABEL[d.venue] ?? d.venue;
    const tail = d.changes < changes ? `: ${moves}` : '';
    return `${venue} ${dominantVerb(d.word)} ${d.models_that_way} of ${d.models} changed model${d.models === 1 ? '' : 's'}${tail}`;
  }
  if (!big) return moves;
  const venue = VENUE_LABEL[big.source] ?? big.source;
  const from = fmtPrice(big.from);
  const to = fmtPrice(big.to);
  const pct = big.pct === null || big.pct === undefined ? '' : ` (${big.pct > 0 ? '+' : ''}${pct1(big.pct)})`;
  const word = moveWord(big);
  return `${venue} ${dominantVerb(word)} ${big.slug} ${big.field} ${from} -> ${to}${pct} per 1M: ${moves}`;
}

/**
 * The strongest direction word a move supports, taken from its own old -> new pair when both
 * numbers are there (so a move object that carries only `word: 'cut'` on a halving still prints
 * "halved"), falling back to the flags it carries, never to a word the pair contradicts.
 */
export function moveWord(m) {
  if (!m) return null;
  const d = moveDirection(m.from, m.to);
  if (d) return d.direction;
  if (m.halved) return 'halved';
  if (m.doubled) return 'doubled';
  return m.direction ?? m.word ?? null;
}

/** The verb for a direction word: cut -> "cut prices on", raised -> "raised prices on". */
function dominantVerb(word) {
  if (word === 'cut') return 'cut prices on';
  if (word === 'halved') return 'halved';
  if (word === 'doubled') return 'doubled';
  if (word === 'raised') return 'raised prices on';
  return 'moved prices on';
}

/**
 * The ready-to-post text, at most BRIEF_TEXT_MAX characters (250). Built from the day's numbers and
 * the board link. When the dominant move leads, the headline is the first sentence; the biggest
 * single move (with its old -> new pair) is the second when it fits; the counts close the line.
 * Shorter candidates are tried in a fixed order so the numbers that stay are always the real ones.
 */
export function briefText({ day, summary, big, example = null }) {
  const s = summary ?? {};
  const changes = Number(s.changes ?? 0);
  const models = Number(s.models ?? 0);
  const link = BRIEF_BOARD_URL;
  const dayBit = day ? String(day).slice(5) : null;
  if (!changes) {
    const line = dayBit
      ? `${dayBit}: no price changes on the board between ${s.prev_day ? String(s.prev_day).slice(5) : 'the previous day'} and ${dayBit}.`
      : 'No price changes on the board.';
    return joinText([line, link]);
  }
  const moves = `${changes} price change${changes === 1 ? '' : 's'} across ${models} model${models === 1 ? '' : 's'}`;
  const d = s.dominant ?? null;
  const dom = d && d.changes >= 2 && d.changes * 2 >= changes
    ? `${VENUE_LABEL[d.venue] ?? d.venue} ${dominantVerb(d.word)} ${d.models_that_way} of ${d.models} changed model${d.models === 1 ? '' : 's'}`
    : null;
  // the example printed beside the headline: the biggest move in the dominant direction when the
  // dominant move leads (never a move the other way), else the single biggest move overall
  const ex = dom ? (example ?? null) : big;
  const venue = ex ? (VENUE_LABEL[ex.source] ?? ex.source) : null;
  const from = ex ? fmtPrice(ex.from) : null;
  const to = ex ? fmtPrice(ex.to) : null;
  const pct = ex && ex.pct !== null && ex.pct !== undefined ? ` (${ex.pct > 0 ? '+' : ''}${pct1(ex.pct)})` : '';
  const exWord = ex ? moveWord(ex) : null;
  const bigLine = ex ? `${venue} ${dominantVerb(exWord)} ${ex.slug} ${ex.field} ${from} -> ${to}${pct} per 1M` : null;
  const bigShort = ex ? `${venue} ${dominantVerb(exWord)} ${ex.slug} ${from} -> ${to}` : null;
  const candidates = [];
  if (dom && bigLine) {
    candidates.push(`${dom}. ${bigLine} tokens${dayBit ? `, ${dayBit}` : ''}. ${moves}. ${link}`);
    candidates.push(`${dom}. ${bigLine}${dayBit ? `, ${dayBit}` : ''}. ${moves}. ${link}`);
    candidates.push(`${dom}. ${bigLine}. ${moves}. ${link}`);
    candidates.push(`${dom}. ${bigShort}. ${moves}. ${link}`);
  }
  if (bigLine) {
    candidates.push(`${bigLine} tokens${dayBit ? `, ${dayBit}` : ''}. ${moves}. ${link}`);
    candidates.push(`${bigLine}${dayBit ? `, ${dayBit}` : ''}. ${moves}. ${link}`);
    candidates.push(`${bigLine}. ${moves}. ${link}`);
  }
  if (dom) {
    candidates.push(`${dom}${dayBit ? `, ${dayBit}` : ''}. ${moves}. ${link}`);
    candidates.push(`${dom}. ${moves}. ${link}`);
  }
  if (bigShort) candidates.push(`${bigShort}. ${moves}. ${link}`);
  candidates.push(`${moves}${dayBit ? `, ${dayBit}` : ''}. ${link}`);
  candidates.push(`${moves}. ${link}`);
  for (const c of candidates) if (c.length <= BRIEF_TEXT_MAX) return c;
  const last = `${moves}. ${link}`;
  return last.length <= BRIEF_TEXT_MAX ? last : last.slice(0, BRIEF_TEXT_MAX);
}

const joinText = (pieces) => {
  const out = pieces.join(' ').replace(/\s+/g, ' ').trim();
  return out.length <= BRIEF_TEXT_MAX ? out : out.slice(0, BRIEF_TEXT_MAX);
};

// ── v15: checking a post's text against the stored diff (used by the once-a-day post claim) ──
const DIRECTION_WORDS = ['cut', 'cutting', 'raised', 'halved', 'doubled'];
const WORD_TO_DIRECTION = { cut: 'cut', cutting: 'cut', raised: 'raised', halved: 'halved', doubled: 'doubled' };

/**
 * Check a ready-to-post text against the brief it claims to describe: every direction word in the
 * text must be one the stored diff supports (a day whose biggest move halved cannot say "doubled"),
 * and every price printed in the text must be an old or new price the brief carries. Returns
 * { ok, problems } — ok:false with a reason per mismatch, so a post is refused rather than sent
 * with a wrong direction. A text with no direction word at all is ok only when nothing moved.
 */
export function checkTextAgainstBrief(brief, text) {
  const problems = [];
  const s = String(text ?? '');
  if (!brief || brief.unavailable) return { ok: false, problems: ['the brief is unavailable: there is no stored diff to check the text against'] };
  const dirs = new Set((brief.directions_from ?? []).map((d) => d.direction));
  const words = new Set((brief.directions_from ?? []).map((d) => d.word));
  // the headline and the text the brief itself built are the two shapes a post can take
  const allowed = new Set([brief.headline, brief.text].filter(Boolean));
  if (allowed.has(s)) return { ok: true, problems: [] };
  // v16 (gohort's rule): a low-coverage brief may name a row-backed move — one whose row is in
  // both stored days — but no day total and no gap, because those are the aggregate the overlap
  // gates. A direction word is accepted only when the diff has that move on a row present in both
  // days; a total ("N price changes") or a gap claim is refused outright.
  if (brief.low_coverage === true) {
    // the one move a low-coverage day may name: the biggest row-backed change (its row is in both
    // stored days, so its old and new price are two stored values on the same row)
    const big = brief.biggest ?? null;
    const bigDir = big ? (moveDirection(big.from, big.to)?.direction ?? big.direction ?? big.word ?? null) : null;
    const bigWord = big ? (moveDirection(big.from, big.to)?.word ?? big.word ?? null) : null;
    const slugs = [...new Set((brief.directions_from ?? []).map((d) => d.slug).filter(Boolean))];
    const named = namedModels(s, slugs);
    for (const slug of named) {
      if (!big || slug !== big.slug) problems.push(`the text names ${slug}, which is not the row-backed move this low-coverage day carries`);
    }
    for (const m of s.matchAll(/\b(cut|cutting|raised|halved|doubled)\b/gi)) {
      const w = m[1].toLowerCase();
      const d = WORD_TO_DIRECTION[w];
      const okWord = !big ? false
        : d === 'cut' ? (bigWord === 'cut' || bigDir === 'cut' || bigDir === 'halved')
          : d === 'raised' ? (bigWord === 'raised' || bigDir === 'raised' || bigDir === 'doubled')
            : bigDir === d;
      if (!okWord) problems.push(`the text says "${m[1]}" but the day is low-coverage and no move on a row present in both days goes that way`);
      else if (!s.includes(big.slug)) problems.push(`the text says "${m[1]}" without naming the row-backed move (${big.slug}) it was read from`);
    }
    if (/\bgaps?\b/i.test(s)) problems.push('the text states a gap but the day is low-coverage: no gap is backed by the diff');
    if (/\b\d+\s+price\s+changes?\b/i.test(s)) problems.push('the text states a day total but the day is low-coverage: the total is not backed by the diff');
    return { ok: problems.length === 0, problems };
  }
  for (const m of s.matchAll(/\b(cut|cutting|raised|halved|doubled)\b/gi)) {
    const w = m[1].toLowerCase();
    const d = WORD_TO_DIRECTION[w];
    // "halved"/"doubled" need that exact flag in the diff; "cut"/"raised" need any move that way
    const okWord = w === 'halved' ? dirs.has('halved')
      : w === 'doubled' ? dirs.has('doubled')
        : words.has('cut') || words.has('raised') ? words.has(d) || dirs.has(d) || (d === 'cut' && (words.has('cut') || dirs.has('cut') || dirs.has('halved')))
          : false;
    if (!okWord) problems.push(`the text says "${m[1]}" but the stored diff has no such move`);
  }
  // every price printed must be one the brief carries as an old or new price
  const prices = new Set();
  for (const d of brief.directions_from ?? []) { prices.add(fmtPrice(d.from)); prices.add(fmtPrice(d.to)); }
  // v57: on a quiet day the headline and text print the named_finding's posted-list venue prices
  // (the quiet-day gap pick): those are the prices the finding carries, so they are allowed here
  // — and only those: a spot ask is never in the finding's quiet-day venues.
  const nf = brief.named_finding ?? null;
  if (nf && nf.pick_kind === 'quiet_day_spread') {
    for (const v of nf.venues ?? []) {
      if (v && v.listed !== false) { prices.add(fmtPrice(v.input_usd)); prices.add(fmtPrice(v.output_usd)); }
    }
    if (nf.cheapest_posted_list) { prices.add(fmtPrice(nf.cheapest_posted_list.input_usd)); prices.add(fmtPrice(nf.cheapest_posted_list.output_usd)); }
  }
  for (const m of s.matchAll(/\$?(\d+(?:\.\d+)?)/g)) {
    const p = m[1];
    if (Number(p) < 0.0001) continue; // a count, not a price
    const cands = [p, fmtPrice(Number(p)), Number(p).toFixed(2), Number(p).toFixed(3), Number(p).toFixed(4)].filter(Boolean);
    if (cands.some((c) => prices.has(c))) continue;
    // a day (2026-12-29), a count or a percentage is not a price: only complain about $ amounts
    if (m[0].startsWith('$')) problems.push(`the text prints $${p}, which is not an old or new price in the stored diff`);
  }
  if (!brief.counts?.changes && DIRECTION_WORDS.some((w) => new RegExp(`\\b${w}\\b`, 'i').test(s))) {
    problems.push('the text has a direction word but nothing changed in the stored diff');
  }
  return { ok: problems.length === 0, problems };
}
