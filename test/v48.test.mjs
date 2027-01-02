// v48: per-venue read dates in /api/finding coverage + the priced_but_stale venue state (task t207).
//
// Asked on Farcaster by an outside checker: a consumer reading the finding wants to see WHEN each
// venue's numbers were last actually fetched, and to be told when a venue's priced rows today are
// carried from an older read instead of a fresh read of the snapshot day.
//
// What v48 adds (all additive — the v39 both-days rule and v45 venues_lost are untouched):
//   (1) coverage.per_venue: one entry per venue in the two stored snapshots, carrying the venue's
//       own read_at, read_date, age_days (at the snapshot's reference time), fresh_today, stale,
//       carried, carried_from_day, last_fresh_day (the snapshot day it was last freshly read) and
//       read_source (never invented), with today and prev_day blocks;
//   (2) each coverage.venues[<venue>] gains read_at / read_date / age_days / fresh_today / stale /
//       carried / carried_from_day / last_fresh_day / read_source / state / priced_but_stale /
//       stale_reason / read_prev_day;
//   (3) coverage.venues_stale: the PRICED_BUT_STALE line — venues with priced rows today
//       (rows_today > 0) whose rows are carried from an older read (read_date older than the
//       snapshot day, or the snapshot metadata marks the read stale/carried): count, venues,
//       labels, state 'priced_but_stale', reason_code 'stale_venue_carried_rows', not_newly_added,
//       not_lost, affected_models, rows_affected, affects_cheapest_set / affects_including_asks
//       and a reason in words ('not back, not stale-lost'). Separate from venues_lost (rows on the
//       baseline day, 0 priced rows today) and from venues_added;
//   (4) a stored snapshot now records venue_reads (makeSnapshot, from the board's
//       read_at_by_source / stale_by_source) and /api/prices?snapshot= serves it as venue_reads;
//   (5) /finding shows the line as id="venues-stale"; docs, llms.txt, MCP tool note and version
//       wiring move to 50.0.0; when nothing was picked and a stale venue was in today's cheapest
//       set, reasons[] carries stale_venue_carried_rows.

import assert from 'node:assert/strict';
import {
  FINDING_REASONS, FINDING_STALE_REASON, FINDING_STALE_WORDING, FINDING_VENUE_READ_SOURCES,
  FINDING_VENUE_STATES, findingCoverage, staleVenueImpact, dailyFinding, findingPageHtml,
} from '../worker/finding.js';
import { venueReadInfo, venueReadsFromBoard, isoUtcDay, SNAPSHOT_VENUE_READ_KEYS } from '../worker/venue-reads.js';
import { makeSnapshot } from '../worker/lib.js';
import { MCP_TOOLS, BOARD_VERSION, mcpServerCardV1 } from '../worker/mcp.js';
import { fakeD1, stubFetch } from './verify-fixtures.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

const VENUES = ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus'];
const row = (slug, v = null, o = null, a = null, d = null, p = null, f = 0) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, f,
});
const snap = (day, rows, extra = {}) => ({ day, fetched_at: `${day}T05:00:00.000Z`, rows, ...extra });
const counts = (o = {}) => ({ venice_text_priced: 3, openrouter_priced: 3, deepinfra_priced: 3, antseed_models: 3, surplus_markets: 10, ...o });
const readEntry = (day, o = {}) => ({ read_at: `${day}T05:00:00.000Z`, read_date: day, stale: false, carried: false, carried_from_day: null, last_fresh_day: day, ...o });
const readsFor = (day, o = {}) => {
  const out = {};
  for (const v of VENUES) out[v] = readEntry(day, o[v] ?? {});
  return out;
};

// The three basket models used below:
//   deepseek-v4-flash-0731  DeepInfra cheapest posted list (0.098 < 0.11 < 0.14 < 0.14)
//   gpt-4o-mini             Surplus cheapest posted list (0.13 < 0.15 < 0.20)
//   gemini-4-carbon         DeepInfra TIED Surplus at 0.98 (both cheapest posted list)
const BASE_ROWS = [
  row('deepseek-v4-flash-0731', [0.14, 0.28], [0.14, 0.28], [0.12, 0.24], [0.098, 0.39], [0.11, 0.48]),
  row('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.1, 0.4], [0.2, 0.8], [0.13, 0.52]),
  row('gemini-4-carbon', [1.25, 5], [1.25, 5], [1.1, 4.4], [0.98, 3.9], [0.98, 4.8]),
];

const prevFresh = () => snap('2026-12-31', BASE_ROWS, {
  counts: counts(), antseed: { sellers: 5, settled_24h_usd: 10 }, surplus: { spot_ok: true, markets: 10 },
  venue_reads: readsFor('2026-12-31'),
});
// 01-01: every venue prices every model, but DeepInfra's rows are carried from its 12-31 read.
const curDeepInfraCarried = () => snap('2027-01-01', BASE_ROWS, {
  counts: counts(), antseed: { sellers: 5, settled_24h_usd: 10 }, surplus: { spot_ok: true, markets: 10 },
  venue_reads: readsFor('2027-01-01', {
    deepinfra: readEntry('2026-12-31', { carried: true, carried_from_day: '2026-12-31', last_fresh_day: '2026-12-31' }),
  }),
});
const curFresh = () => snap('2027-01-01', BASE_ROWS, {
  counts: counts(), antseed: { sellers: 5, settled_24h_usd: 10 }, surplus: { spot_ok: true, markets: 10 },
  venue_reads: readsFor('2027-01-01'),
});

// ── 1. venueReadInfo: the evidence order, never invented ──
await test('venueReadInfo: a fresh snapshot metadata read is fresh with age ~0; a carried read from an older day is not fresh (age ~1 day, last_fresh_day = the older day); a stale flag is not fresh either', () => {
  assert.deepEqual(SNAPSHOT_VENUE_READ_KEYS, VENUES);
  assert.equal(isoUtcDay('2027-01-01T05:00:00.000Z'), '2027-01-01');
  assert.equal(isoUtcDay('not-a-date'), null);
  // fresh today
  const cur = curFresh();
  const fresh = venueReadInfo(cur, 'venice', '2027-01-01');
  assert.equal(fresh.read_source, 'snapshot_venue_reads');
  assert.equal(fresh.read_at, '2027-01-01T05:00:00.000Z');
  assert.equal(fresh.read_date, '2027-01-01');
  assert.equal(fresh.age_days, 0);
  assert.equal(fresh.fresh, true);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.carried, false);
  assert.equal(fresh.carried_from_day, null);
  assert.equal(fresh.last_fresh_day, '2027-01-01');
  // carried from 12-31
  const carried = venueReadInfo(curDeepInfraCarried(), 'deepinfra', '2027-01-01');
  assert.equal(carried.read_at, '2026-12-31T05:00:00.000Z');
  assert.equal(carried.read_date, '2026-12-31');
  assert.equal(carried.age_days, 1, 'one day between the carried read and the 01-01 snapshot read');
  assert.equal(carried.fresh, false);
  assert.equal(carried.carried, true);
  assert.equal(carried.carried_from_day, '2026-12-31');
  assert.equal(carried.last_fresh_day, '2026-12-31', 'the snapshot day it was last freshly read');
  assert.equal(carried.stale, false);
  // a same-day read flagged stale in the metadata is NOT fresh (and is not carried)
  const flagged = venueReadInfo(snap('2027-01-01', BASE_ROWS, {
    venue_reads: readsFor('2027-01-01', { venice: readEntry('2027-01-01', { stale: true }) }),
  }), 'venice', '2027-01-01');
  assert.equal(flagged.fresh, false);
  assert.equal(flagged.stale, true);
  assert.equal(flagged.carried, false);
});

await test('venueReadInfo: an older read_at with no carried flag is still carried (read_date < snapshot day); surplus maps from surplus_prices; a snapshot with only fetched_at falls back to it; a snapshot with no metadata is unrecorded (never assumed fresh)', () => {
  // board-style read_at_by_source: deepinfra read on 12-31 while the snapshot day is 01-01
  const s = snap('2027-01-01', BASE_ROWS, {
    fetched_at: '2027-01-01T05:00:00.000Z',
    read_at_by_source: {
      venice: '2027-01-01T04:59:00.000Z', openrouter: '2027-01-01T04:59:00.000Z',
      antseed: '2027-01-01T04:58:00.000Z', deepinfra: '2026-12-31T06:00:00.000Z',
      surplus_prices: '2027-01-01T04:57:00.000Z', surplus_markets: '2027-01-01T04:56:00.000Z',
    },
    stale_by_source: { venice: false, openrouter: false, antseed: false, deepinfra: false, surplus_markets: true },
  });
  const di = venueReadInfo(s, 'deepinfra', '2027-01-01');
  assert.equal(di.read_source, 'snapshot_read_at_by_source');
  assert.equal(di.read_date, '2026-12-31');
  assert.equal(di.carried, true);
  assert.equal(di.carried_from_day, '2026-12-31');
  assert.equal(di.fresh, false);
  assert.equal(di.age_days, 0.96, '23h between 12-31T06:00Z and 01-01T05:00Z');
  assert.equal(di.last_fresh_day, '2026-12-31');
  const su = venueReadInfo(s, 'surplus', '2027-01-01');
  assert.equal(su.read_at, '2027-01-01T04:57:00.000Z', 'surplus reads surplus_prices first');
  assert.notEqual(su.stale, true, 'a stale surplus_markets flag does not make the posted-list surplus_prices read stale');
  // only fetched_at: the snapshot's own whole read, fresh for the day
  const legacy = venueReadInfo(snap('2026-12-31', BASE_ROWS), 'venice', '2026-12-31');
  assert.equal(legacy.read_source, 'snapshot_fetched_at');
  assert.equal(legacy.read_at, '2026-12-31T05:00:00.000Z');
  assert.equal(legacy.fresh, true);
  assert.equal(legacy.stale, null);
  assert.equal(legacy.carried, false);
  // nothing recorded at all: nulls, never assumed
  const bare = venueReadInfo({ day: '2027-01-01', rows: [] }, 'venice', '2027-01-01');
  assert.equal(bare.read_source, 'unrecorded');
  assert.equal(bare.read_at, null);
  assert.equal(bare.age_days, null);
  assert.equal(bare.fresh, null);
  assert.equal(bare.stale, null);
  assert.equal(bare.carried, null);
  assert.equal(bare.last_fresh_day, null);
  assert.deepEqual(FINDING_VENUE_READ_SOURCES, ['snapshot_venue_reads', 'snapshot_read_at_by_source', 'snapshot_fetched_at', 'unrecorded']);
});

// ── 2. the snapshot records venue_reads (makeSnapshot) and /api/prices serves it ──
await test('venueReadsFromBoard / makeSnapshot v48: snapshot metadata records each venue\'s read_at, read_date, stale, carried, carried_from_day and last_fresh_day; a board with no read metadata stores no venue_reads key', () => {
  const board = {
    fetched_at: '2027-01-01T05:00:00.000Z',
    read_at_by_source: {
      venice: '2027-01-01T05:00:01.000Z', openrouter: '2027-01-01T05:00:01.000Z',
      antseed: '2027-01-01T04:59:00.000Z', deepinfra: '2026-12-31T22:00:00.000Z',
      surplus_prices: '2027-01-01T05:00:02.000Z', surplus_markets: '2027-01-01T04:00:00.000Z',
    },
    stale_by_source: { venice: false, openrouter: false, antseed: false, deepinfra: false, surplus_markets: true },
    rows: [],
  };
  const r = venueReadsFromBoard(board, '2027-01-01');
  assert.deepEqual(Object.keys(r).sort(), [...VENUES].sort());
  assert.equal(r.venice.read_at, '2027-01-01T05:00:01.000Z');
  assert.equal(r.venice.read_date, '2027-01-01');
  assert.equal(r.venice.stale, false);
  assert.equal(r.venice.carried, false);
  assert.equal(r.venice.carried_from_day, null);
  assert.equal(r.venice.last_fresh_day, '2027-01-01');
  assert.equal(r.surplus.read_at, '2027-01-01T05:00:02.000Z', 'surplus uses surplus_prices, not the spot markets read');
  // deepinfra was read at 22:00 UTC on a 200ms... on the day before the 01-01 snapshot: carried
  assert.equal(r.deepinfra.read_date, '2026-12-31');
  assert.equal(r.deepinfra.carried, true);
  assert.equal(r.deepinfra.carried_from_day, '2026-12-31');
  assert.equal(r.deepinfra.last_fresh_day, '2026-12-31');
  const s = makeSnapshot(board, '2027-01-01');
  assert.deepEqual(s.venue_reads, r);
  assert.equal(s.venue_reads.deepinfra.carried, true);
  // a board with no read metadata: no new key (older snapshot shape unchanged)
  const plain = makeSnapshot({ fetched_at: '2027-01-01T05:00:00.000Z', rows: [] }, '2027-01-01');
  assert.equal('venue_reads' in plain, false);
});

// ── 3. fresh venues: per_venue carries reads, nothing is stale or lost ──
await test('findingCoverage (v48): a fresh venue is neither priced_but_stale nor lost — per_venue has all five venues with read_at / read_date / age_days / last_fresh_day / read_source and today + prev_day blocks', () => {
  const prev = prevFresh();
  const cur = curFresh();
  const cov = findingCoverage(prev.rows, cur.rows, prev.day, cur.day, { prevSnap: prev, curSnap: cur });
  assert.equal(cov.venues_stale.count, 0);
  assert.deepEqual(cov.venues_stale.venues, []);
  assert.equal(cov.venues_stale.reason_code, FINDING_STALE_REASON);
  assert.equal(cov.venues_stale.reason, null);
  assert.equal(cov.venues_lost.count, 0);
  assert.deepEqual(Object.keys(cov.per_venue).sort(), [...VENUES].sort());
  for (const v of VENUES) {
    const pv = cov.per_venue[v];
    assert.equal(pv.venue, v);
    assert.equal(pv.snapshot_day, '2027-01-01');
    assert.equal(pv.read_at, '2027-01-01T05:00:00.000Z');
    assert.equal(pv.read_date, '2027-01-01');
    assert.equal(pv.age_days, 0);
    assert.equal(pv.fresh_today, true);
    assert.equal(pv.stale, false);
    assert.equal(pv.carried, false);
    assert.equal(pv.carried_from_day, null);
    assert.equal(pv.last_fresh_day, '2027-01-01');
    assert.equal(pv.read_source, 'snapshot_venue_reads');
    assert.equal(pv.rows_today, 3);
    assert.equal(pv.prev_day.snapshot_day, '2026-12-31');
    assert.equal(pv.prev_day.read_date, '2026-12-31');
    assert.equal(pv.prev_day.rows, 3);
    assert.equal(pv.today.read_at, pv.read_at);
    // the per-venue coverage row says fresh, not stale, not lost
    const cv = cov.venues[v];
    assert.equal(cv.state, 'priced');
    assert.equal(cv.priced_but_stale, false);
    assert.equal(cv.stale_reason, null);
    assert.equal(cv.fresh_today, true);
    assert.equal(cv.lost_today, false);
  }
  assert.equal(cov.venues_stale.affects_cheapest_set, false);
  assert.deepEqual(cov.venues_stale.affected_models, []);
  assert.equal(cov.venues_stale.not_newly_added, null);
  assert.equal(cov.venues_stale.not_lost, null);
});

// ── 4. a carried venue with priced rows today is priced_but_stale, not lost, not added ──
await test('findingCoverage (v48): a venue with priced rows today carried from an older read is priced_but_stale — its own state, NOT in venues_lost, NOT appeared_today — with affected models, rows affected, reason code and the "not back, not stale-lost" wording', () => {
  const prev = prevFresh();
  const cur = curDeepInfraCarried();
  const cov = findingCoverage(prev.rows, cur.rows, prev.day, cur.day, { prevSnap: prev, curSnap: cur });
  const stale = cov.venues_stale;
  assert.equal(stale.count, 1);
  assert.deepEqual(stale.venues, ['deepinfra']);
  assert.deepEqual(stale.labels, ['DeepInfra']);
  assert.equal(stale.state, 'priced_but_stale');
  assert.equal(stale.reason_code, 'stale_venue_carried_rows');
  assert.equal(stale.reason_code, FINDING_STALE_REASON);
  assert.equal(stale.not_newly_added, true);
  assert.equal(stale.not_lost, true);
  // NOT lost, NOT appeared: it priced rows on the baseline day and prices them today
  assert.equal(cov.venues_lost.count, 0);
  assert.deepEqual(cov.venues_lost.venues, []);
  assert.equal(cov.venues.deepinfra.lost_today, false);
  assert.equal(cov.venues.deepinfra.appeared_today, false);
  assert.equal(cov.venues.deepinfra.lost_reason, null);
  assert.equal(cov.venues.deepinfra.state, 'priced_but_stale');
  assert.equal(cov.venues.deepinfra.priced_but_stale, true);
  assert.equal(cov.venues.deepinfra.stale_reason, 'stale_venue_carried_rows');
  assert.equal(cov.venues.deepinfra.fresh_today, false);
  assert.equal(cov.venues.deepinfra.carried, true);
  assert.equal(cov.venues.deepinfra.carried_from_day, '2026-12-31');
  assert.equal(cov.venues.deepinfra.last_fresh_day, '2026-12-31');
  assert.equal(cov.venues.deepinfra.read_date, '2026-12-31');
  assert.equal(cov.venues.deepinfra.age_days, 1);
  assert.equal(cov.venues.deepinfra.rows_today, 3);
  assert.equal(cov.venues.deepinfra.read_prev_day.read_date, '2026-12-31');
  assert.equal(cov.venues.deepinfra.read_prev_day.fresh, true, 'the 12-31 read was fresh for the 12-31 snapshot');
  // affected models: every basket model DeepInfra prices today, flagged when in today's cheapest set
  const affected = stale.affected_models;
  assert.deepEqual(affected.map((m) => m.slug), ['gpt-4o-mini', 'gemini-4-carbon', 'deepseek-v4-flash-0731'], 'basket order');
  assert.ok(affected.every((m) => m.venue === 'deepinfra' && m.venue_label === 'DeepInfra'));
  assert.ok(affected.every((m) => m.read_date === '2026-12-31' && m.age_days === 1 && m.carried_from_day === '2026-12-31'));
  const dsf = affected.find((m) => m.slug === 'deepseek-v4-flash-0731');
  assert.equal(dsf.in_posted_list_cheapest_set, true, 'DeepInfra is the cheapest posted list for it');
  assert.equal(dsf.in_including_asks_cheapest_set, true);
  assert.equal(dsf.input_usd, 0.098);
  const gpt = affected.find((m) => m.slug === 'gpt-4o-mini');
  assert.equal(gpt.in_posted_list_cheapest_set, false, 'Surplus is cheaper posted-list for gpt-4o-mini');
  assert.equal(gpt.in_including_asks_cheapest_set, false);
  assert.deepEqual(stale.rows_affected, { deepinfra: 3 });
  assert.equal(stale.affects_cheapest_set, true);
  assert.equal(stale.affects_including_asks, true);
  assert.ok(/DeepInfra \(deepinfra\) lists 3 priced rows today carried from a read on 2026-12-31/.test(stale.reason));
  assert.ok(/age 1 days/.test(stale.reason));
  assert.ok(/cheapest posted-list set/.test(stale.reason));
  assert.ok(/not back/.test(stale.reason), 'says it is not newly added');
  assert.ok(/not stale-lost/.test(stale.reason), 'says it is not lost');
  assert.ok(/not lost/.test(stale.reason));
  assert.ok(FINDING_STALE_WORDING.includes('priced_but_stale') && FINDING_STALE_WORDING.includes('not back') && FINDING_STALE_WORDING.includes('not stale-lost'));
  assert.equal(stale.wording, FINDING_STALE_WORDING);
  assert.deepEqual(FINDING_VENUE_STATES, ['priced_but_stale', 'lost', 'appeared_today', 'priced', 'unpriced']);
  // per_venue mirrors it
  assert.equal(cov.per_venue.deepinfra.state, 'priced_but_stale');
  assert.equal(cov.per_venue.deepinfra.fresh_today, false);
  assert.equal(cov.per_venue.deepinfra.read_date, '2026-12-31');
  assert.equal(cov.per_venue.deepinfra.last_fresh_day, '2026-12-31');
  assert.equal(cov.per_venue.venice.state, 'priced');
  assert.equal(cov.per_venue.venice.fresh_today, true);
});

// ── 5. a venue with 0 rows today stays LOST, even when its read is flagged stale; a fresh venue today is never stale ──
await test('findingCoverage (v48): a venue with zero rows today is still venues_lost (never priced_but_stale), even if its read is marked stale; a venue fresh today is not stale even when it was stale yesterday', () => {
  // DeepInfra: 0 rows today AND flagged stale + carried in today's metadata -> still LOST, not stale
  const prev = prevFresh();
  const curLost = snap('2027-01-01', BASE_ROWS.map((r) => ({ ...r, d: null })), {
    counts: counts(), antseed: { sellers: 5 }, surplus: { spot_ok: true, markets: 10 },
    venue_reads: readsFor('2027-01-01', {
      deepinfra: { read_at: null, read_date: null, stale: true, carried: true, carried_from_day: '2026-12-31', last_fresh_day: '2026-12-31' },
    }),
  });
  const covLost = findingCoverage(prev.rows, curLost.rows, prev.day, curLost.day, { prevSnap: prev, curSnap: curLost });
  assert.equal(covLost.venues_lost.count, 1);
  assert.deepEqual(covLost.venues_lost.venues, ['deepinfra']);
  assert.equal(covLost.venues.deepinfra.state, 'lost');
  assert.equal(covLost.venues.deepinfra.priced_but_stale, false);
  assert.equal(covLost.venues.deepinfra.lost_today, true);
  assert.equal(covLost.venues_stale.count, 0);
  assert.deepEqual(covLost.venues_stale.venues, []);
  assert.equal(covLost.venues.deepinfra.rows_today, 0);
  // a same-day read flagged stale WITH priced rows today: priced_but_stale, and NOT lost
  const curFlagged = snap('2027-01-01', BASE_ROWS, {
    counts: counts(), antseed: { sellers: 5 }, surplus: { spot_ok: true, markets: 10 },
    venue_reads: readsFor('2027-01-01', { venice: readEntry('2027-01-01', { stale: true }) }),
  });
  const covFlag = findingCoverage(prev.rows, curFlagged.rows, prev.day, curFlagged.day, { prevSnap: prev, curSnap: curFlagged });
  assert.equal(covFlag.venues_stale.count, 1);
  assert.deepEqual(covFlag.venues_stale.venues, ['venice']);
  assert.equal(covFlag.venues.venice.state, 'priced_but_stale');
  assert.equal(covFlag.venues.venice.stale, true);
  assert.equal(covFlag.venues.venice.carried, false);
  assert.equal(covFlag.venues_stale.reason_code, 'stale_venue_carried_rows');
  assert.equal(covFlag.venues_lost.count, 0);
  // stale yesterday, fresh today: today is fresh, so NOT priced_but_stale
  const prevStale = snap('2026-12-31', BASE_ROWS, {
    counts: counts(), antseed: { sellers: 5 }, surplus: { spot_ok: true, markets: 10 },
    venue_reads: readsFor('2026-12-31', { venice: readEntry('2026-12-31', { stale: true }) }),
  });
  const curFreshToday = curFresh();
  const covFresh = findingCoverage(prevStale.rows, curFreshToday.rows, prevStale.day, curFreshToday.day, { prevSnap: prevStale, curSnap: curFreshToday });
  assert.equal(covFresh.venues_stale.count, 0);
  assert.equal(covFresh.venues.venice.fresh_today, true);
  assert.equal(covFresh.venues.venice.state, 'priced');
  assert.equal(covFresh.per_venue.venice.prev_day.stale, true, 'the previous day\'s read is reported as it was');
  assert.equal(covFresh.per_venue.venice.fresh_today, true);
});

// ── 6. staleVenueImpact and the dailyFinding reasons ──
await test('staleVenueImpact (v48): names the affected basket models with their prices, flags the cheapest set, counts every priced row today; no stale venue -> no claim', () => {
  const out = staleVenueImpact(BASE_ROWS, ['deepinfra'], { curDay: '2027-01-01', readByVenue: { deepinfra: venueReadInfo(curDeepInfraCarried(), 'deepinfra', '2027-01-01') } });
  assert.equal(out.affects_cheapest_set, true);
  assert.equal(out.affects_including_asks, true);
  assert.deepEqual(out.rows_affected, { deepinfra: 3 });
  assert.deepEqual(out.affected_models.map((m) => m.slug), ['gpt-4o-mini', 'gemini-4-carbon', 'deepseek-v4-flash-0731']);
  assert.ok(/not back/.test(out.reason) && /not stale-lost/.test(out.reason));
  const none = staleVenueImpact(BASE_ROWS, [], {});
  assert.equal(none.reason, null);
  assert.deepEqual(none.affected_models, []);
  assert.equal(none.affects_cheapest_set, false);
});

await test('dailyFinding (v48): a priced_but_stale venue in today\'s cheapest set is named in coverage.venues_stale; with no genuine both-day move there is no change pick and reasons[] carries stale_venue_carried_rows', () => {
  const prev = prevFresh();
  const cur = curDeepInfraCarried();
  const f = dailyFinding([prev, cur], { origin: 'https://x.example' });
  // a carried (not moved) price is not a price change: no change pick (v56 names the quiet-day
  // widest both-day posted-list gap instead — and flags the carried cheapest venue)
  assert.equal(f.pick_kind, 'quiet_day_spread');
  assert.equal(f.change, null, 'a carried (not moved) price is not a price change');
  assert.ok(typeof f.headline === 'string' && f.headline.startsWith('No posted-list price moved'), f.headline);
  assert.equal(f.coverage.venues_stale.count, 1);
  assert.deepEqual(f.coverage.venues_stale.venues, ['deepinfra']);
  assert.equal(f.coverage.venues_stale.reason_code, 'stale_venue_carried_rows');
  assert.equal(f.coverage.venues_lost.count, 0);
  assert.ok(f.reasons.includes('stale_venue_carried_rows'), JSON.stringify(f.reasons));
  assert.equal(FINDING_REASONS.stale_venue_carried_rows, FINDING_REASONS.stale_venue_carried_rows);
  assert.ok(typeof FINDING_REASONS.stale_venue_carried_rows === 'string' && FINDING_REASONS.stale_venue_carried_rows.includes('priced_but_stale'));
  assert.equal(f.coverage.per_venue.deepinfra.read_date, '2026-12-31');
  assert.equal(f.coverage.per_venue.deepinfra.age_days, 1);
  assert.ok(f.note.includes('priced_but_stale'));
  // a genuine both-day move on Venice still gets picked while DeepInfra is priced_but_stale
  const movedRows = BASE_ROWS.map((r) => (r.s === 'deepseek-v4-flash-0731' ? { ...r, v: [0.09, 0.28] } : r));
  const curMoved = snap('2027-01-01', movedRows, {
    counts: counts(), antseed: { sellers: 5 }, surplus: { spot_ok: true, markets: 10 },
    venue_reads: readsFor('2027-01-01', {
      deepinfra: readEntry('2026-12-31', { carried: true, carried_from_day: '2026-12-31', last_fresh_day: '2026-12-31' }),
    }),
  });
  const f2 = dailyFinding([prev, curMoved], { origin: 'https://x.example' });
  assert.equal(f2.pick?.slug, 'deepseek-v4-flash-0731');
  assert.equal(f2.change?.moved_venue?.venue, 'venice');
  assert.equal(f2.coverage.venues_stale.count, 1);
  assert.equal(f2.coverage.venues_lost.count, 0);
  // a normal fresh day: no stale venues and no stale reason
  const f3 = dailyFinding([prev, curFresh()], { origin: 'https://x.example' });
  assert.equal(f3.coverage.venues_stale.count, 0);
  assert.ok(!f3.reasons.includes('stale_venue_carried_rows'));
});

// ── 7. the page and the worker routes ──
await test('findingPageHtml (v48): the /finding page shows the priced_but_stale line (id="venues-stale") with the reason code and "not back, not stale-lost", the row says PRICED BUT STALE, and a fresh day says no venue is priced_but_stale', () => {
  const prev = prevFresh();
  const cur = curDeepInfraCarried();
  const f = dailyFinding([prev, cur], { origin: 'https://x.example' });
  const html = findingPageHtml({ f, origin: 'https://x.example' });
  assert.ok(html.includes('id="venues-stale"'), 'its own id');
  assert.ok(html.includes('venues priced but stale: 1'));
  assert.ok(html.includes('DeepInfra'));
  assert.ok(html.includes('stale_venue_carried_rows'));
  assert.ok(html.includes('not back, not stale-lost'));
  assert.ok(html.includes('PRICED BUT STALE'));
  assert.ok(html.includes('id="venues-lost"'), 'the v45 lost line is still there');
  const fresh = dailyFinding([prev, curFresh()], { origin: 'https://x.example' });
  const htmlFresh = findingPageHtml({ f: fresh, origin: 'https://x.example' });
  assert.ok(htmlFresh.includes('No venue priced_but_stale today'));
});

const ORIGIN = 'https://app-price-board.example';
const calls = stubFetch();
const worker = (await import('../worker/index.js?t=v48')).default;
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const seedDb = (snaps) => {
  const db = fakeD1();
  for (const s of snaps) db.rows.set(s.day, { day: s.day, json: JSON.stringify(s), created_at: s.fetched_at });
  return db;
};
const get = async (p, opts = {}, e) => {
  const res = await worker.fetch(new Request(ORIGIN + p, opts), e, ctx);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, ct: res.headers.get('content-type') ?? '', text, body, res };
};
const mcpPost = async (body, e) => {
  const res = await worker.fetch(new Request(ORIGIN + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), e, ctx);
  return { status: res.status, json: await res.json() };
};
const envStale = { DB: seedDb([prevFresh(), curDeepInfraCarried()]) };
const envFresh = { DB: seedDb([prevFresh(), curFresh()]) };

await test('worker: GET /api/finding carries coverage.per_venue and coverage.venues_stale, /finding shows id="venues-stale", /api/prices?snapshot= serves the stored venue_reads — no upstream call', async () => {
  const before = calls.length;
  const r = await get('/api/finding', {}, envStale);
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'));
  assert.equal(calls.length, before, 'no upstream source call');
  const stale = r.body.coverage.venues_stale;
  assert.equal(stale.count, 1);
  assert.deepEqual(stale.venues, ['deepinfra']);
  assert.equal(stale.state, 'priced_but_stale');
  assert.equal(stale.reason_code, 'stale_venue_carried_rows');
  assert.equal(r.body.coverage.venues_lost.count, 0);
  assert.equal(r.body.coverage.per_venue.deepinfra.read_date, '2026-12-31');
  assert.equal(r.body.coverage.per_venue.deepinfra.age_days, 1);
  assert.equal(r.body.coverage.per_venue.deepinfra.last_fresh_day, '2026-12-31');
  assert.equal(r.body.coverage.per_venue.venice.fresh_today, true);
  assert.ok(r.body.reasons.includes('stale_venue_carried_rows'));
  const page = await get('/finding', {}, envStale);
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('id="venues-stale"') && page.text.includes('venues priced but stale: 1'));
  const n = await get('/api/finding', {}, envFresh);
  assert.equal(n.body.coverage.venues_stale.count, 0);
  assert.equal(n.body.coverage.per_venue.venice.read_date, '2027-01-01');
  const pageN = await get('/finding', {}, envFresh);
  assert.ok(pageN.text.includes('No venue priced_but_stale today'));
  // the pinned /api/prices read serves the snapshot's venue_reads metadata
  const pinned = await get('/api/prices?snapshot=2027-01-01', {}, envStale);
  assert.equal(pinned.status, 200);
  assert.equal(pinned.body.venue_reads.deepinfra.read_date, '2026-12-31');
  assert.equal(pinned.body.venue_reads.deepinfra.carried, true);
  assert.equal(pinned.body.venue_reads.deepinfra.last_fresh_day, '2026-12-31');
  assert.equal(pinned.body.venue_reads.venice.read_date, '2027-01-01');
});

await test('MCP: daily_finding returns the same coverage.per_venue and coverage.venues_stale as /api/finding, and its description names the v48 fields', async () => {
  const tool = MCP_TOOLS.find((t) => t.name === 'daily_finding');
  for (const needle of ['per_venue', 'venues_stale', 'priced_but_stale', 'stale_venue_carried_rows', 'age_days', 'last_fresh_day', 'read_source', 'not_newly_added', 'not_lost']) {
    assert.ok(tool.description.includes(needle), `the daily_finding description names ${needle}`);
  }
  const call = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'daily_finding', arguments: { day: '2027-01-01' } } }, envStale);
  assert.equal(call.json.result.isError, undefined, JSON.stringify(call.json).slice(0, 300));
  const p = JSON.parse(call.json.result.content[0].text);
  const api = await get('/api/finding?day=2027-01-01', {}, envStale);
  assert.deepEqual(p.coverage.venues_stale, api.body.coverage.venues_stale);
  assert.deepEqual(p.coverage.per_venue, api.body.coverage.per_venue);
  assert.equal(p.coverage.venues_stale.count, 1);
  assert.equal(p.coverage.per_venue.deepinfra.read_date, '2026-12-31');
});

await test('docs wiring (v48): version 56.0.0 in package.json / BOARD_VERSION / the server card / registry manifest; /api-docs and /llms.txt name per_venue, venues_stale, priced_but_stale and stale_venue_carried_rows; npm test runs this file', async () => {
  assert.equal(PKG.version, '56.0.0');
  assert.equal(BOARD_VERSION, '56.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '56.0.0');
  assert.ok(PKG.description.startsWith('v56'), 'package.json describes v56');
  assert.ok(PKG.scripts.test.includes('test/v48.test.mjs'), 'npm test runs test/v48.test.mjs');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'registry/server.json'), 'utf8'));
  assert.equal(manifest.version, '56.0.0');
  const docs = await get('/api-docs', {}, envFresh);
  assert.equal(docs.status, 200);
  for (const s of ['coverage.per_venue', 'venues_stale', 'priced_but_stale', 'stale_venue_carried_rows', 'age_days', 'last_fresh_day', 'venue_reads', 'read_source']) {
    assert.ok(docs.text.includes(s), `/api-docs names ${s}`);
  }
  const llms = await get('/llms.txt', {}, envFresh);
  for (const s of ['COVERAGE PER-VENUE READS AND PRICED-BUT-STALE (v48)', 'coverage.per_venue', 'venues_stale', 'priced_but_stale', 'stale_venue_carried_rows', 'age_days', 'last_fresh_day', 'venue_reads']) {
    assert.ok(llms.text.includes(s), `/llms.txt names ${s}`);
  }
});

console.log(failed ? `\n${passed} passed, ${failed} failed` : `\n${passed} passed`);
