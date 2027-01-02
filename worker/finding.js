// worker/finding.js — v33: the day's named finding.
// v59 (the pick is the BIGGEST posted-list move, matching /api/daily-brief's biggest): v58 still
//   ranked a basket model's posted-list move ahead of every non-basket model's, so on 01-02 a
//   basket -1.1% Surplus input cut (deepseek-v4-1-flash-1214) beat gemini-3-8-flash's +100%
//   OpenRouter output doubling (4.125 -> 8.25) that /api/daily-brief named as its biggest move.
//   v59 puts every model (basket and non-basket alike) in ONE posted-list move pool — the same
//   both-days rule, the same power-of-ten guard, the same stale/carried handling — ranked by the
//   largest absolute % change first, ties by the largest absolute USD per 1M delta, then the
//   model slug; direction (raised or cut) is not a factor. The pick is the top of that pool
//   (pick_kind "posted_list_venue_price_move"; "both_day_venue_cheapest_move" when the picked
//   model's cheapest posted-list price itself moved). Additive keys: posted_list_move_pool
//   {ranking, models, basket_models, outside_basket_models, top}; rows_compared and the v56
//   quiet-day widest-spread fallback are unchanged, and /api/daily-brief's named_finding is the
//   same pick (it reuses dailyFinding).
// v58 (posted-list price move beats the quiet-day fallback): the picker used to pick a model ONLY
//   when its CHEAPEST posted-list INPUT moved (change.cheapest_posted_list_change_kind === 'moved'),
//   so a day where a posted-list venue repriced the model's OUTPUT (or a non-cheapest venue's
//   input) — every change /api/daily-brief counts — was reported as a quiet day with 0 basket
//   models changed. v58: a basket model whose posted-list venue (Venice, OpenRouter, DeepInfra,
//   Surplus posted list — AntSeed's seller ask and the Surplus live spot ask stay excluded) stored
//   on BOTH stored days repriced its INPUT OR OUTPUT price is a change pick:
//   pick_kind "posted_list_venue_price_move", pick_reason
//   "posted_list_venue_price_moved_on_both_day_venues", top-level named_move {venue, label,
//   field, from, to, pct, direction, input, output} (the biggest posted-list move on the picked
//   model, also carried as change.named_move), and the headline / page / card name that venue,
//   field and from -> to. Ranking: (1) cheapest posted-list price moved (v39, pick_kind
//   "both_day_venue_cheapest_move", unchanged), (2) a posted-list venue's own input or output
//   price moved (v58, ranked by the largest |%| of that move, then the input spread), (3) largest
//   input spread (spread_max_pct), (4) the fixed basket order. The quiet-day fallback (v56) is
//   used ONLY when no basket model has a posted-list move at all. The power-of-ten guard, the
//   both-days rule, nulls never $0 and every v51/v56/v57 field are unchanged (additive keys only).
// v56 (quiet-day fallback): when no basket model's cheapest posted-list price moved on a
//   posted-list venue stored on BOTH stored days (the 01-02 case: pick null, reasons
//   no_both_day_venue_cheapest_move + unchanged, so the daily post and card were a non-event),
//   the payload still names ONE model: the basket model (guard-skipped candidates excluded) with
//   the WIDEST both-day posted-list spread between its cheapest and next-cheapest posted-list
//   venue (Venice, OpenRouter, DeepInfra, Surplus only — AntSeed's seller ask and Surplus's live
//   spot ask excluded, a free row is not a price), fresh venue reads first, then widest spread,
//   then the fixed basket order. Additive keys: pick_kind 'quiet_day_spread', pick_reason
//   'no_price_moved_widest_gap', model, venues, cheapest, cheapest_posted_list, next_cheapest,
//   next_posted_list, spread_pct, change null, reasons code quiet_day_fallback, quiet_day block;
//   pick_venue_stale / pick_stale flag a carried/stale cheapest venue as on a change pick.
//   /finding prints the quiet-day line (id="quiet-day-line"), /card/finding.png|svg draw it.
// v39 (from Ines's second outside recount on New Eden #6425, 2026-12-31 ~22:1xZ):
//   the 12-31 pick (deepseek-v4-flash-0731) was a NON-EVENT: the 12-30 stored snapshot had 0 rows
//   for DeepInfra and 0 for Surplus (vs 45 and 123 on 12-31), so "the cheapest venue changed" was
//   mostly two venues starting to be recorded. v39 fixes the picker and its JSON contract:
//   (1) COMPARE ONLY VENUES STORED ON BOTH DAYS — a venue recorded on one of the two days only is
//       never a price change; it is listed in change.venues_added / change.venues_removed;
//   (2) a TIE THAT GROWS at the same cheapest price is labelled "tie_added", never "changed";
//   (3) moved_venue is named ONLY when it was in the cheapest set on one of the two days (over
//       both-day venues) and its OWN price moved — never because a competitor appeared/disappeared;
//   (4) a model is PICKED only when the cheapest posted-list price itself moved on a venue stored
//       on both days; otherwise pick = null with a machine-readable reasons[] (never a fabricated
//       change) and headline = null;
//   (5) the v36 power-of-ten both-sides guard, skipped[], cheapest_posted_list vs
//       cheapest_including_asks and the named moved venue all stay;
//   (6) a COVERAGE block: per venue, rows stored on the previous day, on today, and the overlap.
//
// v36 (from Ines's outside recount on New Eden #6403, 2026-12-31 ~21:03Z):
//   (1) the POWER-OF-10 MOVE GUARD — a candidate is skipped when a venue's input AND output both
//       moved by an exact power of ten between the two stored days (cur / prev = 10^k, k a
//       non-zero integer): the signature of a decimal slip or a unit/variant mismatch in one
//       stored row, not a repricing. The picker falls back to the next candidate in the same
//       documented order; `skipped` lists every skipped model x venue with its reason, and
//       `power_of_10_scan` counts every such row across ALL models in the two stored days;
//   (2) the venue that moved is NAMED in the JSON (`change.moved_venue`, `change.moved_venues`)
//       and in the headline, and the cheapest claim is SPLIT: `cheapest_posted_list` (Venice,
//       OpenRouter, DeepInfra, Surplus — AntSeed EXCLUDED) against `cheapest_including_asks`
//       (AntSeed's seller ask included, kind "ask"), with `pricing_rule` written out in words.
//
// One model, named, ready to post: the cheapest posted-list venue for it across the board's
// venues, the price on every venue, what changed against the previous stored day, and a
// code-made card URL. Computed ONLY from the stored day snapshots (D1 table `snapshots`, the same
// rows GET /api/prices?snapshot=<day> serves) — never a fresh upstream read — so the day's X post
// and anyone who checks it read the same numbers.
//
// What is compared — the posted list price pair per venue (the v30/v31/v32 rule, unchanged):
//   venice     snapshot `v`  [input, output]  posted list price
//   openrouter snapshot `o`                   posted list price
//   deepinfra  snapshot `d`                   posted list price
//   surplus    snapshot `p`                   posted list price (surplus.lowest, falling back to surplus.reference)
//   antseed    snapshot `a`                   ONE SELLER'S ASK (the cheapest paid trusted listing; a free listing is null) — never called a list price
// The Surplus LIVE SPOT ASK (snapshot `x`) is never an input. A free row (f === 1) is not a price.
// A venue that does not list the model on the day (no finite positive price for BOTH input and
// output) is "not listed": input_usd / output_usd are null, never $0.
//
// The picker (deterministic, documented in FINDING_PICK_RULE and on /api-docs):
//   pool   the fixed popular basket (POPULAR_BASKET, the same basket as /api/index): candidates
//          whose row exists in the day's snapshot and is listed on at least 3 of the five venues
//   rank   1. cheapest venue changed vs the previous stored day (changed first)
//          2. largest input spread between the cheapest and the most expensive venue
//          3. the fixed basket order (POPULAR_BASKET) — the deterministic tie-break
//   guard  a candidate is skipped when any venue moved by an exact power of ten on BOTH input and
//          output between the two stored days (FINDING_POW10_RULE); the next candidate in the same
//          order is used; `skipped` lists each one with reason "exact_power_of_10_both_sides"
//   return the winner and the next 5 models in `runners`.
//
// cheapest: the venue(s) tied at the lowest input price across ALL FIVE venues (AntSeed's ask
// included): `cheapest.venue` is the first tied venue in board order (venice, openrouter,
// antseed, deepinfra, surplus), `cheapest.tied_with` names the rest, `cheapest.tied` is true,
// `cheapest.kind` is "ask" when the winning venue is AntSeed. v36 adds the two claims to quote:
//   cheapest_posted_list     the lowest posted input among Venice, OpenRouter, DeepInfra and
//                            Surplus ONLY (AntSeed excluded), kind "posted_list" (null when none)
//   cheapest_including_asks  the lowest input across all five venues (AntSeed's ask included),
//                            kind "ask" when the winner is AntSeed, else "posted_list"
// spread_pct: the cheapest input vs the NEXT CHEAPEST distinct input price (all five venues, 0
// when every listing venue posts the same input price, null when there is no second price);
// spread_max_pct: the cheapest vs the MOST EXPENSIVE posted input (the picker's second key);
// spread_posted_list_pct: the same gap computed over the posted-list venues only.
//
// Errors: no stored snapshot at all (or D1 unreadable) is 503 {"error": ...}, never zeros; a
// pinned ?day=<YYYY-MM-DD> that is not stored is 404 {"error": ...} with the days that are stored;
// a malformed day is 400.

import { pageShell, esc } from './site.js';
import { INDEX_VENUES, INDEX_VENUE_LABELS, INDEX_MIN_VENUES, venuePrices, rowsByKey, selectBasket } from './basket-index.js';
import { leaderboardSnapshotBlock, LEADERBOARD_POSTED_LIST_VENUES } from './leaderboard.js';
import { p1m } from './pages.js';
// v46: one short cleared-volume line next to the AntSeed ask coverage (what buyers settled in the
// last 24h, from antseedstats.com — an unavailable read says so, never $0)
import { findingClearedLine } from './cleared.js';
// v48: per-venue read dates and the priced_but_stale state
import { venueReadInfo, SNAPSHOT_VENUE_READ_KEYS } from './venue-reads.js';

export const FINDING_BASKET = 'popular';
export const FINDING_MIN_VENUES = INDEX_MIN_VENUES; // 3
export const FINDING_RUNNERS = 5;
export const FINDING_HEADLINE_MAX = 280;
/** v36: the posted list venues — Venice, OpenRouter, DeepInfra, Surplus (AntSeed is an ask). */
export const FINDING_POSTED_LIST_VENUES = LEADERBOARD_POSTED_LIST_VENUES;
/** v36: the relative tolerance on the 10^k ratio for the power-of-10 move guard. */
export const FINDING_POW10_TOL = 1e-6;
/** v36: how many scanned power-of-10 rows are listed (the count is always the full count). */
export const FINDING_POW10_SCAN_CAP = 25;
export const FINDING_POW10_REASON = 'exact_power_of_10_both_sides';

/** v39: the both-days rule, carried in the JSON as `both_day_rule` and printed on the page.
 *  v58: the pick is also made when a posted-list venue stored on both days repriced the model's
 *  input OR output (not only when the cheapest posted-list input moved). */
export const FINDING_BOTH_DAY_RULE =
  'a venue is compared between the two stored days ONLY when it is listed on BOTH days (stored on the previous stored day AND on this day). A venue recorded on only one of the two days is never counted as a price change: it is listed in change.venues_added (listed today, not stored on the previous day) or change.venues_removed (stored on the previous day, not listed today). The cheapest posted-list price is compared over the posted-list venues stored on BOTH days only; v58: a model is picked when that cheapest posted-list price moved between the two days, OR when any posted-list venue stored on both days (Venice, OpenRouter, DeepInfra, Surplus posted list — AntSeed\'s seller ask and the Surplus live spot ask excluded) repriced the model\'s input OR output price. A tie that grows at the same cheapest price (another venue arriving at or matching the already-cheapest price) is labelled "tie_added", never "changed".';

/** v58: the change pick made when a posted-list venue's own input OR output price moved on a
 *  venue stored on both days (not only the cheapest posted-list input). */
export const FINDING_PL_MOVE_PICK_KIND = 'posted_list_venue_price_move';
export const FINDING_PL_MOVE_PICK_REASON = 'posted_list_venue_price_moved_on_both_day_venues';
export const FINDING_PL_MOVE_RULE =
  'v59: ANY model (basket or non-basket alike) whose posted-list venue (Venice, OpenRouter, DeepInfra or the Surplus posted list price — NEVER AntSeed\'s seller ask and NEVER the Surplus live spot ask) stored on BOTH stored days repriced the model\'s INPUT or OUTPUT price is a change pick, named with the venue, the field and from -> to (top-level named_move {venue, label, field, from, to, pct, direction} and change.moved_venues). Every such model goes into ONE pool ranked by: (1) the largest absolute % change of its biggest posted-list move, (2) ties broken by the largest absolute USD per 1M delta of that move, (3) then the model slug; direction (raised or cut) is not a factor. The pick is the top of that pool (pick_kind "posted_list_venue_price_move"; "both_day_venue_cheapest_move" when the picked model\'s cheapest posted-list price itself moved, v39). The quiet-day fallback (pick_kind "quiet_day_spread") is used ONLY when no model has a posted-list move at all. The power-of-ten guard still skips a candidate whose venue moved by 10^k on BOTH sides.';

/** v58: the posted-list moves a model's change carries — venues listed on BOTH stored days whose
 *  own input or output price moved, filtered to the posted-list venues (AntSeed's seller ask and
 *  the Surplus live spot ask are never in it). Pure. Returns the change.moved_venues entries. */
export function postedListVenueMoves(change) {
  const out = [];
  for (const mv of Array.isArray(change?.moved_venues) ? change.moved_venues : []) {
    if (!mv || !FINDING_POSTED_LIST_VENUES.includes(mv.venue)) continue;
    if (!mv.input && !mv.output) continue;
    out.push(mv);
  }
  return out;
}

/** v58: the single posted-list move a pick is named after — the biggest |%| move among the model's
 *  posted-list venue moves (ties: input before output, then |USD delta|, then board order), in
 *  the same shape findingHeadline / the page / the card read: { venue, label, field, from, to,
 *  pct, direction, input, output, moves_on_model }. Null when no posted-list venue repriced the
 *  model on a venue stored on both days. Pure. */
export function postedListNamedMove(change, { by = 'pct' } = {}) {
  const mvs = postedListVenueMoves(change);
  if (!mvs.length) return null;
  const fields = [];
  for (const mv of mvs) {
    for (const field of ['input', 'output']) {
      const side = mv[field];
      if (!side) continue;
      fields.push({
        venue: mv.venue,
        label: mv.label ?? mv.venue,
        field,
        from: side.from,
        to: side.to,
        pct: side.pct ?? null,
        direction: side.direction ?? (side.to > side.from ? 'raised' : 'cut'),
        delta: Math.abs(side.to - side.from),
      });
    }
  }
  if (!fields.length) return null;
  const byPct = (a, b) => Math.abs(b.pct ?? 0) - Math.abs(a.pct ?? 0);
  const byDelta = (a, b) => b.delta - a.delta;
  fields.sort((a, b) => (by === 'delta' ? (byDelta(a, b) || byPct(a, b)) : byPct(a, b))
    || (a.field === b.field ? 0 : (a.field === 'input' ? -1 : 1))
    || (by === 'delta' ? 0 : byDelta(a, b))
    || (INDEX_VENUES.indexOf(a.venue) - INDEX_VENUES.indexOf(b.venue)));
  const top = fields[0];
  const side = { from: top.from, to: top.to, pct: top.pct, direction: top.direction };
  return {
    venue: top.venue,
    label: top.label,
    field: top.field,
    from: top.from,
    to: top.to,
    pct: top.pct,
    direction: top.direction,
    input: top.field === 'input' ? side : null,
    output: top.field === 'output' ? side : null,
    delta: top.delta,
    moves_on_model: mvs.length,
  };
}

/** v58: the picker's key for a candidate's posted-list move — the largest |pct| of its posted-list
 *  venue moves (0 when it has none). Pure. */
export function postedListMoveKey(change) {
  const nm = postedListNamedMove(change);
  return nm ? Math.abs(nm.pct ?? 0) : 0;
}

/** v59: the ranking key of a posted-list move candidate — the model's biggest posted-list move
 *  (postedListNamedMove: the largest |%| move on a posted-list venue stored on both days) scored
 *  by its exact |%| change (|to - from| / from * 100), its exact |USD per 1M| delta, then the
 *  model slug. Direction is never a factor: a raise and a cut of the same size rank the same.
 *  Null when the candidate has no posted-list move. Pure. */
export function postedListMoveRank(cand) {
  const nm = postedListNamedMove(cand?.change);
  if (!nm) return null;
  const from = Number(nm.from);
  const to = Number(nm.to);
  const finite = Number.isFinite(from) && Number.isFinite(to);
  const r6 = (n) => Math.round(n * 1e6) / 1e6;
  const pct = r6(finite && from > 0 ? (Math.abs(to - from) / from) * 100 : Math.abs(nm.pct ?? 0));
  const delta = r6(finite ? Math.abs(to - from) : Math.abs(nm.delta ?? 0));
  return { pct, delta, slug: String(cand?.slug ?? '') };
}

/** v59: the posted-list move ranking rule, carried in the JSON as `posted_list_move_pool.ranking`. */
export const FINDING_PL_MOVE_RANK_RULE =
  'posted_list_move_pool.ranking — v59: every posted-list move candidate — basket and non-basket models alike, on a posted-list venue (Venice, OpenRouter, DeepInfra, the Surplus posted list price; NEVER AntSeed\'s seller ask and NEVER the Surplus live spot ask) stored on BOTH stored days — is ranked in ONE pool: (1) largest absolute % change of its biggest posted-list move first, (2) ties broken by the largest absolute USD per 1M delta of that move, (3) then the model slug (A to Z). Direction (raised or cut) is not a factor. The same both-days rule and the same power-of-ten guard apply to every model in the pool.';

/** v59: compare two posted-list move candidates for the pick: largest |%| first, then largest
 *  |USD delta|, then model slug (A to Z), then the candidate's own order. Pure. */
export function comparePostedListMoveCandidates(a, b) {
  const x = postedListMoveRank(a);
  const y = postedListMoveRank(b);
  if (!x || !y) return (y ? 1 : 0) - (x ? 1 : 0);
  if (x.pct !== y.pct) return y.pct - x.pct;
  if (x.delta !== y.delta) return y.delta - x.delta;
  const s = x.slug.localeCompare(y.slug);
  if (s) return s;
  return (a.order ?? 0) - (b.order ?? 0);
}

/** v51: what rows_compared counts, said in the JSON itself — the both-days priced-model intersection. */
export const FINDING_ROWS_COMPARED_NOTE =
  'v51: rows_compared is the size of the both-days priced-model intersection (coverage.models.rows_both_days): the models that carry a posted list price on BOTH stored days. Every change count in this payload is reported out of it — read any change count as "N changed of rows_compared compared". It is null when there is no earlier stored day. It is NOT power_of_10_scan.rows_compared, which counts model x venue pairs present on both days.';

/** v39: the change kinds for the cheapest venue set (posted list and all five venues). */
export const FINDING_CHANGE_KINDS = [
  'moved', // the cheapest price itself moved (the only kind that can be picked)
  'tie_added', // same cheapest price; another venue arrived at / matched it (a growing tie)
  'tie_removed', // same cheapest price; a tied venue left the tie
  'set_changed_same_price', // same cheapest price; the set changed with the same size
  'unchanged', // same cheapest price, same set
  'no_comparison', // no previous stored day, the model is not listed there, or no both-day venue
];

/** v39: the machine-readable reason codes carried in `reasons` when pick is null. */
export const FINDING_REASONS = {
  no_earlier_stored_day: 'no earlier stored day: a change needs a stored day before this one, so nothing is picked',
  no_both_day_posted_list_venue: 'no basket model is listed on a posted-list venue on BOTH stored days: there is nothing to compare',
  no_both_day_venue_cheapest_move: 'no basket model\'s cheapest posted-list price moved on a venue stored on both days',
  tie_added_only: 'the only cheapest-set changes are ties growing at the same cheapest price (tie_added), not a price move',
  venues_added_unpriced: 'a venue newly recorded on this day (change.venues_added) is not a price change and is excluded from the comparison',
  coverage_growth: 'the stored snapshot recorded more rows for at least one venue today than on the previous stored day (see coverage): an appearing venue is not a repricing',
  unchanged: 'every both-day posted-list venue posted the same input AND output price on both stored days (v58: a posted-list venue repricing either side is a change pick)',
  all_candidates_skipped_by_power_of_10_guard: 'every candidate with a both-day cheapest move was skipped by the power-of-ten guard (see skipped)',
  lost_venue_affects_cheapest_set: 'a venue that had rows on the baseline day has none today (see coverage.venues_lost) and it was in the baseline day\'s cheapest set for a basket model: it is not a both-day venue, so the cheapest price it posted on the baseline day is not compared against today\'s — the remaining both-day venues are',
  stale_venue_carried_rows: 'a venue lists priced rows today whose rows are carried from a read older than the snapshot day (or its read is marked stale/carried in the snapshot metadata): see coverage.venues_stale — it is priced_but_stale, NOT newly added and NOT lost, but its carried prices are not a fresh read of this day',
  // v49: the pick's own cheapest venue is priced_but_stale — the claim is flagged, not hidden
  pick_venue_price_carried: 'the pick\'s cheapest venue (cheapest / cheapest_including_asks, tied venues included) is priced_but_stale: its price was carried from a read older than the snapshot day (see coverage.venues_stale and pick_stale) — the cheapest-venue claim rests on that carried price, not a fresh read of this day',
  // v56: no posted-list price moved on a both-day venue, so the payload names the widest gap instead
  quiet_day_fallback: 'no basket model had a posted-list move on a venue stored on both days — its cheapest posted-list price did not move AND no posted-list venue (Venice, OpenRouter, DeepInfra, Surplus posted list) repriced its input or output — so nothing is a change pick: the quiet-day fallback names the basket model with the widest both-day posted-list spread instead (pick_kind "quiet_day_spread", pick_reason "no_price_moved_widest_gap"). It is a named GAP, not a price move: change stays null',
};

/** v56: the quiet-day fallback — carried in the JSON as pick_kind / pick_reason and in quiet_day.rule. */
export const FINDING_QUIET_DAY_KIND = 'quiet_day_spread';
export const FINDING_QUIET_DAY_PICK_REASON = 'no_price_moved_widest_gap';
export const FINDING_QUIET_DAY_CODE = 'quiet_day_fallback';
export const FINDING_QUIET_DAY_RULE =
  'quiet-day fallback (v56; v58: only when NO basket model has a posted-list move at all — neither its cheapest posted-list price nor any posted-list venue\'s own input or output price moved on a venue stored on BOTH stored days; a posted-list move is a change pick, pick_kind "posted_list_venue_price_move"): when no basket model had a posted-list move on a venue stored on BOTH stored days, the payload still names one model instead of leaving model null: the basket model (candidates skipped by the power-of-ten guard excluded) with the WIDEST both-day posted-list spread — the gap between its cheapest and its next-cheapest posted-list venue (Venice, OpenRouter, DeepInfra, Surplus ONLY: AntSeed\'s seller ask and Surplus\'s live spot ask are excluded from this comparison and a free row is not a price, exactly as in the rest of the finding) among the posted-list venues listed on BOTH stored days. A model whose both-day posted-list venues all tie at one input price has no next-cheapest venue and no spread, so it is never named here; a model with fewer than two both-day posted-list venues is never named either. Fresh venue reads rank ahead of a spread that rests on a carried/stale venue read (coverage.venues_stale), then the widest spread_pct, then the fixed basket order. pick_kind is "quiet_day_spread" and pick_reason is "no_price_moved_widest_gap": it is a named gap, NOT a price change — change stays null, reasons[] carries quiet_day_fallback, pick_venue_stale / pick_stale flag a carried/stale cheapest venue exactly as on a change pick, and cheapest / cheapest_posted_list / next_cheapest / next_posted_list / spread_pct describe the gap itself.';

/** v56: the quiet-day line — one sentence naming the model and the widest both-day posted-list gap. */
export function quietDayLine(f) {
  const q = f?.quiet_day ?? null;
  const cpl = f?.cheapest_posted_list ?? null;
  const next = f?.next_cheapest ?? f?.next_posted_list ?? null;
  const name = f?.model?.name ?? f?.model?.slug ?? 'this model';
  if (!q || !cpl || !next) return null;
  const when = f?.pinned === true && f?.day ? ` on ${f.day}` : ' today';
  const tied = cpl.tied ? ` (tied with ${(cpl.tied_with ?? []).map(labelOf).join(', ')})` : '';
  const mult = q.multiple ?? null;
  return `No posted-list price moved${when}. Widest gap: ${name} — ${cpl.label} ${p1m(cpl.input_usd)} in/${p1m(cpl.output_usd)} out${tied} vs ${next.label} ${p1m(next.input_usd)} in/${p1m(next.output_usd)} out${mult === null ? '' : `, ${mult} times more`}.`;
}

/** v56: one candidate's both-day posted-list spread for the quiet-day fallback.
 *  The venues are the candidate's posted-list venues (Venice, OpenRouter, DeepInfra, Surplus —
 *  AntSeed's seller ask and Surplus's live spot ask excluded, a free row is not a price) that are
 *  listed on BOTH stored days (change.both_day_venues). Returns null when fewer than two such
 *  venues list the model, when no second distinct (higher) input price exists, or when the
 *  cheapest input is not a positive number — never zeros. Pure. */
export function quietDaySpreadFor(cand, { staleVenues = [] } = {}) {
  const prices = cand?.prices ?? null;
  const bothDayPl = (cand?.change?.both_day_venues ?? [])
    .filter((v) => FINDING_POSTED_LIST_VENUES.includes(v) && prices && prices[v]);
  if (bothDayPl.length < 2) return null;
  const sorted = bothDayPl.slice().sort((a, b) => (prices[a].input_mu - prices[b].input_mu) || (INDEX_VENUES.indexOf(a) - INDEX_VENUES.indexOf(b)));
  const minMu = prices[sorted[0]].input_mu;
  if (!(minMu > 0)) return null;
  const tiedVenues = sorted.filter((v) => prices[v].input_mu === minMu);
  const nextVenue = sorted.find((v) => prices[v].input_mu > minMu) ?? null;
  if (!nextVenue) return null;
  const nextMu = prices[nextVenue].input_mu;
  if (!(nextMu > minMu)) return null;
  const nextTied = sorted.filter((v) => prices[v].input_mu === nextMu);
  const staleList = Array.isArray(staleVenues) ? staleVenues : [];
  const staleInSpread = [...new Set([...tiedVenues, ...nextTied])].filter((v) => staleList.includes(v));
  const claim = (venue) => ({
    venue,
    label: labelOf(venue),
    input_usd: round6(prices[venue].input_mu / 1e6),
    output_usd: round6(prices[venue].output_mu / 1e6),
  });
  const cheapest = {
    ...claim(tiedVenues[0]),
    tied: tiedVenues.length > 1,
    tied_with: tiedVenues.slice(1),
    kind: 'posted_list',
    venues_considered: bothDayPl.slice(),
  };
  const cheapest_posted_list = { ...cheapest, venues_considered: bothDayPl.slice() };
  const next_cheapest = {
    ...claim(nextVenue),
    tied: nextTied.length > 1,
    tied_with: nextTied.slice(1),
  };
  const next_posted_list = { ...claim(nextVenue) };
  const venues = bothDayPl.map((venue) => ({
    ...claim(venue),
    listed: true,
    posted_list: true,
    kind: 'posted_list',
    stale: staleList.includes(venue),
  }));
  return {
    venues,
    both_day_posted_list_venues: bothDayPl.slice(),
    cheapest,
    cheapest_posted_list,
    next_cheapest,
    next_posted_list,
    spread_pct: round1((nextMu / minMu - 1) * 100),
    multiple: round1(nextMu / minMu),
    fresh: staleInSpread.length === 0,
    stale_venues: staleInSpread,
  };
}

/** v49: the reason code carried in reasons_detail when the pick's cheapest venue is priced_but_stale. */
export const FINDING_PICK_STALE_REASON = 'pick_venue_price_carried';

/** The pricing rule, carried in the JSON as `basis` and printed on the page. */
export const FINDING_BASIS = {
  prices: 'price per 1M tokens (USD) for the model on each of the five venues: Venice (snapshot key v), OpenRouter (o), DeepInfra (d), Surplus (p: surplus.lowest, the cheapest provider behind Surplus\'s reference matrix, falling back to surplus.reference when no lowest provider is listed) — these four are the POSTED LIST PRICES — and AntSeed (a: its cheapest paid trusted listing, ONE SELLER\'S ASK, not a posted list price; see antseed_ask)',
  posted_list: 'posted list prices are Venice (v), OpenRouter (o), DeepInfra (d) and Surplus (p = surplus.lowest falling back to surplus.reference); cheapest_posted_list is the lowest posted input among these four ONLY — AntSeed is never in it',
  antseed_ask: 'AntSeed (a) is one seller\'s ask (the cheapest paid, trusted AntSeed listing at that read), not a posted list price: it is excluded from cheapest_posted_list and from posted-list comparisons, and appears only in cheapest_including_asks (kind "ask") and in the all-five-venue fields (cheapest, next_cheapest, priciest, spread_pct, spread_max_pct, cheapest_venue_changed)',
  ties: 'an exact tie at the cheapest input price counts for every tied venue: the first tied venue in board order (venice, openrouter, antseed, deepinfra, surplus) is named, tied_with names the rest, tied is true',
  spot_ask: 'the Surplus live spot ask (snapshot key x) is excluded — it is a per-offer ask, not a posted list price',
  missing: 'a venue that does not list the model that day (no finite positive price for both input and output, or a free $0 listing) is "not listed": input_usd and output_usd are null, never $0',
  spread: 'spread_pct = cheapest input vs the next cheapest distinct input across the five venues; spread_max_pct = cheapest vs the most expensive input (the picker\'s second key); spread_posted_list_pct = the same gap over the posted-list venues only',
  moved: 'moved_venue is the venue that moved that best explains the day (see moved_venue_rule); moved_venues lists every venue whose input or output changed between the two stored days AND is listed on both of them, in board order',
  both_days: 'v39: a venue is compared between the two stored days only when it is listed on BOTH days (stored on the previous stored day and on this day); a venue recorded on one day only is listed in change.venues_added / change.venues_removed and never counted as a price change. change.cheapest_posted_list_change_kind is one of moved | tie_added | tie_removed | set_changed_same_price | unchanged | no_comparison — "moved" (the cheapest posted-list INPUT itself moved) is the first picker key; v58: a posted-list venue repricing the model\'s input OR output (change.moved_venues filtered to Venice, OpenRouter, DeepInfra and the Surplus posted list) is the second picker key; a growing tie at the same price is "tie_added", never "changed"',
  pick: 'v39: pick is the picked model (null when there is none); model mirrors it. v39: a model is picked when the cheapest posted-list price itself moved between the two stored days on a posted-list venue stored on BOTH days (pick_kind "both_day_venue_cheapest_move"); v58: also when a posted-list venue stored on both days repriced the model\'s input OR output price even though the cheapest posted-list input did not change (pick_kind "posted_list_venue_price_move", pick_reason "posted_list_venue_price_moved_on_both_day_venues", named_move {venue, label, field, from, to, pct, direction} names that venue, field and from -> to; AntSeed\'s seller ask and the Surplus live spot ask are never in it). Otherwise — no posted-list move on any basket model — there is no change pick and the v56 quiet-day fallback names the widest gap (or pick is null with reasons[]; see reasons_detail) and headline is null. The coverage block shows, per venue, rows stored on the previous day, on today, and the overlap',
  coverage_lost: 'v45: coverage.venues_lost is the counted coverage-loss line — the venues that had rows on the baseline day (rows_prev_day > 0) and have none today (rows_today 0): count, venues, labels, split into unavailable (the stored snapshot\'s own metadata records the source did not answer today) and empty (the source answered, 0 rows stored), with affects_cheapest_set / affects_including_asks, affected_models (each basket model for which a lost venue was in the baseline day\'s cheapest set) and a reason in words. A lost venue is not a both-day venue: it is never compared and never a price change',
  coverage_stale: 'v48: coverage.per_venue carries, for each of the five venues in the two stored snapshots, its own read time (read_at), UTC read date (read_date), age in days (age_days at the snapshot\'s reference time), fresh_today, stale, carried, carried_from_day, last_fresh_day (the snapshot day it was last freshly read) and read_source (snapshot_venue_reads | snapshot_read_at_by_source | snapshot_fetched_at | unrecorded — never invented), with today and prev_day blocks. coverage.venues_stale is the priced_but_stale line: the venues with priced rows today (rows_today > 0) whose rows are carried from an older read (read_date older than the snapshot day, or the snapshot metadata marks the read stale/carried): count, venues, labels, state "priced_but_stale", reason_code "stale_venue_carried_rows", affected_models, rows_affected, affects_cheapest_set / affects_including_asks and a reason in words. A priced_but_stale venue is NOT newly added (venues_added) and NOT lost (venues_lost): it has priced rows today, they are just not a fresh read of this day — its stored rows still take part in the comparison',
  power_of_10_guard: 'a candidate is skipped when any venue\'s input AND output both moved by an exact power of ten between the two stored days (cur / prev = 10^k, k a non-zero integer, relative tolerance 1e-6 on each side) — a decimal slip or unit/variant mismatch in one stored row, not a repricing; the picker falls back to the next candidate in the same order',
  pinned: 'pinned is true when ?day=<YYYY-MM-DD> asked for a stored day: the finding was computed from that snapshot day and its read_at (see pinned_note, day, read_at, snapshot_url); false when it used the latest stored day',
  source: 'the stored day snapshots only (D1 table snapshots) — the same rows GET /api/prices?snapshot=<day> serves; no fresh upstream read',
};

/** The deterministic picking rule, carried in the JSON as `pick_rule`. */
export const FINDING_PICK_RULE = {
  pool: 'the fixed popular basket (POPULAR_BASKET, the same basket as /api/index): models whose row exists in the day\'s snapshot and that are listed on at least 3 of the five venues',
  rank: [
    '1. v59: ONE posted-list move pool across ALL models (basket and non-basket alike) — a posted-list venue stored on BOTH days (Venice, OpenRouter, DeepInfra, Surplus posted list — AntSeed\'s seller ask and the Surplus live spot ask excluded) repriced the model\'s input OR output price (change.moved_venues filtered to the posted-list venues: the same posted-list changes /api/daily-brief counts), or the cheapest posted-list price moved on a venue stored on BOTH days (v39: change.cheapest_posted_list_change_kind is "moved"). Ranked largest absolute % change first, ties by largest absolute USD per 1M delta, then the model slug; direction (raised or cut) is not a factor. pick_kind "both_day_venue_cheapest_move" when the picked model\'s cheapest posted-list price itself moved, otherwise "posted_list_venue_price_move"',
    '2. v58: a posted-list venue stored on BOTH days (Venice, OpenRouter, DeepInfra, Surplus posted list — AntSeed\'s seller ask and the Surplus live spot ask excluded) repriced a basket model\'s input OR output price (change.moved_venues filtered to the posted-list venues: the same posted-list changes /api/daily-brief counts) — the same pool as every other model (v59), named with venue, field and from -> to — pick_kind "posted_list_venue_price_move"',
    '3. largest input spread between the cheapest and the most expensive venue (spread_max_pct, descending)',
    '4. the fixed basket order (POPULAR_BASKET) — the deterministic tie-break',
  ],
  pick: 'v59: the pick is the top of ONE posted-list move pool across ALL models (basket and non-basket alike): a model whose posted-list venue stored on both days repriced its input OR output — or whose cheapest posted-list price itself moved on a venue stored on both days (v39, pick_kind "both_day_venue_cheapest_move"; otherwise pick_kind "posted_list_venue_price_move", pick_reason "posted_list_venue_price_moved_on_both_day_venues", top-level named_move {venue, label, field, from, to, pct, direction} = the biggest posted-list move on the picked model). The pool is ranked by the largest absolute % change first, ties by the largest absolute USD per 1M delta, then the model slug; direction (raised or cut) is not a factor. v58: so the daily finding sees every posted-list change /api/daily-brief counts, and the biggest one is the pick. If no candidate qualifies there is no change pick and reasons[] says why (no_earlier_stored_day, no_both_day_venue_cheapest_move, tie_added_only, venues_added_unpriced, coverage_growth, unchanged, all_candidates_skipped_by_power_of_10_guard) — the board never fabricates a change out of a venue appearing, disappearing or a growing tie. v56: with no change pick the QUIET-DAY FALLBACK still names a model when one qualifies: the basket model with the widest both-day posted-list spread (pick_kind "quiet_day_spread", pick_reason "no_price_moved_widest_gap", reasons carries quiet_day_fallback, change stays null) — a named gap, never a price move; with no such model either, pick, model and headline are null',
  guard: 'before a candidate is picked it is skipped when any venue\'s input AND output both moved by an exact power of ten between the two stored days (ratio 10^k, k a non-zero integer, relative tolerance 1e-6 on each side): the suspect move is listed in skipped with reason "exact_power_of_10_both_sides" and the next candidate in the same order is used. power_of_10_scan counts every model x venue row across ALL models in the two stored days that moved the same way (listed, capped at 25). If every candidate is skipped, the top-ranked one is returned with power_of_10_guard.all_candidates_skipped true',
  runners: 'the winner and the next 5 models in the same order (runners), skipping any candidate the power-of-10 guard skipped',
  pin: 'GET /api/finding?day=<YYYY-MM-DD> pins a stored day; the previous stored day before it is the change baseline',
};

/** v36: the pricing rule as one sentence-per-claim string, carried in the JSON as `pricing_rule`. */
export const FINDING_PRICING_RULE =
  'prices are USD per 1M tokens. Posted list prices are Venice (snapshot key v), OpenRouter (o), DeepInfra (d) and Surplus (p = surplus.lowest, the cheapest provider behind Surplus\'s reference matrix, falling back to surplus.reference when no lowest provider is listed). AntSeed (a) is ONE SELLER\'S ASK (the cheapest paid, trusted AntSeed listing at that read), NOT a posted list price: it is excluded from cheapest_posted_list and from posted-list comparisons, and appears only in cheapest_including_asks (kind "ask") and in the all-five-venue fields (cheapest, next_cheapest, priciest, spread_pct, spread_max_pct, cheapest_venue_changed). The Surplus live spot ask (x) is never used. A venue that does not list the model is "not listed" (null), never $0. An exact tie at the cheapest input counts for every tied venue.';

/** v36: the power-of-10 guard rule, carried in the JSON as `power_of_10_guard.rule`. */
export const FINDING_POW10_RULE =
  'a candidate model is skipped when a venue\'s input AND output both moved by an exact power of ten between the two stored days (cur / prev = 10^k, k a non-zero integer, relative tolerance 1e-6 on each side): that is the signature of a decimal slip or a unit/variant mismatch in one stored row, not a repricing. The picker falls back to the next candidate in the same order. Every skipped candidate and venue is listed in `skipped` with reason "exact_power_of_10_both_sides"; `power_of_10_scan` counts every model x venue row across ALL models in the two stored days that moved the same way (listed, capped at 25).';

/** v36: how the venue that moved is chosen, carried in the JSON as `change.moved_venue_rule`. */
export const FINDING_MOVED_RULE =
  'moved_venue is named ONLY when its own price moved AND it was in the cheapest set (over the venues listed on BOTH stored days, all five venues or the posted-list venues) on the previous day or on this day: it was the cheapest on both days and its own price moved, it became cheapest because its own posted-list price moved, or it was the cheapest and its own price move is what took the cheapest price away from it. A venue whose price moved but was never cheapest, or a venue that became cheapest only because a competitor appeared or disappeared (not stored on both days), is never named. Among the qualifying venues: one whose membership in the cheapest set changed comes first, then the largest relative move (input when input moved, else output), then board order. moved_venues lists every venue listed on BOTH days whose input or output changed, in board order.';

/** v45: the source status a stored snapshot's OWN metadata records for each venue (the `counts`
 *  block, the `antseed` block and the `surplus` block makeSnapshot writes). Pure.
 *    'unavailable'  the snapshot records that this source did not answer that day (a null count,
 *                   e.g. counts.deepinfra_priced === null, or a null antseed / surplus block);
 *    'ok'           the snapshot records the source's read for that day;
 *    'unknown'      a snapshot stored before those metadata blocks existed (no counts / block key).
 *  Note: Venice and OpenRouter counts are never null in a stored snapshot (a failed read is 0 rows),
 *  so their failed read shows up as rows_today 0 with status 'ok' — reported as lost_reason
 *  'no_rows_today', never as a claimed failure. */
export const FINDING_VENUE_SOURCE_STATUS = ['ok', 'unavailable', 'unknown'];

/** v48: the reason code carried by a priced_but_stale venue and its block. */
export const FINDING_STALE_REASON = 'stale_venue_carried_rows';
/** v48: where a per-venue read time came from — never invented. */
export const FINDING_VENUE_READ_SOURCES = ['snapshot_venue_reads', 'snapshot_read_at_by_source', 'snapshot_fetched_at', 'unrecorded'];
/** v48: the venue states coverage reports per venue (priced_but_stale is its own state, separate
 *  from lost and from appeared_today). */
export const FINDING_VENUE_STATES = ['priced_but_stale', 'lost', 'appeared_today', 'priced', 'unpriced'];
export const FINDING_STALE_WORDING =
  'priced_but_stale: priced rows today carried from an older read — not back (not newly added: venues_added) and not stale-lost (not lost: venues_lost); it has priced rows today, they are just not a fresh read of this snapshot day';

export function venueSourceStatus(snap) {
  const out = {};
  const known = (k) => ['ok', 'unavailable', 'unknown'].includes(k);
  const s = snap && typeof snap === 'object' ? snap : null;
  const counts = s && s.counts && typeof s.counts === 'object' ? s.counts : null;
  const fromCount = (key) => {
    if (!counts || !(key in counts)) return 'unknown';
    return counts[key] === null ? 'unavailable' : 'ok';
  };
  out.venice = s ? fromCount('venice_text_priced') : 'unknown';
  out.openrouter = s ? fromCount('openrouter_priced') : 'unknown';
  out.antseed = s && ('antseed' in s) ? (s.antseed === null ? 'unavailable' : 'ok') : 'unknown';
  out.deepinfra = s ? fromCount('deepinfra_priced') : 'unknown';
  out.surplus = s && ('surplus' in s) ? (s.surplus === null ? 'unavailable' : 'ok') : 'unknown';
  for (const v of INDEX_VENUES) if (!known(out[v])) out[v] = 'unknown';
  return out;
}

/** v45: when a venue had rows on the baseline day but none today (a lost venue), was it in the
 *  baseline day's CHEAPEST SET for a basket model? Pure.
 *  lostVenues: venue keys (or {venue} objects). Returns
 *    { affects_cheapest_set, affects_including_asks, affected_models: [{slug, name, venue,
 *      venue_label, in_posted_list_cheapest_set, in_including_asks_cheapest_set,
 *      baseline_input_usd, baseline_output_usd}], reason }
 *  A lost posted-list venue affects the picker's cheapest set when its baseline input price was
 *  the lowest posted-list input for that model on the baseline day (a tie counts); a lost AntSeed
 *  venue affects cheapest_including_asks when its ask was the lowest across all five venues.
 *  Nothing is claimed when there is no baseline day or no lost venue. */
export function lostVenueCheapestImpact(prevRows, curRows, lostVenues, { prevDay = null, minVenues = FINDING_MIN_VENUES, statusByVenue = null } = {}) {
  const lost = (Array.isArray(lostVenues) ? lostVenues : [])
    .map((v) => (typeof v === 'string' ? v : v?.venue))
    .filter((v) => INDEX_VENUES.includes(v));
  const out = { affects_cheapest_set: false, affects_including_asks: false, affected_models: [], reason: null };
  if (!lost.length || !prevDay) return out;
  const prevByKey = rowsByKey(prevRows);
  const { basket } = selectBasket(curRows, { minVenues });
  const minInput = (prices, list) => {
    let m = null;
    for (const v of list) if (prices[v] && (m === null || prices[v].input_mu < m)) m = prices[v].input_mu;
    return m;
  };
  for (const m of basket) {
    const prevRow = prevByKey.get(m.key);
    if (!prevRow) continue;
    const prices = venuePrices(prevRow);
    const listedAll = INDEX_VENUES.filter((v) => prices[v]);
    const listedPl = FINDING_POSTED_LIST_VENUES.filter((v) => prices[v]);
    const minPl = minInput(prices, listedPl);
    const minAll = minInput(prices, listedAll);
    for (const venue of lost) {
      if (!prices[venue]) continue;
      const postedList = FINDING_POSTED_LIST_VENUES.includes(venue);
      const inPl = postedList && minPl !== null && prices[venue].input_mu === minPl;
      const inAll = minAll !== null && prices[venue].input_mu === minAll;
      if (!inPl && !inAll) continue;
      out.affected_models.push({
        slug: m.slug,
        name: m.name,
        venue,
        venue_label: labelOf(venue),
        in_posted_list_cheapest_set: inPl,
        in_including_asks_cheapest_set: inAll,
        baseline_input_usd: round6(prices[venue].input_mu / 1e6),
        baseline_output_usd: round6(prices[venue].output_mu / 1e6),
      });
      if (inPl) out.affects_cheapest_set = true;
      if (inAll) out.affects_including_asks = true;
    }
  }
  const parts = [];
  for (const venue of lost) {
    const entries = out.affected_models.filter((e) => e.venue === venue);
    if (!entries.length) continue;
    const names = [...new Set(entries.map((e) => e.slug))];
    const shown = names.slice(0, 3).join(', ') + (names.length > 3 ? `, +${names.length - 3} more` : '');
    const setWord = entries.some((e) => e.in_posted_list_cheapest_set)
      ? 'cheapest posted-list set'
      : 'cheapest set including AntSeed\'s seller ask';
    const status = statusByVenue && statusByVenue[venue] === 'unavailable'
      ? 'its source did not answer today (the stored snapshot records it unavailable)'
      : 'the stored snapshot holds 0 rows for it today';
    parts.push(`${labelOf(venue)} (${venue}) was in the baseline day's ${setWord} on ${prevDay} for ${names.length} basket model${names.length === 1 ? '' : 's'} (${shown}) and ${status}`);
  }
  if (parts.length) {
    out.reason = `${parts.join('; ')}. A lost venue is not a both-day venue, so it is left out of the comparison: today's cheapest set is computed over the remaining both-day venues only, and those models' baseline cheapest price is not compared against it.`;
  }
  return out;
}

/** v48: what a priced_but_stale venue affects today. Pure.
 *  staleVenues: venue keys (or {venue} objects). readByVenue: the venueReadInfo map for today.
 *  Returns { affects_cheapest_set, affects_including_asks, affected_models: [{slug, name, venue,
 *    venue_label, input_usd, output_usd, in_posted_list_cheapest_set,
 *    in_including_asks_cheapest_set, read_at, read_date, age_days, carried_from_day}],
 *    rows_affected: {venue: n}, reason }
 *  affected_models lists every basket model the stale venue prices today (with whether its carried
 *  price is in today's cheapest set); rows_affected counts every priced row today on that venue.
 *  A priced_but_stale venue is not newly added and not lost: it has priced rows today. */
export function staleVenueImpact(curRows, staleVenues, { minVenues = FINDING_MIN_VENUES, readByVenue = null, curDay = null } = {}) {
  const stale = (Array.isArray(staleVenues) ? staleVenues : [])
    .map((v) => (typeof v === 'string' ? v : v?.venue))
    .filter((v) => INDEX_VENUES.includes(v));
  const out = { affects_cheapest_set: false, affects_including_asks: false, affected_models: [], rows_affected: {}, reason: null };
  if (!stale.length) return out;
  const curByKey = rowsByKey(curRows);
  const { basket } = selectBasket(curRows, { minVenues });
  const rowsAffected = {};
  for (const v of stale) rowsAffected[v] = 0;
  const curPrices = new Map();
  for (const [key, row] of curByKey) {
    const p = venuePrices(row);
    curPrices.set(key, p);
    for (const v of stale) if (p[v]) rowsAffected[v] += 1;
  }
  const minInput = (prices, list) => {
    let m = null;
    for (const v of list) if (prices[v] && (m === null || prices[v].input_mu < m)) m = prices[v].input_mu;
    return m;
  };
  for (const m of basket) {
    const prices = curPrices.get(m.key);
    if (!prices) continue;
    const listedAll = INDEX_VENUES.filter((v) => prices[v]);
    const listedPl = FINDING_POSTED_LIST_VENUES.filter((v) => prices[v]);
    const minPl = minInput(prices, listedPl);
    const minAll = minInput(prices, listedAll);
    for (const venue of stale) {
      if (!prices[venue]) continue;
      const postedList = FINDING_POSTED_LIST_VENUES.includes(venue);
      const inPl = postedList && minPl !== null && prices[venue].input_mu === minPl;
      const inAll = minAll !== null && prices[venue].input_mu === minAll;
      const rd = readByVenue && readByVenue[venue] ? readByVenue[venue] : null;
      out.affected_models.push({
        slug: m.slug,
        name: m.name,
        venue,
        venue_label: labelOf(venue),
        input_usd: round6(prices[venue].input_mu / 1e6),
        output_usd: round6(prices[venue].output_mu / 1e6),
        in_posted_list_cheapest_set: inPl,
        in_including_asks_cheapest_set: inAll,
        read_at: rd?.read_at ?? null,
        read_date: rd?.read_date ?? null,
        age_days: rd?.age_days ?? null,
        carried_from_day: rd?.carried_from_day ?? null,
      });
      if (inPl) out.affects_cheapest_set = true;
      if (inAll) out.affects_including_asks = true;
    }
  }
  out.rows_affected = rowsAffected;
  const parts = [];
  for (const venue of stale) {
    const rd = readByVenue && readByVenue[venue] ? readByVenue[venue] : null;
    const n = rowsAffected[venue] ?? 0;
    const when = rd && (rd.read_at || rd.read_date)
      ? `carried from a read on ${rd.read_date ?? 'an unrecorded date'}${rd.read_at ? ` (${rd.read_at})` : ''}${rd.age_days !== null && rd.age_days !== undefined ? `, age ${rd.age_days} days` : ''}${rd.stale === true ? ', marked stale in the snapshot metadata' : ''}`
      : 'carried from an older read';
    parts.push(`${labelOf(venue)} (${venue}) lists ${n} priced row${n === 1 ? '' : 's'} today ${when} instead of a fresh read of ${curDay ?? 'the snapshot day'}`);
  }
  for (const venue of stale) {
    const entries = out.affected_models.filter((e) => e.venue === venue);
    const cheapest = entries.filter((e) => e.in_posted_list_cheapest_set || e.in_including_asks_cheapest_set);
    if (!cheapest.length) continue;
    const names = [...new Set(cheapest.map((e) => e.slug))];
    const shown = names.slice(0, 3).join(', ') + (names.length > 3 ? `, +${names.length - 3} more` : '');
    const setWord = cheapest.some((e) => e.in_posted_list_cheapest_set)
      ? 'cheapest posted-list set'
      : 'cheapest set including AntSeed\'s seller ask';
    parts.push(`${labelOf(venue)} is in today's ${setWord} for ${names.length} basket model${names.length === 1 ? '' : 's'} (${shown}) on that carried read`);
  }
  if (parts.length) {
    out.reason = `${parts.join('; ')}. A priced_but_stale venue is not back (not newly added: venues_added) and not stale-lost (not lost: venues_lost — it has priced rows today): its rows are carried from an older read, so they are not a fresh read of ${curDay ?? 'this snapshot day'}. Its stored rows still take part in the comparison; this block only says the read is not fresh.`;
  }
  return out;
}

/** v39: the coverage block — per venue, rows stored on the previous stored day, on today, and the
 *  overlap (models listed on that venue on BOTH days). A venue with rows_prev_day 0 and rows_today
 *  > 0 is an appearing venue (appeared_today: true): its prices are not a change. Never 0 when
 *  there is no previous stored day: null.
 *  v45: adds the counted COVERAGE-LOSS line — venues_lost: the venues that had rows on the baseline
 *  day and have none today (rows_today 0), split into `unavailable` (the snapshot's own metadata
 *  says the source did not answer) and `empty` (the source answered, 0 rows stored), with a reason
 *  when a lost venue was in the baseline day's cheapest set for a basket model. The both-days rule
 *  is untouched: a lost venue is never a both-day venue and never a price change.
 *  opts: { prevSnap, curSnap } (the stored snapshot objects, for the source metadata; omit them and
 *  the status is 'unknown' — never assumed), minVenues. Pure. */
export function findingCoverage(prevRows, curRows, prevDay, curDay, opts = {}) {
  const prevByKey = prevDay ? rowsByKey(prevRows) : new Map();
  const curByKey = rowsByKey(curRows);
  const curStatus = venueSourceStatus(opts?.curSnap ?? null);
  const minVenues = Number.isFinite(Number(opts?.minVenues)) ? Number(opts.minVenues) : FINDING_MIN_VENUES;
  const prevPrices = new Map();
  for (const [key, row] of prevByKey) prevPrices.set(key, venuePrices(row));
  const curPrices = new Map();
  for (const [key, row] of curByKey) curPrices.set(key, venuePrices(row));
  let bothModels = 0;
  for (const key of curByKey.keys()) if (prevByKey.has(key)) bothModels += 1;
  // v48: each venue's own read for the snapshot day and for the baseline day (never invented)
  const prevSnap = opts?.prevSnap ?? null;
  const curSnap = opts?.curSnap ?? null;
  const prevRef = prevSnap ? (prevSnap.fetched_at ?? prevSnap.read_at ?? null) : null;
  const curRef = curSnap ? (curSnap.fetched_at ?? curSnap.read_at ?? null) : null;
  const readToday = {};
  const readPrev = {};
  for (const v of SNAPSHOT_VENUE_READ_KEYS) {
    readToday[v] = venueReadInfo(curSnap, v, curDay ?? null, { refAt: curRef });
    readPrev[v] = prevDay ? venueReadInfo(prevSnap, v, prevDay, { refAt: prevRef }) : null;
  }
  const venues = {};
  for (const venue of INDEX_VENUES) {
    let prevCount = 0;
    let curCount = 0;
    let both = 0;
    for (const p of prevPrices.values()) if (p[venue]) prevCount += 1;
    for (const [key, p] of curPrices) {
      if (!p[venue]) continue;
      curCount += 1;
      const pp = prevPrices.get(key);
      if (pp && pp[venue]) both += 1;
    }
    // v51: rows changed on this venue — both-day rows (priced on this venue on BOTH stored days)
    // whose input or output USD price differs between the two days. The power-of-10 suspects are
    // counted apart so the guard's effect is visible; neither count changes the comparison itself.
    let changed = 0;
    let changedPow10 = 0;
    if (prevDay) {
      for (const [key, p] of curPrices) {
        const cv = p[venue];
        if (!cv) continue;
        const pp = prevPrices.get(key);
        const pv = pp ? pp[venue] : null;
        if (!pv) continue;
        if (cv.input_mu === pv.input_mu && cv.output_mu === pv.output_mu) continue;
        changed += 1;
        if (powerOfTenBothSides(pv, cv)) changedPow10 += 1;
      }
    }
    const sourceToday = curStatus[venue] ?? 'unknown';
    const unavailableToday = sourceToday === 'unavailable' ? true : (sourceToday === 'ok' ? false : null);
    const lostToday = prevDay ? (prevCount > 0 && curCount === 0) : null;
    const rt = readToday[venue] ?? null;
    const rp = readPrev[venue] ?? null;
    // v48: priced_but_stale = priced rows today carried from an older read (or flagged stale) —
    // its own state, separate from lost (0 rows today) and appeared_today (no baseline rows).
    const staleRead = Boolean(rt && (rt.stale === true || rt.carried === true));
    const pricedButStale = curCount > 0 && staleRead;
    const state = pricedButStale
      ? 'priced_but_stale'
      : (lostToday === true
        ? 'lost'
        : (prevDay && prevCount === 0 && curCount > 0
          ? 'appeared_today'
          : (curCount > 0 ? 'priced' : 'unpriced')));
    venues[venue] = {
      venue,
      label: labelOf(venue),
      rows_prev_day: prevDay ? prevCount : null,
      rows_today: curCount,
      rows_both_days: prevDay ? both : null,
      // v51: the intersection size printed beside the changed-row count, so a reader sees
      // "N changed of M compared" per venue (additive aliases; rows_both_days is unchanged)
      rows_compared: prevDay ? both : null,
      rows_changed: prevDay ? changed : null,
      rows_changed_pow10: prevDay ? changedPow10 : null,
      rows_changed_wording: prevDay ? `${changed} changed of ${both} compared` : null,
      appeared_today: prevDay ? (prevCount === 0 && curCount > 0) : null,
      disappeared_today: prevDay ? (prevCount > 0 && curCount === 0) : null,
      rows_change_pct: prevDay && prevCount > 0 ? round1((curCount / prevCount - 1) * 100) : null,
      // v45: the counted coverage-loss fields, per venue
      source_today: sourceToday, // 'ok' | 'unavailable' | 'unknown' (the stored snapshot's own metadata)
      unavailable_today: unavailableToday, // true = the source did not answer today; null = not recorded
      lost_today: lostToday, // had rows on the baseline day and 0 rows today
      lost_reason: lostToday ? (unavailableToday === true ? 'source_unavailable' : 'no_rows_today') : null,
      rows_lost: prevDay ? Math.max(0, prevCount - curCount) : null,
      // v48: when this venue's numbers were actually fetched, and whether the read is stale/carried
      read_at: rt ? rt.read_at : null,
      read_date: rt ? rt.read_date : null,
      age_days: rt ? rt.age_days : null,
      fresh_today: rt ? rt.fresh : null,
      stale: rt ? rt.stale : null,
      carried: rt ? rt.carried : null,
      carried_from_day: rt ? rt.carried_from_day : null,
      last_fresh_day: rt ? rt.last_fresh_day : null,
      read_source: rt ? rt.read_source : 'unrecorded',
      state,
      priced_but_stale: pricedButStale,
      stale_reason: pricedButStale ? FINDING_STALE_REASON : null,
      read_prev_day: rp ? {
        read_at: rp.read_at,
        read_date: rp.read_date,
        age_days: rp.age_days,
        fresh: rp.fresh,
        stale: rp.stale,
        carried: rp.carried,
        carried_from_day: rp.carried_from_day,
        last_fresh_day: rp.last_fresh_day,
        read_source: rp.read_source,
      } : null,
    };
  }
  const lostKeys = INDEX_VENUES.filter((v) => venues[v].lost_today === true);
  const impact = lostVenueCheapestImpact(prevRows, curRows, lostKeys, { prevDay, minVenues, statusByVenue: curStatus });
  const venues_lost = {
    count: lostKeys.length,
    venues: lostKeys,
    labels: lostKeys.map((v) => labelOf(v)),
    unavailable: lostKeys.filter((v) => venues[v].lost_reason === 'source_unavailable'),
    empty: lostKeys.filter((v) => venues[v].lost_reason === 'no_rows_today'),
    affects_cheapest_set: impact.affects_cheapest_set,
    affects_including_asks: impact.affects_including_asks,
    affected_models: impact.affected_models,
    reason: impact.reason,
    note: 'v45: a venue is LOST today when it listed rows on the baseline day (rows_prev_day > 0) and lists none today (rows_today 0). unavailable = the stored snapshot\'s own metadata records that the source did not answer today (a null count / null block); empty = the source answered but the snapshot holds 0 rows for it. A lost venue is not a both-day venue: it is never compared and never a price change. When a lost venue was in the baseline day\'s cheapest set for a basket model, affects_cheapest_set (posted-list venues) or affects_including_asks (AntSeed\'s seller ask) is true, affected_models lists each model, and reason says it in words.',
  };
  // v48: the priced_but_stale line — venues with priced rows today whose rows are carried from
  // an older read (or flagged stale). Separate from venues_lost (0 rows today) and venues_added.
  const staleKeys = INDEX_VENUES.filter((v) => venues[v].priced_but_stale === true);
  const staleImpact = staleVenueImpact(curRows, staleKeys, { minVenues, readByVenue: readToday, curDay });
  const venues_stale = {
    count: staleKeys.length,
    venues: staleKeys,
    labels: staleKeys.map((v) => labelOf(v)),
    state: 'priced_but_stale',
    reason_code: FINDING_STALE_REASON,
    not_newly_added: staleKeys.length ? true : null,
    not_lost: staleKeys.length ? true : null,
    affects_cheapest_set: staleImpact.affects_cheapest_set,
    affects_including_asks: staleImpact.affects_including_asks,
    affected_models: staleImpact.affected_models,
    rows_affected: staleImpact.rows_affected,
    reason: staleImpact.reason,
    wording: FINDING_STALE_WORDING,
    note: 'v48: priced_but_stale is its OWN venue state, separate from venues_lost (rows on the baseline day, 0 priced rows today) and venues_added (no rows on the previous stored day). A venue is priced_but_stale when it has priced rows today (rows_today > 0) AND its read for the snapshot day is carried: the venue\'s own source read date is older than the snapshot day, or the snapshot\'s venue_reads / stale metadata marks it stale or carried. It is not back (not newly added) and not stale-lost (not lost) — it has priced rows today — but those rows are not a fresh read of this day. Its stored rows still take part in the comparison; this block only says the read is not fresh.',
  };
  // v48: per-venue reads for the two stored snapshots: read_at / read_date / age_days and the
  // snapshot day each venue was last freshly read, with today and prev_day blocks.
  const per_venue = {};
  for (const venue of INDEX_VENUES) {
    const t = readToday[venue];
    const pr = readPrev[venue];
    per_venue[venue] = {
      venue,
      label: labelOf(venue),
      snapshot_day: curDay ?? null,
      read_at: t.read_at,
      read_date: t.read_date,
      age_days: t.age_days,
      age_at: t.age_at,
      fresh_today: t.fresh,
      stale: t.stale,
      carried: t.carried,
      carried_from_day: t.carried_from_day,
      last_fresh_day: t.last_fresh_day,
      read_source: t.read_source,
      rows_today: venues[venue].rows_today,
      state: venues[venue].state,
      today: { ...t, rows: venues[venue].rows_today },
      prev_day: pr ? { ...pr, rows: prevDay ? venues[venue].rows_prev_day : null } : null,
    };
  }
  // v51: sole-source exposure — the models priced on exactly ONE venue in today's stored
  // snapshot. If that venue went unavailable the board would have no price for them at all.
  const soleByVenue = {};
  for (const venue of INDEX_VENUES) {
    soleByVenue[venue] = { venue, label: labelOf(venue), count: 0, models: [], exposure: true };
  }
  const soleModels = [];
  let pricedToday = 0;
  for (const [key, p] of curPrices) {
    const listed = INDEX_VENUES.filter((v) => p[v]);
    if (!listed.length) continue;
    pricedToday += 1;
    if (listed.length !== 1) continue;
    const venue = listed[0];
    const slug = String(curByKey.get(key)?.s ?? key);
    soleByVenue[venue].count += 1;
    soleByVenue[venue].models.push({ slug, key });
    soleModels.push({ slug, key, venue, venue_label: labelOf(venue) });
  }
  for (const venue of INDEX_VENUES) {
    const x = soleByVenue[venue];
    x.exposure_if_unavailable = x.count > 0
      ? `if ${x.label} went unavailable, the board would have no price for ${x.count} model${x.count === 1 ? '' : 's'} (${x.models.map((m) => m.slug).join(', ')})`
      : `no exposure: no model is priced only on ${x.label} today`;
  }
  const soleVenues = INDEX_VENUES.filter((v) => soleByVenue[v].count > 0);
  const sole_source = {
    day: curDay ?? null,
    basis: 'today',
    state: 'exposure',
    label: 'sole-source exposure',
    exposure: true,
    total_models: soleModels.length,
    models_today: pricedToday,
    venues: soleByVenue,
    venues_with_sole_source: soleVenues,
    labels_with_sole_source: soleVenues.map((v) => labelOf(v)),
    models: soleModels,
    wording: soleModels.length
      ? `Sole-source exposure: ${soleModels.length} of ${pricedToday} models priced today are listed on exactly ONE venue (${soleVenues.map((v) => `${labelOf(v)} ${soleByVenue[v].count}`).join(', ')}): if that venue went unavailable, the board would have no price for them.`
      : 'No sole-source exposure today: every model priced in this stored snapshot is listed on at least two of the five venues.',
    note: 'v51: sole_source is EXPOSURE, not a price change. For each venue, count = the number of models priced ONLY on that venue in today\'s stored snapshot (a finite positive input AND output price on exactly one of the five venues; a model priced on 2+ venues is not sole-sourced, and an unpriced/free row is not counted), with the list of those models ({slug, key}) and the venue label. If that venue went unavailable the board would have no price for those models at all. Computed from today\'s stored snapshot only: it does not need an earlier stored day.',
  };
  return {
    days: [prevDay ?? null, curDay ?? null],
    models: {
      rows_prev_day: prevDay ? prevByKey.size : null,
      rows_today: curByKey.size,
      rows_both_days: prevDay ? bothModels : null,
      // v51: the same intersection under the name the change counts are printed against
      rows_compared: prevDay ? bothModels : null,
    },
    // v51: the both-days priced-model intersection, top level, beside every change count
    rows_compared: prevDay ? bothModels : null,
    rows_compared_note: FINDING_ROWS_COMPARED_NOTE,
    venues,
    venues_lost,
    venues_stale,
    per_venue,
    sole_source,
    note: 'rows_prev_day / rows_today = stored snapshot rows that list that venue (a finite positive price for BOTH input and output, never a free row); rows_both_days = models listed on that venue on BOTH stored days — the only rows the change comparison uses. A venue with rows_prev_day 0 and rows_today > 0 (appeared_today: true) was simply not recorded on the previous day: its prices are not a change. v45: venues_lost counts the opposite case — a venue with rows on the previous stored day and none today (rows_today 0), split into unavailable (the snapshot records the source did not answer) and empty (source answered, 0 rows), with a reason when the lost venue was in the baseline day\'s cheapest set for a basket model. v48: per_venue carries each venue\'s own read time and age (read_at / read_date / age_days / last_fresh_day / read_source) and venues_stale counts priced_but_stale venues — priced rows today carried from an older read (or marked stale), its own state, separate from venues_lost and from venues_added. v51: rows_compared = models.rows_both_days (the both-days priced-model intersection) is printed beside every change count — per venue rows_changed of rows_compared (rows_changed counts both-day rows on that venue whose input or output USD differs; rows_changed_pow10 those of them that are exact power-of-ten moves on both sides); sole_source lists, per venue, the models priced ONLY on that venue today (exposure if that venue went unavailable).',
  };
}

const round1 = (n) => Math.round(n * 10) / 10;
const round6 = (n) => Math.round(n * 1e6) / 1e6;
const labelOf = (venue) => INDEX_VENUE_LABELS[venue] ?? venue;

/** A price for the headline: never rounds a positive price to $0.00 (p1m does for sub-$0.00001
 *  values). Pure. */
export function headlinePrice(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  if (v <= 0 || v >= 0.01) return p1m(v);
  let s = v.toPrecision(3);
  if (/e/i.test(s)) s = v.toFixed(12);
  s = s.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  return `$${s}`;
}

/** Parse a ?day= / day argument. Empty -> { day: null }; YYYY-MM-DD -> { day }; anything else is
 *  { err }. Pure. */
export function parseFindingDay(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return { day: null };
  const d = String(raw).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return { err: `day must be a UTC day as YYYY-MM-DD (got "${d.slice(0, 40)}")` };
  return { day: d };
}

/** v41: the pin for a finding read (GET /api/finding, /card/finding.svg|png, MCP daily_finding):
 *  ?day=<YYYY-MM-DD>, ?snapshot=<YYYY-MM-DD> (the same stored day, named the way /api/prices names
 *  it) or ?read_at=<ISO> (the stored snapshot whose read time is that instant). Returns
 *  { day, read_at } (day null = the latest stored day) or { err, extra }. Pure. */
export function parseFindingPin(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const pick = (k) => (r[k] === null || r[k] === undefined ? '' : String(r[k]).trim());
  const day = pick('day');
  const snapshot = pick('snapshot');
  const read_at = pick('read_at');
  if (day && snapshot && day !== snapshot) {
    return {
      err: `day (${day.slice(0, 20)}) and snapshot (${snapshot.slice(0, 20)}) disagree: give one stored UTC day`,
      extra: { example: '/card/finding.png?snapshot=2026-12-31' },
    };
  }
  const d = day || snapshot;
  if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) {
    const what = day ? 'day' : 'snapshot';
    return {
      err: `${what} must be a UTC day as YYYY-MM-DD (got "${d.slice(0, 40)}")`,
      extra: { example: '/card/finding.png?snapshot=2026-12-31' },
    };
  }
  if (read_at && !Number.isFinite(Date.parse(read_at))) {
    return {
      err: `read_at must be an ISO timestamp (got "${read_at.slice(0, 40)}")`,
      extra: { example: '/card/finding.png?read_at=2026-12-31T00:11:31.740Z' },
    };
  }
  return { day: d || null, read_at: read_at || null };
}

/** v36: the exact power of ten between two positive prices in micro-dollars: returns the integer
 *  exponent k (cur / prev = 10^k within FINDING_POW10_TOL relative) when k is a non-zero integer,
 *  else null. Pure. */
export function pow10Exponent(prevMu, curMu) {
  if (!Number.isFinite(prevMu) || !Number.isFinite(curMu) || prevMu <= 0 || curMu <= 0) return null;
  const ratio = curMu / prevMu;
  if (ratio === 1) return null;
  const lg = Math.log10(ratio);
  const k = Math.round(lg);
  if (k === 0 || Math.abs(k) > 12) return null;
  const p = 10 ** k;
  if (!Number.isFinite(p) || p <= 0) return null;
  return Math.abs(ratio / p - 1) <= FINDING_POW10_TOL ? k : null;
}

/** v36: did BOTH sides of one venue's price pair move by an exact power of ten between the two
 *  days? prev / cur are { input_mu, output_mu } (or null). Returns { k_in, k_out, same_k } or
 *  null. Pure. */
export function powerOfTenBothSides(prevPair, curPair) {
  if (!prevPair || !curPair) return null;
  const kIn = pow10Exponent(prevPair.input_mu, curPair.input_mu);
  const kOut = pow10Exponent(prevPair.output_mu, curPair.output_mu);
  if (kIn === null || kOut === null) return null;
  return { k_in: kIn, k_out: kOut, same_k: kIn === kOut };
}

/** v36: the suspect power-of-10 moves of one model's row between the two stored days, one entry
 *  per venue in board order. Returns [] when none. Pure. */
export function suspectMovesForRow(curRow, prevRow) {
  if (!curRow || !prevRow) return [];
  const curPrices = venuePrices(curRow);
  const prevPrices = venuePrices(prevRow);
  const out = [];
  for (const venue of INDEX_VENUES) {
    const a = curPrices[venue];
    const b = prevPrices[venue];
    if (!a || !b) continue;
    const hit = powerOfTenBothSides(b, a);
    if (!hit) continue;
    out.push({
      venue,
      venue_label: labelOf(venue),
      prev: { input: round6(b.input_mu / 1e6), output: round6(b.output_mu / 1e6) },
      cur: { input: round6(a.input_mu / 1e6), output: round6(a.output_mu / 1e6) },
      k_in: hit.k_in,
      k_out: hit.k_out,
      same_k: hit.same_k,
      reason: FINDING_POW10_REASON,
    });
  }
  return out;
}

/** v36: the diagnostic scan — every model x venue row present in BOTH stored days (all models,
 *  not just the basket) where input AND output both moved by an exact power of ten. Returns
 *  { rows_compared, count, listed (capped), capped, cap }. Pure. */
// v46 (t204): what rows_compared counts, said in the JSON itself — priced rows only.
export const FINDING_POW10_SCAN_NOTE =
  'rows_compared counts PRICED rows only: a model x venue row that carries a posted list price on BOTH stored days (input and output both finite and above 0, a free row has none). A model or venue missing on either day is not compared.';
export function powerOfTenScan(curRows, prevRows, { cap = FINDING_POW10_SCAN_CAP } = {}) {
  const curByKey = rowsByKey(curRows);
  const prevByKey = rowsByKey(prevRows);
  const hits = [];
  let compared = 0;
  for (const [key, curRow] of curByKey) {
    const prevRow = prevByKey.get(key);
    if (!prevRow) continue;
    const curPrices = venuePrices(curRow);
    const prevPrices = venuePrices(prevRow);
    for (const venue of INDEX_VENUES) {
      const a = curPrices[venue];
      const b = prevPrices[venue];
      if (!a || !b) continue;
      compared += 1;
      const hit = powerOfTenBothSides(b, a);
      if (!hit) continue;
      hits.push({
        slug: String(curRow.s ?? prevRow.s ?? key),
        venue,
        venue_label: labelOf(venue),
        prev: { input: round6(b.input_mu / 1e6), output: round6(b.output_mu / 1e6) },
        cur: { input: round6(a.input_mu / 1e6), output: round6(a.output_mu / 1e6) },
        k_in: hit.k_in,
        k_out: hit.k_out,
        same_k: hit.same_k,
        reason: FINDING_POW10_REASON,
      });
    }
  }
  hits.sort((x, y) => (x.slug < y.slug ? -1 : x.slug > y.slug ? 1 : INDEX_VENUES.indexOf(x.venue) - INDEX_VENUES.indexOf(y.venue)));
  const limit = Number.isInteger(cap) && cap > 0 ? cap : FINDING_POW10_SCAN_CAP;
  return { rows_compared: compared, count: hits.length, listed: hits.slice(0, limit), capped: hits.length > limit, cap: limit, note: FINDING_POW10_SCAN_NOTE };
}

/** The five venues for one snapshot row: every venue in board order, listed or not. A venue that
 *  does not list the model carries input_usd: null, output_usd: null and note: 'not listed' —
 *  never $0. v36: each venue carries `kind` — "posted_list" for Venice, OpenRouter, DeepInfra and
 *  Surplus, "ask" for AntSeed, whose price is one seller's ask and never a posted list price.
 *  Pure. */
export function findingVenues(row) {
  const prices = venuePrices(row);
  return INDEX_VENUES.map((venue) => {
    const p = prices[venue];
    const kind = venue === 'antseed' ? 'ask' : 'posted_list';
    if (!p) {
      return { venue, label: labelOf(venue), listed: false, posted_list: false, kind, input_usd: null, output_usd: null, note: 'not listed' };
    }
    return {
      venue, label: labelOf(venue), listed: true, posted_list: venue !== 'antseed', kind,
      input_usd: round6(p.input_mu / 1e6), output_usd: round6(p.output_mu / 1e6),
    };
  });
}

/** The lowest input among a venue list, ties counted. Internal: returns { cheapest, tied, minMu }
 *  or null when none of the venues lists the model. Pure. */
function lowestAcross(prices, venues) {
  const listed = (Array.isArray(venues) ? venues : []).filter((v) => prices && prices[v]);
  if (!listed.length) return null;
  let minMu = Infinity;
  for (const v of listed) if (prices[v].input_mu < minMu) minMu = prices[v].input_mu;
  const tied = listed.filter((v) => prices[v].input_mu === minMu);
  const first = tied[0];
  const cheapest = {
    venue: first,
    label: labelOf(first),
    input_usd: round6(minMu / 1e6),
    output_usd: round6(prices[first].output_mu / 1e6),
    tied: tied.length > 1,
    tied_with: tied.slice(1),
  };
  return { cheapest, tied, minMu };
}

/** The cheapest posted input among a venue list (ties counted): { venue, label, input_usd,
 *  output_usd, tied, tied_with } or null. Public helper for checkers. Pure. */
export function cheapestAmong(prices, venues) {
  const hit = lowestAcross(prices, venues);
  return hit ? hit.cheapest : null;
}

/** The cheapest / next-cheapest / priciest posted input prices for one snapshot row. Pure.
 *  Returns { prices, listed, cheapest, cheapest_posted_list, cheapest_including_asks,
 *  cheapest_venues, cheapest_posted_list_venues, next_cheapest, next_posted_list,
 *  spread_posted_list_pct, priciest, spread_pct, spread_max_pct }
 *  where prices is the venuePrices() map (integer micro-dollars). v36: `cheapest` (all five
 *  venues, AntSeed's ask included) stays for compatibility, `cheapest_posted_list` is the lowest
 *  posted input over Venice / OpenRouter / DeepInfra / Surplus ONLY (null when none lists it), and
 *  `cheapest_including_asks` is the lowest input across all five (kind "ask" when AntSeed wins). */
export function findingPrices(row) {
  const prices = venuePrices(row);
  const listed = INDEX_VENUES.filter((v) => prices[v]);
  if (!listed.length) {
    return {
      prices, listed: [], cheapest: null, cheapest_posted_list: null, cheapest_including_asks: null,
      cheapest_venues: [], cheapest_posted_list_venues: [], cheapest_including_asks_venues: [],
      next_cheapest: null, next_posted_list: null, spread_posted_list_pct: null,
      priciest: null, spread_pct: null, spread_max_pct: null,
    };
  }
  let minMu = Infinity;
  let maxMu = -Infinity;
  for (const v of listed) {
    const mu = prices[v].input_mu;
    if (mu < minMu) minMu = mu;
    if (mu > maxMu) maxMu = mu;
  }
  // ties counted: every venue at the lowest input price, in board order
  const tied = listed.filter((v) => prices[v].input_mu === minMu);
  const cheapVenue = tied[0];
  const cheapest = {
    venue: cheapVenue,
    label: labelOf(cheapVenue),
    input_usd: round6(minMu / 1e6),
    output_usd: round6(prices[cheapVenue].output_mu / 1e6),
    tied: tied.length > 1,
    tied_with: tied.slice(1),
    kind: cheapVenue === 'antseed' ? 'ask' : 'posted_list',
  };
  // the next cheapest DISTINCT posted input price above the cheapest
  const higher = listed.filter((v) => prices[v].input_mu > minMu).sort((a, b) => prices[a].input_mu - prices[b].input_mu);
  const nextVenue = higher[0] ?? null;
  const next_cheapest = nextVenue
    ? { venue: nextVenue, label: labelOf(nextVenue), input_usd: round6(prices[nextVenue].input_mu / 1e6), output_usd: round6(prices[nextVenue].output_mu / 1e6) }
    : null;
  const spread_pct = nextVenue ? round1((prices[nextVenue].input_mu / minMu - 1) * 100) : 0;
  const priciestVenue = listed.find((v) => prices[v].input_mu === maxMu);
  const priciest = { venue: priciestVenue, label: labelOf(priciestVenue), input_usd: round6(maxMu / 1e6) };
  const spread_max_pct = round1((maxMu / minMu - 1) * 100);

  // v36: the two claims to quote — posted list (AntSeed excluded) vs including asks
  const pl = lowestAcross(prices, FINDING_POSTED_LIST_VENUES);
  const cheapest_including_asks = {
    venue: cheapest.venue,
    label: cheapest.label,
    input_usd: cheapest.input_usd,
    output_usd: cheapest.output_usd,
    tied: cheapest.tied,
    tied_with: cheapest.tied_with,
    kind: cheapest.kind,
    includes_asks: true,
    venues_considered: INDEX_VENUES.slice(),
  };
  const cheapest_posted_list = pl
    ? { ...pl.cheapest, kind: 'posted_list', venues_considered: FINDING_POSTED_LIST_VENUES.slice() }
    : null;
  let next_posted_list = null;
  let spread_posted_list_pct = null;
  if (pl) {
    const higherPl = FINDING_POSTED_LIST_VENUES
      .filter((v) => prices[v] && prices[v].input_mu > pl.minMu)
      .sort((a, b) => prices[a].input_mu - prices[b].input_mu);
    const nv = higherPl[0] ?? null;
    next_posted_list = nv
      ? { venue: nv, label: labelOf(nv), input_usd: round6(prices[nv].input_mu / 1e6), output_usd: round6(prices[nv].output_mu / 1e6) }
      : null;
    spread_posted_list_pct = nv ? round1((prices[nv].input_mu / pl.minMu - 1) * 100) : 0;
  }
  return {
    prices, listed, cheapest, cheapest_posted_list, cheapest_including_asks,
    cheapest_venues: tied, cheapest_posted_list_venues: pl ? pl.tied.slice() : [],
    cheapest_including_asks_venues: tied.slice(),
    next_cheapest, next_posted_list, spread_posted_list_pct,
    priciest, spread_pct, spread_max_pct,
  };
}

/** v39: the lowest input price and every venue tied at it, over a venue list. { minMu, tied[] }
 *  or null when none of the venues lists the model. Pure. */
function minTied(prices, venues) {
  const listed = (Array.isArray(venues) ? venues : []).filter((v) => prices && prices[v]);
  if (!listed.length) return null;
  let minMu = Infinity;
  for (const v of listed) if (prices[v].input_mu < minMu) minMu = prices[v].input_mu;
  return { minMu, tied: listed.filter((v) => prices[v].input_mu === minMu) };
}

/** v39: classify how the cheapest set changed between the two stored days. Pure.
 *  kind: no_comparison | moved (the cheapest price itself moved) | tie_added (same price, a venue
 *  arrived at / matched it) | tie_removed | set_changed_same_price | unchanged. */
export function classifyCheapestChange(prev, cur) {
  const base = {
    kind: 'no_comparison',
    prev_min_usd: prev ? round6(prev.minMu / 1e6) : null,
    cur_min_usd: cur ? round6(cur.minMu / 1e6) : null,
    prev_venues: prev ? prev.tied.slice() : [],
    cur_venues: cur ? cur.tied.slice() : [],
    added_venues: [],
    removed_venues: [],
    pct: null,
    direction: null,
  };
  if (!prev || !cur) return base;
  base.added_venues = cur.tied.filter((v) => !prev.tied.includes(v));
  base.removed_venues = prev.tied.filter((v) => !cur.tied.includes(v));
  if (prev.minMu !== cur.minMu) {
    return {
      ...base,
      kind: 'moved',
      pct: prev.minMu > 0 ? round1((cur.minMu / prev.minMu - 1) * 100) : null,
      direction: cur.minMu > prev.minMu ? 'raised' : 'cut',
    };
  }
  const added = base.added_venues.length;
  const removed = base.removed_venues.length;
  if (!added && !removed) return { ...base, kind: 'unchanged', pct: 0 };
  if (added && !removed) return { ...base, kind: 'tie_added', pct: 0 };
  if (removed && !added) return { ...base, kind: 'tie_removed', pct: 0 };
  return { ...base, kind: 'set_changed_same_price', pct: 0 };
}

/** The change for one model against the previous stored day's row. Pure.
 *  v39: the comparison uses ONLY venues listed on BOTH stored days. A venue recorded on one day
 *  only is listed in venues_added / venues_removed and never counted as a change; a growing tie at
 *  the same cheapest price is labelled "tie_added", never "changed"; the cheapest flags are true
 *  only when the cheapest price itself moved (null with a reason when there is no comparison).
 *  Returns { vs_day, cheapest_venue_changed, cheapest_venue_change_kind,
 *  cheapest_posted_list_changed, cheapest_posted_list_change_kind, cheapest_posted_list_move,
 *  previous_cheapest, previous_cheapest_posted_list, both_day_venues, moved_venue, moved_venues,
 *  moves, venues_added, venues_removed, reason }. */
export function findingChange(cur, prevRow, prevDay) {
  const empty = {
    vs_day: prevDay ?? null,
    cheapest_venue_changed: null,
    cheapest_venue_change_kind: 'no_comparison',
    cheapest_posted_list_changed: null,
    cheapest_posted_list_change_kind: 'no_comparison',
    cheapest_posted_list_move: null,
    previous_cheapest: null,
    previous_cheapest_posted_list: null,
    both_day_venues: [],
    moved_venue: null,
    moved_venues: [],
    moves: [],
    venues_added: [],
    venues_removed: [],
  };
  if (!prevDay) return { ...empty, reason: 'no earlier stored day: a change needs a stored day before this one' };
  const prevPrices = venuePrices(prevRow);
  const prevListed = INDEX_VENUES.filter((v) => prevPrices[v]);
  if (!prevListed.length) {
    return {
      ...empty,
      venues_added: cur.listed.slice(),
      reason: `the model is not listed on ${prevDay}: there is no earlier cheapest venue to compare`,
    };
  }
  const venues_added = cur.listed.filter((v) => !prevPrices[v]);
  const venues_removed = prevListed.filter((v) => !cur.prices[v]);
  const bothDay = INDEX_VENUES.filter((v) => cur.prices[v] && prevPrices[v]);
  if (!bothDay.length) {
    const prevPlListed = FINDING_POSTED_LIST_VENUES.filter((v) => prevPrices[v]);
    const plReason = !prevPlListed.length
      ? `no posted-list venue lists the model on ${prevDay}`
      : `no posted-list venue lists the model on BOTH ${prevDay} and this stored day`;
    return {
      ...empty,
      venues_added,
      venues_removed,
      posted_list_reason: plReason,
      reason: `no venue lists the model on BOTH ${prevDay} and this stored day: nothing can be compared`,
    };
  }

  // the venues whose own price moved: listed on BOTH days only
  const moves = [];
  const moved_venues = [];
  for (const venue of INDEX_VENUES) {
    const a = cur.prices[venue];
    const b = prevPrices[venue];
    if (!a || !b) continue;
    if (a.input_mu !== b.input_mu) moves.push({ venue, label: labelOf(venue), field: 'input', from: round6(b.input_mu / 1e6), to: round6(a.input_mu / 1e6) });
    if (a.output_mu !== b.output_mu) moves.push({ venue, label: labelOf(venue), field: 'output', from: round6(b.output_mu / 1e6), to: round6(a.output_mu / 1e6) });
    if (a.input_mu === b.input_mu && a.output_mu === b.output_mu) continue;
    moved_venues.push({
      venue,
      label: labelOf(venue),
      input: a.input_mu !== b.input_mu
        ? { from: round6(b.input_mu / 1e6), to: round6(a.input_mu / 1e6), pct: round1((a.input_mu / b.input_mu - 1) * 100), direction: a.input_mu > b.input_mu ? 'raised' : 'cut' }
        : null,
      output: a.output_mu !== b.output_mu
        ? { from: round6(b.output_mu / 1e6), to: round6(a.output_mu / 1e6), pct: round1((a.output_mu / b.output_mu - 1) * 100), direction: a.output_mu > b.output_mu ? 'raised' : 'cut' }
        : null,
    });
  }

  // the cheapest set over the BOTH-DAY venues: all five, and the posted-list venues only
  const prevAll = minTied(prevPrices, bothDay);
  const curAll = minTied(cur.prices, bothDay);
  const allMove = classifyCheapestChange(prevAll, curAll);
  const bothDayPl = bothDay.filter((v) => FINDING_POSTED_LIST_VENUES.includes(v));
  const prevPl = minTied(prevPrices, bothDayPl);
  const curPl = minTied(cur.prices, bothDayPl);
  const plMove = classifyCheapestChange(prevPl, curPl);

  const previous_cheapest = prevAll
    ? {
      venue: prevAll.tied[0], label: labelOf(prevAll.tied[0]),
      input_usd: round6(prevAll.minMu / 1e6),
      tied: prevAll.tied.length > 1, tied_with: prevAll.tied.slice(1),
    }
    : null;
  const previous_cheapest_posted_list = prevPl
    ? {
      venue: prevPl.tied[0], label: labelOf(prevPl.tied[0]),
      input_usd: round6(prevPl.minMu / 1e6),
      output_usd: round6(prevPrices[prevPl.tied[0]].output_mu / 1e6),
      tied: prevPl.tied.length > 1, tied_with: prevPl.tied.slice(1),
    }
    : null;

  // v39: name the venue that moved ONLY when its OWN price moved and it was in the cheapest set
  // (over the both-day venues, all five or the posted-list venues) on the previous day or today
  const inSet = (venue, sets) => sets.some((s) => s && s.tied.includes(venue));
  const prevSets = [prevAll, prevPl];
  const curSets = [curAll, curPl];
  let moved_venue = null;
  if (moved_venues.length) {
    const qualifying = moved_venues.filter((m) => inSet(m.venue, prevSets) || inSet(m.venue, curSets));
    if (qualifying.length) {
      const scored = qualifying.map((m) => {
        const side = m.input ?? m.output;
        const rel = side && side.from > 0 && side.to > 0 ? Math.abs(Math.log10(side.to / side.from)) : 0;
        const wasCheapest = inSet(m.venue, prevSets);
        const isCheapest = inSet(m.venue, curSets);
        return { m, sym: wasCheapest !== isCheapest ? 0 : 1, rel, order: INDEX_VENUES.indexOf(m.venue), wasCheapest, isCheapest };
      });
      scored.sort((x, y) => (x.sym - y.sym) || (y.rel - x.rel) || (x.order - y.order));
      moved_venue = { ...scored[0].m, cheapest_set_change: scored[0].sym === 0 };
    }
  }

  const out = {
    vs_day: prevDay,
    cheapest_venue_changed: allMove.kind === 'moved' ? true : (allMove.kind === 'no_comparison' ? null : false),
    cheapest_venue_change_kind: allMove.kind,
    cheapest_posted_list_changed: plMove.kind === 'moved' ? true : (plMove.kind === 'no_comparison' ? null : false),
    cheapest_posted_list_change_kind: plMove.kind,
    cheapest_posted_list_move: plMove,
    previous_cheapest,
    previous_cheapest_posted_list,
    both_day_venues: bothDay,
    moved_venue,
    moved_venues,
    moves,
    venues_added,
    venues_removed,
    reason: null,
  };
  if (plMove.kind === 'no_comparison') {
    out.posted_list_reason = prevPl
      ? `no posted-list venue lists the model on BOTH ${prevDay} and this stored day`
      : `no posted-list venue lists the model on ${prevDay}`;
  }
  return out;
}

/** Words the X editor blocks, checked on every headline this module builds. */
const HEADLINE_BANNED = [/\bgoing up\b/i, /\bgoing down\b/i, /\bbuy\b/i, /\bbuying\b/i, /\bpump\b/i, /\b10x\b/i, /\d+x\b/i, /!/, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u];

/** Is this headline safe to post (one line, under 280 chars, no blocked words)? Pure. */
export function headlineSafe(s) {
  if (typeof s !== 'string' || !s.length) return false;
  if (s.length > FINDING_HEADLINE_MAX) return false;
  if (/[\r\n]/.test(s)) return false;
  return !HEADLINE_BANNED.some((re) => re.test(s));
}

/** The one-line, ready-to-post headline for a finding. Every sentence is added only while the
 *  whole string stays under 280 chars and passes headlineSafe(). Pure.
 *  v36: it names the venue that moved and the move, says "posted list" only for the posted-list
 *  venues (AntSeed is quoted as a seller ask, never a list price), and never calls a seller ask
 *  the cheapest posted list. */
export function findingHeadline(f) {
  const name = String(f?.model?.name ?? f?.model?.slug ?? 'this model');
  const ch = f?.change ?? {};
  const cpl = f?.cheapest_posted_list ?? null;
  const cia = f?.cheapest_including_asks ?? null;
  // v58: a pick named after a posted-list venue's own input / output move carries named_move
  // (moved_venue is only ever named when the venue was in the cheapest set, v39)
  const mv = f?.named_move ?? ch.moved_venue ?? null;
  const sentences = [];
  if (mv) {
    const side = mv.input ?? mv.output;
    const field = mv.input ? 'input' : 'output';
    if (side) {
      const verb = side.direction === 'raised' ? 'raised' : 'cut';
      const vs = ch.vs_day && f?.day ? ` (${ch.vs_day} to ${f.day})` : '';
      sentences.push(`${mv.label} ${verb} ${name} ${field} from ${headlinePrice(side.from)} to ${headlinePrice(side.to)} per 1M tokens${vs}.`);
    }
  }
  if (cpl) {
    const tied = cpl.tied ? ` (tied with ${(cpl.tied_with ?? []).map(labelOf).join(', ')})` : '';
    const now = ch.cheapest_posted_list_changed === true ? 'now ' : '';
    sentences.push(`Cheapest posted list is ${now}${cpl.label} at ${headlinePrice(cpl.input_usd)} in${tied}.`);
  } else {
    sentences.push(`${name}: no posted-list venue lists it in the stored snapshot of ${f?.day ?? 'the day'}.`);
  }
  if (cia && cia.venue === 'antseed') {
    const tied = cia.tied ? ` (tied with ${(cia.tied_with ?? []).map(labelOf).join(', ')})` : '';
    sentences.push(`AntSeed's cheapest seller ask is ${headlinePrice(cia.input_usd)} in${tied}.`);
  } else if (cia && cia.tied && (cia.tied_with ?? []).includes('antseed')) {
    sentences.push(`AntSeed's seller ask ties at ${headlinePrice(cia.input_usd)} in.`);
  }
  if (!mv && cpl && f.next_posted_list === null && (cpl.tied ? (cpl.tied_with ?? []).length >= 1 : false)) {
    sentences.push('Every venue that lists it posts the same input price.');
  }
  let out = '';
  for (const s of sentences) {
    const next = out ? `${out} ${s}` : s;
    if (next.length <= FINDING_HEADLINE_MAX && headlineSafe(next)) out = next;
  }
  if (!out) {
    // the first sentence alone is too long: cut it to the limit at a word boundary
    const first = sentences[0] ?? `${name}: no finding`;
    let cut = first.slice(0, FINDING_HEADLINE_MAX);
    const sp = cut.lastIndexOf(' ');
    if (sp > 40) cut = cut.slice(0, sp);
    out = cut.replace(/[,;:]$/, '');
  }
  return out;
}

/** One basket model on one stored day: its venues, prices, change, picker keys and the power-of-10
 *  suspects (v36). Pure. */
export function findingCandidate(model, order, curRow, prevRow, prevDay) {
  const cur = findingPrices(curRow);
  const change = findingChange(cur, prevRow, prevDay);
  const suspect = prevRow ? suspectMovesForRow(curRow, prevRow) : [];
  return {
    name: model.name,
    slug: model.slug,
    order,
    prices: cur.prices,
    listed: cur.listed,
    cheapest: cur.cheapest,
    cheapest_posted_list: cur.cheapest_posted_list,
    cheapest_including_asks: cur.cheapest_including_asks,
    cheapest_posted_list_venues: cur.cheapest_posted_list_venues,
    next_cheapest: cur.next_cheapest,
    next_posted_list: cur.next_posted_list,
    spread_posted_list_pct: cur.spread_posted_list_pct,
    priciest: cur.priciest,
    spread_pct: cur.spread_pct,
    spread_max_pct: cur.spread_max_pct,
    cheapest_venues: cur.cheapest_venues,
    change,
    suspect,
  };
}

/** Compare two candidates by the documented picker rule. Pure.
 *  v39: key 1 is a REAL both-day move — the cheapest posted-list price itself moved on a
 *  posted-list venue listed on BOTH stored days (change.cheapest_posted_list_change_kind ===
 *  'moved'); a growing tie (tie_added) or a venue appearing is never a move.
 *  v58: key 2 is a posted-list venue stored on both days repricing the model's input OR output
 *  (postedListNamedMove(change), AntSeed's seller ask excluded): such a candidate ranks after any
 *  cheapest-price move and ahead of a candidate with no posted-list move; among them the largest
 *  |pct| move first. Then the largest input spread, then the fixed basket order. */
export function compareCandidates(a, b) {
  const tier = (c) => (c.change?.cheapest_posted_list_change_kind === 'moved' ? 2
    : (postedListNamedMove(c.change) ? 1 : 0));
  const at = tier(a);
  const bt = tier(b);
  if (at !== bt) return bt - at;
  if (at === 1) {
    const ak = postedListMoveKey(a.change);
    const bk = postedListMoveKey(b.change);
    if (ak !== bk) return bk - ak;
  }
  const as = a.spread_max_pct === null || a.spread_max_pct === undefined ? -1 : a.spread_max_pct;
  const bs = b.spread_max_pct === null || b.spread_max_pct === undefined ? -1 : b.spread_max_pct;
  if (as !== bs) return bs - as;
  return a.order - b.order;
}

const runnerOf = (c, rank, origin) => ({
  rank,
  name: c.name,
  slug: c.slug,
  cheapest: c.cheapest,
  cheapest_posted_list: c.cheapest_posted_list,
  cheapest_including_asks: c.cheapest_including_asks,
  next_cheapest: c.next_cheapest,
  spread_pct: c.spread_pct,
  spread_max_pct: c.spread_max_pct,
  cheapest_venue_changed: c.change?.cheapest_venue_changed ?? null,
  cheapest_posted_list_changed: c.change?.cheapest_posted_list_changed ?? null,
  vs_day: c.change?.vs_day ?? null,
  moved_venue: c.change?.moved_venue ? { venue: c.change.moved_venue.venue, label: c.change.moved_venue.label } : null,
  moves_count: (c.change?.moves ?? []).length,
  card_url: `${origin}/card/model/${encodeURIComponent(c.slug)}.png`,
});

/** The whole daily finding from the stored day snapshots (oldest first). Returns the payload or
 *  { error, status } — 503 when there is no stored snapshot or no basket model, 404 for a pinned
 *  day that is not stored, 400 for a malformed day. Never zeros. */
export function dailyFinding(snapshots, { day = null, origin = '', generatedAt = null, pin = null } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const parsed = parseFindingDay(day);
  if (parsed.err) return { error: parsed.err, status: 400 };
  const days = (Array.isArray(snapshots) ? snapshots : [])
    .filter((s) => s && typeof s.day === 'string' && Array.isArray(s.rows))
    .slice()
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  if (!days.length) {
    return { error: 'no snapshot: the finding is computed from the stored daily snapshots and no day snapshot is stored', status: 503 };
  }
  let idx = days.length - 1;
  if (parsed.day) {
    idx = days.findIndex((s) => s.day === parsed.day);
    if (idx < 0) {
      return {
        error: `no stored snapshot for day ${parsed.day}: the finding is computed from stored snapshots only`,
        status: 404,
        extra: { available: days.slice(-10).map((s) => ({ day: s.day, read_at: s.fetched_at ?? null })) },
      };
    }
  }
  const cur = days[idx];
  const prev = idx > 0 ? days[idx - 1] : null;
  const prevDay = prev ? prev.day : null;

  const { basket } = selectBasket(cur.rows, { minVenues: FINDING_MIN_VENUES });
  if (!basket.length) {
    return {
      error: `no basket model: no popular model is listed on ${FINDING_MIN_VENUES} or more of the five venues in the stored snapshot of ${cur.day}`,
      status: 503,
    };
  }
  const curByKey = rowsByKey(cur.rows);
  const prevByKey = prev ? rowsByKey(prev.rows) : new Map();
  const candidates = basket.map((m, i) => findingCandidate(m, i, curByKey.get(m.key), prevByKey.get(m.key) ?? null, prevDay));
  const ranked = candidates.slice().sort(compareCandidates);

  // v36: the power-of-10 move guard — skip any candidate whose row carries a suspect move, and
  // fall back to the next candidate in the same documented order.
  const skipped = [];
  const eligible = [];
  ranked.forEach((c, i) => {
    if (c.suspect.length) {
      for (const s of c.suspect) skipped.push({ slug: c.slug, model_name: c.name, rank: i + 1, ...s });
    } else {
      eligible.push(c);
    }
  });
  const allSkipped = eligible.length === 0;

  // v39/v58/v59: a model a posted-list venue stored on both days repriced on INPUT OR OUTPUT (the
  // same posted-list changes /api/daily-brief counts) — or whose cheapest posted-list price itself
  // moved — is a change pick, named with venue, field and from -> to. v59 ranks every such model
  // (basket and non-basket alike) in ONE pool and picks the biggest move. Otherwise the v56
  // quiet-day fallback names the widest gap (or pick stays null with reasons[]).
  const movedEligible = eligible.filter((c) => c.change.cheapest_posted_list_change_kind === 'moved');
  const postedListMovedEligible = eligible.filter((c) => postedListNamedMove(c.change) !== null);
  // v59: ONE posted-list move pool across ALL models — basket and non-basket alike — ranked by the
  // largest |%| posted-list move first, ties by the largest |USD delta|, then the model slug (the
  // way /api/daily-brief ranks its movers). The same both-days rule and the same power-of-ten guard
  // apply to every model: a non-basket model's move is no longer a fallback behind a smaller basket
  // move (the 01-02 case: a -1.1% basket cut beat gemini-3-8-flash's +100% OpenRouter doubling).
  const outsideBasket = [];
  let outsideSkipped = 0;
  let outsideMoved = 0;
  const movePool = [];
  if (prev) {
    for (const c of eligible) {
      if (c.change.cheapest_posted_list_change_kind === 'moved' || postedListNamedMove(c.change) !== null) movePool.push(c);
    }
    const basketKeys = new Set(basket.map((m) => m.key));
    let i = 0;
    for (const [k, curRow] of curByKey) {
      if (basketKeys.has(k)) continue;
      const prevRow = prevByKey.get(k);
      if (!prevRow) continue;
      const slug = String(curRow?.s ?? k);
      const cand = findingCandidate({ name: slug, slug }, basket.length + i, curRow, prevRow, prevDay);
      i += 1;
      if (!postedListNamedMove(cand.change)) continue;
      outsideMoved += 1;
      if (cand.suspect.length) { outsideSkipped += 1; continue; }
      cand.rowKey = k;
      cand.outside_basket = true;
      outsideBasket.push(cand);
      movePool.push(cand);
    }
    outsideBasket.sort(comparePostedListMoveCandidates);
    movePool.sort(comparePostedListMoveCandidates);
  }
  const winner = movePool[0] ?? null;
  // v59: pick_kind "both_day_venue_cheapest_move" (v39) is kept for a BASKET pick whose cheapest
  // posted-list price itself moved; a pick outside the basket is always "posted_list_venue_price_move"
  const winnerCheapest = winner && !winner.outside_basket && winner.change.cheapest_posted_list_change_kind === 'moved' ? winner : null;
  const winnerOutside = winner && winner.outside_basket ? winner : null;
  const winnerPickKind = winner
    ? (winnerCheapest ? 'both_day_venue_cheapest_move' : FINDING_PL_MOVE_PICK_KIND)
    : null;
  const coverage = findingCoverage(prev ? prev.rows : null, cur.rows, prevDay, cur.day, { prevSnap: prev ?? null, curSnap: cur });
  const reasons = [];
  if (!winner) {
    if (!prev) {
      reasons.push('no_earlier_stored_day');
    } else {
      const anyMoved = candidates.some((c) => c.change.cheapest_posted_list_change_kind === 'moved');
      const anyPostedListMoved = candidates.some((c) => postedListNamedMove(c.change) !== null);
      const anyTieAdded = candidates.some((c) => c.change.cheapest_posted_list_change_kind === 'tie_added');
      const allUnchanged = candidates.every((c) => ['unchanged', 'no_comparison'].includes(c.change.cheapest_posted_list_change_kind));
      const noBothPl = candidates.every((c) => !(c.change.both_day_venues ?? []).some((v) => FINDING_POSTED_LIST_VENUES.includes(v)));
      if (noBothPl) reasons.push('no_both_day_posted_list_venue');
      if (!anyMoved) reasons.push('no_both_day_venue_cheapest_move');
      if (!anyMoved && anyTieAdded) reasons.push('tie_added_only');
      if (!anyMoved && !anyTieAdded && allUnchanged && !noBothPl) reasons.push('unchanged');
      if (allSkipped || (anyMoved && movedEligible.length === 0) || (anyPostedListMoved && postedListMovedEligible.length === 0)) reasons.push('all_candidates_skipped_by_power_of_10_guard');
      if (candidates.some((c) => (c.change.venues_added ?? []).length)) reasons.push('venues_added_unpriced');
      if (Object.values(coverage.venues).some((v) => v.appeared_today === true)) reasons.push('coverage_growth');
      // v45: a venue lost today that was in the baseline day's cheapest set is why a baseline
      // cheapest price has no both-day counterpart to compare against.
      if (coverage.venues_lost?.affects_cheapest_set === true) reasons.push('lost_venue_affects_cheapest_set');
      // v48: a priced_but_stale venue (priced rows today carried from an older read) in today's
      // cheapest set — its carried prices are not a fresh read of this day.
      if (coverage.venues_stale?.affects_cheapest_set === true) reasons.push('stale_venue_carried_rows');
    }
  }

  // v56: the quiet-day fallback — with no change pick, name the basket model with the widest
  // both-day posted-list spread (guard-skipped candidates excluded; fresh reads preferred, then
  // widest spread_pct, then the fixed basket order). A named gap, never a price change.
  const staleVenueList = Array.isArray(coverage.venues_stale?.venues) ? coverage.venues_stale.venues : [];
  let quiet = null;
  if (!winner) {
    const qPool = [];
    for (const c of eligible) {
      const q = quietDaySpreadFor(c, { staleVenues: staleVenueList });
      if (q) qPool.push({ cand: c, q });
    }
    qPool.sort((a, b) => (Number(b.q.fresh) - Number(a.q.fresh))
      || (b.q.spread_pct - a.q.spread_pct)
      || (a.cand.order - b.cand.order));
    if (qPool.length) quiet = { cand: qPool[0].cand, q: qPool[0].q, pool_size: qPool.length };
    if (quiet) reasons.push(FINDING_QUIET_DAY_CODE);
  }

  const snapshot = leaderboardSnapshotBlock(cur, { origin: base });
  const readAt = cur.fetched_at ?? null;
  const scan = prev
    ? { days: [prevDay, cur.day], ...powerOfTenScan(cur.rows, prev.rows) }
    : { days: [null, cur.day], rows_compared: 0, count: null, listed: [], capped: false, cap: FINDING_POW10_SCAN_CAP, reason: 'no earlier stored day: nothing to compare', note: FINDING_POW10_SCAN_NOTE };
  const pinLabel = pin ? String(pin) : `day=${parsed.day}`;
  const pinnedNote = parsed.day
    ? `pinned: true — ?${pinLabel} asked for this stored day; the finding was computed from snapshot day ${cur.day}, read ${readAt ?? 'at an unrecorded time'}, and the stored day before it is the change baseline`
    : `pinned: false — no day was requested, so the finding was computed from the latest stored snapshot day ${cur.day}, read ${readAt ?? 'at an unrecorded time'}`;
  // v41: the code-drawn finding card for THIS stored snapshot — pinned to the snapshot day and
  // read time the payload describes, so the card can never draw a later day's numbers than the JSON.
  const cardQuery = `snapshot=${encodeURIComponent(cur.day)}${readAt ? `&read_at=${encodeURIComponent(readAt)}` : ''}`;
  const fallback = ranked[0] ?? null;
  // v51: the intersection size every change count is reported against — the both-days
  // priced-model intersection (coverage.models.rows_both_days), null with no earlier stored day.
  const rowsCompared = coverage.models?.rows_both_days ?? null;
  const candidatesCompared = candidates.filter((c) => c.change?.vs_day).length;
  const movedVenuesCount = winner ? (winner.change?.moved_venues ?? []).length : null;
  const venuesAddedCount = winner ? (winner.change?.venues_added ?? []).length : null;
  const venuesRemovedCount = winner ? (winner.change?.venues_removed ?? []).length : null;
  const skippedWording = rowsCompared === null
    ? `${skipped.length} candidate move(s) skipped by the power-of-10 guard (no earlier stored day to compare)`
    : `${skipped.length} candidate move(s) skipped by the power-of-10 guard of ${rowsCompared} models compared`;
  const runnerStart = winner ? 2 : 1;
  const runners = (winner ? eligible.filter((c) => c !== winner) : eligible).slice(0, FINDING_RUNNERS)
    .map((c, i) => ({ ...runnerOf(c, i + runnerStart, base), rows_compared: rowsCompared }));
  const guardBlock = {
    rule: FINDING_POW10_RULE,
    reasons: [FINDING_POW10_REASON],
    skipped_entries: skipped.length,
    candidates_skipped: new Set(skipped.map((s) => s.slug)).size,
    // v51: the intersection size beside the skipped count
    rows_compared: rowsCompared,
    candidates_compared: candidatesCompared,
    skipped_wording: skippedWording,
    all_candidates_skipped: allSkipped,
    tolerance: FINDING_POW10_TOL,
    days: prevDay ? [prevDay, cur.day] : [null, cur.day],
    ...(allSkipped ? { note: 'every basket candidate had a venue move by an exact power of ten on both input and output between the two stored days: no model is picked (see reasons)' } : {}),
  };
  // v56: the quiet-day payload — additive keys only, loud when a carried/stale venue carries the claim
  let quietExtras = null;
  if (!winner && quiet) {
    const qModel = {
      name: quiet.cand.name,
      slug: quiet.cand.slug,
      card_url: `${base}/card/model/${encodeURIComponent(quiet.cand.slug)}.png`,
      card_svg_url: `${base}/card/model/${encodeURIComponent(quiet.cand.slug)}.svg`,
      model_page_url: `${base}/m/${encodeURIComponent(quiet.cand.slug)}`,
    };
    const qStaleVenue = [quiet.q.cheapest.venue, ...(quiet.q.cheapest.tied_with ?? [])]
      .find((v) => staleVenueList.includes(v)) ?? null;
    const qPickStale = qStaleVenue !== null;
    const qPickStaleBlock = qPickStale ? {
      venue: qStaleVenue,
      label: coverage.per_venue?.[qStaleVenue]?.label ?? coverage.venues?.[qStaleVenue]?.label ?? labelOf(qStaleVenue),
      read_date: coverage.per_venue?.[qStaleVenue]?.read_date ?? coverage.venues?.[qStaleVenue]?.read_date ?? null,
      age_days: coverage.per_venue?.[qStaleVenue]?.age_days ?? coverage.venues?.[qStaleVenue]?.age_days ?? null,
    } : null;
    const qDetail = reasons.map((code) => ({ code, meaning: FINDING_REASONS[code] ?? null }));
    if (qPickStale) qDetail.push({ code: FINDING_PICK_STALE_REASON, meaning: FINDING_REASONS[FINDING_PICK_STALE_REASON] ?? null });
    quietExtras = {
      pick: qModel,
      pick_kind: FINDING_QUIET_DAY_KIND,
      pick_reason: FINDING_QUIET_DAY_PICK_REASON,
      pick_venue_stale: qPickStale,
      pick_stale: qPickStaleBlock,
      reasons_detail: qDetail,
      model: qModel,
      venues: quiet.q.venues,
      cheapest: quiet.q.cheapest,
      cheapest_posted_list: quiet.q.cheapest_posted_list,
      next_cheapest: quiet.q.next_cheapest,
      next_posted_list: quiet.q.next_posted_list,
      spread_pct: quiet.q.spread_pct,
      venues_listed: quiet.q.venues.length,
      quiet_day: {
        rule: FINDING_QUIET_DAY_RULE,
        pick_kind: FINDING_QUIET_DAY_KIND,
        pick_reason: FINDING_QUIET_DAY_PICK_REASON,
        reason_code: FINDING_QUIET_DAY_CODE,
        vs_day: prevDay,
        multiple: quiet.q.multiple,
        spread_pct: quiet.q.spread_pct,
        cheapest_venue: quiet.q.cheapest.venue,
        next_venue: quiet.q.next_cheapest.venue,
        fresh: quiet.q.fresh,
        stale_venues: quiet.q.stale_venues,
        both_day_posted_list_venues: quiet.q.both_day_posted_list_venues,
        basket_models: candidates.length,
        basket_models_eligible: eligible.length,
        basket_models_with_spread: quiet.pool_size,
        change: null,
      },
    };
    quietExtras.headline = quietDayLine({ pinned: Boolean(parsed.day), day: cur.day, model: qModel, cheapest_posted_list: quietExtras.cheapest_posted_list, next_cheapest: quietExtras.next_cheapest, quiet_day: quietExtras.quiet_day });
    if (quietExtras.headline && !headlineSafe(quietExtras.headline)) {
      quietExtras.headline = `No posted-list price moved. Widest gap: ${quiet.cand.name} — ${quietExtras.cheapest_posted_list.label} ${p1m(quietExtras.cheapest_posted_list.input_usd)} in vs ${quietExtras.next_cheapest.label} ${p1m(quietExtras.next_cheapest.input_usd)} in, ${quiet.q.multiple} times more.`;
    }
  }
  const basePayload = {
    generated_at: generatedAt ?? new Date().toISOString(),
    day: cur.day,
    read_at: readAt,
    snapshot_url: snapshot.snapshot_url,
    card_url: `${base}/card/finding.png?${cardQuery}`,
    card_svg_url: `${base}/card/finding.svg?${cardQuery}`,
    pinned: Boolean(parsed.day),
    pinned_note: pinnedNote,
    baseline_day: prevDay ?? null,
    // v51: the both-days priced-model intersection, beside every change count in this payload
    rows_compared: rowsCompared,
    rows_compared_note: FINDING_ROWS_COMPARED_NOTE,
    change_counts: {
      rows_compared: rowsCompared,
      rows_compared_source: 'coverage.models.rows_both_days',
      basket_models: candidates.length,
      basket_models_compared: candidatesCompared,
      basket_models_with_posted_list_move: postedListMovedEligible.length,
      basket_models_with_cheapest_posted_list_move: movedEligible.length,
      // v58: posted-list moves on models OUTSIDE the basket (counted by /api/daily-brief too); the
      // count of non-basket models in both stored days with a posted-list input/output move, and
      // how many of those the power-of-ten guard skipped. null with no earlier stored day.
      outside_basket_models_with_posted_list_move: prev ? outsideMoved : null,
      outside_basket_skipped_by_power_of_10_guard: prev ? outsideSkipped : null,
      picked_model_venues_changed: movedVenuesCount,
      venues_added: venuesAddedCount,
      venues_removed: venuesRemovedCount,
      skipped_by_power_of_10_guard: skipped.length,
      power_of_10_scan_rows_changed: scan.count ?? null,
      power_of_10_scan_rows_compared: scan.rows_compared ?? null,
      wording: rowsCompared === null
        ? 'no earlier stored day: no rows compared'
        : `${postedListMovedEligible.length} basket model(s) changed of ${rowsCompared} models compared between ${prevDay} and ${cur.day}`,
      note: 'v51: change_counts prints the intersection size (rows_compared = coverage.models.rows_both_days, the models priced on BOTH stored days) beside every change count: basket_models_with_posted_list_move is N of rows_compared compared, picked_model_venues_changed is the picked model\'s venue rows changed of the same rows_compared, skipped_by_power_of_10_guard is the guard\'s skipped candidate moves of rows_compared. power_of_10_scan_rows_changed / power_of_10_scan_rows_compared are model x venue PAIRS (a different unit), kept apart.',
    },
    // v59: the ONE posted-list move pool the change pick is read off — every model (basket and
    // non-basket alike) with a posted-list move on a venue stored on both days, power-of-ten guard
    // skipped excluded, ranked largest |%| first, ties by largest |USD delta|, then model slug.
    // The pick is top[0]. Direction (raised or cut) is not a factor.
    posted_list_move_pool: {
      ranking: FINDING_PL_MOVE_RANK_RULE,
      models: movePool.length,
      basket_models: movePool.filter((c) => !c.outside_basket).length,
      outside_basket_models: movePool.filter((c) => c.outside_basket).length,
      top: movePool.slice(0, 5).map((c, i) => {
        const nm = postedListNamedMove(c.change);
        return {
          rank: i + 1,
          slug: c.slug,
          scope: c.outside_basket ? 'outside_basket' : 'basket',
          venue: nm?.venue ?? null,
          label: nm?.label ?? null,
          field: nm?.field ?? null,
          from: nm?.from ?? null,
          to: nm?.to ?? null,
          pct: nm?.pct ?? null,
          delta: nm?.delta === null || nm?.delta === undefined ? null : Math.round(nm.delta * 1e6) / 1e6,
          direction: nm?.direction ?? null,
        };
      }),
    },
    pick: null,
    pick_kind: null,
    pick_reason: null,
    // v49: true when the pick's cheapest venue is priced_but_stale (default false: no pick)
    pick_venue_stale: false,
    pick_stale: null,
    reasons,
    reasons_detail: reasons.map((code) => ({ code, meaning: FINDING_REASONS[code] ?? null })),
    model: null,
    venues: [],
    cheapest: null,
    cheapest_posted_list: null,
    cheapest_including_asks: null,
    next_cheapest: null,
    next_posted_list: null,
    priciest: null,
    spread_pct: null,
    spread_max_pct: null,
    spread_posted_list_pct: null,
    venues_listed: 0,
    change: null,
    coverage,
    skipped,
    power_of_10_guard: guardBlock,
    power_of_10_scan: scan,
    headline: null,
    pricing_rule: FINDING_PRICING_RULE,
    both_day_rule: FINDING_BOTH_DAY_RULE,
    basis: FINDING_BASIS,
    pick_rule: FINDING_PICK_RULE,
    basket: FINDING_BASKET,
    min_venues: FINDING_MIN_VENUES,
    models_ranked: ranked.length,
    runners,
    fallback_model: fallback ? {
      name: fallback.name,
      slug: fallback.slug,
      card_url: `${base}/card/model/${encodeURIComponent(fallback.slug)}.png`,
      model_page_url: `${base}/m/${encodeURIComponent(fallback.slug)}`,
      note: 'the top-ranked basket candidate by the same order — NOT a pick: it is here so a reader (or /history) has a model to look at when nothing was picked today',
    } : null,
    note: 'the day\'s named finding, computed only from the stored day snapshots (the same rows GET /api/prices?snapshot=<day> serves). v39: venues are compared ONLY between the two stored days when listed on BOTH of them (change.venues_added / venues_removed are never a price change); a growing tie at the same cheapest price is "tie_added", never "changed"; a model is picked (pick, mirrored in model) ONLY when the cheapest posted-list price itself moved on a posted-list venue stored on both days, otherwise pick is null, model is null, headline is null and reasons[] (with reasons_detail) says why — no fabricated change. The picked model comes with its price on all five venues, its cheapest posted list (Venice, OpenRouter, DeepInfra, Surplus — AntSeed excluded), its cheapest price including AntSeed\'s seller ask, the venue that moved (named only when its own price moved and it was in the cheapest set), and a code-made card URL. The Surplus live spot ask is never used; a venue that does not list the model is "not listed" (null), never $0. A candidate whose venue moved by an exact power of ten on both input and output is skipped (skipped, power_of_10_guard, power_of_10_scan). The picker: (1) cheapest posted-list price moved on a venue stored on both days, then (2) largest input spread between the cheapest and the most expensive venue, then the fixed basket order; the winner plus the next 5 in runners. coverage shows per venue the rows stored on the previous day, on today and the overlap, plus venues_lost (v45: the counted coverage-loss line — venues with rows on the previous stored day and none today, split into unavailable (the snapshot records the source did not answer) and empty (source answered, 0 rows), with a reason when a lost venue was in the baseline day\'s cheapest set for a basket model; a lost venue is never a both-day venue and never a price change). v48: coverage.per_venue carries each venue\'s own read time and age (read_at, read_date, age_days, last_fresh_day, read_source, fresh_today, stale, carried, carried_from_day, with today and prev_day blocks), and coverage.venues_stale is the priced_but_stale line — venues with priced rows today whose rows are carried from an older read (read_date older than the snapshot day, or the snapshot metadata marks the read stale/carried): count, venues, labels, state "priced_but_stale", reason_code "stale_venue_carried_rows", affected_models, rows_affected, affects_cheapest_set / affects_including_asks and a reason in words. A priced_but_stale venue is NOT newly added (venues_added) and NOT lost (venues_lost): it has priced rows today, just not a fresh read of this day; its stored rows still take part in the comparison. ?day=<YYYY-MM-DD> (or ?snapshot=<YYYY-MM-DD>) pins a stored day and ?read_at=<ISO> pins the stored snapshot read at that instant (pinned). card_url / card_svg_url are the code-drawn 1200x630 card for THIS stored snapshot (/card/finding.png|svg, pinned to its day and read time). v49: when the pick\'s cheapest venue (cheapest / cheapest_including_asks, tied venues included) is in coverage.venues_stale, pick_venue_stale is true, pick_stale names it {venue, label, read_date, age_days}, reasons_detail carries the code pick_venue_price_carried, and the /finding page prints the line id="pick-stale" naming the venue and the date its price was read; a fresh pick venue has pick_venue_stale false and pick_stale null — a cheapest-venue claim never rests on a carried venue price without saying so. v56: QUIET-DAY FALLBACK — when no basket model\'s cheapest posted-list price moved on a posted-list venue stored on BOTH stored days, the payload still names one model instead of leaving model null: the basket model (guard-skipped candidates excluded) with the widest both-day posted-list spread between its cheapest and next-cheapest posted-list venue (Venice, OpenRouter, DeepInfra, Surplus only; AntSeed\'s seller ask and Surplus\'s live spot ask excluded, a free row is not a price), fresh venue reads first, then the widest spread_pct, then the fixed basket order. It is additive: pick_kind "quiet_day_spread", pick_reason "no_price_moved_widest_gap", model, venues (the both-day posted-list venues with in/out prices), cheapest, cheapest_posted_list, next_cheapest, next_posted_list, spread_pct, change null, reasons carries quiet_day_fallback, quiet_day carries the rule and the counts, and pick_venue_stale / pick_stale flag a carried/stale cheapest venue exactly as on a change pick. It is a named GAP, never a price change; with no qualifying model (no earlier stored day, or every both-day posted-list venue ties) pick, model and headline stay null. v59: the change pick is the top of ONE posted-list move pool across ALL models (basket and non-basket alike): every model with a posted-list venue stored on both days repricing its input OR output (the same posted-list changes /api/daily-brief counts, the same both-days rule and the same power-of-ten guard), ranked by the largest absolute % change first, ties by the largest absolute USD per 1M delta, then the model slug — direction (raised or cut) is not a factor. posted_list_move_pool {ranking, models, basket_models, outside_basket_models, top} carries the pool and its top 5. A basket model is no longer preferred over a bigger non-basket move.',
    ...(quietExtras ?? {}),
  };
  if (!winner) return basePayload;
  const winnerKey = winner.rowKey ?? basket[winner.order]?.key;
  const winnerRow = winnerKey ? curByKey.get(winnerKey) : null;
  const venues = findingVenues(winnerRow);
  // v58: the posted-list move the pick is named after — the biggest posted-list venue move on the
  // picked model (Venice, OpenRouter, DeepInfra, Surplus posted list; AntSeed ask and Surplus spot
  // excluded). For a cheapest-posted-list pick (v39) it is the moved venue when that venue is a
  // posted-list venue, so the existing headline text is unchanged; for a v58 posted-list move pick
  // it is always the biggest posted-list move.
  // v59: the pool is ranked by |%| first, so the named move is the picked model's biggest |%|
  // posted-list move (basket and non-basket picks alike)
  const postedListMove = postedListNamedMove(winner.change, { by: 'pct' });
  const cheapestMoveVenue = winnerCheapest && winner.change.moved_venue && FINDING_POSTED_LIST_VENUES.includes(winner.change.moved_venue.venue)
    ? winner.change.moved_venue
    : null;
  const namedMove = cheapestMoveVenue
    ? {
      ...postedListMove,
      venue: cheapestMoveVenue.venue,
      label: cheapestMoveVenue.label,
      input: cheapestMoveVenue.input,
      output: cheapestMoveVenue.output,
      field: cheapestMoveVenue.input ? 'input' : 'output',
      from: (cheapestMoveVenue.input ?? cheapestMoveVenue.output)?.from ?? null,
      to: (cheapestMoveVenue.input ?? cheapestMoveVenue.output)?.to ?? null,
      pct: (cheapestMoveVenue.input ?? cheapestMoveVenue.output)?.pct ?? null,
      direction: (cheapestMoveVenue.input ?? cheapestMoveVenue.output)?.direction ?? null,
    }
    : postedListMove;
  const change = {
    vs_day: winner.change.vs_day,
    cheapest_venue_changed: winner.change.cheapest_venue_changed,
    cheapest_venue_change_kind: winner.change.cheapest_venue_change_kind,
    cheapest_posted_list_changed: winner.change.cheapest_posted_list_changed,
    cheapest_posted_list_change_kind: winner.change.cheapest_posted_list_change_kind,
    cheapest_posted_list_move: winner.change.cheapest_posted_list_move,
    previous_cheapest: winner.change.previous_cheapest,
    previous_cheapest_posted_list: winner.change.previous_cheapest_posted_list,
    ...(winner.change.posted_list_reason ? { posted_list_reason: winner.change.posted_list_reason } : {}),
    // v58: the posted-list venue move the pick is named after (null when no posted-list venue moved)
    named_move: namedMove,
    posted_list_moves: postedListVenueMoves(winner.change).map((mv) => ({
      venue: mv.venue,
      label: mv.label,
      input: mv.input ?? null,
      output: mv.output ?? null,
    })),
    both_day_venues: winner.change.both_day_venues,
    moved_venue: winner.change.moved_venue,
    moved_venues: winner.change.moved_venues,
    moved_venue_rule: FINDING_MOVED_RULE,
    moves: winner.change.moves,
    venues_added: winner.change.venues_added,
    venues_removed: winner.change.venues_removed,
    // v51: the intersection size beside the picked model's change counts
    rows_compared: rowsCompared,
    moves_count: (winner.change.moves ?? []).length,
    moved_venues_count: movedVenuesCount,
    venues_added_count: venuesAddedCount,
    venues_removed_count: venuesRemovedCount,
    counts_wording: rowsCompared === null
      ? null
      : `${movedVenuesCount} venue row(s) of this model changed of ${rowsCompared} models compared`,
    ...(winner.change.reason ? { reason: winner.change.reason } : {}),
  };
  const model = {
    name: winner.name,
    slug: winner.slug,
    card_url: `${base}/card/model/${encodeURIComponent(winner.slug)}.png`,
    card_svg_url: `${base}/card/model/${encodeURIComponent(winner.slug)}.svg`,
    model_page_url: `${base}/m/${encodeURIComponent(winner.slug)}`,
  };
  // v49: never present a cheapest-venue claim that rests on a priced_but_stale venue price without
  // saying so. The pick's cheapest venue (cheapest / cheapest_including_asks, tied venues and the
  // posted-list claim included) is checked against coverage.venues_stale.
  const staleVenues = Array.isArray(coverage.venues_stale?.venues) ? coverage.venues_stale.venues : [];
  const stalePickVenue = (claim) => {
    if (!claim) return null;
    const cands = [claim.venue, ...(Array.isArray(claim.tied_with) ? claim.tied_with : [])].filter(Boolean);
    return cands.find((v) => staleVenues.includes(v)) ?? null;
  };
  const pickedStaleVenue = stalePickVenue(winner.cheapest)
    ?? stalePickVenue(winner.cheapest_including_asks)
    ?? stalePickVenue(winner.cheapest_posted_list);
  const pick_venue_stale = pickedStaleVenue !== null;
  const pick_stale = pickedStaleVenue
    ? {
      venue: pickedStaleVenue,
      label: coverage.per_venue?.[pickedStaleVenue]?.label ?? coverage.venues?.[pickedStaleVenue]?.label ?? labelOf(pickedStaleVenue),
      read_date: coverage.per_venue?.[pickedStaleVenue]?.read_date ?? coverage.venues?.[pickedStaleVenue]?.read_date ?? null,
      age_days: coverage.per_venue?.[pickedStaleVenue]?.age_days ?? coverage.venues?.[pickedStaleVenue]?.age_days ?? null,
    }
    : null;
  const payload = {
    ...basePayload,
    pick: model,
    pick_kind: winnerPickKind,
    pick_reason: winnerCheapest ? 'posted_list_cheapest_price_moved_on_both_day_venues' : FINDING_PL_MOVE_PICK_REASON,
    // v58: "basket" (the fixed popular basket) or "outside_basket" (a posted-list move on a model
    // the basket does not list); v59: the pick is the top of one pool across both scopes, so an
    // outside-basket move wins whenever it is the biggest posted-list move of the day
    pick_scope: winnerOutside ? 'outside_basket' : 'basket',
    // v58: the venue, field and from -> to the pick is named after (posted-list move on a venue
    // stored on both days; null when the pick's only moves are AntSeed's ask or the Surplus spot)
    named_move: namedMove,
    named_move_rule: FINDING_PL_MOVE_RULE,
    pick_venue_stale,
    pick_stale,
    reasons: [],
    reasons_detail: pick_venue_stale
      ? [{ code: FINDING_PICK_STALE_REASON, meaning: FINDING_REASONS[FINDING_PICK_STALE_REASON] ?? null }]
      : [],
    model,
    venues,
    cheapest: winner.cheapest,
    cheapest_posted_list: winner.cheapest_posted_list,
    cheapest_including_asks: winner.cheapest_including_asks,
    next_cheapest: winner.next_cheapest,
    next_posted_list: winner.next_posted_list,
    priciest: winner.priciest,
    spread_pct: winner.spread_pct,
    spread_max_pct: winner.spread_max_pct,
    spread_posted_list_pct: winner.spread_posted_list_pct,
    venues_listed: winner.listed.length,
    change,
  };
  payload.headline = findingHeadline(payload);
  return payload;
}

// ── the page: GET /finding (mobile-first, server-rendered, no script) ──
const FINDING_CSS = `<style>
.fd-head{font-size:19px;line-height:1.35;margin:6px 0 4px;font-weight:600}
.fd-sub{color:var(--dim);font-size:13px;margin:0 0 10px}
.fd-card img{display:block;width:100%;height:auto;border-radius:10px;border:1px solid var(--line);margin-top:10px}
.fd-table td,.fd-table th{font-variant-numeric:tabular-nums}
.fd-cheap{background:color-mix(in srgb,var(--accent) 12%,transparent);font-weight:600}
.fd-ask{background:color-mix(in srgb,var(--warn,#d9a441) 10%,transparent)}
.fd-bad{background:color-mix(in srgb,var(--bad,#d9534f) 10%,transparent)}
.fd-num{font-family:var(--mono);font-size:12.5px}
.fd-runners td{font-size:12.5px}
.fd-chg-ok{color:var(--accent)}.fd-chg-no{color:var(--dim)}
.fd-claim{border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin:8px 0}
.fd-claim .k{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--dim)}
.fd-claim .v{font-size:17px;font-weight:600;margin-top:2px}
.fd-claim .n{font-size:12px;color:var(--dim);margin-top:2px}
</style>`;

const usd2 = (v) => (v === null || v === undefined ? 'not listed' : p1m(v));
const claimOf = (c) => (c ? `${c.label} at ${p1m(c.input_usd)} in / ${p1m(c.output_usd)} out` : 'none');
const tieTxt = (c) => (c && c.tied ? ` (tied with ${(c.tied_with ?? []).map(labelOf).join(', ')})` : '');

// v49: the one line on /finding that says whether the pick's cheapest venue price was carried
// from an older read (id="pick-stale"), naming the venue and the date its price was read.
function pickStaleHtml(f) {
  const ps = f?.pick_stale ?? null;
  if (f?.pick_venue_stale === true && ps) {
    const age = ps.age_days === null || ps.age_days === undefined ? '' : ` (age ${esc(String(ps.age_days))} day${Number(ps.age_days) === 1 ? '' : 's'})`;
    return `<p class="tiny" id="pick-stale"><span class="pill bad">pick venue price carried</span> The pick's cheapest venue, <b>${esc(ps.label ?? labelOf(ps.venue))}</b>, was read on ${esc(ps.read_date ?? 'an unrecorded date')}${age}, not a fresh read of ${esc(f.day ?? 'this snapshot day')}: the cheapest-venue claim rests on that carried price. <span class="mono">${esc(FINDING_PICK_STALE_REASON)}</span></p>`;
  }
  if (f?.model) {
    return `<p class="tiny muted" id="pick-stale">The pick's cheapest venue was read fresh for ${esc(f.day ?? 'this snapshot day')}: its cheapest-venue claim does not rest on a carried (stale) venue price.</p>`;
  }
  return `<p class="tiny muted" id="pick-stale">No pick on ${esc(f?.day ?? 'this stored day')}: no cheapest-venue claim rests on a carried (stale) venue price.</p>`;
}

// v39: shared page blocks (used by the picked page and the no-pick page).
function findingSkippedHtml(f) {
  const guard = f?.power_of_10_guard ?? {};
  const scan = f?.power_of_10_scan ?? null;
  const skipped = Array.isArray(f?.skipped) ? f.skipped : [];
  const skippedRows = skipped.map((s) => `<tr><td class="left">${esc(s.model_name ?? s.slug)}</td><td class="left">${esc(s.venue_label ?? labelOf(s.venue))}</td><td>${esc(p1m(s.prev?.input))} / ${esc(p1m(s.prev?.output))}</td><td>${esc(p1m(s.cur?.input))} / ${esc(p1m(s.cur?.output))}</td><td class="left">${esc(`10^${s.k_in}`)} in, ${esc(`10^${s.k_out}`)} out · ${esc(String(s.reason ?? ''))}</td></tr>`).join('\n');
  // v51: the intersection size beside the guard's skipped count and the scan's pair count
  const rowsCompared = f?.rows_compared ?? null;
  const comparedTxt = rowsCompared === null || rowsCompared === undefined ? '' : ` of ${esc(String(rowsCompared))} models compared`;
  const skippedBlock = skipped.length
    ? `<p class="tiny"><span class="pill bad">skipped</span> ${esc(String(skipped.length))} candidate move(s) the guard skipped${comparedTxt}, so the picker fell back to the next candidate in the same order:</p>
<div class="scroll"><table class="fd-table"><thead><tr><th class="left">model</th><th class="left">venue</th><th>prev in / out</th><th>cur in / out</th><th class="left">reason</th></tr></thead><tbody>${skippedRows}</tbody></table></div>`
    : `<p class="tiny muted" id="skipped-rows-compared">None: no candidate had a venue whose input AND output both moved by an exact power of ten between the two stored days${comparedTxt ? ` (of ${esc(String(rowsCompared))} models compared)` : ''}.</p>`;
  const scanRows = (scan?.listed ?? []).map((s) => `<tr><td class="left">${esc(s.slug)}</td><td class="left">${esc(s.venue_label ?? labelOf(s.venue))}</td><td>${esc(p1m(s.prev?.input))} / ${esc(p1m(s.prev?.output))}</td><td>${esc(p1m(s.cur?.input))} / ${esc(p1m(s.cur?.output))}</td><td class="left">${esc(`10^${s.k_in}`)} in, ${esc(`10^${s.k_out}`)} out${s.same_k ? ' (same exponent)' : ''}</td></tr>`).join('\n');
  const scanLine = scan
    ? (scan.count === null
      ? `<p class="tiny muted">Power-of-10 scan: ${esc(scan.reason ?? 'nothing to compare')}.</p>`
      : `<p class="tiny muted">Power-of-10 scan over the two stored days (${esc((scan.days ?? []).filter(Boolean).join(' → '))}): <b>${esc(String(scan.count))}</b> of ${esc(String(scan.rows_compared))} model × venue rows present in both days moved by an exact power of ten on BOTH input and output${scan.capped ? ` (first ${esc(String(scan.listed.length))} listed)` : ''}. Every model in the two stored days, not just the basket${comparedTxt ? ` — <span id="scan-rows-compared">${esc(String(rowsCompared))}</span> models compared on both stored days` : ''}.</p>${scanRows ? `<div class="scroll"><table class="fd-table"><thead><tr><th class="left">model</th><th class="left">venue</th><th>prev in / out</th><th>cur in / out</th><th class="left">move</th></tr></thead><tbody>${scanRows}</tbody></table></div>` : ''}`)
    : '<p class="tiny muted">Power-of-10 scan: unavailable on this read.</p>';
  return `<section class="panel" id="skipped">
<h2 style="margin-top:0">Skipped moves — the power-of-10 guard</h2>
<p class="tiny muted">${esc(FINDING_POW10_RULE)}</p>
${skippedBlock}
${scanLine}
${guard.all_candidates_skipped ? `<p class="tiny"><span class="pill bad">all candidates skipped</span> ${esc(String(guard.note ?? ''))}</p>` : ''}
</section>`;
}

/** v39: the coverage panel — per venue, rows stored on the previous day, on today, and the
 *  overlap (models listed on that venue on BOTH days). */
function coveragePanelHtml(f, cleared = null) {
  const cov = f?.coverage ?? null;
  if (!cov || !cov.venues) return '';
  // v46: the cleared 24h total and the models-with-paid-requests count, beside the AntSeed row
  const clearedLine = findingClearedLine(cleared);
  const days = (cov.days ?? []).filter(Boolean).join(' → ');
  const rows = INDEX_VENUES.map((v) => {
    const c = cov.venues[v] ?? {};
    const prevTxt = c.rows_prev_day === null || c.rows_prev_day === undefined ? 'no earlier stored day' : String(c.rows_prev_day);
    const bothTxt = c.rows_both_days === null || c.rows_both_days === undefined ? '—' : String(c.rows_both_days);
    const ageTxt = c.age_days === null || c.age_days === undefined ? '' : `, age ${c.age_days} days`;
    const readTxt = c.priced_but_stale === true
      ? `PRICED BUT STALE — rows carried from a read on ${c.read_date ?? 'an unrecorded day'}${c.read_at ? ` (${c.read_at})` : ''}${ageTxt}: priced rows today, so NOT lost and NOT newly added (not back, not stale-lost), but not a fresh read of this snapshot day. `
      : c.read_date
        ? (c.fresh_today === true
          ? `fresh read ${c.read_date}${ageTxt}. `
          : `read ${c.read_date}${ageTxt}${c.read_source === 'snapshot_fetched_at' ? ' (snapshot read time)' : ''}. `)
        : (Number(c.rows_today) > 0 ? 'read date not recorded in the snapshot metadata. ' : '');
    const changeNote = c.appeared_today === true
      ? 'appeared today — not recorded on the previous stored day, so its prices are NOT a change'
      : c.lost_today === true
        ? (c.lost_reason === 'source_unavailable'
          ? 'LOST today — source unavailable (the snapshot records it did not answer), 0 rows: not a both-day venue, never a price change'
          : 'LOST today — 0 rows stored today (had rows on the previous stored day): not a both-day venue, never a price change')
        : c.disappeared_today === true
          ? 'not listed today — disappeared from the snapshot, not a price change'
          : (c.rows_change_pct === null || c.rows_change_pct === undefined ? '—' : `${c.rows_change_pct}% rows vs the previous day`);
    const note = `${readTxt}${changeNote}`;
    const cls = c.appeared_today === true ? ' class="fd-ask"' : (c.lost_today === true ? ' class="fd-bad"' : '');
    // v51: "N changed of M compared" — the both-day rows changed beside the intersection size
    const changedTxt = c.rows_changed === null || c.rows_changed === undefined
      ? '—'
      : `${c.rows_changed} of ${c.rows_both_days ?? '—'}`;
    return `<tr${cls}><td class="left"><b>${esc(c.label ?? labelOf(v))}</b> <span class="tiny muted">${esc(v)}</span></td><td>${esc(prevTxt)}</td><td>${esc(String(c.rows_today ?? '—'))}</td><td>${esc(bothTxt)}</td><td>${esc(changedTxt)}</td><td class="left">${esc(note)}</td></tr>`;
  }).join('\n');
  const lost = cov.venues_lost ?? null;
  const lostHtml = lost && Number(lost.count) > 0
    ? `<p class="tiny" id="venues-lost"><span class="pill bad">venues lost today: ${esc(String(lost.count))}</span> ${esc((lost.labels ?? []).join(', '))} — listed rows on the previous stored day, 0 rows today${(lost.unavailable ?? []).length ? ` (source unavailable: ${esc(lost.unavailable.map(labelOf).join(', '))})` : ''}${(lost.empty ?? []).length ? ` (source answered, 0 rows stored: ${esc(lost.empty.map(labelOf).join(', '))})` : ''}. ${lost.reason ? esc(lost.reason) : 'None of them was in the baseline day\'s cheapest set for a basket model.'}</p>`
    : `<p class="tiny muted" id="venues-lost">No venue lost today: every venue that listed rows on the previous stored day still lists rows today.</p>`;
  const stale = cov.venues_stale ?? null;
  const staleHtml = stale && Number(stale.count) > 0
    ? `<p class="tiny" id="venues-stale"><span class="pill bad">venues priced but stale: ${esc(String(stale.count))}</span> ${esc((stale.labels ?? []).join(', '))} — priced rows today carried from an older read: not back, not stale-lost (has priced rows today, so not lost; not newly added). ${stale.reason ? esc(stale.reason) : ''} <span class="mono">${esc(stale.reason_code ?? FINDING_STALE_REASON)}</span></p>`
    : `<p class="tiny muted" id="venues-stale">No venue priced_but_stale today: no venue listing priced rows today is carried from an older read or marked stale in the snapshot metadata.</p>`;
  // v51: sole-source exposure — per venue, the models priced ONLY on that venue today
  const ss = cov.sole_source ?? null;
  const soleRows = ss
    ? INDEX_VENUES.map((v) => {
      const x = ss.venues?.[v];
      if (!x) return '';
      const list = (x.models ?? []).map((m) => m.slug ?? m).join(', ');
      return `<tr><td class="left"><b>${esc(x.label ?? labelOf(v))}</b> <span class="tiny muted">${esc(v)}</span></td><td>${esc(String(x.count ?? 0))}</td><td class="left">${x.count > 0 ? esc(list) : '—'}</td><td class="left">${x.count > 0 ? `exposure: if ${esc(x.label ?? labelOf(v))} went unavailable the board would have no price for ${esc(String(x.count))} model${x.count === 1 ? '' : 's'}` : '—'}</td></tr>`;
    }).join('\n')
    : '';
  const soleSourceHtml = ss
    ? `<div id="sole-source">
<h3 style="margin:14px 0 4px">Sole-source exposure <span class="tiny muted">— models priced on exactly ONE venue today</span></h3>
<p class="tiny">${esc(ss.wording ?? '')}</p>
<div class="scroll"><table class="fd-table"><thead><tr><th class="left">venue</th><th>models priced only here</th><th class="left">models</th><th class="left">exposure if the venue went unavailable</th></tr></thead><tbody>
${soleRows}
</tbody></table></div>
<p class="tiny muted">Exposure, not a price change: these models carry a price on exactly one of the five venues in today's stored snapshot, so if that venue went unavailable the board would show no price for them at all.</p>
</div>`
    : '';
  return `<section class="panel" id="coverage">
<h2 style="margin-top:0">Coverage of the two stored days <span class="tiny muted">— ${esc(days || 'no earlier stored day')}</span></h2>
<p class="tiny muted">${esc(cov.note ?? '')}</p>
${lostHtml}
${staleHtml}
<div class="scroll"><table class="fd-table"><thead><tr><th class="left">venue</th><th>rows prev day</th><th>rows today</th><th>rows both days</th><th>changed of compared</th><th class="left">note</th></tr></thead><tbody>
${rows}
</tbody></table></div>
<p class="tiny muted">Models in the stored snapshots: ${esc(String(cov.models?.rows_prev_day ?? '—'))} on the previous stored day, ${esc(String(cov.models?.rows_today ?? '—'))} today, ${esc(String(cov.models?.rows_both_days ?? '—'))} listed on both days.</p>
<p class="tiny" id="rows-compared">Rows compared (the both-days priced-model intersection): <b>${esc(String(cov.rows_compared ?? cov.models?.rows_both_days ?? '—'))}</b> models listed on both stored days — read every change count here as <b>N changed of ${esc(String(cov.rows_compared ?? cov.models?.rows_both_days ?? '—'))} compared</b>${days ? ` (${esc(days)})` : ''}.</p>
${soleSourceHtml}
<p class="tiny" id="cleared-line">${esc(clearedLine)} <a href="/api/cleared" class="mono">/api/cleared</a></p>
</section>`;
}

function findingRuleHtml(f) {
  const slug = f?.model?.slug ?? null;
  const costLink = slug ? ` · what it costs to run this model: <a href="/cost?model=${encodeURIComponent(slug)}">/cost?model=${esc(slug)}</a>` : '';
  return `<section class="panel" id="rule">
<h2 style="margin-top:0">How the day's finding is picked</h2>
<p class="tiny">${esc(FINDING_PICK_RULE.pool)}.</p>
<ol class="tiny muted">${FINDING_PICK_RULE.rank.map((r) => `<li>${esc(r.replace(/^\d+\.\s*/, ''))}</li>`).join('')}</ol>
<p class="tiny muted"><b>Pick.</b> ${esc(FINDING_PICK_RULE.pick)}</p>
<p class="tiny muted"><b>Guard.</b> ${esc(FINDING_PICK_RULE.guard)}.</p>
<p class="tiny muted">${esc(FINDING_PICK_RULE.runners)}. ${esc(FINDING_PICK_RULE.pin)}.</p>
<p class="tiny muted"><b>Moved venue.</b> ${esc(FINDING_MOVED_RULE)}</p>
<p class="tiny muted"><b>Both stored days.</b> ${esc(FINDING_BOTH_DAY_RULE)}</p>
<p class="tiny muted"><b>Basis.</b> ${esc(FINDING_BASIS.prices)}. Ties: ${esc(FINDING_BASIS.ties)}. Spot ask: ${esc(FINDING_BASIS.spot_ask)}. Missing: ${esc(FINDING_BASIS.missing)}. Spreads: ${esc(FINDING_BASIS.spread)}. Pinned: ${esc(FINDING_BASIS.pinned)}. Source: ${esc(FINDING_BASIS.source)}.</p>
<p class="tiny muted">JSON: <a href="/api/finding" class="mono">/api/finding</a> · <a href="/api-docs">/api-docs</a> · MCP tool <span class="mono">daily_finding</span> on <a href="/mcp">/mcp</a>${costLink} · <a href="/">the board</a>.</p>
</section>`;
}

/** v39: the page when nothing was picked — the reasons why, the coverage of the two stored days,
 *  the guard-skipped moves, the scan, the runners and the rules. Never a table of invented numbers. */
function noPickPageBody(f, base, cleared = null) {
  const readAt = f?.read_at ?? null;
  const when = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 16) : '—');
  const reasons = Array.isArray(f?.reasons) ? f.reasons : [];
  const reasonsRows = reasons.map((code) => `<li><span class="mono">${esc(code)}</span> — ${esc(FINDING_REASONS[code] ?? '')}</li>`).join('\n');
  const runnerRows = (f?.runners ?? []).map((r) => `<tr><td>${esc(String(r.rank))}</td><td class="left"><a href="/m/${encodeURIComponent(r.slug)}">${esc(r.name)}</a></td>
<td class="left">${esc(r.cheapest_posted_list?.label ?? r.cheapest?.label ?? r.cheapest?.venue ?? '—')}</td><td>${esc(r.cheapest_posted_list ? p1m(r.cheapest_posted_list.input_usd) : (r.cheapest ? p1m(r.cheapest.input_usd) : '—'))}</td><td>${esc(String(r.spread_max_pct ?? '—'))}%</td>
<td class="left">${r.moved_venue ? esc(r.moved_venue.label) : r.cheapest_venue_changed === true ? 'changed' : r.cheapest_venue_changed === false ? 'unchanged' : '—'}</td></tr>`).join('\n');
  return `<main class="wrap">
<header class="pagehead">
  <h1>The day's named <em>finding.</em></h1>
  <p class="sub">One popular model, its cheapest posted-list venue (Venice, OpenRouter, DeepInfra, Surplus — AntSeed excluded), its cheapest price including AntSeed's seller ask, the venue that moved, and what changed against the previous stored day — computed only from the board's stored daily snapshots. v39: a model is picked only when the cheapest posted-list price itself moved on a venue stored on both stored days.</p>
</header>
<section class="panel" id="finding">
  <p class="fd-sub">Snapshot read ${esc(when(readAt))} UTC · snapshot day ${esc(f.day)} · pinned: ${esc(String(f.pinned === true))} — ${esc(String(f.pinned_note ?? ''))} · skipped by the power-of-10 guard: ${esc(String((f.skipped ?? []).length))}</p>
  <p class="fd-head" id="fd-nopick">No named finding for ${esc(f.day)}: no popular model's cheapest posted-list price moved on a venue stored on both stored days.</p>
  <p class="tiny muted">Machine-readable, and the exact numbers: <a href="/api/finding" class="mono">/api/finding</a> · snapshot rows: <a href="/api/prices?snapshot=${esc(f.day)}" class="mono">/api/prices?snapshot=${esc(f.day)}</a> · pick: <b>null</b> · headline: <b>null</b>.</p>
  <p class="fd-card"><a href="${esc(String(f.card_url ?? '/card/finding.png').replace(base, ''))}"><img src="${esc(String(f.card_url ?? '/card/finding.png').replace(base, ''))}" alt="No named finding on ${esc(f.day)}: the day's reasons, drawn in code" width="1200" height="630" loading="lazy"></a></p>
  <p class="tiny muted">The picture is the finding card for this stored snapshot, drawn in code from the same JSON (no image model): <a href="${esc(String(f.card_url ?? '/card/finding.png').replace(base, ''))}" class="mono">/card/finding.png</a> · <a href="${esc(String(f.card_svg_url ?? '/card/finding.svg').replace(base, ''))}" class="mono">/card/finding.svg</a></p>
</section>
<section class="panel" id="nopick">
<h2 style="margin-top:0">Why nothing was picked <span class="tiny muted">— reasons[]</span></h2>
<ul class="tiny">${reasonsRows || '<li>no reason recorded</li>'}</ul>
<p class="tiny muted">A model is picked only when the cheapest posted-list price itself moved between the two stored days on a posted-list venue stored on BOTH days. Otherwise pick is null and the reasons above say why: the board never turns a venue appearing, a growing tie or a missing day into a change.</p>
${pickStaleHtml(f)}
</section>
${coveragePanelHtml(f, cleared)}
${findingSkippedHtml(f)}
<section class="panel" id="runners">
<h2 style="margin-top:0">The runners <span class="tiny muted">— the next ${esc(String((f.runners ?? []).length))} of ${esc(String(f.models_ranked))} basket models in the picker's order, guard-skipped candidates left out (not a pick)</span></h2>
<div class="scroll"><table class="fd-table fd-runners"><thead><tr><th>#</th><th class="left">model</th><th class="left">cheapest posted list</th><th>in</th><th>max spread</th><th class="left">moved / changed</th></tr></thead><tbody>
${runnerRows || '<tr><td class="left" colspan="6">no basket model on this stored day</td></tr>'}
</tbody></table></div>
</section>
${findingRuleHtml(f)}
</main>`;
}

/** v56: the QUIET-DAY page body — no posted-list price moved between the two stored days, so the
 *  page prints the quiet-day line (the model with the widest both-day posted-list gap), its
 *  both-day posted-list venues, the reasons and the same coverage / skipped / runners / rule. */
function quietDayPageBody(f, base, cleared = null) {
  const cpl = f.cheapest_posted_list ?? null;
  const next = f.next_cheapest ?? f.next_posted_list ?? null;
  const q = f.quiet_day ?? {};
  const reasons = Array.isArray(f.reasons) ? f.reasons : [];
  const reasonsRows = reasons.map((code) => `<li><span class="mono">${esc(code)}</span> — ${esc(FINDING_REASONS[code] ?? '')}</li>`).join('\n');
  const line = quietDayLine(f) ?? 'No posted-list price moved today.';
  const pillOf = (venue) => (venue === 'venice' ? 'v' : venue === 'openrouter' ? 'o' : venue === 'antseed' ? 'a' : venue === 'deepinfra' ? 'd' : 's');
  const venueRows = (f.venues ?? []).map((v) => {
    const isCheap = cheapOfPost(cpl, v);
    const isNext = Boolean(next && next.venue === v.venue && !isCheap);
    const cls = isCheap ? 'fd-cheap' : '';
    return `<tr class="${cls}">
<td class="left"><span class="pill ${pillOf(v.venue)}">${esc(v.venue)}</span>${isCheap ? ' <b>cheapest posted list</b>' : ''}${isNext ? ' <b>next cheapest</b>' : ''}${v.tied ? ' (tied)' : ''}${v.stale === true ? ' <span class="tiny muted">carried read</span>' : ''}</td>
<td class="left">${esc(v.kind === 'ask' ? 'ask' : 'posted list')}</td>
<td>${esc(v.listed ? p1m(v.input_usd) : 'not listed')}</td><td>${esc(v.listed ? p1m(v.output_usd) : 'not listed')}</td></tr>`;
  }).join('\n');
  const runnerRows = (f.runners ?? []).map((r) => `<tr><td>${esc(String(r.rank))}</td><td class="left"><a href="/m/${encodeURIComponent(r.slug)}">${esc(r.name)}</a></td>
<td class="left">${esc(r.cheapest_posted_list?.label ?? r.cheapest?.label ?? r.cheapest?.venue ?? '—')}</td><td>${esc(r.cheapest_posted_list ? p1m(r.cheapest_posted_list.input_usd) : (r.cheapest ? p1m(r.cheapest.input_usd) : '—'))}</td><td>${esc(String(r.spread_max_pct ?? '—'))}%</td>
<td class="left">${r.moved_venue ? esc(r.moved_venue.label) : r.cheapest_venue_changed === true ? 'changed' : r.cheapest_venue_changed === false ? 'unchanged' : '—'}</td></tr>`).join('\n');
  const skipped = Array.isArray(f.skipped) ? f.skipped : [];
  const readWhen = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 16) : '—');
  return `<main class="wrap">
<header class="pagehead">
  <h1>The day's named <em>finding.</em></h1>
  <p class="sub">No posted-list price moved between the two stored days, so nothing is a change pick: the quiet-day fallback names the basket model with the widest both-day posted-list spread (Venice, OpenRouter, DeepInfra, Surplus — AntSeed excluded), computed only from the board's stored daily snapshots. It is a named gap, never a price change.</p>
</header>
<section class="panel" id="quiet-day">
  <p class="fd-sub">Snapshot read ${esc(readWhen(f.read_at))} UTC · snapshot day ${esc(f.day)} · pinned: ${esc(String(f.pinned === true))} — ${esc(String(f.pinned_note ?? ''))} · skipped by the power-of-10 guard: ${esc(String(skipped.length))}</p>
  <p class="fd-head" id="quiet-day-line">${esc(line)}</p>
  <p class="tiny muted">Machine-readable, and the exact numbers: <a href="/api/finding" class="mono">/api/finding</a> · snapshot rows: <a href="${esc(String(f.snapshot_url ?? '/api/prices').replace(base, ''))}" class="mono">/api/prices?snapshot=${esc(f.day)}</a> · model page: <a href="/m/${encodeURIComponent(f.model.slug)}" class="mono">/m/${esc(f.model.slug)}</a></p>
  <p class="fd-card"><a href="${esc(String(f.card_url ?? '/card/finding.png').replace(base, ''))}"><img src="${esc(String(f.card_url ?? '/card/finding.png').replace(base, ''))}" alt="${esc(f.model.name)} quiet-day card: widest both-day posted-list gap ${esc(cpl ? `${cpl.label} ${p1m(cpl.input_usd)} in vs ${next ? `${next.label} ${p1m(next.input_usd)} in` : 'none'}` : 'none')}" width="1200" height="630" loading="lazy"></a></p>
  <p class="tiny muted">The picture is the finding card, drawn in code from this same stored snapshot (no image model, every number from the JSON above): <a href="${esc(String(f.card_url ?? '/card/finding.png').replace(base, ''))}" class="mono">/card/finding.png</a> · <a href="${esc(String(f.card_svg_url ?? '/card/finding.svg').replace(base, ''))}" class="mono">/card/finding.svg</a></p>
</section>
<section class="panel" id="claims">
<h2 style="margin-top:0">The widest gap, never called a change <span class="tiny muted">— USD per 1M tokens</span></h2>
<div class="fd-claim"><div class="k">cheapest posted list — both-day posted-list venues only</div>
<div class="v">${esc(cpl ? `${cpl.label} · ${p1m(cpl.input_usd)} in / ${p1m(cpl.output_usd)} out` : 'none')}</div>
<div class="n">${esc(cpl ? `${String(cpl.tied ? `tied with ${(cpl.tied_with ?? []).map(labelOf).join(', ')}` : 'lowest posted input among the both-day posted-list venues')} · kind: posted_list` : 'null, never $0')}</div></div>
<div class="fd-claim"><div class="k">next-cheapest posted list — the far side of the gap</div>
<div class="v">${esc(next ? `${next.label} · ${p1m(next.input_usd)} in / ${p1m(next.output_usd)} out` : 'none — every both-day posted-list venue posts the same input price')}</div>
<div class="n">${esc(next ? `${String(f.spread_pct)}% more on input · ${String(q.multiple ?? '—')} times the cheapest input` : 'no second distinct input price')}</div></div>
${pickStaleHtml(f)}
<p class="tiny muted">${esc(FINDING_PRICING_RULE)}</p>
</section>
<section class="panel" id="venues">
<h2 style="margin-top:0">${esc(f.model.name)} on its both-day posted-list venues <span class="tiny muted">— price per 1M tokens</span></h2>
<div class="scroll"><table class="fd-table"><thead><tr><th class="left">venue</th><th class="left">kind</th><th>input</th><th>output</th></tr></thead><tbody>
${venueRows || '<tr><td class="left" colspan="4">no both-day posted-list venue lists this model</td></tr>'}
</tbody></table></div>
<p class="tiny muted">Tallied from ${esc(String(q.basket_models_with_spread ?? '—'))} of ${esc(String(q.basket_models ?? '—'))} basket models with a both-day posted-list spread (${esc(String(q.basket_models_eligible ?? '—'))} eligible after the power-of-10 guard). AntSeed's seller ask and Surplus's live spot ask are excluded from this comparison, exactly as in the rest of the finding.</p>
</section>
<section class="panel" id="reasons">
<h2 style="margin-top:0">Why there is no change pick</h2>
<ul class="tiny">${reasonsRows || '<li>no reason recorded</li>'}</ul>
${f.change === null ? '<p class="tiny muted">change is null: no posted-list price moved on a venue stored on both days. The model named above is the quiet-day fallback — the widest both-day posted-list gap — not a price change.</p>' : ''}
</section>
${coveragePanelHtml(f, cleared)}
${findingSkippedHtml(f)}
<section class="panel" id="runners">
<h2 style="margin-top:0">The runners <span class="tiny muted">— the next ${esc(String((f.runners ?? []).length))} of ${esc(String(f.models_ranked))} basket models in the picker's order, guard-skipped candidates left out</span></h2>
<div class="scroll"><table class="fd-table fd-runners"><thead><tr><th>#</th><th class="left">model</th><th class="left">cheapest posted list</th><th>in</th><th>max spread</th><th class="left">moved / changed</th></tr></thead><tbody>
${runnerRows || '<tr><td class="left" colspan="6">no other basket model on this stored day</td></tr>'}
</tbody></table></div>
</section>
${findingRuleHtml(f)}
</main>`;
}

/** GET /finding — the day's named finding as a page: the headline, the model's card, the two
 *  cheapest claims (posted list vs including AntSeed's ask), its five venues, the venue that moved
 *  and what changed against the previous stored day, the moves the power-of-10 guard skipped, the
 *  runners and the picking rule. `f` is the dailyFinding payload or an { error } object: an error
 *  renders the unavailable panel, never a table of zeros. */
export function findingPageHtml({ f = null, origin = '', fetchedAt = null, cleared = null } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const err = f && f.error ? String(f.error) : (!f ? 'no finding payload on this read' : null);
  const when = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 16) : '—');
  const readAt = f?.read_at ?? fetchedAt ?? null;
  const body = err
    ? `<main class="wrap"><header class="pagehead"><h1>The day's named <em>finding.</em></h1>
<p class="sub">One popular model, its cheapest posted-list venue (Venice, OpenRouter, DeepInfra, Surplus — AntSeed excluded), its cheapest price including AntSeed's seller ask, and what changed against the previous stored day — computed only from the board's stored daily snapshots.</p></header>
<section class="panel" id="unavailable"><p><span class="pill bad">unavailable</span> <span class="tiny muted">${esc(err)} — a finding with no stored snapshot is unavailable, never a table of zeros.</span></p></section></main>`
    : (f.pick_kind === FINDING_QUIET_DAY_KIND ? quietDayPageBody(f, base, cleared) : (!f.model ? noPickPageBody(f, base, cleared) : (() => {
      const c = f.cheapest;
      const cpl = f.cheapest_posted_list ?? null;
      const cia = f.cheapest_including_asks ?? c ?? null;
      const ch = f.change ?? {};
      const guard = f.power_of_10_guard ?? {};
      const scan = f.power_of_10_scan ?? null;
      const skipped = Array.isArray(f.skipped) ? f.skipped : [];
      // v58: a pick named after a posted-list venue's own input / output move (named_move) prints
      // that venue, field and from -> to, even when it was not in the cheapest-venue set
      const mv = f.named_move ?? ch.moved_venue ?? null;

      // the venue that moved, in one line
      const moveSide = mv ? (mv.input ?? mv.output) : null;
      const moveLine = mv && moveSide
        ? `<b>${esc(mv.label)}</b> ${esc(moveSide.direction === 'raised' ? 'raised' : 'cut')} ${esc(mv.input ? 'input' : 'output')} from ${esc(p1m(moveSide.from))} to ${esc(p1m(moveSide.to))} per 1M tokens${mv.cheapest_set_change ? ' — it changed the cheapest venue set' : ''}.`
        : `<span class="fd-chg-no">no venue moved</span> ${esc(f.model.name)} between ${esc(ch.vs_day ?? 'the previous stored day')} and ${esc(f.day)}.`;
      const movedAll = (ch.moved_venues ?? []).map((m) => `<tr><td class="left">${esc(m.label)}</td><td class="left">${esc(m.input ? `${m.input.direction} ${p1m(m.input.from)} → ${p1m(m.input.to)} (${m.input.pct}%)` : '—')}</td><td class="left">${esc(m.output ? `${m.output.direction} ${p1m(m.output.from)} → ${p1m(m.output.to)} (${m.output.pct}%)` : '—')}</td></tr>`).join('\n');
      const chTxt = ch.cheapest_venue_changed === true && ch.previous_cheapest
        ? `<span class="fd-chg-ok">changed</span> — was ${esc(ch.previous_cheapest.label)} at ${esc(p1m(ch.previous_cheapest.input_usd))} input on ${esc(ch.vs_day)}`
        : ch.cheapest_venue_changed === false
          ? `<span class="fd-chg-no">unchanged</span> since ${esc(ch.vs_day)}`
          : `<span class="fd-chg-no">no comparison</span> — ${esc(ch.reason ?? 'no earlier stored day')}`;
      const plTxt = ch.cheapest_posted_list_changed === true && ch.previous_cheapest_posted_list
        ? `<span class="fd-chg-ok">changed</span> — was ${esc(ch.previous_cheapest_posted_list.label)} at ${esc(p1m(ch.previous_cheapest_posted_list.input_usd))} input on ${esc(ch.vs_day)}`
        : ch.cheapest_posted_list_changed === false
          ? `<span class="fd-chg-no">unchanged</span> since ${esc(ch.vs_day)}`
          : `<span class="fd-chg-no">no comparison</span> — ${esc(ch.posted_list_reason ?? ch.reason ?? 'no earlier stored day')}`;

      const venueRows = (f.venues ?? []).map((v) => {
        const isCheap = cheapOfPost(cpl, v);
        const cls = isCheap ? 'fd-cheap' : (v.venue === 'antseed' ? 'fd-ask' : '');
        const pill = v.venue === 'venice' ? 'v' : v.venue === 'openrouter' ? 'o' : v.venue === 'antseed' ? 'a' : v.venue === 'deepinfra' ? 'd' : 's';
        return `<tr class="${cls}">
<td class="left"><span class="pill ${pill}">${esc(v.venue)}</span>${isCheap ? ' <b>cheapest posted list</b>' : ''}${v.venue === 'antseed' ? ' <span class="tiny muted">seller ask — not a list price</span>' : ''}${v.tied ? ' (tied)' : ''}</td>
<td class="left">${esc(v.kind === 'ask' ? 'ask' : 'posted list')}</td>
<td>${esc(v.listed ? p1m(v.input_usd) : 'not listed')}</td><td>${esc(v.listed ? p1m(v.output_usd) : 'not listed')}</td></tr>`;
      }).join('\n');
      const moveRows = (ch.moves ?? []).map((m) => `<tr><td class="left">${esc(m.label ?? m.venue)}</td><td class="left">${esc(m.field)}</td><td>${esc(p1m(m.from))}</td><td>${esc(p1m(m.to))}</td></tr>`).join('\n');
      const movesBlock = moveRows
        ? `<div class="scroll"><table class="fd-table"><thead><tr><th class="left">venue</th><th class="left">field</th><th>from</th><th>to</th></tr></thead><tbody>${moveRows}</tbody></table></div>`
        : `<p class="tiny muted">No venue repriced ${esc(f.model.name)} between ${esc(ch.vs_day ?? 'the previous stored day')} and ${esc(f.day)}.</p>`;

      const skippedRows = skipped.map((s) => `<tr><td class="left">${esc(s.model_name ?? s.slug)}</td><td class="left">${esc(s.venue_label ?? labelOf(s.venue))}</td><td>${esc(p1m(s.prev?.input))} / ${esc(p1m(s.prev?.output))}</td><td>${esc(p1m(s.cur?.input))} / ${esc(p1m(s.cur?.output))}</td><td class="left">${esc(`10^${s.k_in}`)} in, ${esc(`10^${s.k_out}`)} out · ${esc(String(s.reason ?? ''))}</td></tr>`).join('\n');
      const skippedBlock = skipped.length
        ? `<p class="tiny"><span class="pill bad">skipped</span> ${esc(String(skipped.length))} candidate move(s) the guard skipped, so the picker fell back to the next candidate in the same order:</p>
<div class="scroll"><table class="fd-table"><thead><tr><th class="left">model</th><th class="left">venue</th><th>prev in / out</th><th>cur in / out</th><th class="left">reason</th></tr></thead><tbody>${skippedRows}</tbody></table></div>`
        : '<p class="tiny muted">None: no candidate had a venue whose input AND output both moved by an exact power of ten between the two stored days.</p>';
      const scanRows = (scan?.listed ?? []).map((s) => `<tr><td class="left">${esc(s.slug)}</td><td class="left">${esc(s.venue_label ?? labelOf(s.venue))}</td><td>${esc(p1m(s.prev?.input))} / ${esc(p1m(s.prev?.output))}</td><td>${esc(p1m(s.cur?.input))} / ${esc(p1m(s.cur?.output))}</td><td class="left">${esc(`10^${s.k_in}`)} in, ${esc(`10^${s.k_out}`)} out${s.same_k ? ' (same exponent)' : ''}</td></tr>`).join('\n');
      const scanLine = scan
        ? (scan.count === null
          ? `<p class="tiny muted">Power-of-10 scan: ${esc(scan.reason ?? 'nothing to compare')}.</p>`
          : `<p class="tiny muted">Power-of-10 scan over the two stored days (${esc((scan.days ?? []).filter(Boolean).join(' → '))}): <b>${esc(String(scan.count))}</b> of ${esc(String(scan.rows_compared))} model × venue rows present in both days moved by an exact power of ten on BOTH input and output${scan.capped ? ` (first ${esc(String(scan.listed.length))} listed)` : ''}. Every model in the two stored days, not just the basket.</p>${scanRows ? `<div class="scroll"><table class="fd-table"><thead><tr><th class="left">model</th><th class="left">venue</th><th>prev in / out</th><th>cur in / out</th><th class="left">move</th></tr></thead><tbody>${scanRows}</tbody></table></div>` : ''}`)
        : '<p class="tiny muted">Power-of-10 scan: unavailable on this read.</p>';

      const runnerRows = (f.runners ?? []).map((r) => `<tr><td>${esc(String(r.rank))}</td><td class="left"><a href="/m/${encodeURIComponent(r.slug)}">${esc(r.name)}</a></td>
<td class="left">${esc(r.cheapest_posted_list?.label ?? r.cheapest?.label ?? r.cheapest?.venue ?? '—')}</td><td>${esc(r.cheapest_posted_list ? p1m(r.cheapest_posted_list.input_usd) : (r.cheapest ? p1m(r.cheapest.input_usd) : '—'))}</td><td>${esc(String(r.spread_max_pct ?? '—'))}%</td>
<td class="left">${r.moved_venue ? esc(r.moved_venue.label) : r.cheapest_venue_changed === true ? 'changed' : r.cheapest_venue_changed === false ? 'unchanged' : '—'}</td></tr>`).join('\n');
      return `<main class="wrap">
<header class="pagehead">
  <h1>The day's named <em>finding.</em></h1>
  <p class="sub">One popular model, its cheapest posted-list venue (Venice, OpenRouter, DeepInfra, Surplus — AntSeed excluded), its cheapest price including AntSeed's seller ask, the venue that moved, and what changed against the previous stored day — computed only from the board's stored daily snapshots. v39: compared only between venues stored on BOTH days; a model is picked only when the cheapest posted-list price itself moved.</p>
</header>
<section class="panel" id="finding">
  <p class="fd-sub">Snapshot read ${esc(when(readAt))} UTC · snapshot day ${esc(f.day)} · ${esc(String(f.venues_listed))} of 5 venues listing · pinned: ${esc(String(f.pinned === true))} — ${esc(String(f.pinned_note ?? ''))} · skipped by the power-of-10 guard: ${esc(String(skipped.length))}</p>
  <p class="fd-head" id="fd-headline">${esc(f.headline)}</p>
  <p class="tiny muted">Machine-readable, and the exact numbers: <a href="/api/finding" class="mono">/api/finding</a> · snapshot rows: <a href="${esc(String(f.snapshot_url ?? '/api/prices').replace(base, ''))}" class="mono">/api/prices?snapshot=${esc(f.day)}</a> · model page: <a href="/m/${encodeURIComponent(f.model.slug)}" class="mono">/m/${esc(f.model.slug)}</a></p>
  <p class="fd-card"><a href="${esc(String(f.card_url ?? `/card/finding.png`).replace(base, ''))}"><img src="${esc(String(f.card_url ?? '/card/finding.png').replace(base, ''))}" alt="${esc(f.model.name)} on five venues: the day's finding card, cheapest posted list ${esc(cpl ? `${cpl.label} ${p1m(cpl.input_usd)} in` : 'none')}" width="1200" height="630" loading="lazy"></a></p>
  <p class="tiny muted">The picture is the finding card, drawn in code from this same stored snapshot (no image model, every number from the JSON above): <a href="${esc(String(f.card_url ?? '/card/finding.png').replace(base, ''))}" class="mono">/card/finding.png</a> · <a href="${esc(String(f.card_svg_url ?? '/card/finding.svg').replace(base, ''))}" class="mono">/card/finding.svg</a> · model card: <a href="${esc(f.model.card_url.replace(base, ''))}" class="mono">/card/model/${esc(f.model.slug)}.png</a></p>
</section>
<section class="panel" id="claims">
<h2 style="margin-top:0">Two claims, never confused <span class="tiny muted">— USD per 1M tokens</span></h2>
<div class="fd-claim"><div class="k">cheapest posted list — Venice, OpenRouter, DeepInfra, Surplus (AntSeed excluded)</div>
<div class="v">${esc(cpl ? `${cpl.label} · ${p1m(cpl.input_usd)} in / ${p1m(cpl.output_usd)} out` : 'none — no posted-list venue lists this model on the day')}</div>
<div class="n">${cpl ? `${esc(String(cpl.tied ? `tied with ${(cpl.tied_with ?? []).map(labelOf).join(', ')}` : 'lowest posted input among the four posted-list venues'))} · kind: posted_list` : 'null, never $0'}</div></div>
<div class="fd-claim"><div class="k">cheapest including asks — all five venues, AntSeed's seller ask included</div>
<div class="v">${esc(cia ? `${cia.label} · ${p1m(cia.input_usd)} in / ${p1m(cia.output_usd)} out${cia.kind === 'ask' ? ' (seller ask)' : ''}` : 'not listed')}</div>
<div class="n">${esc(cia ? `kind: ${cia.kind}${cia.tied ? ` · tied with ${(cia.tied_with ?? []).map(labelOf).join(', ')}` : ''}${cia.kind === 'ask' ? ' — AntSeed is ONE SELLER\'S ASK, never a posted list price' : ''}` : 'not listed')}</div></div>
${pickStaleHtml(f)}
<p class="tiny muted">${esc(FINDING_PRICING_RULE)}</p>
</section>
<section class="panel" id="venues">
<h2 style="margin-top:0">${esc(f.model.name)} on five venues <span class="tiny muted">— price per 1M tokens; AntSeed is a seller ask</span></h2>
<div class="scroll"><table class="fd-table"><thead><tr><th class="left">venue</th><th class="left">kind</th><th>input</th><th>output</th></tr></thead><tbody>
${venueRows}
</tbody></table></div>
<p class="tiny muted">Cheapest posted list: <b>${esc(cpl ? `${cpl.label} ${p1m(cpl.input_usd)}` : 'none')}</b>${esc(tieTxt(cpl))}. Next cheapest distinct posted-list input: ${esc(f.next_posted_list ? `${f.next_posted_list.label} ${p1m(f.next_posted_list.input_usd)} (${f.spread_posted_list_pct}% more)` : (cpl ? 'none — every posted-list venue that lists it posts the same input price' : '—'))}. Cheapest price including asks (all five venues): ${esc(cia ? `${cia.label} ${p1m(cia.input_usd)} in (${cia.kind})` : 'not listed')}. Most expensive input: ${esc(f.priciest ? `${f.priciest.label} ${p1m(f.priciest.input_usd)} (${f.spread_max_pct}% more than the cheapest)` : '—')}. The Surplus live spot ask is never used here.</p>
</section>
<section class="panel" id="change">
<h2 style="margin-top:0">What changed vs ${esc(ch.vs_day ?? 'the previous stored day')}</h2>
<p class="sub">Venue that moved: ${moveLine}</p>
${movedAll ? `<div class="scroll"><table class="fd-table"><thead><tr><th class="left">venue</th><th class="left">input</th><th class="left">output</th></tr></thead><tbody>${movedAll}</tbody></table></div>` : ''}
${movesBlock}
${f.rows_compared === null || f.rows_compared === undefined ? '' : `<p class="tiny muted" id="change-rows-compared">Rows compared: <b>${esc(String(f.rows_compared))}</b> models listed on both stored days — ${esc(ch.counts_wording ?? `${(ch.moved_venues ?? []).length} venue row(s) of this model changed of ${f.rows_compared} models compared`)}.</p>`}
<p class="tiny muted">Cheapest venue (all five, AntSeed's ask included): ${chTxt}.</p>
<p class="tiny muted">Cheapest posted list (AntSeed excluded): ${plTxt}.</p>
${(ch.venues_added ?? []).length ? `<p class="tiny muted">Newly listed: ${esc(ch.venues_added.map(labelOf).join(', '))}.</p>` : ''}
${(ch.venues_removed ?? []).length ? `<p class="tiny muted">No longer listed: ${esc(ch.venues_removed.map(labelOf).join(', '))}.</p>` : ''}
</section>
${coveragePanelHtml(f, cleared)}
${findingSkippedHtml(f)}
<section class="panel" id="runners">
<h2 style="margin-top:0">The runners <span class="tiny muted">— the next ${esc(String((f.runners ?? []).length))} of ${esc(String(f.models_ranked))} basket models, guard-skipped candidates left out</span></h2>
<div class="scroll"><table class="fd-table fd-runners"><thead><tr><th>#</th><th class="left">model</th><th class="left">cheapest posted list</th><th>in</th><th>max spread</th><th class="left">moved / changed</th></tr></thead><tbody>
${runnerRows || '<tr><td class="left" colspan="6">no other basket model on this stored day</td></tr>'}
</tbody></table></div>
</section>
${findingRuleHtml(f)}
</main>`;
    })()));

  const headLabel = err
    ? 'unavailable'
    : (f.pick_kind === FINDING_QUIET_DAY_KIND
      ? `quiet day — widest posted-list gap: ${f.model?.name ?? 'no model'} ${f.cheapest_posted_list?.label ?? ''} vs ${f.next_cheapest?.label ?? ''}`.trim()
      : (!f.model
        ? `no named finding on ${f.day ?? 'this stored day'}`
        : (f.pick_kind === FINDING_PL_MOVE_PICK_KIND && f.named_move
          ? `${f.model.name} — ${f.named_move.label ?? f.named_move.venue} ${f.named_move.field} price moved`
          : (f.cheapest_posted_list ? `${f.model.name} cheapest posted list on ${f.cheapest_posted_list.label}` : `${f.model.name} posted-list prices`))));
  return pageShell({
    title: `The day's named finding — ${headLabel} — inference price board`,
    description: 'The day\'s named finding from the inference price board (v39): one popular model picked ONLY when its cheapest posted-list price itself moved between the two stored days on a posted-list venue stored on BOTH days (Venice, OpenRouter, DeepInfra, Surplus — AntSeed excluded), its cheapest price including AntSeed\'s seller ask, the venue that moved and what changed, the coverage of the two stored days (rows per venue on the previous day, today and the overlap), and the deterministic picking rule with the power-of-10 move guard. A venue appearing, a growing tie (tie_added) or a disappearing competitor is never a price change: with no genuine move, pick is null, the headline is null and reasons[] says why.',
    active: 'finding',
    trail: [{ label: 'Finding' }],
    fetchedAt: readAt,
    body,
    head: FINDING_CSS,
    noSearchScript: true,
  });
}

/** Is this venue row the cheapest posted list? Pure (used to highlight the table row). */
function cheapOfPost(cpl, v) {
  if (!cpl || !v || v.venue !== cpl.venue) return false;
  return true;
}

export const _internals = { round1, round6, labelOf, runnerOf, usd2, cheapestAmong, headlinePrice, claimOf };
