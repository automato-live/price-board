// worker/finding.js — v33: the day's named finding.
//
// One model, named, ready to post: the cheapest venue for it across the board's five venues, the
// price on every venue, what changed against the previous stored day, and a code-made card URL.
// Computed ONLY from the stored day snapshots (D1 table `snapshots`, the same rows GET
// /api/prices?snapshot=<day> serves) — never a fresh upstream read — so the day's X post and
// anyone who checks it read the same numbers.
//
// What is compared — the posted list price pair per venue (the v30/v31/v32 rule, unchanged):
//   venice     snapshot `v`  [input, output]
//   openrouter snapshot `o`
//   antseed    snapshot `a`  (the cheapest paid trusted listing; a free listing is null)
//   deepinfra  snapshot `d`
//   surplus    snapshot `p`  (the Surplus reference list's lowest provider)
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
//   return the winner and the next 5 models in `runners`.
//
// cheapest: the venue(s) tied at the lowest posted input price. An exact tie counts for every tied
// venue: `cheapest.venue` is the first tied venue in board order (venice, openrouter, antseed,
// deepinfra, surplus), `cheapest.tied_with` names the rest, `cheapest.tied` is true.
// spread_pct: the cheapest posted input vs the NEXT CHEAPEST distinct input price (0 when every
// listing venue posts the same input price, null when there is no second price to compare).
// spread_max_pct: the cheapest vs the MOST EXPENSIVE posted input (the picker's second key).
//
// Errors: no stored snapshot at all (or D1 unreadable) is 503 {"error": ...}, never zeros; a
// pinned ?day=<YYYY-MM-DD> that is not stored is 404 {"error": ...} with the days that are stored;
// a malformed day is 400.

import { pageShell, esc } from './site.js';
import { INDEX_VENUES, INDEX_VENUE_LABELS, INDEX_MIN_VENUES, venuePrices, rowsByKey, selectBasket } from './basket-index.js';
import { leaderboardSnapshotBlock } from './leaderboard.js';
import { p1m } from './pages.js';

export const FINDING_BASKET = 'popular';
export const FINDING_MIN_VENUES = INDEX_MIN_VENUES; // 3
export const FINDING_RUNNERS = 5;
export const FINDING_HEADLINE_MAX = 280;

/** The pricing rule, carried in the JSON as `basis` and printed on the page. */
export const FINDING_BASIS = {
  prices: 'posted list price per 1M tokens for the model on each of the five venues: Venice (snapshot key v), OpenRouter (o), AntSeed (a: its cheapest paid trusted listing), DeepInfra (d), Surplus (p: the reference list\'s lowest provider)',
  ties: 'an exact tie at the cheapest posted input price counts for every tied venue: cheapest.venue is the first tied venue in board order (venice, openrouter, antseed, deepinfra, surplus), cheapest.tied_with names the rest, cheapest.tied is true',
  spot_ask: 'the Surplus live spot ask (snapshot key x) is excluded — it is a per-offer ask, not a posted list price',
  missing: 'a venue that does not list the model that day (no finite positive posted price for both input and output, or a free $0 listing) is "not listed": input_usd and output_usd are null, never $0',
  spread: 'spread_pct = cheapest posted input vs the next cheapest distinct posted input; spread_max_pct = cheapest vs the most expensive posted input (the picker\'s second key)',
  source: 'the stored day snapshots only (D1 table snapshots) — the same rows GET /api/prices?snapshot=<day> serves; no fresh upstream read',
};

/** The deterministic picking rule, carried in the JSON as `pick_rule`. */
export const FINDING_PICK_RULE = {
  pool: 'the fixed popular basket (POPULAR_BASKET, the same basket as /api/index): models whose row exists in the day\'s snapshot and that are listed on at least 3 of the five venues',
  rank: [
    '1. cheapest venue changed vs the previous stored day (a model whose cheapest venue set differs from the previous stored day comes first; a model with no earlier stored day or not listed then has cheapest_venue_changed null and does not count as changed)',
    '2. largest input spread between the cheapest and the most expensive venue (spread_max_pct, descending)',
    '3. the fixed basket order (POPULAR_BASKET) — the deterministic tie-break',
  ],
  runners: 'the winner and the next 5 models in the same order (runners)',
  pin: 'GET /api/finding?day=<YYYY-MM-DD> pins a stored day; the previous stored day before it is the change baseline',
};

const round1 = (n) => Math.round(n * 10) / 10;
const round6 = (n) => Math.round(n * 1e6) / 1e6;
const labelOf = (venue) => INDEX_VENUE_LABELS[venue] ?? venue;

/** Parse a ?day= / day argument. Empty -> { day: null }; YYYY-MM-DD -> { day }; anything else is
 *  { err }. Pure. */
export function parseFindingDay(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return { day: null };
  const d = String(raw).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return { err: `day must be a UTC day as YYYY-MM-DD (got "${d.slice(0, 40)}")` };
  return { day: d };
}

/** The five venues for one snapshot row: every venue in board order, listed or not. A venue that
 *  does not list the model carries input_usd: null, output_usd: null and note: 'not listed' —
 *  never $0. Pure. */
export function findingVenues(row) {
  const prices = venuePrices(row);
  return INDEX_VENUES.map((venue) => {
    const p = prices[venue];
    if (!p) {
      return {
        venue, label: labelOf(venue), listed: false, posted_list: false,
        input_usd: null, output_usd: null, note: 'not listed',
      };
    }
    return {
      venue, label: labelOf(venue), listed: true, posted_list: true,
      input_usd: round6(p.input_mu / 1e6), output_usd: round6(p.output_mu / 1e6),
    };
  });
}

/** The cheapest / next-cheapest / priciest posted input prices for one snapshot row. Pure.
 *  Returns { prices, listed, cheapest, next_cheapest, priciest, spread_pct, spread_max_pct,
 *  cheapest_venues } where prices is the venuePrices() map (integer micro-dollars). */
export function findingPrices(row) {
  const prices = venuePrices(row);
  const listed = INDEX_VENUES.filter((v) => prices[v]);
  if (!listed.length) {
    return { prices, listed: [], cheapest: null, next_cheapest: null, priciest: null, spread_pct: null, spread_max_pct: null, cheapest_venues: [] };
  }
  let minMu = Infinity;
  let maxMu = -Infinity;
  for (const v of listed) {
    const mu = prices[v].input_mu;
    if (mu < minMu) minMu = mu;
    if (mu > maxMu) maxMu = mu;
  }
  // ties counted: every venue at the lowest posted input price, in board order
  const tied = listed.filter((v) => prices[v].input_mu === minMu);
  const cheapVenue = tied[0];
  const cheapest = {
    venue: cheapVenue,
    label: labelOf(cheapVenue),
    input_usd: round6(minMu / 1e6),
    output_usd: round6(prices[cheapVenue].output_mu / 1e6),
    tied: tied.length > 1,
    tied_with: tied.slice(1),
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
  return { prices, listed, cheapest, next_cheapest, priciest, spread_pct, spread_max_pct, cheapest_venues: tied };
}

/** The change for one model against the previous stored day's row. Pure.
 *  Returns { vs_day, cheapest_venue_changed, previous_cheapest, moves, venues_added, venues_removed,
 *  reason } — cheapest_venue_changed is null (with a reason) when there is no earlier stored day
 *  or the model is not listed on it; never a made-up false. */
export function findingChange(cur, prevRow, prevDay) {
  const empty = { vs_day: prevDay ?? null, cheapest_venue_changed: null, previous_cheapest: null, moves: [], venues_added: [], venues_removed: [] };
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
  let prevMin = Infinity;
  for (const v of prevListed) if (prevPrices[v].input_mu < prevMin) prevMin = prevPrices[v].input_mu;
  const prevTied = prevListed.filter((v) => prevPrices[v].input_mu === prevMin);
  const sameSet = prevTied.length === cur.cheapest_venues.length && prevTied.every((v, i) => v === cur.cheapest_venues[i]);
  const moves = [];
  for (const venue of INDEX_VENUES) {
    const a = cur.prices[venue];
    const b = prevPrices[venue];
    if (!a || !b) continue;
    if (a.input_mu !== b.input_mu) moves.push({ venue, label: labelOf(venue), field: 'input', from: round6(b.input_mu / 1e6), to: round6(a.input_mu / 1e6) });
    if (a.output_mu !== b.output_mu) moves.push({ venue, label: labelOf(venue), field: 'output', from: round6(b.output_mu / 1e6), to: round6(a.output_mu / 1e6) });
  }
  return {
    vs_day: prevDay,
    cheapest_venue_changed: !sameSet,
    previous_cheapest: {
      venue: prevTied[0], label: labelOf(prevTied[0]),
      input_usd: round6(prevMin / 1e6),
      tied: prevTied.length > 1, tied_with: prevTied.slice(1),
    },
    moves,
    venues_added: cur.listed.filter((v) => !prevPrices[v]),
    venues_removed: prevListed.filter((v) => !cur.prices[v]),
    reason: null,
  };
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
 *  whole string stays under 280 chars and passes headlineSafe(). Pure. */
export function findingHeadline(f) {
  const name = String(f?.model?.name ?? f?.model?.slug ?? 'this model');
  const c = f?.cheapest ?? null;
  if (!c) return `${name}: no venue posts a posted list price in the stored snapshot of ${f?.day ?? 'the day'}.`;
  const ch = f?.change ?? {};
  const sentences = [];
  if (ch.cheapest_venue_changed === true && ch.previous_cheapest) {
    sentences.push(`${name}: cheapest posted input is now ${p1m(c.input_usd)} per 1M tokens on ${c.label} (was ${ch.previous_cheapest.label} on ${ch.vs_day}).`);
  } else {
    sentences.push(`${name}: cheapest posted input is ${p1m(c.input_usd)} per 1M tokens on ${c.label}${c.tied ? ` (tied with ${c.tied_with.map(labelOf).join(', ')})` : ''}.`);
  }
  if (f.next_cheapest) {
    sentences.push(`Next is ${f.next_cheapest.label} at ${p1m(f.next_cheapest.input_usd)} in (${f.spread_pct}% more).`);
  } else {
    sentences.push('Every venue that lists it posts the same input price.');
  }
  if (f.priciest && f.priciest.venue !== c.venue && f.spread_max_pct > 0 && !(f.next_cheapest && f.next_cheapest.venue === f.priciest.venue)) {
    sentences.push(`${f.priciest.label} costs ${p1m(f.priciest.input_usd)} in.`);
  }
  let out = '';
  for (const s of sentences) {
    const next = out ? `${out} ${s}` : s;
    if (next.length <= FINDING_HEADLINE_MAX && headlineSafe(next)) out = next;
  }
  if (!out) {
    // the first sentence alone is too long: cut it to the limit at a word boundary
    const first = sentences[0];
    let cut = first.slice(0, FINDING_HEADLINE_MAX);
    const sp = cut.lastIndexOf(' ');
    if (sp > 40) cut = cut.slice(0, sp);
    out = cut.replace(/[,;:]$/, '');
  }
  return out;
}

/** One basket model on one stored day: its venues, prices, change and picker keys. Pure. */
export function findingCandidate(model, order, curRow, prevRow, prevDay) {
  const cur = findingPrices(curRow);
  const change = findingChange(cur, prevRow, prevDay);
  return {
    name: model.name,
    slug: model.slug,
    order,
    prices: cur.prices,
    listed: cur.listed,
    cheapest: cur.cheapest,
    next_cheapest: cur.next_cheapest,
    priciest: cur.priciest,
    spread_pct: cur.spread_pct,
    spread_max_pct: cur.spread_max_pct,
    cheapest_venues: cur.cheapest_venues,
    change,
  };
}

/** Compare two candidates by the documented picker rule. Pure. */
export function compareCandidates(a, b) {
  const ac = a.change?.cheapest_venue_changed === true ? 1 : 0;
  const bc = b.change?.cheapest_venue_changed === true ? 1 : 0;
  if (ac !== bc) return bc - ac;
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
  next_cheapest: c.next_cheapest,
  spread_pct: c.spread_pct,
  spread_max_pct: c.spread_max_pct,
  cheapest_venue_changed: c.change?.cheapest_venue_changed ?? null,
  vs_day: c.change?.vs_day ?? null,
  moves_count: (c.change?.moves ?? []).length,
  card_url: `${origin}/card/model/${encodeURIComponent(c.slug)}.png`,
});

/** The whole daily finding from the stored day snapshots (oldest first). Returns the payload or
 *  { error, status } — 503 when there is no stored snapshot or no basket model, 404 for a pinned
 *  day that is not stored, 400 for a malformed day. Never zeros. */
export function dailyFinding(snapshots, { day = null, origin = '', generatedAt = null } = {}) {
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
  const winner = ranked[0];
  const runners = ranked.slice(1, 1 + FINDING_RUNNERS).map((c, i) => runnerOf(c, i + 2, base));
  const venues = findingVenues(curByKey.get(basket[winner.order].key));
  const snapshot = leaderboardSnapshotBlock(cur, { origin: base });
  const change = {
    vs_day: winner.change.vs_day,
    cheapest_venue_changed: winner.change.cheapest_venue_changed,
    previous_cheapest: winner.change.previous_cheapest,
    moves: winner.change.moves,
    venues_added: winner.change.venues_added,
    venues_removed: winner.change.venues_removed,
    ...(winner.change.reason ? { reason: winner.change.reason } : {}),
  };
  const payload = {
    generated_at: generatedAt ?? new Date().toISOString(),
    day: cur.day,
    read_at: cur.fetched_at ?? null,
    snapshot_url: snapshot.snapshot_url,
    pinned: Boolean(parsed.day),
    model: {
      name: winner.name,
      slug: winner.slug,
      card_url: `${base}/card/model/${encodeURIComponent(winner.slug)}.png`,
      card_svg_url: `${base}/card/model/${encodeURIComponent(winner.slug)}.svg`,
      model_page_url: `${base}/m/${encodeURIComponent(winner.slug)}`,
    },
    venues,
    cheapest: winner.cheapest,
    next_cheapest: winner.next_cheapest,
    priciest: winner.priciest,
    spread_pct: winner.spread_pct,
    spread_max_pct: winner.spread_max_pct,
    venues_listed: winner.listed.length,
    change,
    headline: null,
    basis: FINDING_BASIS,
    pick_rule: FINDING_PICK_RULE,
    basket: FINDING_BASKET,
    min_venues: FINDING_MIN_VENUES,
    models_ranked: ranked.length,
    runners,
    note: 'the day\'s named finding, computed only from the stored day snapshots (the same rows GET /api/prices?snapshot=<day> serves): the cheapest posted list venue for one popular model, its price on all five venues, what changed against the previous stored day, and a code-made card URL. The Surplus live spot ask is never used; a venue that does not list the model is "not listed" (null), never $0. The picker: (1) cheapest venue changed vs the previous stored day, then (2) largest input spread between the cheapest and the most expensive venue, then the fixed basket order; the winner plus the next 5 in runners. ?day=<YYYY-MM-DD> pins a stored day.',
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
.fd-num{font-family:var(--mono);font-size:12.5px}
.fd-runners td{font-size:12.5px}
.fd-chg-ok{color:var(--accent)}.fd-chg-no{color:var(--dim)}
</style>`;

const usd2 = (v) => (v === null || v === undefined ? 'not listed' : p1m(v));

/** GET /finding — the day's named finding as a page: the headline, the model's card, its five
 *  venues, what changed against the previous stored day, the runners and the picking rule. `f` is
 *  the dailyFinding payload or an { error } object: an error renders the unavailable panel, never
 *  a table of zeros. */
export function findingPageHtml({ f = null, origin = '', fetchedAt = null } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const err = f && f.error ? String(f.error) : (!f ? 'no finding payload on this read' : null);
  const when = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 16) : '—');
  const readAt = f?.read_at ?? fetchedAt ?? null;
  const body = err
    ? `<main class="wrap"><header class="pagehead"><h1>The day's named <em>finding.</em></h1>
<p class="sub">One popular model, its cheapest posted-list venue across Venice, OpenRouter, AntSeed, DeepInfra and Surplus, and what changed against the previous stored day — computed only from the board's stored daily snapshots.</p></header>
<section class="panel" id="unavailable"><p><span class="pill bad">unavailable</span> <span class="tiny muted">${esc(err)} — a finding with no stored snapshot is unavailable, never a table of zeros.</span></p></section></main>`
    : (() => {
      const c = f.cheapest;
      const ch = f.change ?? {};
      const chTxt = ch.cheapest_venue_changed === true && ch.previous_cheapest
        ? `<span class="fd-chg-ok">changed</span> — was ${esc(ch.previous_cheapest.label)} at ${esc(p1m(ch.previous_cheapest.input_usd))} input on ${esc(ch.vs_day)}`
        : ch.cheapest_venue_changed === false
          ? `<span class="fd-chg-no">unchanged</span> since ${esc(ch.vs_day)}`
          : `<span class="fd-chg-no">no comparison</span> — ${esc(ch.reason ?? 'no earlier stored day')}`;
      const venueRows = (f.venues ?? []).map((v) => `<tr class="${v.venue === c.venue ? 'fd-cheap' : ''}">
<td class="left"><span class="pill ${v.venue === 'venice' ? 'v' : v.venue === 'openrouter' ? 'o' : v.venue === 'antseed' ? 'a' : v.venue === 'deepinfra' ? 'd' : 's'}">${esc(v.venue)}</span>${v.venue === c.venue ? ' <b>cheapest</b>' : ''}${v.tied ? ' (tied)' : ''}</td>
<td>${esc(v.listed ? p1m(v.input_usd) : 'not listed')}</td><td>${esc(v.listed ? p1m(v.output_usd) : 'not listed')}</td></tr>`).join('\n');
      const moveRows = (ch.moves ?? []).map((m) => `<tr><td class="left">${esc(m.label ?? m.venue)}</td><td class="left">${esc(m.field)}</td><td>${esc(p1m(m.from))}</td><td>${esc(p1m(m.to))}</td></tr>`).join('\n');
      const movesBlock = moveRows
        ? `<div class="scroll"><table class="fd-table"><thead><tr><th class="left">venue</th><th class="left">field</th><th>from</th><th>to</th></tr></thead><tbody>${moveRows}</tbody></table></div>`
        : `<p class="tiny muted">No venue repriced ${esc(f.model.name)} between ${esc(ch.vs_day ?? 'the previous stored day')} and ${esc(f.day)}.</p>`;
      const runnerRows = (f.runners ?? []).map((r) => `<tr><td>${esc(String(r.rank))}</td><td class="left"><a href="/m/${encodeURIComponent(r.slug)}">${esc(r.name)}</a></td>
<td class="left">${esc(r.cheapest?.label ?? r.cheapest?.venue ?? '—')}</td><td>${esc(r.cheapest ? p1m(r.cheapest.input_usd) : '—')}</td><td>${esc(String(r.spread_max_pct ?? '—'))}%</td>
<td class="left">${r.cheapest_venue_changed === true ? 'changed' : r.cheapest_venue_changed === false ? 'unchanged' : '—'}</td></tr>`).join('\n');
      return `<main class="wrap">
<header class="pagehead">
  <h1>The day's named <em>finding.</em></h1>
  <p class="sub">One popular model, its cheapest posted-list venue across Venice, OpenRouter, AntSeed, DeepInfra and Surplus, and what changed against the previous stored day — computed only from the board's stored daily snapshots.</p>
</header>
<section class="panel" id="finding">
  <p class="fd-sub">Snapshot read ${esc(when(readAt))} UTC · snapshot day ${esc(f.day)} · ${esc(String(f.venues_listed))} of 5 venues listing · pinned: ${esc(String(f.pinned === true))}</p>
  <p class="fd-head" id="fd-headline">${esc(f.headline)}</p>
  <p class="tiny muted">Machine-readable, and the exact numbers: <a href="/api/finding" class="mono">/api/finding</a> · snapshot rows: <a href="${esc(String(f.snapshot_url ?? '/api/prices').replace(base, ''))}" class="mono">/api/prices?snapshot=${esc(f.day)}</a> · model page: <a href="/m/${encodeURIComponent(f.model.slug)}" class="mono">/m/${esc(f.model.slug)}</a></p>
  <p class="fd-card"><a href="${esc(f.model.card_url.replace(base, ''))}"><img src="${esc(f.model.card_url.replace(base, ''))}" alt="${esc(f.model.name)} posted list prices across the five venues" width="1200" height="630" loading="lazy"></a></p>
</section>
<section class="panel" id="venues">
<h2 style="margin-top:0">${esc(f.model.name)} on five venues <span class="tiny muted">— posted list price, USD per 1M tokens</span></h2>
<div class="scroll"><table class="fd-table"><thead><tr><th class="left">venue</th><th>input</th><th>output</th></tr></thead><tbody>
${venueRows}
</tbody></table></div>
<p class="tiny muted">Cheapest posted input: <b>${esc(c.label)} ${esc(p1m(c.input_usd))}</b>${c.tied ? ` (tied with ${esc((c.tied_with ?? []).map(labelOf).join(', '))})` : ''}. Next cheapest distinct input: ${esc(f.next_cheapest ? `${f.next_cheapest.label} ${p1m(f.next_cheapest.input_usd)} (${f.spread_pct}% more)` : 'none — every listing venue posts the same input price')}. Most expensive: ${esc(f.priciest ? `${f.priciest.label} ${p1m(f.priciest.input_usd)} (${f.spread_max_pct}% more than the cheapest)` : '—')}. The Surplus live spot ask is never used here.</p>
</section>
<section class="panel" id="change">
<h2 style="margin-top:0">What changed vs ${esc(ch.vs_day ?? 'the previous stored day')}</h2>
<p class="sub">Cheapest venue: ${chTxt}.</p>
${movesBlock}
${(ch.venues_added ?? []).length ? `<p class="tiny muted">Newly listed: ${esc(ch.venues_added.map(labelOf).join(', '))}.</p>` : ''}
${(ch.venues_removed ?? []).length ? `<p class="tiny muted">No longer listed: ${esc(ch.venues_removed.map(labelOf).join(', '))}.</p>` : ''}
</section>
<section class="panel" id="runners">
<h2 style="margin-top:0">The runners <span class="tiny muted">— the next ${esc(String((f.runners ?? []).length))} of ${esc(String(f.models_ranked))} basket models</span></h2>
<div class="scroll"><table class="fd-table fd-runners"><thead><tr><th>#</th><th class="left">model</th><th class="left">cheapest</th><th>in</th><th>max spread</th><th class="left">changed</th></tr></thead><tbody>
${runnerRows || '<tr><td class="left" colspan="6">no other basket model on this stored day</td></tr>'}
</tbody></table></div>
</section>
<section class="panel" id="rule">
<h2 style="margin-top:0">How the day's finding is picked</h2>
<p class="tiny">${esc(FINDING_PICK_RULE.pool)}.</p>
<ol class="tiny muted">${FINDING_PICK_RULE.rank.map((r) => `<li>${esc(r.replace(/^\d+\.\s*/, ''))}</li>`).join('')}</ol>
<p class="tiny muted">${esc(FINDING_PICK_RULE.runners)}. ${esc(FINDING_PICK_RULE.pin)}.</p>
<p class="tiny muted"><b>Basis.</b> ${esc(FINDING_BASIS.prices)}. Ties: ${esc(FINDING_BASIS.ties)}. Spot ask: ${esc(FINDING_BASIS.spot_ask)}. Missing: ${esc(FINDING_BASIS.missing)}. Spreads: ${esc(FINDING_BASIS.spread)}. Source: ${esc(FINDING_BASIS.source)}.</p>
<p class="tiny muted">JSON: <a href="/api/finding" class="mono">/api/finding</a> · <a href="/api-docs">/api-docs</a> · MCP tool <span class="mono">daily_finding</span> on <a href="/mcp">/mcp</a> · <a href="/">the board</a>.</p>
</section>
</main>`;
    })();

  return pageShell({
    title: `The day's named finding — ${err ? 'unavailable' : `${f.model.name} cheapest on ${f.cheapest.label}`} — inference price board`,
    description: 'The day\'s named finding from the inference price board: one popular model, its cheapest posted-list venue across Venice, OpenRouter, AntSeed, DeepInfra and Surplus, what changed against the previous stored day, and the deterministic picking rule.',
    active: 'finding',
    trail: [{ label: 'Finding' }],
    fetchedAt: readAt,
    body,
    head: FINDING_CSS,
    noSearchScript: true,
  });
}

export const _internals = { round1, round6, labelOf, runnerOf, usd2 };
