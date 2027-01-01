// worker/basket-index.js — v31: the inference price index.
//
// What a FIXED basket of the most widely listed popular models costs, day by day, across the
// board's five venues — computed by the board's own code from its stored daily snapshots (the
// same makeSnapshot() rows /api/prices and the venue leaderboard read; no new fetch, no new data
// source).
//
// The basket ('popular'): a fixed, documented list of widely used models (POPULAR_BASKET below).
// Each entry names the model people know it by plus the slug spellings the board may carry for
// it; a candidate is in the basket when the snapshot has its row and at least min_venues
// (default 3) of the five venues carry a POSTED list price pair for it.
//
// What is a posted list price (the v25 / v30 rule, unchanged):
//   venice     snapshot `v`  [input, output]
//   openrouter snapshot `o`
//   antseed    snapshot `a`  (the cheapest paid trusted listing; a free listing is null)
//   deepinfra  snapshot `d`
//   surplus    snapshot `p`  (the Surplus reference list's lowest provider — its posted list price)
// The Surplus LIVE SPOT ASK (snapshot `x`) is never an input. A free row (f === 1) is not a price.
// A venue lists a model on a day when its snapshot pair for that model carries a finite positive
// price for BOTH input and output; a missing, empty, zero or negative price is never $0 and the
// venue simply is not listed on that model.
//
// Per stored day, per venue:
//   models_covered   basket models this venue lists that day (its own denominator)
//   coverage_pct     models_covered / basket_size * 100 (1 decimal), null when the basket is empty
//   input_sum_usd    sum of the venue's posted input prices over the basket models it lists
//   output_sum_usd   sum of the venue's posted output prices over the basket models it lists
//   mean_input_usd   coverage-normalised cost: input_sum_usd / models_covered (null when none listed)
//   mean_output_usd  output_sum_usd / models_covered
// The mean is the comparable number: a venue that lists 6 of the basket's 10 models is compared on
// the mean of those 6, never on a sum against a venue that lists all 10.
//
// Headline (per day):
//   input_usd   the basket's cheapest posted input list price summed over the basket — each basket
//               model taken at its cheapest venue (the minimum positive posted price across the
//               venues that list it); an exact tie is counted once (the price is the same) and
//               ties are carried per model on /api/index?detail=1... (ties never change the sum)
//   output_usd  the same for output
//   models_priced / basket_size
//
// Changes: change_1d (against the previous stored day) and change_since_first (against the earliest
// stored day): delta_usd and pct for input and output, computed only when both days priced the SAME
// number of basket models; otherwise null with a reason string. No earlier stored day is null + a
// reason, never 0. No snapshot at all, a failed D1 read, or a basket with no model is 503
// {"error": ...} — never a payload of zeros.

import { pageShell, esc } from './site.js';
import { p1m, pct1 } from './pages.js';
import { compactKey } from './lib.js';
import {
  LEADERBOARD_VENUES, LEADERBOARD_VENUE_LABELS, LEADERBOARD_SNAPSHOT_KEYS, priceMicro, parseMinVenues,
} from './leaderboard.js';

export const INDEX_BASKET_ID = 'popular';
export const INDEX_BASKETS = [INDEX_BASKET_ID];
export const INDEX_MIN_VENUES = 3;
export const INDEX_VENUES = LEADERBOARD_VENUES;
export const INDEX_VENUE_LABELS = LEADERBOARD_VENUE_LABELS;
export const INDEX_SNAPSHOT_KEYS = LEADERBOARD_SNAPSHOT_KEYS;
export const INDEX_NOTE =
  'the inference price index: a fixed basket of popular models (see basket_definition), priced from the stored daily snapshots; posted list prices only (Venice, OpenRouter, AntSeed\'s cheapest paid listing, DeepInfra, the Surplus reference list lowest provider) — the Surplus live spot ask is never used; a venue lists a model on a day when its snapshot carries a finite positive posted price for both input and output; a missing price is never $0; the headline is the basket\'s cheapest posted list price for input and for output summed over the basket (each model at its cheapest venue, ties counted once); mean_input_usd / mean_output_usd are coverage-normalised (the sum divided by models_covered); a change is null with a reason when there is no earlier stored day or the basket coverage differs';

/** The fixed, documented 'popular' basket. Each entry is the name people run the model by plus the
 *  board slug spellings it may carry (matched on the board's own compact key, so dashes and dots
 *  do not matter). Selection keeps the entries whose row exists in the snapshot and is listed on
 *  at least min_venues of the five venues; the rest are reported in basket_skipped with a reason. */
export const POPULAR_BASKET = [
  { name: 'gpt-4o-mini', slugs: ['gpt-4o-mini', 'openai-gpt-4o-mini-2024-07-18'] },
  { name: 'gpt-4o', slugs: ['gpt-4o', 'openai-gpt-4o-2024-11-20'] },
  { name: 'gpt-5', slugs: ['gpt-5', 'openai-gpt-5'] },
  { name: 'gpt-5-4', slugs: ['gpt-5-4', 'openai-gpt-54'] },
  { name: 'gpt-5-5', slugs: ['gpt-5-5', 'openai-gpt-55'] },
  { name: 'gpt-6-astra', slugs: ['gpt-6-astra', 'openai-gpt-6-astra'] },
  { name: 'gpt-oss-120b', slugs: ['gpt-oss-120b', 'openai-gpt-oss-120b'] },
  { name: 'claude-sonnet-4-5', slugs: ['claude-sonnet-4-5'] },
  { name: 'claude-sonnet-4-6', slugs: ['claude-sonnet-4-6'] },
  { name: 'claude-sonnet-5', slugs: ['claude-sonnet-5'] },
  { name: 'claude-sonnet-5-6', slugs: ['claude-sonnet-5-6'] },
  { name: 'claude-haiku-4-5', slugs: ['claude-haiku-4-5'] },
  { name: 'claude-haiku-5-5', slugs: ['claude-haiku-5-5'] },
  { name: 'claude-opus-4-5', slugs: ['claude-opus-4-5'] },
  { name: 'claude-opus-5', slugs: ['claude-opus-5'] },
  { name: 'gemini-2-5-flash', slugs: ['gemini-2-5-flash'] },
  { name: 'gemini-2-5-pro', slugs: ['gemini-2-5-pro'] },
  { name: 'gemini-3-5-flash', slugs: ['gemini-3-5-flash'] },
  { name: 'gemini-3-flash-preview', slugs: ['gemini-3-flash-preview'] },
  { name: 'gemini-4-carbon', slugs: ['gemini-4-carbon'] },
  { name: 'gemini-4-argon', slugs: ['gemini-4-argon'] },
  { name: 'deepseek-v3-2', slugs: ['deepseek-v3-2'] },
  { name: 'deepseek-r1', slugs: ['deepseek-r1'] },
  { name: 'deepseek-v4-flash-0731', slugs: ['deepseek-v4-flash-0731'] },
  { name: 'deepseek-v4-1-flash-1214', slugs: ['deepseek-v4-1-flash-1214'] },
  { name: 'llama-3-3-70b', slugs: ['llama-3-3-70b'] },
  { name: 'qwen-3-235b', slugs: ['qwen-3-235b', 'qwen3-235b-a22b-instruct-2507'] },
  { name: 'qwen-4-35b-a3b', slugs: ['qwen-4-35b-a3b'] },
  // v46 (t204): the board's slug for GLM 4.6 is zai-org-glm-4-6 (the name glm-4-6 never appears as
  // a row slug), so the basket maps the name to the slugs it is priced under
  { name: 'glm-4-6', slugs: ['glm-4-6', 'zai-org-glm-4-6'] },
  { name: 'kimi-k3', slugs: ['kimi-k3'] },
];

const round6 = (n) => Math.round(n * 1e6) / 1e6;
const round1 = (n) => Math.round(n * 10) / 10;
const rowKey = (row) => (row && typeof row.k === 'string' && row.k) ? row.k : compactKey(row?.s);

/** The posted list price pair each venue carries for a snapshot row: { venue: { input_mu,
 *  output_mu } } in integer micro-dollars. A venue is present only when BOTH sides are finite
 *  positive prices (priceMicro); a free row has none. Pure. */
export function venuePrices(row) {
  const out = {};
  if (!row || typeof row !== 'object' || row.f === 1) return out;
  for (const venue of INDEX_VENUES) {
    const pair = row[INDEX_SNAPSHOT_KEYS[venue]];
    if (!Array.isArray(pair)) continue;
    const inputMu = priceMicro(pair[0]);
    const outputMu = priceMicro(pair[1]);
    if (inputMu === null || outputMu === null) continue;
    out[venue] = { input_mu: inputMu, output_mu: outputMu };
  }
  return out;
}

/** Rows of a snapshot indexed by their compact key (first row wins). Free rows stay in the map
 *  (their venuePrices() is empty) so nothing is silently dropped. */
export function rowsByKey(rows) {
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const k = rowKey(row);
    if (k && !map.has(k)) map.set(k, row);
  }
  return map;
}

/** Select the basket from one snapshot's rows. Pure.
 *  Returns { basket, skipped, absent }:
 *    basket   [{ name, slug, key, venues }] — candidates whose row exists and is listed on at
 *             least minVenues of the five venues;
 *    skipped  [{ name, slug, venues, reason }] — candidates whose row exists in the snapshot but
 *             is listed on fewer than minVenues venues (or is a free row with no posted price);
 *    absent   [name] — candidates with no row in this snapshot at all.
 *  Every candidate is reported once, in POPULAR_BASKET order; a row already claimed by an earlier
 *  candidate is not claimed twice. */
export function selectBasket(rows, { minVenues = INDEX_MIN_VENUES, candidates = POPULAR_BASKET } = {}) {
  const byKey = rowsByKey(rows);
  const used = new Set();
  const basket = [];
  const skipped = [];
  const absent = [];
  for (const entry of Array.isArray(candidates) ? candidates : []) {
    const name = String(entry?.name ?? entry?.slugs?.[0] ?? '');
    const slugs = Array.isArray(entry?.slugs) ? entry.slugs : [name];
    let row = null;
    let rowK = null;
    for (const slug of slugs) {
      const k = compactKey(slug);
      const hit = k ? byKey.get(k) : null;
      if (hit && !used.has(rowKey(hit))) { row = hit; rowK = rowKey(hit); break; }
    }
    if (!row) { absent.push(name); continue; }
    const prices = venuePrices(row);
    const venues = INDEX_VENUES.filter((v) => prices[v]);
    if (venues.length < minVenues) {
      skipped.push({ name, slug: row.s ?? null, venues, reason: `listed on ${venues.length} of the five venues, fewer than min_venues ${minVenues}` });
      continue;
    }
    used.add(rowK);
    basket.push({ name, slug: String(row.s ?? ''), key: rowK, venues });
  }
  return { basket, skipped, absent };
}

/** One stored day's index over a fixed basket. Pure.
 *  Returns { day, read_at, basket_size, models_priced, headline, venues, by_model }.
 *  Per venue: models_covered, coverage_pct, input_sum_usd, output_sum_usd, mean_input_usd,
 *  mean_output_usd — every one null when the venue lists no basket model that day (never 0). */
export function basketDay(snapshot, basket) {
  const list = Array.isArray(basket) ? basket : [];
  const byKey = rowsByKey(snapshot?.rows);
  const size = list.length;
  const acc = new Map(INDEX_VENUES.map((v) => [v, { venue: v, covered: 0, input_mu: 0, output_mu: 0 }]));
  let sumIn = 0;
  let sumOut = 0;
  let priced = 0;
  const byModel = [];
  for (const model of list) {
    const row = byKey.get(model.key);
    if (!row) continue;
    const prices = venuePrices(row);
    const venues = INDEX_VENUES.filter((v) => prices[v]);
    if (!venues.length) continue;
    priced += 1;
    let cheapestIn = Infinity;
    let cheapestOut = Infinity;
    for (const venue of venues) {
      const p = prices[venue];
      const a = acc.get(venue);
      a.covered += 1;
      a.input_mu += p.input_mu;
      a.output_mu += p.output_mu;
      if (p.input_mu < cheapestIn) cheapestIn = p.input_mu;
      if (p.output_mu < cheapestOut) cheapestOut = p.output_mu;
    }
    sumIn += cheapestIn;
    sumOut += cheapestOut;
    byModel.push({
      name: model.name,
      slug: model.slug,
      venues,
      cheapest_input: { price: round6(cheapestIn / 1e6), venues: venues.filter((v) => prices[v].input_mu === cheapestIn) },
      cheapest_output: { price: round6(cheapestOut / 1e6), venues: venues.filter((v) => prices[v].output_mu === cheapestOut) },
    });
  }
  const venues = INDEX_VENUES.map((venue) => {
    const a = acc.get(venue);
    const covered = a.covered;
    return {
      venue,
      models_covered: covered,
      coverage_pct: size > 0 ? round1((covered / size) * 100) : null,
      input_sum_usd: covered > 0 ? round6(a.input_mu / 1e6) : null,
      output_sum_usd: covered > 0 ? round6(a.output_mu / 1e6) : null,
      mean_input_usd: covered > 0 ? round6(a.input_mu / covered / 1e6) : null,
      mean_output_usd: covered > 0 ? round6(a.output_mu / covered / 1e6) : null,
    };
  });
  const headline = priced > 0
    ? { input_usd: round6(sumIn / 1e6), output_usd: round6(sumOut / 1e6), models_priced: priced, basket_size: size }
    : { input_usd: null, output_usd: null, models_priced: 0, basket_size: size };
  return {
    day: typeof snapshot?.day === 'string' ? snapshot.day : null,
    read_at: snapshot?.fetched_at ?? null,
    basket_size: size,
    models_priced: priced,
    headline,
    venues,
    by_model: byModel,
  };
}

const dayNumber = (day) => {
  const t = Date.parse(`${String(day ?? '')}T00:00:00.000Z`);
  return Number.isFinite(t) ? t : null;
};
const daysBetween = (fromDay, toDay) => {
  const a = dayNumber(fromDay);
  const b = dayNumber(toDay);
  if (a === null || b === null) return null;
  return Math.round((b - a) / 86400000);
};
const basisChange = (fromUsd, toUsd) => ({
  from_usd: fromUsd,
  to_usd: toUsd,
  delta_usd: round6(toUsd - fromUsd),
  pct: fromUsd > 0 ? round1((toUsd / fromUsd - 1) * 100) : null,
});

/** The headline change from `then` to `now` (two basketDay results). Returns { change, reason }.
 *  null + a reason when there is no earlier day, the earlier day priced no basket model, or the
 *  two days priced a different number of basket models (the sums would not be like-for-like). */
export function headlineChange(now, then) {
  if (!now || !then) return { change: null, reason: 'no earlier stored day: a change needs at least two stored days' };
  if (then.day === now.day) return { change: null, reason: 'no earlier stored day: this is the earliest stored day' };
  if (now.headline?.input_usd === null || then.headline?.input_usd === null) {
    return { change: null, reason: `no basket model has a posted list price on ${then.day ?? 'the earlier day'}` };
  }
  if (now.models_priced !== then.models_priced) {
    return {
      change: null,
      reason: `basket coverage differs: ${then.models_priced} of ${then.basket_size} basket models priced on ${then.day}, ${now.models_priced} of ${now.basket_size} on ${now.day}`,
    };
  }
  return {
    change: {
      against_day: then.day,
      days_back: daysBetween(then.day, now.day),
      models_priced: now.models_priced,
      input: basisChange(then.headline.input_usd, now.headline.input_usd),
      output: basisChange(then.headline.output_usd, now.headline.output_usd),
    },
    reason: null,
  };
}

/** Parse the index arguments (query string or MCP arguments): basket = 'popular' (the only
 *  basket defined), min_venues = an integer 1..5 (default 3). Returns { basket, minVenues } or
 *  { err, extra }. */
export function parseIndexArgs(basketRaw, minVenuesRaw) {
  const raw = basketRaw === null || basketRaw === undefined || String(basketRaw).trim() === ''
    ? INDEX_BASKET_ID
    : String(basketRaw).trim().toLowerCase();
  if (raw !== INDEX_BASKET_ID) {
    return { err: `basket "${raw}" is not supported: only "${INDEX_BASKET_ID}" is defined`, extra: { supported: INDEX_BASKETS } };
  }
  const mv = parseMinVenues(minVenuesRaw === null || minVenuesRaw === undefined ? '' : minVenuesRaw, INDEX_MIN_VENUES);
  if (!mv.ok) return { err: mv.error, extra: { supported: { min_venues: '1..' + INDEX_VENUES.length } } };
  return { basket: raw, minVenues: mv.value };
}

/** The whole inference price index from the stored day snapshots (oldest first). Returns the
 *  payload or { error, status } — 400 for bad arguments, 503 for no snapshot / no basket model
 *  (never a payload of zeros). */
export function inferenceIndex(snapshots, { minVenues = INDEX_MIN_VENUES, basket = INDEX_BASKET_ID, generatedAt = null, detail = false } = {}) {
  const parsed = parseIndexArgs(basket, minVenues);
  if (parsed.err) return { error: parsed.err, status: 400 };
  const days = (Array.isArray(snapshots) ? snapshots : [])
    .filter((s) => s && typeof s.day === 'string' && Array.isArray(s.rows))
    .slice()
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  if (!days.length) {
    return { error: 'no snapshot: the index is computed from the stored daily snapshots and no day snapshot is stored', status: 503 };
  }
  const current = days[days.length - 1];
  const { basket: chosen, skipped, absent } = selectBasket(current.rows, { minVenues: parsed.minVenues });
  if (!chosen.length) {
    return {
      error: `no basket model: no popular model is listed on ${parsed.minVenues} or more of the five venues in the snapshot of ${current.day}`,
      status: 503,
    };
  }
  const full = days.map((s) => basketDay(s, chosen));
  const nowDay = full[full.length - 1];
  const prevDay = full.length >= 2 ? full[full.length - 2] : null;
  const firstDay = full.length >= 2 ? full[0] : null;
  const c1 = headlineChange(nowDay, prevDay);
  const cFirst = headlineChange(nowDay, firstDay);
  const history = full.map((d) => ({
    day: d.day,
    read_at: d.read_at,
    basket_size: d.basket_size,
    models_priced: d.models_priced,
    headline: d.headline,
    venues: d.venues,
    ...(detail ? { by_model: d.by_model } : {}),
  }));
  return {
    generated_at: generatedAt ?? new Date().toISOString(),
    read_at: current.fetched_at ?? null,
    snapshot_day: current.day,
    basket: INDEX_BASKET_ID,
    min_venues: parsed.minVenues,
    basket_size: chosen.length,
    basket_models: chosen.map((b) => ({ name: b.name, slug: b.slug, venues: b.venues })),
    basket_skipped: skipped,
    basket_absent: absent,
    basket_definition: (Array.isArray(POPULAR_BASKET) ? POPULAR_BASKET : []).map((b) => b.name),
    headline: nowDay.headline,
    venues: nowDay.venues,
    change_1d: c1.change,
    change_1d_reason: c1.reason,
    change_since_first: cFirst.change,
    change_since_first_reason: cFirst.reason,
    history,
    days: history.length,
    note: INDEX_NOTE,
  };
}

// ── the chart: a code-drawn inline SVG (no library, no external script) ──
// Polyline(s) from the stored daily headline points: cheapest-venue basket cost (input and output,
// USD per 1M tokens summed over the basket) by UTC day. Y-axis labels in $ per 1M tokens, x labels
// as dates. Fewer than 2 points: the one point is drawn and a "no history yet" note is printed.

const CHART_SANS = 'ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif';
const tickUsd = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return '$0';
  return `$${n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)}`;
};

/** The index chart as an inline <svg> string (viewBox 640×240, width 100% of its container, so it
 *  never forces a fixed width on a phone). `history` is the inferenceIndex() history (entries with
 *  day + headline.{input_usd, output_usd}). Returns '' for no usable point (the page then prints
 *  its own "no history yet" note). */
export function indexChartSvg(history, { width = 640, height = 240 } = {}) {
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const pts = (Array.isArray(history) ? history : [])
    .map((h) => ({
      day: typeof h?.day === 'string' ? h.day : null,
      input: num(h?.headline?.input_usd),
      output: num(h?.headline?.output_usd),
    }))
    .filter((p) => p.day !== null);
  if (!pts.length) return '';
  const W = width;
  const H = height;
  const padL = 56;
  const padR = 16;
  const padT = 30;
  const padB = 34;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const values = [];
  for (const p of pts) {
    if (p.input !== null) values.push(p.input);
    if (p.output !== null) values.push(p.output);
  }
  if (!values.length) return '';
  const maxV = Math.max(0, ...values);
  const hi = maxV > 0 ? maxV * 1.12 : 1;
  const x = (i) => (pts.length === 1 ? padL + innerW / 2 : padL + (i / (pts.length - 1)) * innerW);
  const y = (v) => padT + (1 - v / hi) * innerH;
  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(`Cheapest-venue basket cost over ${pts.length} stored day${pts.length === 1 ? '' : 's'}, USD per 1M tokens`)}" font-family="${CHART_SANS}" style="display:block;width:100%;height:auto;max-width:100%">`);
  out.push('<title>Cheapest-venue basket cost by UTC day, USD per 1M tokens</title>');
  // legend + axis title
  out.push(`<line x1="${padL}" y1="14" x2="${padL + 14}" y2="14" stroke="#79c0ff" stroke-width="2.5"/><text x="${padL + 20}" y="17.5" fill="#93a1b1" font-size="10.5">input</text>`);
  out.push(`<line x1="${padL + 66}" y1="14" x2="${padL + 80}" y2="14" stroke="#f0b86e" stroke-width="2.5"/><text x="${padL + 86}" y="17.5" fill="#93a1b1" font-size="10.5">output</text>`);
  out.push(`<text x="${W - padR}" y="17.5" fill="#93a1b1" font-size="10.5" text-anchor="end">$ per 1M tokens</text>`);
  // y grid + labels
  for (const t of [0, hi / 2, hi]) {
    const ty = y(t);
    out.push(`<line x1="${padL}" y1="${ty.toFixed(1)}" x2="${W - padR}" y2="${ty.toFixed(1)}" stroke="#2a3340" stroke-width="1"/>`);
    out.push(`<text x="${padL - 6}" y="${(ty + 3.5).toFixed(1)}" fill="#93a1b1" font-size="10" text-anchor="end">${esc(tickUsd(t))}</text>`);
  }
  const series = (key, color) => {
    let run = [];
    const flush = () => {
      if (run.length > 1) out.push(`<polyline fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="${run.join(' ')}"/>`);
      run = [];
    };
    pts.forEach((p, i) => {
      if (p[key] === null) { flush(); return; }
      run.push(`${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`);
    });
    flush();
    pts.forEach((p, i) => {
      if (p[key] === null) return;
      out.push(`<circle cx="${x(i).toFixed(1)}" cy="${y(p[key]).toFixed(1)}" r="${pts.length === 1 ? 5 : 3}" fill="${color}"/>`);
    });
  };
  series('input', '#79c0ff');
  series('output', '#f0b86e');
  if (pts.length === 1) {
    out.push(`<text x="${W / 2}" y="${H - 11}" fill="#93a1b1" font-size="10.5" text-anchor="middle">no history yet — one stored day (${esc(pts[0].day)})</text>`);
  } else {
    out.push(`<text x="${padL}" y="${H - 11}" fill="#93a1b1" font-size="10.5" text-anchor="start">${esc(pts[0].day)}</text>`);
    if (pts.length >= 3) {
      const mid = Math.floor((pts.length - 1) / 2);
      out.push(`<text x="${x(mid).toFixed(1)}" y="${H - 11}" fill="#93a1b1" font-size="10.5" text-anchor="middle">${esc(pts[mid].day)}</text>`);
    }
    out.push(`<text x="${W - padR}" y="${H - 11}" fill="#93a1b1" font-size="10.5" text-anchor="end">${esc(pts[pts.length - 1].day)}</text>`);
  }
  out.push('</svg>');
  return out.join('');
}

// ── the page: GET /index ──

const IDX_CSS = `<style>
.idx-heads{display:grid;grid-template-columns:1fr;gap:12px;margin-top:10px}
@media(min-width:620px){.idx-heads{grid-template-columns:1fr 1fr}}
.idx-big{font-size:clamp(24px,7vw,34px);font-weight:760;letter-spacing:-.02em;line-height:1.08;font-variant-numeric:tabular-nums}
.idx-k{font-size:11px;text-transform:uppercase;letter-spacing:.09em;color:var(--dim);font-weight:700}
.idx-sub{font-size:12.5px;color:var(--dim);line-height:1.5;margin:5px 0 0}
.idx-chg{display:flex;flex-direction:column;gap:6px;font-size:13px;margin:8px 0 0}
.idx-chg .row{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.idx-chg .num{font-weight:700;font-variant-numeric:tabular-nums}
.idx-chg .num.rose{color:var(--warn)}
.idx-chg .num.cut{color:var(--ok,#2da44e)}
.idx-none{font-size:12.5px;color:var(--dim)}
.idx-chart{margin-top:4px;min-width:0}
.idx-chart svg{display:block;width:100%;height:auto}
.idx-chips{display:flex;flex-wrap:wrap;gap:5px;margin-top:4px}
.idx-models{display:grid;grid-template-columns:1fr;gap:8px;margin-top:8px}
@media(min-width:620px){.idx-models{grid-template-columns:1fr 1fr}}
.idx-model{border:1px solid var(--line);border-radius:10px;padding:8px 10px;min-width:0}
.idx-model .nm{font-weight:650;font-size:14px;overflow-wrap:anywhere}
.idx-model .sl{font-family:var(--mono);font-size:11.5px;color:var(--dim);overflow-wrap:anywhere}
</style>`;

const chgWord = (delta) => (delta > 0 ? 'rose' : delta < 0 ? 'fell' : 'unchanged');
const signedUsd = (v) => {
  const sign = v > 0 ? '+' : v < 0 ? '−' : '';
  return `${sign}${p1m(Math.abs(v))}`;
};

/** GET /index — mobile-first: the headline basket cost (input, output), its change vs 1 day ago
 *  and vs the earliest stored day (or the reason it has none), the code-drawn inline SVG chart,
 *  the per-venue table (coverage + coverage-normalised means), the chosen basket with each model's
 *  venues, the methodology, and links back to / and /api-docs. `idx` is the inferenceIndex payload
 *  or an { error } object: an unavailable index renders the unavailable panel, never a table of
 *  zeros. */
export function indexPageHtml({ idx = null, origin = '', fetchedAt = null } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const repo = 'https://github.com/automato-live/price-board';
  const err = idx && idx.error ? String(idx.error) : (!idx ? 'no index payload on this read' : null);
  const when = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 16) : '—');
  const readAt = idx?.read_at ?? fetchedAt ?? null;

  const basisLine = (basis, label) => {
    const c = idx?.change_1d?.[basis];
    const f = idx?.change_since_first?.[basis];
    if (!c && !f) return '';
    const word = (ch) => `<span class="num ${ch.delta_usd > 0 ? 'rose' : ch.delta_usd < 0 ? 'cut' : ''}">${esc(signedUsd(ch.delta_usd))}${ch.pct === null ? '' : ` (${esc(pct1(ch.pct))})`}</span> ${esc(chgWord(ch.delta_usd))}`;
    const rows = [];
    if (c) rows.push(`<div class="row"><span class="idx-k">${esc(label)} vs 1 day ago (${esc(c.against_day)})</span> ${word(c)}</div>`);
    if (f) rows.push(`<div class="row"><span class="idx-k">${esc(label)} vs earliest stored day (${esc(f.against_day)})</span> ${word(f)}</div>`);
    return rows.join('\n');
  };

  const changeBlock = () => {
    const c1 = idx.change_1d;
    const cf = idx.change_since_first;
    const lines = [basisLine('input', 'input'), basisLine('output', 'output')].filter(Boolean).join('\n');
    if (lines) return `<div class="idx-chg">${lines}</div>`;
    const reasons = [idx.change_1d_reason, idx.change_since_first_reason].filter(Boolean);
    const uniq = [...new Set(reasons)];
    return `<p class="idx-none" id="no-history">no history yet — ${esc(uniq.join(' · ') || 'no earlier stored day to compare against')}</p>`;
  };

  const headlineBlock = () => {
    const h = idx.headline;
    return `<section class="panel" id="headline">
<h2 style="margin-top:0">Cheapest-venue basket cost <span class="tiny muted">— the basket, each model at its cheapest posted list venue, summed</span></h2>
<div class="idx-heads">
  <div>
    <div class="idx-k">Input, USD per 1M tokens</div>
    <div class="idx-big" id="h-input">${esc(h.input_usd === null ? '—' : p1m(h.input_usd))}</div>
    <p class="idx-sub">sum of each basket model's cheapest posted input price, ${esc(String(h.models_priced))} of ${esc(String(idx.basket_size))} basket models priced on ${esc(idx.snapshot_day)}</p>
  </div>
  <div>
    <div class="idx-k">Output, USD per 1M tokens</div>
    <div class="idx-big" id="h-output">${esc(h.output_usd === null ? '—' : p1m(h.output_usd))}</div>
    <p class="idx-sub">sum of each basket model's cheapest posted output price; an exact tie across venues is the same price and counts once</p>
  </div>
</div>
${changeBlock()}
</section>`;
  };

  const chartBlock = () => {
    const svg = indexChartSvg(idx.history);
    if (!svg) return `<section class="panel" id="chart"><h2 style="margin-top:0">Basket cost over time</h2><p class="idx-none">no history yet — no stored day has a priced basket</p></section>`;
    return `<section class="panel" id="chart">
<h2 style="margin-top:0">Basket cost over time <span class="tiny muted">— stored daily headlines, USD per 1M tokens</span></h2>
<div class="idx-chart">${svg}</div>
<p class="tiny muted">One point per stored UTC day: the cheapest-venue basket cost for input (blue) and output (orange). ${idx.days < 2 ? 'Fewer than 2 stored days, so there is no line yet.' : `Oldest stored day ${esc(idx.history[0].day)}, newest ${esc(idx.snapshot_day)}.`}</p>
</section>`;
  };

  const venueTable = () => {
    const rows = idx.venues.map((v) => `<tr>
<td class="left">${esc(INDEX_VENUE_LABELS[v.venue] ?? v.venue)}</td>
<td>${esc(String(v.models_covered))} / ${esc(String(idx.basket_size))}</td>
<td>${v.coverage_pct === null ? '—' : esc(pct1(v.coverage_pct))}</td>
<td>${v.input_sum_usd === null ? '—' : esc(p1m(v.input_sum_usd))}</td>
<td>${v.output_sum_usd === null ? '—' : esc(p1m(v.output_sum_usd))}</td>
<td><b>${v.mean_input_usd === null ? '—' : esc(p1m(v.mean_input_usd))}</b></td>
<td><b>${v.mean_output_usd === null ? '—' : esc(p1m(v.mean_output_usd))}</b></td>
</tr>`).join('\n');
    return `<section class="panel" id="venues">
<h2 style="margin-top:0">Per venue, ${esc(idx.snapshot_day)}</h2>
<div class="scroll"><table>
<thead><tr><th class="left">Venue</th><th>Models covered</th><th>Coverage</th><th>Input sum</th><th>Output sum</th><th>Mean input</th><th>Mean output</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>
<p class="tiny muted">A venue that lists no basket model that day shows “—” in every price column, never $0. <b>Mean input / mean output</b> is the coverage-normalised cost: the venue's sum divided by the basket models it lists, so a venue with partial coverage is compared on its own mean, not on a sum against a venue that lists the whole basket.</p>
</section>`;
  };

  const basketBlock = () => {
    const cards = idx.basket_models.map((m) => `<div class="idx-model">
<div class="nm"><a href="/m/${encodeURIComponent(m.slug)}">${esc(m.name)}</a></div>
<div class="sl">${esc(m.slug)}</div>
<div class="idx-chips">${m.venues.map((v) => `<span class="pill">${esc(INDEX_VENUE_LABELS[v] ?? v)}</span>`).join('')}</div>
</div>`).join('\n');
    const skippedParts = [];
    for (const s of idx.basket_skipped ?? []) skippedParts.push(`<span class="mono">${esc(s.name)}</span> (${esc(s.reason)})`);
    const absent = idx.basket_absent ?? [];
    if (absent.length) skippedParts.push(`${esc(String(absent.length))} more candidate${absent.length === 1 ? '' : 's'} not in this snapshot (<span class="mono">basket_absent</span> in the JSON)`);
    const skipped = skippedParts.length
      ? `<p class="tiny muted" style="margin-top:10px">Not in the basket this snapshot: ${skippedParts.join(' · ')}.</p>`
      : '';
    return `<section class="panel" id="basket">
<h2 style="margin-top:0">The basket <span class="tiny muted">— ${esc(String(idx.basket_size))} popular models listed on ${esc(String(idx.min_venues))}+ of the five venues</span></h2>
<div class="idx-models">${cards}</div>
${skipped}
</section>`;
  };

  const body = `<main class="wrap">
<header class="pagehead">
  <h1>What a basket of <em>popular models</em> costs, day by day.</h1>
  <p class="sub">A fixed basket of widely used models, each taken at its cheapest posted list venue and summed — the inference price index — plus what every venue charges per model on average (coverage-normalised) and how the basket's cost moved since the previous stored day and since the first. USD per 1M tokens, from the board's stored daily snapshots.</p>
</header>
${err ? `<section class="panel" id="unavailable"><p><span class="pill bad">unavailable</span> <span class="tiny muted">${esc(err)} — an index with no snapshot or no basket model is unavailable, never a page of zeros.</span></p></section>` : `
<section class="panel" id="read">
  <p class="idx-sub"><span class="idx-k">Snapshot read</span> ${esc(when(readAt))} UTC · snapshot day ${esc(idx.snapshot_day)} · basket “${esc(idx.basket)}” · ${esc(String(idx.basket_size))} models · ${esc(String(idx.days))} stored day${idx.days === 1 ? '' : 's'} · at least ${esc(String(idx.min_venues))} venues per model · generated ${esc(when(idx.generated_at))} UTC.</p>
</section>
${headlineBlock()}
${chartBlock()}
${venueTable()}
${basketBlock()}`}
<section class="panel" id="method">
<h2 style="margin-top:0">Methodology</h2>
<ul class="tiny muted">
<li><b>Posted list prices only</b>: Venice, OpenRouter, AntSeed (its cheapest paid trusted listing), DeepInfra, and the Surplus reference list's lowest provider. The Surplus live spot ask is a per-offer spot market, never used here; a free listing is not a price.</li>
<li><b>The basket is fixed and documented</b>: a list of widely used models (see “The basket” above and <span class="mono">basket_skipped</span> in the JSON). A model is in the basket when the snapshot has its row and at least ${esc(String(idx?.min_venues ?? INDEX_MIN_VENUES))} of the five venues carry a posted list price for it (input and output).</li>
<li><b>Sum</b>: per venue, the venue's posted input prices (and output prices) added up over the basket models it lists that day. A venue that lists no basket model that day shows “—”, never $0.</li>
<li><b>Coverage-normalised cost</b>: mean = the sum divided by the number of basket models that venue lists. That is the comparable number when venues cover different parts of the basket.</li>
<li><b>Headline</b>: the cheapest posted input price and the cheapest posted output price for each basket model (across the venues that list it that day), summed over the basket. An exact tie across venues is the same price and counts once.</li>
<li><b>Changes</b>: vs 1 day ago = the previous stored UTC day; vs earliest = the first stored day. Both are like-for-like only: when the two days priced a different number of basket models, or there is no earlier day, the change is null with a reason string — never 0.</li>
<li><b>Source = the stored daily snapshots</b>: computed by the board's own code from the same snapshot rows (<span class="mono">makeSnapshot</span>) that <a href="/prices">/prices</a> and <a href="/leaderboard">/leaderboard</a> read. Read at ${esc(when(readAt))} UTC.</li>
</ul>
<p class="tiny muted">JSON: <a href="/api/index" class="mono">/api/index</a> · <a href="/">the board</a> · <a href="/api-docs">/api-docs</a> · <a href="/leaderboard">/leaderboard</a> · <a href="/prices">/prices</a> · MCP for agents: <a href="/mcp">/mcp</a> (tool <span class="mono">inference_index</span>) · code: <a href="${esc(repo)}">github.com/automato-live/price-board</a>.</p>
</section>
</main>`;

  return pageShell({
    title: 'Inference price index — what a popular basket of models costs, day by day — inference price board',
    description: 'A fixed basket of popular AI models priced across Venice, OpenRouter, AntSeed, DeepInfra and Surplus: the cheapest-venue basket cost per day, its change, and each venue\'s coverage-normalised mean price, USD per 1M tokens.',
    active: 'index',
    trail: [{ label: 'Index' }],
    fetchedAt: readAt,
    body,
    head: IDX_CSS,
    noSearchScript: true,
  });
}
