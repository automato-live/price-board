// test/v38.test.mjs — v38: the price-history endpoint behind the daily finding — GET /api/history.
// Covers: argument parsing (model required, days default 30, CLAMPED 7..90, a non-number is an
// error), the per-day series over synthetic stored days (a missing day is null + reason, never 0;
// a venue added mid-window; a free listing; the Surplus spot ask never used; coverage full vs
// partial; ties counted; cheapest_posted_list vs cheapest_including_asks), the summary (window,
// days_with_data, the venue that was cheapest on N of M stored days, the change over the window and
// its null-with-reason cases, the day the cheapest venue last changed, spread_now), the errors
// (unknown model 404, missing model 400, no snapshots 503), the code-drawn SVG chart (gaps, no
// zero), the /history page (self-contained, no fetch), and the worker routes + MCP tool
// price_history + docs wiring.
import assert from 'node:assert/strict';
import {
  HISTORY_DAYS_DEFAULT, HISTORY_DAYS_MIN, HISTORY_DAYS_MAX, HISTORY_VENUES, HISTORY_POSTED_LIST_VENUES,
  HISTORY_VENUE_LABELS, HISTORY_VENUE_COLORS, HISTORY_MISSING, HISTORY_BASIS, HISTORY_MAX_CALENDAR_DAYS,
  parseHistoryArgs, calendarDays, historyDayEntry, historySeries, historyChartSvg, historyPageHtml,
} from '../worker/history.js';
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

// A stored snapshot row: k, s, v (venice), o (openrouter), a (antseed ask), d (deepinfra),
// p (surplus posted list), x (surplus live spot ask — never used), f (free listing flag).
const row = (slug, v = null, o = null, a = null, d = null, p = null, x = null, f = 0) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x, f,
});
const snap = (day, rows, fetched_at = `${day}T05:00:00.000Z`) => ({ day, fetched_at, rows });

// ── 1. argument parsing ──
await test('parseHistoryArgs: model required; days default 30, clamped to 7..90 (a number outside the range is clamped, a non-number is an error)', () => {
  assert.equal(HISTORY_DAYS_DEFAULT, 30);
  assert.equal(HISTORY_DAYS_MIN, 7);
  assert.equal(HISTORY_DAYS_MAX, 90);
  const missing = parseHistoryArgs({});
  assert.ok(missing.err && /model is required/.test(missing.err));
  assert.equal(missing.extra.example, '/api/history?model=gemini-4-carbon');
  assert.ok(parseHistoryArgs({ model: 'x'.repeat(121) }).err, 'model too long');
  const d = parseHistoryArgs({ model: 'gemini-4-carbon' });
  assert.equal(d.err, undefined);
  assert.deepEqual(d.ok, { model: 'gemini-4-carbon', days: 30, requested_days: null, clamped: false });
  // in range: used as given (rounded)
  assert.equal(parseHistoryArgs({ model: 'm', days: '45' }).ok.days, 45);
  assert.equal(parseHistoryArgs({ model: 'm', days: 7 }).ok.days, 7);
  assert.equal(parseHistoryArgs({ model: 'm', days: 90 }).ok.days, 90);
  assert.equal(parseHistoryArgs({ model: 'm', days: 30.6 }).ok.days, 31);
  // out of range: CLAMPED, and flagged
  for (const [raw, want] of [['1', 7], ['6', 7], ['0', 7], ['-5', 7], ['91', 90], ['500', 90]]) {
    const p = parseHistoryArgs({ model: 'm', days: raw });
    assert.equal(p.err, undefined, `days ${raw} is clamped, not an error`);
    assert.equal(p.ok.days, want, `days ${raw} -> ${want}`);
    assert.equal(p.ok.clamped, true, `days ${raw} flagged clamped`);
    assert.equal(p.ok.requested_days, Number(raw));
  }
  // a non-number is an error, never a silent default
  for (const bad of ['abc', '1e9x', 'NaN']) {
    const p = parseHistoryArgs({ model: 'm', days: bad });
    assert.ok(p.err && /days must be a number/.test(p.err), `days ${bad}`);
  }
});

// ── 2. calendarDays ──
await test('calendarDays: inclusive UTC range, malformed or inverted input is []', () => {
  assert.deepEqual(calendarDays('2026-12-29', '2026-12-31'), ['2026-12-29', '2026-12-30', '2026-12-31']);
  assert.deepEqual(calendarDays('2026-12-31', '2026-12-31'), ['2026-12-31']);
  assert.deepEqual(calendarDays('2026-12-31', '2026-12-30'), []);
  assert.deepEqual(calendarDays('nope', '2026-12-31'), []);
  assert.equal(calendarDays('2020-01-01', '2026-01-01').length, HISTORY_MAX_CALENDAR_DAYS, 'capped');
});

// ── 3. one day: the five venues, missing never 0, coverage, cheapest posted list vs including asks ──
await test('historyDayEntry: all five venues in board order, kind list/ask, a missing venue is null with a missing_reason (never 0), AntSeed excluded from cheapest_posted_list and kind "ask" in cheapest_including_asks', () => {
  const found = { key: 'gemini4carbon', slug: 'gemini-4-carbon', name: 'gemini-4-carbon' };
  // antseed 0.045 is the cheapest of ALL five; the posted list cheapest is openrouter 4
  const s = snap('2026-12-31', [row('gemini-4-carbon', [5, 25], [4, 20], [0.045, 0.18], null, [4.5, 22])]);
  const e = historyDayEntry('2026-12-31', s, found);
  assert.deepEqual(Object.keys(e.venues), HISTORY_VENUES);
  assert.equal(e.stored, true);
  assert.equal(e.read_at, '2026-12-31T05:00:00.000Z');
  assert.equal(e.coverage, 'partial', 'deepinfra does not list it: partial');
  assert.equal(e.listed_venues, 4);
  assert.deepEqual(e.venues.venice, { input: 5, output: 25, kind: 'list', listed: true });
  assert.deepEqual(e.venues.openrouter, { input: 4, output: 20, kind: 'list', listed: true });
  assert.deepEqual(e.venues.antseed, { input: 0.045, output: 0.18, kind: 'ask', listed: true });
  assert.equal(e.venues.deepinfra.listed, false);
  assert.equal(e.venues.deepinfra.input, null);
  assert.equal(e.venues.deepinfra.output, null);
  assert.equal(e.venues.deepinfra.kind, 'list');
  assert.equal(e.venues.deepinfra.missing_reason, HISTORY_MISSING.not_listed);
  assert.notEqual(e.venues.deepinfra.input, 0);
  // cheapest posted list: OpenRouter 4 (AntSeed's 0.045 ask is NOT in it)
  assert.equal(e.cheapest_posted_list.venue, 'openrouter');
  assert.equal(e.cheapest_posted_list.input, 4);
  assert.equal(e.cheapest_posted_list.output, 20);
  assert.equal(e.cheapest_posted_list.kind, 'posted_list');
  assert.deepEqual(e.cheapest_posted_list.venues_considered ?? [], [], 'no venues_considered field invented');
  // cheapest including asks: AntSeed, kind ask
  assert.equal(e.cheapest_including_asks.venue, 'antseed');
  assert.equal(e.cheapest_including_asks.kind, 'ask');
  assert.equal(e.cheapest_including_asks.input, 0.045);
  // ties counted: venice and surplus both at 4.5 for the second cheapest is not a tie at the top;
  // make openrouter and surplus tie at 4
  const tie = historyDayEntry('2026-12-31', snap('2026-12-31', [row('gemini-4-carbon', [5, 25], [4, 20], null, null, [4, 21])]), found);
  assert.equal(tie.cheapest_posted_list.venue, 'openrouter');
  assert.equal(tie.cheapest_posted_list.tied, true);
  assert.deepEqual(tie.cheapest_posted_list.tied_with, ['surplus']);
  assert.deepEqual(tie.cheapest_posted_list.venues, ['openrouter', 'surplus']);
  // all five listed -> coverage full
  const full = historyDayEntry('2026-12-31', snap('2026-12-31', [row('gemini-4-carbon', [5, 25], [4, 20], [0.045, 0.18], [4, 20], [4.5, 22])]), found);
  assert.equal(full.coverage, 'full');
  assert.equal(full.listed_venues, 5);
});

await test('historyDayEntry: a free listing is not a price, the Surplus spot ask (x) is never used, and a day with no stored snapshot is all null + reason', () => {
  const found = { key: 'gemini4carbon', slug: 'gemini-4-carbon', name: 'gemini-4-carbon' };
  const free = historyDayEntry('2026-12-31', snap('2026-12-31', [row('gemini-4-carbon', null, null, null, null, null, null, 1)]), found);
  assert.equal(free.listed_venues, 0);
  assert.equal(free.coverage, 'partial');
  assert.equal(free.cheapest_posted_list, null);
  assert.equal(free.cheapest_including_asks, null);
  assert.equal(free.missing_reason, HISTORY_MISSING.free);
  assert.equal(free.venues.venice.missing_reason, HISTORY_MISSING.free);
  assert.equal(free.venues.venice.input, null);
  // the spot ask alone is not a posted price
  const spot = historyDayEntry('2026-12-31', snap('2026-12-31', [row('gemini-4-carbon', [5, 25], null, null, null, null, [0.5, 1])]), found);
  assert.equal(spot.venues.surplus.listed, false);
  assert.equal(spot.venues.surplus.input, null);
  assert.equal(spot.venues.surplus.missing_reason, HISTORY_MISSING.not_listed);
  assert.equal(spot.cheapest_posted_list.venue, 'venice');
  // no stored snapshot for the day: every venue null with the gap reason
  const gap = historyDayEntry('2026-12-30', null, found);
  assert.equal(gap.stored, false);
  assert.equal(gap.coverage, 'partial');
  assert.equal(gap.listed_venues, 0);
  assert.equal(gap.missing_reason, HISTORY_MISSING.no_snapshot);
  assert.equal(gap.read_at, null);
  assert.equal(gap.cheapest_posted_list, null);
  assert.equal(gap.cheapest_including_asks, null);
  for (const v of HISTORY_VENUES) {
    assert.equal(gap.venues[v].input, null, `${v} gap input null`);
    assert.equal(gap.venues[v].output, null, `${v} gap output null`);
    assert.equal(gap.venues[v].listed, false);
    assert.equal(gap.venues[v].missing_reason, HISTORY_MISSING.no_snapshot);
  }
});

// ── 4. the series: a missing day is null+reason (never 0), a venue added mid-window ──
const found = { key: 'gemini4carbon', slug: 'gemini-4-carbon', name: 'gemini-4-carbon' };
const SERIES = () => [
  snap('2026-12-26', [row('gemini-4-carbon', [5, 25], null, null, null, null)]),                 // venice only
  snap('2026-12-27', [row('gemini-4-carbon', [5, 25], [4, 20], [0.045, 0.18], null, null)]),      // openrouter + antseed added
  // 2026-12-28 has NO stored snapshot (a calendar gap inside the window)
  snap('2026-12-29', [row('gemini-4-carbon', [3, 15], [4, 20], [0.045, 0.18], [4, 20], [5, 25])]), // venice cheapest, deepinfra + surplus added
  snap('2026-12-30', [row('gemini-4-carbon', [3, 15], [2, 10], [0.045, 0.18], [4, 20], [5, 25])]), // openrouter cheapest
];

await test('historySeries: one entry per calendar day in the window; the day with no stored snapshot is stored:false with every venue null + reason (never 0); a venue added mid-window is null before and priced after', () => {
  const p = historySeries(SERIES(), { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(p.error, undefined);
  assert.deepEqual(p.days.map((d) => d.day), ['2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30']);
  assert.equal(p.days.length, 5);
  // the gap day
  const gap = p.days[2];
  assert.equal(gap.day, '2026-12-28');
  assert.equal(gap.stored, false);
  assert.equal(gap.missing_reason, HISTORY_MISSING.no_snapshot);
  assert.equal(gap.listed_venues, 0);
  assert.equal(gap.cheapest_posted_list, null);
  for (const v of HISTORY_VENUES) {
    assert.equal(gap.venues[v].input, null);
    assert.equal(gap.venues[v].output, null);
    assert.equal(gap.venues[v].missing_reason, HISTORY_MISSING.no_snapshot);
  }
  // a venue added mid-window: deepinfra is not listed on 12-26/12-27, priced from 12-29
  assert.equal(p.days[0].venues.deepinfra.listed, false);
  assert.equal(p.days[0].venues.deepinfra.input, null);
  assert.equal(p.days[0].venues.deepinfra.missing_reason, HISTORY_MISSING.not_listed);
  assert.equal(p.days[0].venues.surplus.listed, false);
  assert.equal(p.days[3].venues.deepinfra.listed, true);
  assert.equal(p.days[3].venues.deepinfra.input, 4);
  assert.equal(p.days[3].venues.surplus.input, 5);
  assert.equal(p.days[3].coverage, 'full');
  // the first two days are partial
  assert.equal(p.days[0].coverage, 'partial');
  assert.equal(p.days[1].coverage, 'partial');
  // antseed is kind ask everywhere it is listed, and never the cheapest posted list
  assert.equal(p.days[1].venues.antseed.kind, 'ask');
  assert.equal(p.days[1].cheapest_including_asks.venue, 'antseed');
  assert.equal(p.days[1].cheapest_posted_list.venue, 'openrouter');
  assert.equal(p.days[3].cheapest_including_asks.venue, 'antseed');
  // a model that is not in a stored day's snapshot at all
  const absent = historySeries(SERIES(), { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  const withMissingRow = SERIES();
  withMissingRow[1] = snap('2026-12-27', [row('something-else', [1, 2], [1, 2], null, null, null)]);
  const p2 = historySeries(withMissingRow, { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  const dayMissing = p2.days.find((d) => d.day === '2026-12-27');
  assert.equal(dayMissing.stored, true);
  assert.equal(dayMissing.listed_venues, 0);
  assert.equal(dayMissing.missing_reason, HISTORY_MISSING.not_in_snapshot);
  assert.equal(dayMissing.venues.venice.input, null);
  assert.equal(dayMissing.venues.venice.missing_reason, HISTORY_MISSING.not_in_snapshot);
  assert.equal(dayMissing.cheapest_posted_list, null);
  assert.equal(absent.days.length, 5);
});

// ── 5. the summary: window, days_with_data, counts, change, venue change, spread ──
await test('summary: window counts, days_with_data, the venue cheapest on N of M stored days, the change over the window (newest vs FIRST stored day), the day the cheapest venue last changed, spread_now', () => {
  const p = historySeries(SERIES(), { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  const s = p.summary;
  assert.equal(s.window_days, 5);
  assert.equal(s.window_start, '2026-12-26');
  assert.equal(s.window_end, '2026-12-30');
  assert.equal(s.stored_days, 4);
  assert.equal(s.gap_days, 1);
  assert.equal(s.days_with_data, 4, 'the gap day has no data');
  assert.equal(s.days_with_posted_list, 4);
  assert.equal(s.requested_days, 30);
  assert.equal(s.days_clamped, false);
  assert.equal(s.current_day, '2026-12-30');
  assert.equal(s.current_cheapest_posted_list.venue, 'openrouter');
  assert.equal(s.current_cheapest_posted_list.input, 2);
  assert.equal(s.current_cheapest_posted_list.day, '2026-12-30');
  assert.equal(s.current_cheapest_posted_list.kind, 'posted_list');
  assert.equal(s.current_cheapest_including_asks.venue, 'antseed');
  assert.equal(s.current_cheapest_including_asks.kind, 'ask');
  // cheapest posted list per stored day: 12-26 venice, 12-27 openrouter (4 < 5), 12-29 venice (3), 12-30 openrouter (2)
  assert.deepEqual(s.venue_days_cheapest_posted_list, { venice: 2, openrouter: 2, deepinfra: 0, surplus: 0 });
  // change over the window: first stored day venice 5 -> newest openrouter 2 = -60%
  const ch = s.cheapest_posted_list_change_over_window;
  assert.equal(ch.pct, -60);
  assert.equal(ch.from_day, '2026-12-26');
  assert.equal(ch.to_day, '2026-12-30');
  assert.equal(ch.from_venue, 'venice');
  assert.equal(ch.to_venue, 'openrouter');
  assert.equal(ch.from_input_usd, 5);
  assert.equal(ch.to_input_usd, 2);
  assert.equal(ch.direction, 'cut');
  assert.equal(ch.venue_changed, true);
  assert.equal(ch.reason, undefined);
  // the day the cheapest venue last changed: on 12-30 (openrouter) from 12-29 (venice)
  const vc = s.venue_that_changed_cheapest;
  assert.equal(vc.day, '2026-12-30');
  assert.equal(vc.from_day, '2026-12-29');
  assert.equal(vc.from_venue, 'venice');
  assert.equal(vc.to_venue, 'openrouter');
  assert.deepEqual(vc.from_venues, ['venice']);
  assert.deepEqual(vc.to_venues, ['openrouter']);
  assert.equal(vc.from_input_usd, 3);
  assert.equal(vc.to_input_usd, 2);
  // spread now on 12-30: posted list venice 3, openrouter 2, deepinfra 4, surplus 5 -> 5 vs 2 = +150%
  const sp = s.spread_now;
  assert.equal(sp.day, '2026-12-30');
  assert.equal(sp.cheapest.venue, 'openrouter');
  assert.equal(sp.cheapest.input_usd, 2);
  assert.equal(sp.most_expensive.venue, 'surplus');
  assert.equal(sp.most_expensive.input_usd, 5);
  assert.equal(sp.pct, 150);
  assert.equal(sp.venues_listed, 4);
  assert.equal(sp.reason, undefined);
});

await test('venue_that_changed_cheapest walks back from the newest day to the MOST RECENT change; no change -> day null with a reason', () => {
  // 12-27 changed openrouter -> venice; 12-28 venice -> openrouter; 12-29 openrouter -> venice; 12-30 openrouter again? Build 4 days:
  const rows = [
    snap('2026-12-27', [row('gemini-4-carbon', [5, 25], [4, 20], null, null, null)]),   // openrouter
    snap('2026-12-28', [row('gemini-4-carbon', [3, 15], [4, 20], null, null, null)]),   // venice
    snap('2026-12-29', [row('gemini-4-carbon', [3, 15], [2, 10], null, null, null)]),   // openrouter
    snap('2026-12-30', [row('gemini-4-carbon', [1, 5], [2, 10], null, null, null)]),    // venice (latest change)
  ];
  const p = historySeries(rows, { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(p.summary.venue_that_changed_cheapest.day, '2026-12-30');
  assert.equal(p.summary.venue_that_changed_cheapest.from_day, '2026-12-29');
  assert.equal(p.summary.venue_that_changed_cheapest.from_venue, 'openrouter');
  assert.equal(p.summary.venue_that_changed_cheapest.to_venue, 'venice');
  // a tie joining the top counts as a change of the set
  const tieJoin = [
    snap('2026-12-29', [row('gemini-4-carbon', [4, 20], [4, 20], null, null, null)]),
    snap('2026-12-30', [row('gemini-4-carbon', [3, 15], [4, 20], null, null, null)]),
  ];
  const pt = historySeries(tieJoin, { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  assert.deepEqual(pt.days[0].cheapest_posted_list.venues, ['venice', 'openrouter']);
  assert.equal(pt.summary.venue_that_changed_cheapest.day, '2026-12-30');
  assert.deepEqual(pt.summary.venue_that_changed_cheapest.from_venues, ['venice', 'openrouter']);
  assert.deepEqual(pt.summary.venue_that_changed_cheapest.to_venues, ['venice']);
  // never changed: day null with a reason
  const flat = [
    snap('2026-12-29', [row('gemini-4-carbon', [3, 15], [4, 20], null, null, null)]),
    snap('2026-12-30', [row('gemini-4-carbon', [3, 15], [4, 20], null, null, null)]),
  ];
  const pf = historySeries(flat, { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(pf.summary.venue_that_changed_cheapest.day, null);
  assert.ok(/did not change/.test(pf.summary.venue_that_changed_cheapest.reason));
  // a gap day between two days is not a change: 12-29 venice, 12-30 missing, 12-31 venice
  const withGap = [
    snap('2026-12-29', [row('gemini-4-carbon', [3, 15], [4, 20], null, null, null)]),
    snap('2026-12-31', [row('gemini-4-carbon', [3, 15], [4, 20], null, null, null)]),
  ];
  const pg = historySeries(withGap, { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(pg.summary.venue_that_changed_cheapest.day, null);
  assert.equal(pg.summary.gap_days, 1);
});

await test('change over the window: fewer than 2 stored days -> pct null with a reason; the first stored day lacking the model -> pct null with a reason; the newest day lacking it -> null with a reason', () => {
  // one stored day only
  const one = [snap('2026-12-30', [row('gemini-4-carbon', [5, 25], [4, 20], null, null, null)])];
  const p1 = historySeries(one, { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  const c1 = p1.summary.cheapest_posted_list_change_over_window;
  assert.equal(c1.pct, null);
  assert.ok(/fewer than 2 stored day snapshots/.test(c1.reason));
  assert.equal(c1.from_day, null);
  assert.equal(c1.to_day, '2026-12-30');
  // first stored day lacks the model
  const two = [
    snap('2026-12-29', [row('other-model', [1, 2], null, null, null, null)]),
    snap('2026-12-30', [row('gemini-4-carbon', [5, 25], [4, 20], null, null, null)]),
  ];
  const p2 = historySeries(two, { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  const c2 = p2.summary.cheapest_posted_list_change_over_window;
  assert.equal(c2.pct, null);
  assert.ok(/first stored day in the window \(2026-12-29\) does not list gemini-4-carbon/.test(c2.reason), c2.reason);
  assert.equal(c2.from_day, '2026-12-29');
  // first day lists it only on AntSeed (no posted-list price)
  const onlyAsk = [
    snap('2026-12-29', [row('gemini-4-carbon', null, null, [0.045, 0.18], null, null)]),
    snap('2026-12-30', [row('gemini-4-carbon', [5, 25], [4, 20], null, null, null)]),
  ];
  const p3 = historySeries(onlyAsk, { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(p3.summary.cheapest_posted_list_change_over_window.pct, null);
  assert.ok(/does not list gemini-4-carbon on a posted-list venue/.test(p3.summary.cheapest_posted_list_change_over_window.reason));
  // newest day lacks it
  const newestMissing = [
    snap('2026-12-29', [row('gemini-4-carbon', [5, 25], [4, 20], null, null, null)]),
    snap('2026-12-30', [row('other-model', [1, 2], null, null, null, null)]),
  ];
  const p4 = historySeries(newestMissing, { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(p4.summary.cheapest_posted_list_change_over_window.pct, null);
  assert.ok(/newest stored day \(2026-12-30\) does not list gemini-4-carbon/.test(p4.summary.cheapest_posted_list_change_over_window.reason));
  assert.equal(p4.summary.current_cheapest_posted_list, null);
  assert.ok(/no posted-list venue lists/.test(p4.summary.current_reason));
  // a rise is 'rose' with the right pct
  const rise = [
    snap('2026-12-29', [row('gemini-4-carbon', [2, 10], [4, 20], null, null, null)]),
    snap('2026-12-30', [row('gemini-4-carbon', [3, 15], [4, 20], null, null, null)]),
  ];
  const p5 = historySeries(rise, { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(p5.summary.cheapest_posted_list_change_over_window.pct, 50);
  assert.equal(p5.summary.cheapest_posted_list_change_over_window.direction, 'rose');
  assert.equal(p5.summary.cheapest_posted_list_change_over_window.venue_changed, false);
});

await test('spread_now: null with a reason when fewer than two posted-list venues list the model on the newest stored day; 0 when every posted-list venue posts the same price', () => {
  const single = [snap('2026-12-30', [row('gemini-4-carbon', [5, 25], null, [0.1, 0.2], null, null)])];
  const p = historySeries(single, { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(p.summary.spread_now.pct, null);
  assert.ok(/only one posted-list venue/.test(p.summary.spread_now.reason));
  assert.equal(p.summary.spread_now.venues_listed, 1);
  assert.equal(p.summary.spread_now.most_expensive, null);
  const flat = [snap('2026-12-30', [row('gemini-4-carbon', [4, 20], [4, 20], null, [4, 20], [4, 20])])];
  const pf = historySeries(flat, { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(pf.summary.spread_now.pct, 0);
  assert.equal(pf.summary.spread_now.cheapest.venue, 'venice');
  assert.equal(pf.summary.spread_now.most_expensive.venue, 'venice');
  assert.equal(pf.summary.spread_now.venues_listed, 4);
});

// ── 6. the window (days), the snapshot block and the meta ──
await test('window: the last `days` STORED days are used (older stored days are outside the window); snapshot block names the newest stored day and says fresh_read false; no snapshot read is claimed', () => {
  const many = [];
  for (let i = 1; i <= 12; i++) {
    const day = `2026-12-${String(i).padStart(2, '0')}`;
    many.push(snap(day, [row('gemini-4-carbon', [10 - i, 50], [9, 40], null, null, null)]));
  }
  const p = historySeries(many, { model: 'gemini-4-carbon', days: 7, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(p.days.length, 7, 'days=7 is the minimum window: 7 stored days');
  assert.equal(p.days[0].day, '2026-12-06');
  assert.equal(p.days[6].day, '2026-12-12');
  assert.equal(p.params.days, 7);
  assert.equal(p.snapshot.day, '2026-12-12');
  assert.equal(p.snapshot.read_at, '2026-12-12T05:00:00.000Z');
  assert.ok(p.snapshot.snapshot_url.includes('snapshot=2026-12-12'));
  assert.equal(p.snapshot.fresh_read, false);
  assert.equal(p.snapshot.stored_days_read, 12);
  assert.equal(p.snapshot.stored_days_in_window, 7);
  assert.equal(p.source.fresh_read, false);
  assert.ok(/no upstream source was read/.test(p.source.note));
  assert.deepEqual(p.source.snapshot_days, p.days.map((d) => d.day));
  // days out of range is clamped, and the payload says so
  const p90 = historySeries(many, { model: 'gemini-4-carbon', days: 500, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(p90.params.days, 90);
  assert.equal(p90.params.clamped, true);
  assert.equal(p90.params.requested_days, 500);
  assert.equal(p90.days.length, 12, 'all 12 stored days are in the window');
  assert.equal(p90.summary.days_clamped, true);
  // the change over the window compares the first day IN the window (12-06: venice 4) to the last (12-12: venice -2 -> wait, prices stay positive)
  assert.equal(p.summary.cheapest_posted_list_change_over_window.from_day, '2026-12-06');
  assert.equal(p.summary.cheapest_posted_list_change_over_window.to_day, '2026-12-12');
  // the basis / note travel with the payload
  assert.deepEqual(p.pricing_rule, HISTORY_BASIS);
  assert.ok(/stored day snapshots only/.test(p.basis.source));
  assert.ok(typeof p.note === 'string' && p.note.length > 40);
  assert.equal(p.model.slug, 'gemini-4-carbon');
  assert.equal(p.model.page_url, 'https://x.example/history?model=gemini-4-carbon&days=7');
  assert.equal(p.model.api_url, 'https://x.example/api/history?model=gemini-4-carbon&days=7');
  assert.equal(p.model.model_page_url, 'https://x.example/m/gemini-4-carbon');
});

// ── 7. errors: unknown model 404, missing model 400, no snapshot 503 ──
await test('historySeries errors: missing model 400, unknown model 404 with known_slugs, no stored snapshot 503 — never zeros', () => {
  const noModel = historySeries(SERIES(), { days: 30, origin: 'https://x.example' });
  assert.equal(noModel.status, 400);
  assert.ok(/model is required/.test(noModel.error));
  const badDays = historySeries(SERIES(), { model: 'gemini-4-carbon', days: 'abc', origin: 'https://x.example' });
  assert.equal(badDays.status, 400);
  assert.ok(/days must be a number/.test(badDays.error));
  const unk = historySeries(SERIES(), { model: 'no-such-model-xyz', days: 30, origin: 'https://x.example' });
  assert.equal(unk.status, 404);
  assert.ok(/no model matches/.test(unk.error));
  assert.ok(Array.isArray(unk.extra.known_slugs) && unk.extra.known_slugs.includes('gemini-4-carbon'));
  assert.equal(unk.extra.example.startsWith('/api/history?model='), true);
  assert.equal(unk.days, undefined);
  const none = historySeries([], { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example' });
  assert.equal(none.status, 503);
  assert.ok(/no snapshot/i.test(none.error));
  assert.equal(none.days, undefined);
  assert.equal(none.summary, undefined);
  // a model that exists only in an OLDER stored day still resolves (walking back), and the days
  // where it is absent are null + reason
  const dropped = [
    snap('2026-12-29', [row('gemini-4-carbon', [5, 25], [4, 20], null, null, null)]),
    snap('2026-12-30', [row('other-model', [1, 2], null, null, null, null)]),
  ];
  const p = historySeries(dropped, { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(p.error, undefined);
  assert.equal(p.slug, 'gemini-4-carbon');
  assert.equal(p.days[0].cheapest_posted_list.venue, 'openrouter');
  assert.equal(p.days[1].missing_reason, HISTORY_MISSING.not_in_snapshot);
});

// ── 8. the chart: an inline SVG, a line per venue, gaps (never a point at zero), log scale ──
await test('historyChartSvg: an inline SVG with one polyline per posted-list venue plus AntSeed dashed, a gap day breaks the line (no point at zero), colours from HISTORY_VENUE_COLORS, empty when nothing is priced', () => {
  const p = historySeries(SERIES(), { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  const svg = historyChartSvg(p.days);
  assert.ok(svg.startsWith('<svg') && svg.endsWith('</svg>'));
  assert.ok(svg.includes('viewBox="0 0 640 280"'));
  assert.ok(/log scale/.test(svg));
  // venice is listed on all 4 stored days but the gap day (12-28) breaks the run: 2 polylines
  const venicePolys = svg.match(new RegExp(`<polyline[^>]*stroke="${HISTORY_VENUE_COLORS.venice}"`, 'g')) ?? [];
  assert.equal(venicePolys.length, 2, 'the gap day splits the venice line in two');
  // deepinfra is listed on the last two days only -> one polyline
  const diPolys = svg.match(new RegExp(`<polyline[^>]*stroke="${HISTORY_VENUE_COLORS.deepinfra}"`, 'g')) ?? [];
  assert.equal(diPolys.length, 1);
  // antseed (ask) is dashed
  assert.ok(new RegExp(`<polyline[^>]*stroke-dasharray="5 4"[^>]*stroke="${HISTORY_VENUE_COLORS.antseed}"|<polyline[^>]*stroke="${HISTORY_VENUE_COLORS.antseed}"[^>]*stroke-dasharray="5 4"`).test(svg));
  // no coordinate is at the zero line: every point has a positive y inside the plot area
  const pts = [...svg.matchAll(/points="([^"]+)"/g)].flatMap((m) => m[1].split(' ').map((pt) => pt.split(',').map(Number)));
  assert.ok(pts.length > 0);
  for (const [x, y] of pts) {
    assert.ok(x >= 58 && x <= 640 - 14, `x in plot: ${x}`);
    assert.ok(y >= 28 && y <= 280 - 34, `y in plot: ${y}`);
  }
  // a single day is a dot, not a line
  const oneDay = historySeries([snap('2026-12-30', [row('gemini-4-carbon', [5, 25], null, null, null, null)])], { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  const svg1 = historyChartSvg(oneDay.days);
  assert.ok(svg1.includes('<circle') && !svg1.includes('<polyline'));
  // nothing priced -> '' (the page prints its own note)
  const empty = historySeries([snap('2026-12-30', [row('gemini-4-carbon', null, null, null, null, null, null, 1)])], { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(historyChartSvg(empty.days), '');
  assert.equal(historyChartSvg([]), '');
  // the spot ask alone never draws a line
  const spotOnly = historySeries([snap('2026-12-30', [row('gemini-4-carbon', null, null, null, null, null, [0.5, 1])])], { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  assert.equal(historyChartSvg(spotOnly.days), '');
});

// ── 9. the page: plain words, chart, table in a scroll box, legend, links, no fetch ──
await test('historyPageHtml: the summary lines in plain words, the inline SVG chart, the table inside a .scroll box, the legend, the links back and no fetch/script', () => {
  const p = historySeries(SERIES(), { model: 'gemini-4-carbon', days: 30, origin: 'https://x.example', generatedAt: 't' });
  const html = historyPageHtml({ payload: p, origin: 'https://x.example' });
  assert.ok(html.startsWith('<!doctype html>'));
  for (const s of [
    'id="history-lines"', 'id="history-summary"', 'id="history-chart"', 'id="history-table"', 'id="history-legend"',
    'id="history-window"', 'id="history-days-pick"', 'id="history-data"', 'id="history-rule"',
    'cheapest posted list: <b>OpenRouter</b> $2.00 in / $10.00 out on 2026-12-30',
    'were the cheapest posted list on <b>2</b> of 4 stored days',
    'fell <b>60%</b> over the window',
    'the cheapest posted-list venue last changed on <b>2026-12-30</b>',
    'is <b>150%</b> above the cheapest posted list',
    'stored day snapshot',
  ]) assert.ok(html.includes(s), `page has ${s}`);
  // the chart is inline SVG drawn in code, with a legend naming every venue
  assert.ok(html.includes('<svg xmlns="http://www.w3.org/2000/svg"'));
  for (const v of HISTORY_VENUES) assert.ok(html.includes(HISTORY_VENUE_LABELS[v]), `legend ${v}`);
  assert.ok(html.includes('AntSeed (ask)'));
  // the table sits inside an overflow-x:auto box (.scroll) and shows a dash for a missing venue
  assert.ok(/<div class="scroll"><table class="hs-table" id="history-table">/.test(html));
  assert.ok(html.includes('hs-miss'));
  assert.ok(html.includes('no snapshot'));
  assert.ok(html.includes('2026-12-28'));
  // links back
  const plain = html.replace(/&amp;/g, '&');
  for (const href of ['/m/gemini-4-carbon', '/cost?model=gemini-4-carbon', '/finding', '/mcp', 'href="/"', '/api/history?model=gemini-4-carbon&days=30', '/api-docs']) {
    assert.ok(plain.includes(href), `link ${href}`);
  }
  // self-contained: no fetch, no external script
  assert.ok(!/\bfetch\s*\(/.test(html), 'no fetch in the page');
  assert.ok(!/<script[^>]+src=/.test(html), 'no external script');
  assert.ok(!/NaN|undefined/.test(html.replace(/id="history-data">[^<]*/, '')), 'no NaN or undefined in the page');
});

await test('historyPageHtml: an error renders the unavailable panel, never a table of zeros', () => {
  const html = historyPageHtml({ payload: null, error: { error: 'no snapshot: the stored snapshots could not be read from D1', status: 503 }, origin: 'https://x.example' });
  assert.ok(html.includes('id="unavailable"'));
  assert.ok(/unavailable/.test(html));
  assert.ok(/never a table of zeros/.test(html));
  assert.ok(!html.includes('id="history-table"'));
  const str = historyPageHtml({ payload: null, error: 'no snapshot stored', origin: 'https://x.example' });
  assert.ok(str.includes('no snapshot stored'));
  assert.ok(!str.includes('id="history-table"'));
});

// ── 10. the worker routes ──
const ORIGIN = 'https://app-price-board.example';
const calls = stubFetch();
const worker = (await import('../worker/index.js?t=v38')).default;
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const get = async (p, opts = {}, e = { DB: fakeD1() }) => {
  const res = await worker.fetch(new Request(ORIGIN + p, opts), e, ctx);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, ct: res.headers.get('content-type') ?? '', text, body, res };
};
const mcpPost = async (body, e = env) => {
  const res = await worker.fetch(new Request(ORIGIN + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), e, ctx);
  return { status: res.status, json: await res.json() };
};
const seed = (db) => {
  for (const s of SERIES()) db.rows.set(s.day, { day: s.day, json: JSON.stringify(s), created_at: s.fetched_at });
  return db;
};
const db = seed(fakeD1());
const env = { DB: db };

await test('worker: GET /api/history?model=&days= returns the v38 payload from the stored snapshots and makes NO upstream source call; days is clamped; no snapshot is 503; unknown model is 404; missing model is 400', async () => {
  const before = calls.length;
  const r = await get('/api/history?model=gemini-4-carbon&days=30', {}, env);
  assert.equal(r.status, 200);
  assert.equal(calls.length, before, 'the history read made no upstream source call');
  const b = r.body;
  for (const k of ['fetched_at', 'slug', 'model', 'params', 'days', 'summary', 'snapshot', 'source', 'pricing_rule', 'basis', 'note']) {
    assert.ok(k in b, `top-level ${k}`);
  }
  assert.equal(b.slug, 'gemini-4-carbon');
  assert.equal(b.days.length, 5);
  assert.equal(b.days[2].stored, false);
  assert.equal(b.days[2].venues.venice.input, null);
  assert.equal(b.days[2].venues.venice.missing_reason, HISTORY_MISSING.no_snapshot);
  assert.equal(b.summary.cheapest_posted_list_change_over_window.pct, -60);
  assert.equal(b.snapshot.fresh_read, false);
  assert.equal(b.snapshot.day, '2026-12-30');
  assert.equal(calls.length, before, 'still no upstream source call');
  // days is clamped, not an error
  const clamped = await get('/api/history?model=gemini-4-carbon&days=2', {}, env);
  assert.equal(clamped.status, 200);
  assert.equal(clamped.body.params.days, 7);
  assert.equal(clamped.body.params.clamped, true);
  const clampedHi = await get('/api/history?model=gemini-4-carbon&days=500', {}, env);
  assert.equal(clampedHi.status, 200);
  assert.equal(clampedHi.body.params.days, 90);
  // a non-number days is 400
  const badDays = await get('/api/history?model=gemini-4-carbon&days=abc', {}, env);
  assert.equal(badDays.status, 400);
  assert.ok(/days must be a number/.test(badDays.body.error));
  // unknown model: 404 with known_slugs, no days
  const unk = await get('/api/history?model=no-such-model-xyz', {}, env);
  assert.equal(unk.status, 404);
  assert.ok(/no model matches/.test(unk.body.error));
  assert.ok(Array.isArray(unk.body.known_slugs));
  assert.equal(unk.body.days, undefined);
  // missing model: 400
  const noModel = await get('/api/history', {}, env);
  assert.equal(noModel.status, 400);
  assert.ok(/model is required/.test(noModel.body.error));
  // no stored snapshot: 503 {error, unavailable}, never zeros
  const empty = await get('/api/history?model=gemini-4-carbon', {}, { DB: fakeD1() });
  assert.equal(empty.status, 503);
  assert.equal(empty.body.unavailable, true);
  assert.ok(/no snapshot/i.test(empty.body.error));
  assert.equal(empty.body.days, undefined);
  // the legacy ?slug= read still answers its old shape (days = the per-source series)
  const legacy = await get('/api/history?slug=gemini-4-carbon', {}, env);
  assert.equal(legacy.status, 200);
  assert.ok(Array.isArray(legacy.body.days));
  assert.equal(legacy.body.slug, 'gemini-4-carbon');
  assert.equal(legacy.body.summary, undefined);
});

await test('worker: GET /history renders the page (summary, chart, table, legend); with no model it uses the model /api/finding picks; an unknown model renders the unavailable panel with 200 HTML', async () => {
  const r = await get('/history?model=gemini-4-carbon&days=30', { headers: { accept: 'text/html' } }, env);
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('text/html'));
  for (const s of ['id="history-lines"', 'id="history-chart"', 'id="history-table"', 'id="history-legend"', '<svg', 'cheapest posted list:']) {
    assert.ok(r.text.includes(s), `/history has ${s}`);
  }
  assert.ok(!/\bfetch\s*\(/.test(r.text), 'no fetch in the page');
  // days picker links
  assert.ok(r.text.includes('/history?model=gemini-4-carbon&amp;days=7') || r.text.includes('/history?model=gemini-4-carbon&days=7'));
  // default model = the model /api/finding picks today
  const f = await get('/api/finding', {}, env);
  assert.equal(f.status, 200);
  const picked = f.body.model.slug;
  const def = await get('/history', { headers: { accept: 'text/html' } }, env);
  assert.equal(def.status, 200);
  assert.ok(def.text.includes(`/m/${picked}`), `the default page is for the finding's model ${picked}`);
  // an unknown model: the page still renders (200 HTML) with the unavailable panel, never a table
  const unk = await get('/history?model=no-such-model-xyz', { headers: { accept: 'text/html' } }, env);
  assert.equal(unk.status, 200);
  assert.ok(unk.text.includes('id="unavailable"'));
  assert.ok(!unk.text.includes('id="history-table"'));
  // no stored snapshot at all: unavailable panel, never a table of zeros
  const none = await get('/history', { headers: { accept: 'text/html' } }, { DB: fakeD1() });
  assert.equal(none.status, 200);
  assert.ok(none.text.includes('id="unavailable"'));
  assert.ok(/never a table of zeros/.test(none.text));
});

await test('worker: MCP lists price_history (13 tools) with model required and days default 30; tools/call price_history answers the v38 payload; a bad model or a missing model is an honest tool error', async () => {
  assert.equal(BOARD_VERSION, '58.0.0');
  const list = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tools = list.json.result.tools;
  assert.equal(tools.length, 13);
  const tool = tools.find((t) => t.name === 'price_history');
  assert.ok(tool, 'price_history is listed');
  assert.deepEqual(tool.inputSchema.required, ['model']);
  assert.equal(tool.inputSchema.properties.model.type, 'string');
  assert.equal(tool.inputSchema.properties.days.default, 30);
  assert.ok(/clamped/.test(tool.description) && /never \$0/.test(tool.description));
  assert.ok(MCP_TOOLS.some((t) => t.name === 'price_history'));
  const before = calls.length;
  // a fresh seeded DB: the earlier legacy ?slug= read stored today's snapshot in `env`, so this
  // call gets the same 5 stored days the builder tests use
  const envMcp = { DB: seed(fakeD1()) };
  const call = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'price_history', arguments: { model: 'gemini-4-carbon', days: 30 } } }, envMcp);
  assert.equal(call.json.result.isError, undefined);
  const p = JSON.parse(call.json.result.content[0].text);
  assert.equal(p.slug, 'gemini-4-carbon');
  // the MCP route stores today's snapshot before it dispatches (like every other route), so the
  // seeded days are all there plus today: the series is at least the 5 seeded calendar days
  assert.ok(p.days.length >= 5, `${p.days.length} days`);
  for (const day of ['2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30']) {
    assert.ok(p.days.some((d) => d.day === day), `day ${day} in the series`);
  }
  assert.equal(p.days.find((d) => d.day === '2026-12-26').venues.venice.input, 5);
  assert.equal(p.days.find((d) => d.day === '2026-12-28').stored, false);
  assert.equal(p.days.find((d) => d.day === '2026-12-28').venues.venice.input, null);
  assert.equal(p.days.find((d) => d.day === '2026-12-28').venues.venice.missing_reason, HISTORY_MISSING.no_snapshot);
  assert.equal(p.params.days, 30);
  assert.equal(p.summary.venue_days_cheapest_posted_list.venice >= 2, true);
  assert.equal(p.snapshot.fresh_read, false);
  assert.equal(calls.length, before, 'the MCP history tool made no upstream source call');
  // an unknown model is a tool error, never zeros
  const unk = await mcpPost({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'price_history', arguments: { model: 'no-such-model-xyz' } } }, envMcp);
  assert.equal(unk.json.result.isError, true);
  assert.ok(/no model matches/.test(unk.json.result.content[0].text));
  // a missing model is a tool error too
  const miss = await mcpPost({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'price_history', arguments: {} } }, envMcp);
  assert.equal(miss.json.result.isError, true);
  assert.ok(/model is required/.test(miss.json.result.content[0].text));
});

await test('docs wiring: version 58.0.0, /api-docs, /llms.txt, /sitemap.xml and /mcp name /api/history?model=, /history and price_history', async () => {
  assert.equal(PKG.version, '58.0.0');
  assert.equal(BOARD_VERSION, '58.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '58.0.0');
  const docs = await get('/api-docs', { headers: { accept: 'text/html' } }, env);
  assert.equal(docs.status, 200);
  for (const s of ['/api/history?model=', 'days=N', '/history', 'price_history', 'cheapest_posted_list_change_over_window', 'venue_that_changed_cheapest', 'spread_now']) {
    assert.ok(docs.text.includes(s), `/api-docs has ${s}`);
  }
  const landing = await get('/', { headers: { accept: 'text/html' } }, env);
  assert.equal(landing.status, 200);
  assert.ok(landing.text.includes('13 tools') && landing.text.includes('price_history'), 'the landing page names the 13 tools including price_history');
  const llms = await get('/llms.txt', {}, env);
  assert.equal(llms.status, 200);
  for (const s of ['/api/history?model=<slug>', '/history?model=<slug>', 'price_history {model, days?}', 'venue_that_changed_cheapest']) {
    assert.ok(llms.text.includes(s), `llms.txt has ${s}`);
  }
  const mcpPage = await get('/mcp', { headers: { accept: 'text/html' } }, env);
  assert.equal(mcpPage.status, 200);
  assert.ok(mcpPage.text.includes('price_history'));
  assert.ok(mcpPage.text.includes('Tools (13)'));
  const map = await get('/sitemap.xml', {}, env);
  assert.equal(map.status, 200);
  assert.ok(map.text.includes('/history<') || map.text.includes('/history\n') || /\/history<\/loc>/.test(map.text), 'sitemap lists /history');
  // the 404 endpoint list names the new route
  const nf = await get('/api/nope-nope', {}, env);
  assert.equal(nf.status, 404);
  assert.ok(nf.body.endpoints.includes('/api/history?model=&days='));
  assert.ok(nf.body.endpoints.includes('/history'));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
