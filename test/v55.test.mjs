// test/v55.test.mjs — v55: carried (stale) venue reads inside the premium streak.
//
// Asked on Farcaster: does a stale (carried) venue read reset the premium streak, or count as that
// day's price? It counts. venueReadInfo(snap, venue, day) is read for EVERY stored day in the
// window, and the payload / page now say which days of a streak were fresh reads and which leaned
// on a carried or unrecorded read.
//
// Pins:
//   1. fresh streak: every stored day's venue read is fresh (read on the snapshot day, neither
//      stale nor carried) -> streak_days_fresh === streak_days, carried/unrecorded 0, basis 'fresh';
//      window.venue_days carries one entry per stored day with its read metadata;
//   2. carried day inside the streak: a carried price still counts as that stored day's price, so
//      the streak is NOT reset; streak_days_fresh stops at the carried day; carried_days_in_streak
//      counts it; basis 'includes_carried'; summary venue_carried_days_in_window and
//      rows_with_carried_in_streak count it; the /premium page tags the carried day "carried" and
//      prints a per-row basis note;
//   3. unrecorded metadata: a stored day with no read recorded has fresh null / carried null /
//      read_source 'unrecorded' — never assumed fresh; streak_days_fresh 0, unrecorded_days_in_streak
//      counts it, basis 'includes_unrecorded'; summary venue_unrecorded_days_in_window counts it;
//   4. a day flagged stale without being carried is not fresh, not carried, not unrecorded ->
//      basis 'unknown'; venue_stale_days_in_window counts it;
//   5. no stored snapshot is 503 {"error"} — never zeros, on the function and on GET /api/premium;
//   6. route / page / MCP: GET /api/premium answers the v55 payload (window.venue_days, row
//      fields, summary fields, stale_note), GET /premium renders the carried tag + basis note,
//      MCP premium_streak answers the same payload;
//   7. every existing v52 field keeps its meaning (streak_days, streak_start_day,
//      latest_premium_pct, cheapest_latest, venue_latest, days_priced_in_window ...);
//   8. docs wiring: version 60.0.0 in package.json / BOARD_VERSION / PREMIUM_VERSION / the server
//      card / registry/server.json; llms.txt, /api-docs and the MCP premium_streak description name
//      venue_days, streak_days_fresh, carried_days_in_streak, streak_basis and the stale rule.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PREMIUM_VERSION, PREMIUM_STALE_NOTE, PREMIUM_BLEND_NOTE, PREMIUM_EXCLUDED_NOTE, PREMIUM_ABOVE_RULE,
  premiumStreaks, premiumPageHtml,
} from '../worker/premium.js';
import { llmsTxt } from '../worker/lib.js';
import { MCP_TOOLS, MCP_TOOL_NAMES, BOARD_VERSION, mcpServerCardV1 } from '../worker/mcp.js';
import { REGISTRY_SERVER_JSON } from '../worker/registry.js';
import { fakeD1, stubFetch } from './verify-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const SITE_PAGES_SRC = fs.readFileSync(path.join(root, 'worker/site-pages.js'), 'utf8');
const WORKER_SRC = fs.readFileSync(path.join(root, 'worker/index.js'), 'utf8');

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// ── fixtures ──
const row = (slug, { v = null, o = null, d = null, p = null, a = null, x = null, f = 0 } = {}) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x, f,
});
// a fresh venue read recorded in the snapshot's venue_reads: read on the snapshot day itself
const freshRead = (day, venue = 'venice') => ({ [venue]: { read_at: `${day}T00:30:00.000Z`, read_date: day, stale: false, carried: false } });
const snap = (day, rows, extra = {}) => ({ day, fetched_at: `${day}T05:00:00.000Z`, rows, ...extra });
const bySlug = (payload, slug) => (payload.rows ?? []).find((r) => r.slug === slug);
const vDay = (payload, day) => (payload.window?.venue_days ?? []).find((d) => d.day === day);

const VENUE_DAYS_KEYS = ['day', 'read_at', 'read_date', 'fresh', 'stale', 'carried', 'carried_from_day', 'last_fresh_day', 'read_source'];
const STALE_KEYS = ['streak_days_fresh', 'carried_days_in_streak', 'unrecorded_days_in_streak', 'streak_basis'];

// ── A. fresh streak ──
// three stored days, every day's Venice read recorded fresh in venue_reads (day 2 via
// read_at_by_source, the board-style per-source read, to cover that path too)
const FRESH_DAYS = ['2027-01-01', '2027-01-02', '2027-01-03'];
const freshRowFor = (day) => [
  // fresh-above: Venice above OpenRouter on every day (blend 2 vs 1)
  row('fresh-above', { v: [2, 2], o: [1, 1] }),
  // fresh-cheapest: Venice cheapest on the latest day (blend 1 vs 2)
  row('fresh-cheapest', { v: day === '2027-01-03' ? [1, 1] : [2, 2], o: [2, 2] }),
];
const FRESH_SNAPS = FRESH_DAYS.map((day) => (day === '2027-01-02'
  ? snap(day, freshRowFor(day), { read_at_by_source: { venice: `${day}T01:00:00.000Z` }, stale_by_source: { venice: false } })
  : snap(day, freshRowFor(day), { venue_reads: freshRead(day) })));
const GEN = '2027-01-03T06:00:00.000Z';
const ORIGIN = 'https://app-price-board.example';

await test('fresh streak: every stored day read fresh -> streak_days_fresh === streak_days, carried/unrecorded 0, basis "fresh"; window.venue_days lists one entry per stored day', () => {
  const out = premiumStreaks(FRESH_SNAPS, {}, { origin: ORIGIN, generatedAt: GEN });
  assert.equal(out.error, undefined);
  assert.equal(out.version, '60.0.0');
  assert.equal(out.stale_note, PREMIUM_STALE_NOTE);
  assert.ok(/does not reset the streak/.test(out.stale_note) && /streak_days_fresh/.test(out.stale_note));

  // window.venue_days: one entry per stored day, exactly the documented keys, in stored-day order
  assert.equal(out.window.venue_days.length, 3);
  assert.deepEqual(out.window.venue_days.map((d) => d.day), FRESH_DAYS);
  for (const d of out.window.venue_days) assert.deepEqual(Object.keys(d), VENUE_DAYS_KEYS, `venue_days keys on ${d.day}`);
  const d1 = vDay(out, '2027-01-01');
  assert.equal(d1.read_at, '2027-01-01T00:30:00.000Z');
  assert.equal(d1.read_date, '2027-01-01');
  assert.equal(d1.fresh, true);
  assert.equal(d1.stale, false);
  assert.equal(d1.carried, false);
  assert.equal(d1.carried_from_day, null);
  assert.equal(d1.last_fresh_day, '2027-01-01');
  assert.equal(d1.read_source, 'snapshot_venue_reads');
  const d2 = vDay(out, '2027-01-02');
  assert.equal(d2.fresh, true, 'a board-style read_at_by_source on the snapshot day is a fresh read');
  assert.equal(d2.read_source, 'snapshot_read_at_by_source');
  assert.equal(d2.stale, false);
  const d3 = vDay(out, '2027-01-03');
  assert.equal(d3.fresh, true);

  const fa = bySlug(out, 'fresh-above');
  assert.equal(fa.streak_days, 3);
  assert.equal(fa.streak_start_day, '2027-01-01');
  assert.equal(fa.streak_days_fresh, 3, 'every day of the streak was a fresh read');
  assert.equal(fa.carried_days_in_streak, 0);
  assert.equal(fa.unrecorded_days_in_streak, 0);
  assert.equal(fa.streak_basis, 'fresh');
  for (const k of STALE_KEYS) assert.ok(k in fa, `row.${k}`);

  // a model with no current streak: an empty streak, reported 'fresh' (0 === 0), never carried
  const fc = bySlug(out, 'fresh-cheapest');
  assert.equal(fc.streak_days, 0);
  assert.equal(fc.streak_start_day, null);
  assert.equal(fc.streak_days_fresh, 0);
  assert.equal(fc.carried_days_in_streak, 0);
  assert.equal(fc.unrecorded_days_in_streak, 0);
  assert.equal(fc.streak_basis, 'fresh');

  // summary: no carried, stale or unrecorded day in the window; no row leans on a carried read
  assert.equal(out.summary.venue_carried_days_in_window, 0);
  assert.equal(out.summary.venue_stale_days_in_window, 0);
  assert.equal(out.summary.venue_unrecorded_days_in_window, 0);
  assert.equal(out.summary.rows_with_carried_in_streak, 0);

  // every v52 field keeps its meaning
  assert.equal(fa.latest_premium_pct, 100, '(2 / 1 - 1) x 100 = 100%');
  assert.equal(fa.cheapest_venue_latest, 'openrouter');
  assert.deepEqual(fa.venue_latest, { input: 2, output: 2, blend: 2 });
  assert.deepEqual(fa.cheapest_latest, { venue: 'openrouter', input: 1, output: 1, blend: 1 });
  assert.equal(fa.days_priced_in_window, 3);
  assert.equal(fa.above_cheapest_latest, true);
  assert.equal(fa.is_cheapest_latest, false);
  assert.equal(out.summary.models_compared_latest_day, 2);
  assert.equal(out.summary.venue_above_cheapest_count, 1);
  assert.equal(out.summary.venue_cheapest_count, 1);
  assert.equal(out.blend_note, PREMIUM_BLEND_NOTE);
  assert.equal(out.excluded_note, PREMIUM_EXCLUDED_NOTE);
  assert.equal(out.above_rule, PREMIUM_ABOVE_RULE);
});

// ── B. a carried day INSIDE the streak ──
// 01-01 fresh, 01-02 CARRIED (its venue_reads.venice points at the 01-01 read: read_date 01-01 <
// the snapshot day 01-02), 01-03 fresh.
const CARRIED_DAYS = ['2027-01-01', '2027-01-02', '2027-01-03'];
const carriedRowFor = () => [
  row('carried-model', { v: [2, 2], o: [1, 1] }), // Venice above every day
  row('short-model', { v: [1, 1], o: [2, 2] }), // Venice cheapest every day -> streak 0
];
const CARRIED_SNAPS = CARRIED_DAYS.map((day) => {
  if (day === '2027-01-02') {
    return snap(day, carriedRowFor(), {
      venue_reads: {
        venice: { read_at: '2027-01-01T00:30:00.000Z', read_date: '2027-01-01', carried: true, carried_from_day: '2027-01-01', stale: true },
      },
    });
  }
  return snap(day, carriedRowFor(), { venue_reads: freshRead(day) });
});

await test('carried day inside the streak: a carried price still counts as that stored day\'s price (the streak is NOT reset); streak_days_fresh stops at it; carried_days_in_streak and the summary count it; basis "includes_carried"', () => {
  const out = premiumStreaks(CARRIED_SNAPS, {}, { origin: ORIGIN, generatedAt: GEN });
  assert.equal(out.error, undefined);

  // the carried day in the window: fresh false, carried true, from 01-01, last fresh 01-01
  const d2 = vDay(out, '2027-01-02');
  assert.equal(d2.read_at, '2027-01-01T00:30:00.000Z');
  assert.equal(d2.read_date, '2027-01-01');
  assert.equal(d2.fresh, false, 'a carried read is never fresh');
  assert.equal(d2.stale, true);
  assert.equal(d2.carried, true);
  assert.equal(d2.carried_from_day, '2027-01-01');
  assert.equal(d2.last_fresh_day, '2027-01-01');
  assert.equal(d2.read_source, 'snapshot_venue_reads');
  // the two fresh days around it
  assert.equal(vDay(out, '2027-01-01').fresh, true);
  assert.equal(vDay(out, '2027-01-01').carried, false);
  assert.equal(vDay(out, '2027-01-03').fresh, true);
  assert.equal(vDay(out, '2027-01-03').carried, false);

  const cm = bySlug(out, 'carried-model');
  assert.equal(cm.streak_days, 3, 'the carried day still counts as that stored day\'s price: the streak is not reset');
  assert.equal(cm.streak_start_day, '2027-01-01');
  assert.equal(cm.streak_days_fresh, 1, 'only 01-03 is a fresh read in a row from the latest day; 01-02 was carried');
  assert.equal(cm.carried_days_in_streak, 1);
  assert.equal(cm.unrecorded_days_in_streak, 0);
  assert.equal(cm.streak_basis, 'includes_carried');
  assert.equal(cm.latest_premium_pct, 100);
  assert.equal(cm.cheapest_venue_latest, 'openrouter');
  assert.equal(cm.days_priced_in_window, 3);

  const sm = bySlug(out, 'short-model');
  assert.equal(sm.streak_days, 0);
  assert.equal(sm.carried_days_in_streak, 0, 'the carried day is not inside a 0-day streak');
  assert.equal(sm.streak_basis, 'fresh');

  assert.equal(out.summary.venue_carried_days_in_window, 1);
  assert.equal(out.summary.venue_stale_days_in_window, 1);
  assert.equal(out.summary.venue_unrecorded_days_in_window, 0);
  assert.equal(out.summary.rows_with_carried_in_streak, 1, 'only carried-model has the carried day inside its streak');
});

await test('carried day: a carried read on the LATEST stored day still counts in streak_days, and streak_days_fresh is 0 (no fresh day at the end of the streak)', () => {
  const snaps = CARRIED_DAYS.map((day) => (day === '2027-01-03'
    ? snap(day, carriedRowFor(), { venue_reads: { venice: { read_at: '2027-01-01T00:30:00.000Z', read_date: '2027-01-01', carried: true, carried_from_day: '2027-01-01' } } })
    : snap(day, carriedRowFor(), { venue_reads: freshRead(day) })));
  const out = premiumStreaks(snaps, {}, { origin: ORIGIN, generatedAt: GEN });
  const cm = bySlug(out, 'carried-model');
  assert.equal(cm.streak_days, 3);
  assert.equal(cm.streak_days_fresh, 0, 'the latest day is not fresh, so no fresh streak runs from it');
  assert.equal(cm.carried_days_in_streak, 1);
  assert.equal(cm.streak_basis, 'includes_carried');
  assert.equal(vDay(out, '2027-01-03').carried, true);
  assert.equal(vDay(out, '2027-01-03').carried_from_day, '2027-01-01');
  assert.equal(out.summary.venue_carried_days_in_window, 1);
});

// ── C. unrecorded metadata — null, never assumed fresh ──
// two stored days whose snapshots carry NO venue_reads, NO read_at_by_source and NO fetched_at:
// venueReadInfo records nothing (read_source 'unrecorded', fresh null, carried null)
const UNREC_DAYS = ['2027-01-01', '2027-01-02'];
const UNREC_SNAPS = UNREC_DAYS.map((day) => ({ day, rows: [row('unrec-model', { v: [2, 2], o: [1, 1] })] }));

await test('unrecorded metadata: a stored day with no read recorded has fresh null / carried null / read_source "unrecorded" — never assumed fresh; basis "includes_unrecorded", streak_days_fresh 0', () => {
  const out = premiumStreaks(UNREC_SNAPS, {}, { origin: ORIGIN, generatedAt: GEN });
  assert.equal(out.error, undefined);
  assert.equal(out.window.venue_days.length, 2);
  for (const d of out.window.venue_days) {
    assert.deepEqual(Object.keys(d), VENUE_DAYS_KEYS);
    assert.equal(d.read_at, null);
    assert.equal(d.read_date, null);
    assert.equal(d.fresh, null, 'never assumed fresh');
    assert.equal(d.stale, null);
    assert.equal(d.carried, null, 'not carried either: unknown, never true or false');
    assert.equal(d.carried_from_day, null);
    assert.equal(d.last_fresh_day, null);
    assert.equal(d.read_source, 'unrecorded');
  }
  const um = bySlug(out, 'unrec-model');
  assert.equal(um.streak_days, 2, 'the stored days still count as the streak (their prices are the stored prices)');
  assert.equal(um.streak_start_day, '2027-01-01');
  assert.equal(um.streak_days_fresh, 0, 'an unrecorded read is not fresh');
  assert.equal(um.carried_days_in_streak, 0);
  assert.equal(um.unrecorded_days_in_streak, 2);
  assert.equal(um.streak_basis, 'includes_unrecorded');
  assert.equal(um.latest_premium_pct, 100, 'the premium maths is unchanged');

  assert.equal(out.summary.venue_unrecorded_days_in_window, 2);
  assert.equal(out.summary.venue_carried_days_in_window, 0);
  assert.equal(out.summary.venue_stale_days_in_window, 0);
  assert.equal(out.summary.rows_with_carried_in_streak, 0);
});

// ── D. stale-flagged but not carried -> basis "unknown" ──
const STALE_SNAP = [snap('2027-01-01', [row('stale-model', { v: [2, 2], o: [1, 1] })], {
  venue_reads: { venice: { read_at: '2027-01-01T00:30:00.000Z', read_date: '2027-01-01', stale: true, carried: false } },
})];

await test('a day flagged stale without being carried: not fresh, not carried, not unrecorded -> basis "unknown"; venue_stale_days_in_window counts it', () => {
  const out = premiumStreaks(STALE_SNAP, {}, { origin: ORIGIN, generatedAt: GEN });
  const d = vDay(out, '2027-01-01');
  assert.equal(d.fresh, false);
  assert.equal(d.stale, true);
  assert.equal(d.carried, false);
  assert.equal(d.read_source, 'snapshot_venue_reads');
  const sm = bySlug(out, 'stale-model');
  assert.equal(sm.streak_days, 1, 'the stored price still counts as that day\'s price');
  assert.equal(sm.streak_days_fresh, 0);
  assert.equal(sm.carried_days_in_streak, 0);
  assert.equal(sm.unrecorded_days_in_streak, 0);
  assert.equal(sm.streak_basis, 'unknown');
  assert.equal(out.summary.venue_stale_days_in_window, 1);
  assert.equal(out.summary.venue_carried_days_in_window, 0);
  assert.equal(out.summary.venue_unrecorded_days_in_window, 0);
  assert.equal(out.summary.rows_with_carried_in_streak, 0);
});

// ── E. no stored snapshot is 503, never zeros ──
await test('no stored snapshot: premiumStreaks is 503 {"error"} (never zeros), and the page renders the honest unavailable state', () => {
  const none = premiumStreaks([], {});
  assert.equal(none.status, 503);
  assert.ok(/no snapshot/i.test(none.error));
  assert.equal(none.rows, undefined);
  assert.equal(none.window, undefined, 'no window, no venue_days on an error');
  const bad = premiumStreaks(FRESH_SNAPS, { venue: 'antseed' });
  assert.equal(bad.status, 400);
  const html = premiumPageHtml({ payload: null, error: none, origin: ORIGIN });
  assert.ok(html.includes('The premium streak is unavailable right now'));
  assert.ok(html.includes('no snapshot'));
});

// ── F. the page (pure render) ──
await test('premiumPageHtml: a "carried" tag next to the carried day in the window, the per-row basis note, the basis note and the carried-reads method note; a fresh window has no carried tag', () => {
  const carried = premiumStreaks(CARRIED_SNAPS, {}, { origin: ORIGIN, generatedAt: GEN });
  const html = premiumPageHtml({ payload: carried, origin: ORIGIN, fetchedAt: GEN });
  assert.ok(html.startsWith('<!doctype html>'));
  assert.equal(/<script/.test(html), false, 'no script');
  assert.equal(/\bfetch\s*\(/.test(html), false, 'no fetch');
  // the window strip: the carried day is tagged "carried" next to its day
  assert.ok(html.includes('id="premium-venue-days"'), 'the window strip is on the page');
  const carriedChip = html.slice(html.indexOf('data-day="2027-01-02"'));
  assert.ok(carriedChip.startsWith('data-day="2027-01-02"'), 'the carried day has its own chip');
  assert.ok(carriedChip.slice(0, 200).includes('<span class="pr-tag pr-tag-carried">carried</span>'), 'the carried day is tagged "carried"');
  // a fresh day is NOT tagged carried
  const freshChip = html.slice(html.indexOf('data-day="2027-01-01"'));
  assert.ok(freshChip.slice(0, 200).includes('2027-01-01</span>'), 'the fresh day has no tag next to it');
  assert.equal(freshChip.slice(0, 200).includes('pr-tag-carried'), false);
  // the per-row basis note
  assert.ok(html.includes('data-streak-basis="includes_carried"'), 'the row carries its basis note');
  assert.ok(html.includes('basis: includes_carried'), 'the basis note says includes_carried');
  assert.ok(html.includes('1 carried day in streak'), 'the basis note says how many carried days are in the streak');
  assert.ok(html.includes('fresh streak 1'), 'the basis note says the fresh streak is shorter');
  // the summary counts carried days in the window
  assert.ok(html.includes('carried Venice read day in window'), 'the summary names the carried read days');
  // the notes
  assert.ok(html.includes('id="premium-stale-note"'), 'the method has the carried-reads line');
  assert.ok(html.includes('does not reset the streak'), 'the carried-reads note says a stale read does not reset the streak');
  assert.ok(html.includes('id="premium-basis-note"'), 'the page explains the basis note');
  assert.ok(html.includes('includes_carried') && html.includes('includes_unrecorded') && html.includes('unknown'));
  // v52 strings still there
  for (const s of ['id="premium-summary"', 'id="premium-oneline"', 'id="premium-table"', 'id="premium-method"', 'style="overflow-x:auto"', 'href="/m/carried-model"', 'href="/api/premium', 'href="/api-docs"', '0.75 x input + 0.25 x output', 'Surplus live spot asks', 'AntSeed seller asks']) {
    assert.ok(html.includes(s), `the page has ${s}`);
  }

  // a fresh window: basis "fresh", no carried tag anywhere
  const fresh = premiumStreaks(FRESH_SNAPS, {}, { origin: ORIGIN, generatedAt: GEN });
  const html2 = premiumPageHtml({ payload: fresh, origin: ORIGIN, fetchedAt: GEN });
  assert.ok(html2.includes('data-streak-basis="fresh"'));
  assert.ok(html2.includes('basis: fresh'));
  assert.equal(html2.includes('<span class="pr-tag pr-tag-carried">'), false, 'no carried tag when every day was fresh');
  assert.ok(html2.includes('0</b><span>carried Venice read days in window'));

  // an unrecorded window: the "no read" tag and the includes_unrecorded basis
  const unrec = premiumStreaks(UNREC_SNAPS, {}, { origin: ORIGIN, generatedAt: GEN });
  const html3 = premiumPageHtml({ payload: unrec, origin: ORIGIN, fetchedAt: GEN });
  assert.ok(html3.includes('pr-tag-unrecorded'), 'an unrecorded day is tagged "no read"');
  assert.ok(html3.includes('data-streak-basis="includes_unrecorded"'));
  assert.ok(html3.includes('2 unrecorded days in streak'));
  assert.equal(html3.includes('<span class="pr-tag pr-tag-carried">'), false, 'an unrecorded day is never tagged carried');
});

// ── G. the worker routes ──
stubFetch();
const worker = (await import('../worker/index.js?t=v55')).default;
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };

/** A D1 stub: the snapshots table and the v50 route_payload_cache (the same shape test/v52 uses). */
function makeD1({ snaps = CARRIED_SNAPS } = {}) {
  const rows = new Map(snaps.map((s) => [s.day, { day: s.day, json: JSON.stringify(s), created_at: s.fetched_at ?? null }]));
  const cache = new Map();
  const state = { ddl: [], reads: 0, writes: 0 };
  const stmt = (sql) => {
    let args = [];
    const s = {
      bind(...a) { args = a; return s; },
      async first() {
        if (/SELECT json FROM snapshots WHERE day = \?/.test(sql)) {
          return rows.has(args[0]) ? { json: rows.get(args[0]).json } : null;
        }
        if (/FROM route_payload_cache WHERE route = \? AND key = \?/.test(sql)) {
          const r = cache.get(`${args[0]}|${args[1]}`);
          return r ? { read_at: r.read_at, payload: r.payload } : null;
        }
        return null;
      },
      async all() {
        if (/SELECT day, json FROM snapshots ORDER BY day DESC LIMIT \?/.test(sql)) {
          const list = [...rows.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, args[0] ?? 60);
          return { results: list.map((r) => ({ day: r.day, json: r.json })) };
        }
        return { results: [] };
      },
      async run() {
        state.writes++;
        if (/CREATE TABLE IF NOT EXISTS route_payload_cache/.test(sql)) { state.ddl.push('route_payload_cache'); return { success: true }; }
        if (/INSERT OR REPLACE INTO route_payload_cache/.test(sql)) {
          cache.set(`${args[0]}|${args[1]}`, { read_at: args[2], cached_at: args[3], payload: args[4] });
          return { success: true };
        }
        return { success: true };
      },
    };
    return s;
  };
  return { state, cache, rows, prepare: (sql) => { state.reads++; return stmt(sql); }, async batch() { return []; } };
}

const get = async (p, e) => {
  const res = await worker.fetch(new Request(ORIGIN + p), e, ctx);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, ct: res.headers.get('content-type') ?? '', cc: res.headers.get('cache-control') ?? '', cors: res.headers.get('access-control-allow-origin') ?? '', text, body, res };
};

await test('worker: GET /api/premium answers the v55 payload — window.venue_days, the carried-day row fields, the summary counts and stale_note — and 503 with no stored snapshot', async () => {
  const db = makeD1();
  const r = await get('/api/premium?fresh=1', { DB: db });
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'));
  assert.equal(r.cors, '*');
  assert.equal(r.body.version, '60.0.0');
  assert.equal(r.body.venue, 'venice');
  assert.equal(r.body.stale_note, PREMIUM_STALE_NOTE);
  assert.equal(r.body.window.stored_days, 3);
  assert.equal(r.body.window.venue_days.length, 3);
  assert.deepEqual(r.body.window.venue_days.map((d) => d.day), CARRIED_DAYS);
  const d2 = r.body.window.venue_days.find((d) => d.day === '2027-01-02');
  assert.equal(d2.carried, true);
  assert.equal(d2.carried_from_day, '2027-01-01');
  assert.equal(d2.fresh, false);
  assert.equal(d2.last_fresh_day, '2027-01-01');
  const cm = r.body.rows.find((x) => x.slug === 'carried-model');
  assert.equal(cm.streak_days, 3);
  assert.equal(cm.streak_days_fresh, 1);
  assert.equal(cm.carried_days_in_streak, 1);
  assert.equal(cm.unrecorded_days_in_streak, 0);
  assert.equal(cm.streak_basis, 'includes_carried');
  assert.equal(r.body.summary.venue_carried_days_in_window, 1);
  assert.equal(r.body.summary.venue_stale_days_in_window, 1);
  assert.equal(r.body.summary.venue_unrecorded_days_in_window, 0);
  assert.equal(r.body.summary.rows_with_carried_in_streak, 1);
  // v52 fields intact
  assert.equal(r.body.summary.models_compared_latest_day, 2);
  assert.equal(r.body.summary.venue_above_cheapest_count, 1);
  assert.equal(r.body.rows_total, 2);

  // no stored snapshot -> 503, never zeros
  const empty = await get('/api/premium?fresh=1', { DB: makeD1({ snaps: [] }) });
  assert.equal(empty.status, 503);
  assert.equal(empty.body.unavailable, true);
  assert.ok(/no snapshot/i.test(empty.body.error));
  assert.equal(empty.body.rows, undefined);
  assert.equal(empty.body.window, undefined);

  // an unrecorded day is never reported fresh on the route either
  const unrec = await get('/api/premium?fresh=1', { DB: makeD1({ snaps: UNREC_SNAPS }) });
  assert.equal(unrec.status, 200);
  assert.equal(unrec.body.window.venue_days[0].fresh, null);
  assert.equal(unrec.body.window.venue_days[0].read_source, 'unrecorded');
  assert.equal(unrec.body.rows[0].streak_days, 2);
  assert.equal(unrec.body.rows[0].streak_days_fresh, 0);
  assert.equal(unrec.body.rows[0].streak_basis, 'includes_unrecorded');
  assert.equal(unrec.body.summary.venue_unrecorded_days_in_window, 2);
});

await test('worker: GET /premium renders the carried tag next to the carried day and the per-row basis note from the stored snapshots', async () => {
  const db = makeD1();
  const r = await get('/premium', { DB: db });
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('text/html'));
  for (const s of [
    'name="viewport"', 'id="premium-summary"', 'id="premium-venue-days"', 'id="premium-table"', 'id="premium-method"',
    'style="overflow-x:auto"', 'href="/m/carried-model"', 'href="/api/premium', 'href="/api-docs"',
    'id="premium-stale-note"', 'does not reset the streak',
    'data-day="2027-01-02"', '<span class="pr-tag pr-tag-carried">carried</span>',
    'data-streak-basis="includes_carried"', 'basis: includes_carried', '1 carried day in streak',
    'carried Venice read day in window',
  ]) assert.ok(r.text.includes(s), `the page has ${s}`);
  assert.equal(/\bfetch\s*\(/.test(r.text), false, 'no fetch');
  assert.equal(/<script/.test(r.text), false, 'no script');
  // the carried tag sits inside the chip of the carried day, not on the fresh ones
  const chip = r.text.slice(r.text.indexOf('data-day="2027-01-02"'));
  assert.ok(chip.slice(0, 200).includes('carried'), 'the carried day chip carries the tag');
  const freshChip = r.text.slice(r.text.indexOf('data-day="2027-01-01"'));
  assert.equal(freshChip.slice(0, 200).includes('pr-tag-carried'), false, 'a fresh day is not tagged carried');

  // no stored snapshot -> the honest unavailable page (HTTP 200), never zeros
  const empty = await get('/premium?fresh=1', { DB: makeD1({ snaps: [] }) });
  assert.equal(empty.status, 200);
  assert.ok(empty.text.includes('The premium streak is unavailable right now'));
});

// ── H. MCP ──
await test('MCP: premium_streak answers the v55 payload (window.venue_days, streak_days_fresh, carried_days_in_streak, streak_basis, stale_note); still 13 tools', async () => {
  assert.equal(MCP_TOOL_NAMES.length, 13);
  assert.equal(MCP_TOOLS.length, 13);
  const tool = MCP_TOOLS.find((t) => t.name === 'premium_streak');
  assert.ok(tool, 'premium_streak is listed');
  assert.ok(/streak_days_fresh/.test(tool.description), 'the tool description names streak_days_fresh');
  assert.ok(/carried_days_in_streak/.test(tool.description) && /streak_basis/.test(tool.description) && /venue_days/.test(tool.description));
  assert.ok(/does not reset the streak/.test(tool.description), 'the tool description states the carried-price rule');

  const db = fakeD1();
  for (const s of CARRIED_SNAPS) db.rows.set(s.day, { day: s.day, json: JSON.stringify(s), created_at: s.fetched_at });
  const env = { DB: db };
  const mcpPost = async (body) => {
    const res = await worker.fetch(new Request(ORIGIN + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), env, ctx);
    return { status: res.status, json: await res.json() };
  };
  const call = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'premium_streak', arguments: { venue: 'venice', n: 5 } } });
  assert.equal(call.json.result.isError === true, false);
  const payload = JSON.parse(call.json.result.content[0].text);
  assert.equal(payload.version, '60.0.0');
  assert.equal(payload.stale_note, PREMIUM_STALE_NOTE);
  assert.equal(payload.window.venue_days.length, 3);
  const cm = payload.rows.find((x) => x.slug === 'carried-model');
  assert.equal(cm.streak_days, 3);
  assert.equal(cm.streak_days_fresh, 1);
  assert.equal(cm.carried_days_in_streak, 1);
  assert.equal(cm.streak_basis, 'includes_carried');
  assert.equal(payload.summary.venue_carried_days_in_window, 1);
  assert.equal(payload.summary.rows_with_carried_in_streak, 1);

  const bad = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'premium_streak', arguments: { venue: 'antseed' } } });
  assert.equal(bad.json.result.isError, true, 'AntSeed is still refused as a venue');
});

// ── I. docs wiring ──
await test('docs wiring: version 60.0.0 in package.json / BOARD_VERSION / PREMIUM_VERSION / the server card / registry manifest; llms.txt, /api-docs and the MCP note name venue_days, streak_days_fresh, carried_days_in_streak and streak_basis', () => {
  assert.equal(PKG.version, '60.0.0');
  assert.equal(BOARD_VERSION, '60.0.0');
  assert.equal(PREMIUM_VERSION, '60.0.0');
  assert.equal(REGISTRY_SERVER_JSON.version, '60.0.0');
  assert.equal(mcpServerCardV1('https://app-runway.automato.workers.dev').version, '60.0.0');
  assert.ok(/does not reset the streak/.test(PREMIUM_STALE_NOTE));
  assert.ok(/streak_days_fresh/.test(PREMIUM_STALE_NOTE) && /carried_days_in_streak/.test(PREMIUM_STALE_NOTE) && /unrecorded_days_in_streak/.test(PREMIUM_STALE_NOTE) && /streak_basis/.test(PREMIUM_STALE_NOTE));
  const llms = llmsTxt({ origin: 'https://app-runway.automato.workers.dev', fetchedAt: GEN });
  assert.ok(llms.includes('v55'), 'llms.txt carries the v55 note');
  assert.ok(llms.includes('venue_days'), 'llms.txt names window.venue_days');
  assert.ok(llms.includes('streak_days_fresh'), 'llms.txt names streak_days_fresh');
  assert.ok(llms.includes('carried_days_in_streak') && llms.includes('unrecorded_days_in_streak'));
  assert.ok(llms.includes('streak_basis'), 'llms.txt names streak_basis');
  assert.ok(llms.includes('does not reset the streak'), 'llms.txt states the carried-price rule');
  assert.ok(llms.includes('stale_note'), 'llms.txt names stale_note');
  assert.ok(SITE_PAGES_SRC.includes('venue_days') && SITE_PAGES_SRC.includes('streak_days_fresh') && SITE_PAGES_SRC.includes('streak_basis'), '/api-docs names the v55 fields');
  assert.ok(SITE_PAGES_SRC.includes('does not reset the streak'), '/api-docs states the carried-price rule');
  assert.ok(SITE_PAGES_SRC.includes('tagged \\"carried\\"') || SITE_PAGES_SRC.includes('tagged "carried"'), '/api-docs says the page tags a carried day');
  assert.ok(WORKER_SRC.includes("if (p === '/api/premium' || p === '/api/premium/')"), 'the /api/premium route is wired');
  assert.ok(WORKER_SRC.includes("if (p === '/premium' || p === '/premium/')"), 'the /premium page route is wired');
});

console.log(`\nv55: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
