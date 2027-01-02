// test/v52.test.mjs — v52: the premium streak — GET /api/premium, /premium, MCP premium_streak.
//
// Pins:
//   1. the streak logic (pure): consecutive stored days above the cheapest posted list; a stored
//      day where the venue is not priced ends the streak; a stored day where the venue is the
//      cheapest ends the streak; a missing calendar day is never invented and never breaks a
//      streak; the 0.1% tolerance (within it counts as the cheapest, not above);
//   2. the pricing rule: blend = 0.75 x input + 0.25 x output on unrounded prices; Surplus's
//      posted list (p) is a venue; the Surplus live spot ask (x), the AntSeed ask (a) and free
//      rows (f = 1) are excluded; a missing price is null, never 0;
//   3. the payload: version 59.0.0, venue, days, window, summary, rows sorted streak desc then
//      latest_premium_pct desc, n clamp (default 50, max 200), blend_note, excluded_note;
//   4. the route: GET /api/premium 200 + CORS *, ?venue=, 400 for a bad venue / days / n, 503 with
//      no snapshot, a rejected D1 read -> a cached copy stale or 503, a HANGING read -> HTTP 200
//      { ok:false, unavailable:true, error:'timeout', read_at:null } inside the bound;
//   5. GET /premium: mobile-first HTML, tables inside style="overflow-x:auto", the one-line
//      summary, the model links /m/<slug>, the method note, links to /api/premium, /api-docs, /;
//   6. MCP: tools/list lists premium_streak (13 tools), tools/call answers the payload, a bad venue
//      is a tool error;
//   7. docs wiring: version 59.0.0 in package.json / BOARD_VERSION / registry manifest; llms.txt,
//      /api-docs and the endpoint list name /api/premium and /premium.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PREMIUM_VERSION, PREMIUM_VENUES, PREMIUM_DAYS_DEFAULT, PREMIUM_DAYS_MIN, PREMIUM_DAYS_MAX,
  PREMIUM_N_DEFAULT, PREMIUM_N_MAX, PREMIUM_TOLERANCE, PREMIUM_BLEND_WEIGHTS,
  PREMIUM_BLEND_NOTE, PREMIUM_EXCLUDED_NOTE, PREMIUM_ABOVE_RULE,
  parsePremiumArgs, postedVenueBlends, cheapestPosted, isAboveCheapest, premiumModelName,
  premiumRowOrder, premiumStreaks, premiumPageHtml,
} from '../worker/premium.js';
import { GUARD_SOURCE } from '../worker/index.js';
import { llmsTxt } from '../worker/lib.js';
import { MCP_TOOLS, MCP_TOOL_NAMES, BOARD_VERSION, mcpServerCardV1 } from '../worker/mcp.js';
import { REGISTRY_SERVER_JSON } from '../worker/registry.js';
import { fakeD1, stubFetch } from './verify-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const WORKER_SRC = fs.readFileSync(path.join(root, 'worker/index.js'), 'utf8');
const SITE_PAGES_SRC = fs.readFileSync(path.join(root, 'worker/site-pages.js'), 'utf8');

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// ── fixtures: stored day snapshots in the compact shape makeSnapshot writes ──
const row = (slug, { v = null, o = null, a = null, d = null, p = null, x = null, f = 0 } = {}) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x, f,
});
const snap = (day, rows, extra = {}) => ({ day, fetched_at: `${day}T05:00:00.000Z`, rows, ...extra });

const DAYS = ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'];
const rowForDay = (day) => {
  const rows = [];
  // gemini-3-8-flash: Venice cheapest on 12-28 (blend 3.2 vs 3.3), above on 12-29..01-02 (4.0 vs 3.3)
  rows.push(day === '2026-12-28'
    ? row('gemini-3-8-flash', { v: [1.6, 8], o: [1.65, 8.25] })
    : row('gemini-3-8-flash', { v: [2, 10], o: [1.65, 8.25] }));
  // qwen-4-35b-a3b: Venice cheapest on 12-30 (0.45 vs deepinfra 0.6) even though an AntSeed ask
  // (a) and a Surplus spot ask (x) are far cheaper — both excluded; above on 12-31..01-02 (0.75 vs 0.6)
  rows.push(day <= '2026-12-30'
    ? row('qwen-4-35b-a3b', { v: [0.3, 0.9], d: [0.4, 1.2], a: [0.1, 0.2], x: [0.05, 0.1] })
    : row('qwen-4-35b-a3b', { v: [0.5, 1.5], d: [0.4, 1.2], a: [0.1, 0.2], x: [0.05, 0.1] }));
  // blend-model: present only 01-01 and 01-02. On input alone Venice (1 vs 1.2) would be cheaper,
  // but the blend makes OpenRouter cheaper on 01-02: venice 0.75*1 + 0.25*5 = 2.0 vs 0.75*1.2 + 0.25*4 = 1.9
  if (day === '2027-01-01') rows.push(row('blend-model', { v: [1, 3], o: [1.2, 4] }));
  if (day === '2027-01-02') rows.push(row('blend-model', { v: [1, 5], o: [1.2, 4] }));
  // above-edge: above on 01-02 by 0.2% (1.002 vs 1.0) — more than the 0.1% tolerance
  if (day === '2027-01-01') rows.push(row('above-edge', { v: [1, 1], o: [1.1, 1.1] }));
  if (day === '2027-01-02') rows.push(row('above-edge', { v: [1.002, 1.002], o: [1, 1] }));
  // within-tolerance: above on 01-02 by 0.04% (1.0004 vs 1.0) — inside the 0.1% tolerance, so it is
  // the cheapest, not above, and its streak is 0
  if (day === '2027-01-02') rows.push(row('within-tolerance', { v: [1.0004, 1.0004], o: [1, 1] }));
  // no-venice: priced on posted-list venues, but not on Venice, on the latest stored day
  if (day === '2027-01-02') rows.push(row('no-venice', { o: [1, 1], d: [1.5, 1.5] }));
  // surplus-cheaper: Surplus's posted list (p) is a venue — cheaper than Venice on 01-02 (0.9 vs 1.0);
  // Venice was cheapest on 01-01 (0.5 vs 0.9)
  if (day === '2027-01-01') rows.push(row('surplus-cheaper', { v: [0.5, 0.5], p: [0.9, 0.9] }));
  if (day === '2027-01-02') rows.push(row('surplus-cheaper', { v: [1, 1], p: [0.9, 0.9] }));
  // freebie: a free row (f = 1) — excluded entirely, never compared, never $0
  rows.push(row('freebie', { v: [0, 0], o: [0, 0], d: [0, 0], p: [0, 0], f: 1 }));
  // ask-only: priced only as an AntSeed ask and a Surplus spot ask — not a posted-list venue, excluded
  rows.push(row('ask-only', { a: [0.1, 0.2], x: [0.05, 0.1] }));
  return rows;
};
const SNAPS = DAYS.map((d) => snap(d, rowForDay(d)));
const bySlug = (payload, slug) => (payload.rows ?? []).find((r) => r.slug === slug);

// ── 1. argument parsing ──
await test('parsePremiumArgs: defaults (venice, 14 stored days, n 50); posted-list venues only; days clamped 2..90; n clamped 1..200; non-numbers are errors', () => {
  assert.deepEqual(PREMIUM_VENUES, ['venice', 'openrouter', 'deepinfra', 'surplus']);
  assert.equal(PREMIUM_DAYS_DEFAULT, 14);
  assert.equal(PREMIUM_DAYS_MIN, 2);
  assert.equal(PREMIUM_DAYS_MAX, 90);
  assert.equal(PREMIUM_N_DEFAULT, 50);
  assert.equal(PREMIUM_N_MAX, 200);
  assert.equal(PREMIUM_TOLERANCE, 0.001);
  assert.deepEqual(PREMIUM_BLEND_WEIGHTS, { input: 0.75, output: 0.25 });
  const d = parsePremiumArgs({});
  assert.equal(d.err, undefined);
  assert.equal(d.ok.venue, 'venice');
  assert.equal(d.ok.days, 14);
  assert.equal(d.ok.n, 50);
  assert.equal(d.ok.days_clamped, false);
  assert.equal(d.ok.n_clamped, false);
  assert.equal(parsePremiumArgs({ venue: 'OpenRouter' }).ok.venue, 'openrouter', 'venue is lowercased');
  assert.equal(parsePremiumArgs({ venue: 'deepinfra', days: '30', n: '10' }).ok.days, 30);
  assert.equal(parsePremiumArgs({ venue: 'surplus' }).ok.venue, 'surplus');
  // clamps, never errors
  assert.equal(parsePremiumArgs({ days: '1' }).ok.days, 2);
  assert.equal(parsePremiumArgs({ days: '999' }).ok.days, 90);
  assert.equal(parsePremiumArgs({ days: '999' }).ok.days_clamped, true);
  assert.equal(parsePremiumArgs({ n: '0' }).ok.n, 1);
  assert.equal(parsePremiumArgs({ n: '9999' }).ok.n, 200);
  assert.equal(parsePremiumArgs({ n: '9999' }).ok.n_clamped, true);
  // errors: AntSeed and the Surplus live spot ask are never compared; non-numbers are refused
  for (const bad of ['antseed', 'spot', 'surplus-spot', 'nope']) {
    const p = parsePremiumArgs({ venue: bad });
    assert.ok(p.err && /venue must be one of/.test(p.err), `venue=${bad} is refused`);
    assert.equal(p.extra.venues.includes('antseed'), false, 'antseed is never offered');
  }
  assert.ok(/days must be a number/.test(parsePremiumArgs({ days: 'abc' }).err));
  assert.ok(/n must be a number/.test(parsePremiumArgs({ n: 'abc' }).err));
});

// ── 2. the blend, the cheapest venue and the tolerance (pure) ──
await test('postedVenueBlends: blend = 0.75*input + 0.25*output on unrounded prices; free rows, the AntSeed ask (a) and the Surplus spot ask (x) are never read; a missing price is absent, never 0', () => {
  const r = row('m', { v: [1, 5], o: [1.2, 4], a: [0.01, 0.02], x: [0.005, 0.01], d: [0.5, null], p: [null, null] });
  const p = postedVenueBlends(r);
  assert.deepEqual(Object.keys(p).sort(), ['openrouter', 'venice'], 'only posted-list venues with BOTH sides priced');
  assert.equal(p.venice.blend, 2.0, '0.75*1 + 0.25*5 = 2.0');
  assert.equal(p.openrouter.blend, 1.9, '0.75*1.2 + 0.25*4 = 1.9');
  assert.equal('antseed' in p, false, 'the AntSeed ask is excluded');
  assert.equal('spot' in p, false, 'the Surplus live spot ask is excluded');
  assert.equal('deepinfra' in p, false, 'one missing side is not a price (never 0)');
  assert.equal('surplus' in p, false, 'the Surplus posted list is absent here, not 0');
  assert.deepEqual(postedVenueBlends(row('f', { v: [0, 0], o: [0, 0], f: 1 })), {}, 'a free row has no posted price');
  assert.deepEqual(postedVenueBlends(null), {});
  // unrounded: 0.75*0.14 + 0.25*0.28 = 0.175 (not rounded to cents)
  const u = postedVenueBlends(row('u', { v: [0.14, 0.28] }));
  assert.ok(Math.abs(u.venice.blend - 0.175) < 1e-12, 'unrounded 0.175');
  const ch = cheapestPosted(p);
  assert.equal(ch.venue, 'openrouter', 'the cheapest posted-list venue is the lowest blend');
  assert.equal(ch.blend, 1.9);
  assert.equal(cheapestPosted({}), null);
});

await test('isAboveCheapest: strictly more than 0.1% above the cheapest blend is above; within 0.1% (or equal) counts as the cheapest; a non-price is never above', () => {
  assert.equal(isAboveCheapest(1.002, 1.0), true, '0.2% above is above');
  assert.equal(isAboveCheapest(1.001, 1.0), false, 'exactly 0.1% is not above (needs > 0.1%)');
  assert.equal(isAboveCheapest(1.0004, 1.0), false, '0.04% above is inside the tolerance');
  assert.equal(isAboveCheapest(1.0, 1.0), false, 'a tie is the cheapest, not above');
  assert.equal(isAboveCheapest(0.9, 1.0), false, 'cheaper is not above');
  assert.equal(isAboveCheapest(null, 1.0), false);
  assert.equal(isAboveCheapest(1.002, null), false);
  assert.equal(isAboveCheapest(1.002, 0), false, 'a zero cheapest blend is not a price');
});

await test('premiumModelName + premiumRowOrder: the basket name when the slug is a basket model, else the slug; rows sort streak desc, then latest premium % desc (nulls last), then slug', () => {
  assert.equal(premiumModelName('qwen-4-35b-a3b'), 'qwen-4-35b-a3b');
  assert.equal(premiumModelName('gemini-4-carbon'), 'gemini-4-carbon');
  assert.equal(premiumModelName('some-unknown-slug'), 'some-unknown-slug');
  const rows = [
    { slug: 'b', streak_days: 1, latest_premium_pct: 5 },
    { slug: 'a', streak_days: 1, latest_premium_pct: 5 },
    { slug: 'c', streak_days: 3, latest_premium_pct: 0.1 },
    { slug: 'd', streak_days: 0, latest_premium_pct: null },
    { slug: 'e', streak_days: 1, latest_premium_pct: 12 },
    { slug: 'f', streak_days: 0, latest_premium_pct: 0.4 },
  ];
  const sorted = rows.slice().sort(premiumRowOrder).map((r) => r.slug);
  assert.deepEqual(sorted, ['c', 'e', 'a', 'b', 'f', 'd']);
});

// ── 3. the streak logic (pure) ──
await test('premiumStreaks: streaks count consecutive STORED days ending on the latest stored day; a cheapest day ends the streak; the window is the stored days as they are', () => {
  const out = premiumStreaks(SNAPS, {}, { origin: 'https://app-price-board.example', generatedAt: '2027-01-02T06:00:00.000Z' });
  assert.equal(out.error, undefined);
  assert.equal(out.version, '59.0.0');
  assert.equal(out.venue, 'venice');
  assert.equal(out.venue_label, 'Venice');
  assert.equal(out.days, 14);
  assert.equal(out.window.from_day, '2026-12-28');
  assert.equal(out.window.to_day, '2027-01-02');
  assert.equal(out.window.stored_days, 6);
  assert.deepEqual(out.window.days, DAYS);
  assert.equal(out.read_at, '2027-01-02T05:00:00.000Z');
  assert.equal(out.blend_note, PREMIUM_BLEND_NOTE);
  assert.equal(out.excluded_note, PREMIUM_EXCLUDED_NOTE);
  assert.equal(out.above_rule, PREMIUM_ABOVE_RULE);
  assert.ok(/0\.75/.test(out.blend_note) && /Surplus live spot/.test(out.excluded_note) && /AntSeed/.test(out.excluded_note));

  // gemini: 5 days in a row (12-29..01-02); 12-28 was a cheapest day and ended the streak
  const g = bySlug(out, 'gemini-3-8-flash');
  assert.equal(g.streak_days, 5);
  assert.equal(g.streak_start_day, '2026-12-29');
  assert.equal(g.latest_premium_pct, 21.2, '(4.0 / 3.3 - 1) x 100 = 21.2%');
  assert.equal(g.cheapest_venue_latest, 'openrouter');
  assert.deepEqual(g.venue_latest, { input: 2, output: 10, blend: 4 });
  assert.deepEqual(g.cheapest_latest, { venue: 'openrouter', input: 1.65, output: 8.25, blend: 3.3 });
  assert.equal(g.days_priced_in_window, 6);
  assert.equal(g.above_cheapest_latest, true);
  assert.equal(g.is_cheapest_latest, false);

  // qwen: 3 days (12-31..01-02); 12-30 was cheapest even though the excluded AntSeed ask and spot
  // ask were far cheaper that day
  const q = bySlug(out, 'qwen-4-35b-a3b');
  assert.equal(q.streak_days, 3);
  assert.equal(q.streak_start_day, '2026-12-31');
  assert.equal(q.latest_premium_pct, 25, '(0.75 / 0.6 - 1) x 100 = 25%');
  assert.equal(q.cheapest_venue_latest, 'deepinfra');
  assert.deepEqual(q.venue_latest, { input: 0.5, output: 1.5, blend: 0.75 });
  assert.deepEqual(q.cheapest_latest, { venue: 'deepinfra', input: 0.4, output: 1.2, blend: 0.6 });
  assert.equal(q.days_priced_in_window, 6);

  // the excluded rows are never in the comparison
  assert.equal(bySlug(out, 'freebie'), undefined, 'a free row is never compared');
  assert.equal(bySlug(out, 'ask-only'), undefined, 'an ask-only model is never compared');
  assert.equal(out.rows_total, 7);
  assert.equal(out.rows.length, 7);
  assert.equal(out.summary.models_compared_latest_day, 7);
  assert.equal(out.summary.venue_above_cheapest_count, 5);
  assert.equal(out.summary.venue_cheapest_count, 1);
  assert.equal(out.summary.venue_not_priced_count, 1);
  assert.equal(out.summary.venue_above_cheapest_share, 0.7143, '5 of 7');
  assert.equal(out.summary.venue_above_cheapest_share_pct, 71.4);
  assert.deepEqual(out.summary.longest_streak, { slug: 'gemini-3-8-flash', name: 'gemini-3-8-flash', streak_days: 5, streak_start_day: '2026-12-29' });
  assert.equal(out.summary.streaks_ge_2, 2);
  assert.equal(out.summary.streaks_ge_3, 2);
  assert.equal(out.summary.latest_day, '2027-01-02');
  assert.equal(out.source.fresh_read, false);
  assert.equal(out.snapshot.day, '2027-01-02');
  assert.equal(out.snapshot.read_at, '2027-01-02T05:00:00.000Z');
});

await test('premiumStreaks: the blend decides (not input alone), Surplus\'s posted list (p) is a venue, the 0.1% tolerance holds, and a model not priced on the venue is null never 0', () => {
  const out = premiumStreaks(SNAPS, {}, { origin: 'https://app-price-board.example', generatedAt: '2027-01-02T06:00:00.000Z' });
  // blend-model: Venice is cheaper on INPUT (1 < 1.2) but dearer on the blend (2.0 vs 1.9)
  const b = bySlug(out, 'blend-model');
  assert.equal(b.streak_days, 1, '01-02 is above; 01-01 was a cheapest day');
  assert.equal(b.streak_start_day, '2027-01-02');
  assert.equal(b.latest_premium_pct, 5.3, '(2.0 / 1.9 - 1) x 100 = 5.3%');
  assert.equal(b.cheapest_venue_latest, 'openrouter');
  assert.equal(b.days_priced_in_window, 2);

  // surplus-cheaper: the Surplus reference list (p) is the cheapest venue on the latest day
  const s = bySlug(out, 'surplus-cheaper');
  assert.equal(s.streak_days, 1);
  assert.equal(s.cheapest_venue_latest, 'surplus');
  assert.equal(s.latest_premium_pct, 11.1, '(1.0 / 0.9 - 1) x 100 = 11.1%');
  assert.deepEqual(s.cheapest_latest, { venue: 'surplus', input: 0.9, output: 0.9, blend: 0.9 });

  // above-edge: 0.2% above is above the 0.1% tolerance
  const ae = bySlug(out, 'above-edge');
  assert.equal(ae.streak_days, 1);
  assert.equal(ae.latest_premium_pct, 0.2);
  assert.equal(ae.above_cheapest_latest, true);
  // within-tolerance: 0.04% above counts as the cheapest, so its streak is 0
  const wt = bySlug(out, 'within-tolerance');
  assert.equal(wt.streak_days, 0);
  assert.equal(wt.streak_start_day, null);
  assert.equal(wt.is_cheapest_latest, true);
  assert.equal(wt.above_cheapest_latest, false);
  assert.equal(wt.latest_premium_pct, 0);

  // no-venice: not priced on Venice on the latest day -> nulls, never 0
  const nv = bySlug(out, 'no-venice');
  assert.equal(nv.streak_days, 0);
  assert.equal(nv.streak_start_day, null);
  assert.equal(nv.latest_premium_pct, null);
  assert.equal(nv.venue_latest, null);
  assert.equal(nv.cheapest_venue_latest, 'openrouter');
  assert.equal(nv.days_priced_in_window, 0);
  assert.equal(nv.above_cheapest_latest, false);
  assert.equal(nv.is_cheapest_latest, false);
});

await test('premiumStreaks: rows sort streak desc then latest premium % desc; a model that vanishes from the latest stored day is not a row', () => {
  const out = premiumStreaks(SNAPS, {}, { origin: 'https://app-price-board.example', generatedAt: '2027-01-02T06:00:00.000Z' });
  assert.deepEqual(out.rows.map((r) => r.slug), [
    'gemini-3-8-flash', // 5 days
    'qwen-4-35b-a3b', // 3 days
    'surplus-cheaper', // 1 day, +11.1%
    'blend-model', // 1 day, +5.3%
    'above-edge', // 1 day, +0.2%
    'within-tolerance', // 0 days, 0.0% (cheapest)
    'no-venice', // 0 days, not priced
  ]);
  for (let i = 1; i < out.rows.length; i++) {
    assert.ok(premiumRowOrder(out.rows[i - 1], out.rows[i]) <= 0, 'the order holds pairwise');
  }
  // a model priced only on earlier stored days (not on the latest day) is not in the comparison set
  const withGone = [...SNAPS.slice(0, 5), snap('2027-01-02', rowForDay('2027-01-02').filter((r) => r.s !== 'above-edge'))];
  const out2 = premiumStreaks(withGone, {});
  assert.equal(bySlug(out2, 'above-edge'), undefined);
  assert.equal(out2.summary.models_compared_latest_day, 6);
});

await test('premiumStreaks: a stored day where the venue is NOT priced ends the streak, and a missing CALENDAR day is never invented and never breaks it', () => {
  // stored days: 12-29, 12-30, 01-01, 01-02 (no snapshot stored for 12-31)
  const gapDays = ['2026-12-29', '2026-12-30', '2027-01-01', '2027-01-02'];
  const mk = (day) => snap(day, [
    // gap-streak: Venice above on every stored day -> streak 4 across the missing 12-31
    row('gap-streak', { v: [2, 2], o: [1, 1] }),
    // missing-day-break: no Venice price on the stored day 12-30 -> the streak ends there
    row('missing-day-break', day === '2026-12-30' ? { o: [1, 1] } : { v: [2, 2], o: [1, 1] }),
    // vanish-break: priced on Venice above on 12-29 and 12-30 only (absent from 01-01 on)
    ...(day <= '2026-12-30' ? [row('vanish-break', { v: [2, 2], o: [1, 1] })] : []),
  ]);
  const snaps = gapDays.map(mk);
  const out = premiumStreaks(snaps, {}, { origin: 'https://app-price-board.example', generatedAt: '2027-01-02T06:00:00.000Z' });
  assert.equal(out.error, undefined);
  assert.equal(out.window.stored_days, 4);
  assert.deepEqual(out.window.days, gapDays, 'the stored day list is used as it is: no 12-31 is invented');
  assert.equal(out.window.from_day, '2026-12-29');
  assert.equal(out.window.to_day, '2027-01-02');
  const g = bySlug(out, 'gap-streak');
  assert.equal(g.streak_days, 4, 'the missing calendar day 12-31 does not break the streak');
  assert.equal(g.streak_start_day, '2026-12-29');
  const m = bySlug(out, 'missing-day-break');
  assert.equal(m.streak_days, 2, 'the stored day without a Venice price ended the streak');
  assert.equal(m.streak_start_day, '2027-01-01');
  assert.equal(m.days_priced_in_window, 3);
  assert.equal(bySlug(out, 'vanish-break'), undefined, 'a model not priced on the latest stored day is not a row');
});

await test('premiumStreaks: ?venue= counts that venue\'s streak; ?days= narrows the window to the last N STORED days; ?n= limits the rows; no stored day is 503', () => {
  const or = premiumStreaks(SNAPS, { venue: 'openrouter' }, { origin: 'https://app-price-board.example', generatedAt: '2027-01-02T06:00:00.000Z' });
  assert.equal(or.error, undefined);
  assert.equal(or.venue, 'openrouter');
  assert.equal(or.venue_label, 'OpenRouter');
  // OpenRouter is the cheapest posted-list venue for gemini on the latest day -> not above, streak 0
  const og = bySlug(or, 'gemini-3-8-flash');
  assert.equal(og.streak_days, 0);
  assert.equal(og.is_cheapest_latest, true);
  assert.equal(og.latest_premium_pct, 0);
  // OpenRouter is not priced for qwen -> null, never 0
  const oq = bySlug(or, 'qwen-4-35b-a3b');
  assert.equal(oq.venue_latest, null);
  assert.equal(oq.latest_premium_pct, null);
  assert.equal(oq.streak_days, 0);
  assert.equal(or.summary.venue_above_cheapest_count, 0);

  // days=3: only 12-31, 01-01, 01-02 stored -> gemini's streak is capped at 3
  const d3 = premiumStreaks(SNAPS, { days: 3 }, { generatedAt: '2027-01-02T06:00:00.000Z' });
  assert.equal(d3.days, 3);
  assert.equal(d3.window.stored_days, 3);
  assert.equal(d3.window.from_day, '2026-12-31');
  assert.equal(bySlug(d3, 'gemini-3-8-flash').streak_days, 3);
  assert.equal(bySlug(d3, 'qwen-4-35b-a3b').streak_days, 3);
  assert.equal(d3.summary.longest_streak.streak_days, 3);
  assert.equal(d3.summary.streaks_ge_3, 2);

  // n=2: two rows returned, rows_total still 7
  const n2 = premiumStreaks(SNAPS, { n: 2 }, { generatedAt: '2027-01-02T06:00:00.000Z' });
  assert.equal(n2.rows.length, 2);
  assert.equal(n2.rows_total, 7);
  assert.equal(n2.rows_returned, 2);
  assert.equal(n2.n, 2);
  assert.deepEqual(n2.rows.map((r) => r.slug), ['gemini-3-8-flash', 'qwen-4-35b-a3b']);

  // bad venue is 400, no snapshot is 503 — never zeros
  const bad = premiumStreaks(SNAPS, { venue: 'antseed' });
  assert.equal(bad.status, 400);
  assert.ok(/venue must be one of/.test(bad.error));
  const none = premiumStreaks([], {});
  assert.equal(none.status, 503);
  assert.ok(/no snapshot/i.test(none.error));
  const empty = premiumStreaks([], {}, { origin: 'https://app-price-board.example' });
  assert.equal(empty.status, 503);
});

await test('premiumStreaks: every row carries the documented keys; payload carries version, generated_at, venue, days, window, summary, blend_note, excluded_note', () => {
  const out = premiumStreaks(SNAPS, {}, { origin: 'https://app-price-board.example', generatedAt: '2027-01-02T06:00:00.000Z' });
  for (const k of ['version', 'generated_at', 'venue', 'days', 'window', 'summary', 'rows', 'rows_total', 'blend_note', 'excluded_note', 'above_rule', 'pricing_rule', 'snapshot', 'read_at', 'source', 'api_url', 'page_url', 'note']) {
    assert.ok(k in out, `payload.${k}`);
  }
  assert.equal(out.generated_at, '2027-01-02T06:00:00.000Z');
  for (const k of ['models_compared_latest_day', 'venue_cheapest_count', 'venue_above_cheapest_count', 'venue_above_cheapest_share', 'longest_streak', 'streaks_ge_2', 'streaks_ge_3']) {
    assert.ok(k in out.summary, `summary.${k}`);
  }
  for (const r of out.rows) {
    for (const k of ['slug', 'name', 'streak_days', 'streak_start_day', 'latest_premium_pct', 'cheapest_venue_latest', 'venue_latest', 'cheapest_latest', 'days_priced_in_window']) {
      assert.ok(k in r, `row.${k} on ${r.slug}`);
    }
    if (r.venue_latest !== null) {
      assert.deepEqual(Object.keys(r.venue_latest), ['input', 'output', 'blend']);
    }
    if (r.cheapest_latest !== null) {
      assert.deepEqual(Object.keys(r.cheapest_latest), ['venue', 'input', 'output', 'blend']);
    }
  }
  assert.equal(out.pricing_rule.kind, 'posted_list');
  assert.deepEqual(out.pricing_rule.venues, ['venice', 'openrouter', 'deepinfra', 'surplus']);
  assert.ok(/api\/premium/.test(out.api_url));
  assert.ok(/\/premium/.test(out.page_url));
});

// ── 4. the page (pure render) ──
await test('premiumPageHtml: one-line summary naming the venue, the counts and the longest streak; a table in style="overflow-x:auto" with /m/<slug> links; the method note; links to /api/premium, /api-docs and /', () => {
  const out = premiumStreaks(SNAPS, {}, { origin: 'https://app-price-board.example', generatedAt: '2027-01-02T06:00:00.000Z' });
  const html = premiumPageHtml({ payload: out, origin: 'https://app-price-board.example', fetchedAt: '2027-01-02T06:00:00.000Z' });
  assert.ok(html.startsWith('<!doctype html>'));
  for (const s of [
    'name="viewport"', 'id="premium-summary"', 'id="premium-oneline"', 'id="premium-table"', 'id="premium-method"',
    'style="overflow-x:auto"', 'href="/m/gemini-3-8-flash"', 'href="/m/qwen-4-35b-a3b"',
    'Venice is above the cheapest posted list on 5 of 7 models (71.4%)', 'longest current streak: gemini-3-8-flash',
    '5 stored days above the cheapest, since 2026-12-29', 'href="/api/premium', 'href="/api-docs"', 'href="/"',
    '0.75 x input + 0.25 x output', 'Surplus live spot asks', 'AntSeed seller asks', 'not priced',
  ]) assert.ok(html.includes(s), `the page has ${s}`);
  assert.equal(/\bfetch\s*\(/.test(html), false, 'server-rendered, no fetch');
  assert.equal(/<script/.test(html), false, 'no script at all');
  // the empty state: a payload with no above row says so instead of inventing a streak
  const noneAbove = premiumStreaks(SNAPS, { venue: 'openrouter' }, { origin: 'https://app-price-board.example', generatedAt: '2027-01-02T06:00:00.000Z' });
  const html2 = premiumPageHtml({ payload: noneAbove, origin: 'https://app-price-board.example', fetchedAt: '2027-01-02T06:00:00.000Z' });
  assert.ok(html2.includes('OpenRouter is above the cheapest posted list on 0 of 7 models'));
  assert.ok(html2.includes('longest current streak is 0 stored days'));
  // the error state is honest, never zeros
  const errHtml = premiumPageHtml({ payload: null, error: { error: 'no snapshot: the stored snapshots could not be read from D1', status: 503 }, origin: 'https://app-price-board.example' });
  assert.ok(errHtml.includes('The premium streak is unavailable right now'));
  assert.ok(errHtml.includes('id="premium-summary"'));
});

// ── 5. the worker routes ──
const ORIGIN = 'https://app-price-board.example';
stubFetch();
const worker = (await import('../worker/index.js?t=v52')).default;
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };

/** A D1 stub: the snapshots table (with hang / reject switches) and the v50 route_payload_cache. */
function makeD1({ snaps = SNAPS, hangSnapshots = false, rejectSnapshots = false } = {}) {
  const rows = new Map(snaps.map((s) => [s.day, { day: s.day, json: JSON.stringify(s), created_at: s.fetched_at }]));
  const cache = new Map(); // `${route}|${key}` -> { read_at, cached_at, payload }
  const state = { hangSnapshots, rejectSnapshots, ddl: [], reads: 0, writes: 0 };
  const never = () => new Promise(() => {});
  const stmt = (sql) => {
    let args = [];
    const s = {
      bind(...a) { args = a; return s; },
      async first() {
        if (/SELECT json FROM snapshots WHERE day = \?/.test(sql)) {
          if (state.rejectSnapshots) throw new Error('SQLITE_ERROR: snapshots table locked on db-internal.example');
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
          if (state.hangSnapshots) return never();
          if (state.rejectSnapshots) throw new Error('D1_ERROR: snapshot read refused at https://db-internal.example/path?token=abc');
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
  const t0 = Date.now();
  const res = await worker.fetch(new Request(ORIGIN + p), e, ctx);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html */ }
  return {
    status: res.status, ct: res.headers.get('content-type') ?? '', cc: res.headers.get('cache-control') ?? '',
    cors: res.headers.get('access-control-allow-origin') ?? '', text, body, ms: Date.now() - t0, res,
  };
};

await test('worker: GET /api/premium answers the v52 payload from the stored snapshots, CORS *, and makes no upstream source call', async () => {
  const db = makeD1();
  const r = await get('/api/premium', { DB: db });
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'));
  assert.equal(r.cors, '*');
  assert.equal(r.body.version, '59.0.0');
  assert.equal(r.body.venue, 'venice');
  assert.equal(r.body.days, 14);
  assert.equal(r.body.window.to_day, '2027-01-02');
  assert.equal(r.body.window.stored_days, 6);
  assert.equal(r.body.summary.models_compared_latest_day, 7);
  assert.equal(r.body.summary.venue_above_cheapest_count, 5);
  assert.equal(r.body.summary.longest_streak.slug, 'gemini-3-8-flash');
  assert.equal(r.body.rows[0].streak_days, 5);
  assert.equal(r.body.rows_total, 7);
  assert.ok(typeof r.body.fetched_at === 'string' && r.body.fetched_at.length >= 20);
  assert.ok(typeof r.body.blend_note === 'string' && typeof r.body.excluded_note === 'string');
  assert.equal(r.body.n, 50);
  // ?venue=openrouter answers that venue
  const or = await get('/api/premium?venue=openrouter', { DB: db });
  assert.equal(or.status, 200);
  assert.equal(or.body.venue, 'openrouter');
  assert.equal(or.body.venue_label, 'OpenRouter');
  // ?n= clamps, ?days= clamps
  const n3 = await get('/api/premium?n=3', { DB: db });
  assert.equal(n3.status, 200);
  assert.equal(n3.body.rows.length, 3);
  assert.equal(n3.body.rows_total, 7);
  const big = await get('/api/premium?n=99999', { DB: db });
  assert.equal(big.status, 200);
  assert.equal(big.body.n, 200);
  assert.equal(big.body.n_clamped, true);
  const d2 = await get('/api/premium?days=1', { DB: db });
  assert.equal(d2.status, 200);
  assert.equal(d2.body.days, 2);
  assert.equal(d2.body.window.stored_days, 2);
  // ?fresh=1 bypasses the cache and still answers the payload
  const fresh = await get('/api/premium?fresh=1', { DB: db });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body.venue, 'venice');
  assert.equal(fresh.body.rows[0].slug, 'gemini-3-8-flash');
});

await test('worker: GET /api/premium refuses a bad venue (400, AntSeed and spot never compared), a bad n or days (400), and answers 503 with no stored snapshot — never zeros', async () => {
  const db = makeD1();
  for (const v of ['antseed', 'spot', 'nope']) {
    const r = await get(`/api/premium?venue=${v}`, { DB: db });
    assert.equal(r.status, 400, `venue=${v}`);
    assert.equal(r.body.unavailable, true);
    assert.ok(/venue must be one of/.test(r.body.error));
    assert.equal(r.body.rows, undefined, 'no rows on an error');
  }
  const bn = await get('/api/premium?n=abc', { DB: db });
  assert.equal(bn.status, 400);
  assert.ok(/n must be a number/.test(bn.body.error));
  const bd = await get('/api/premium?days=abc', { DB: db });
  assert.equal(bd.status, 400);
  assert.ok(/days must be a number/.test(bd.body.error));
  const empty = await get('/api/premium?fresh=1', { DB: makeD1({ snaps: [] }) });
  assert.equal(empty.status, 503);
  assert.equal(empty.body.unavailable, true);
  assert.ok(/no snapshot/i.test(empty.body.error));
  assert.equal(empty.body.rows, undefined);
});

await test('worker: GET /api/premium with a rejected D1 read is 503 (never a 500), and with a cached healthy answer it serves that copy stale:true with its original read_at', async () => {
  const db = makeD1();
  const first = await get('/api/premium?fresh=1', { DB: db });
  assert.equal(first.status, 200);
  db.state.rejectSnapshots = true;
  // ?fresh=1 skips the isolate cache, so the read really fails and the D1 cached copy is served
  const stale = await get('/api/premium?fresh=1', { DB: db });
  assert.equal(stale.status, 200);
  assert.equal(stale.cc, 'no-store');
  assert.equal(stale.body.stale, true);
  assert.equal(stale.body.read_at, first.body.read_at, 'the ORIGINAL read time of the cached copy (its stored snapshot read time)');
  const { stale: _s, ...rest } = stale.body;
  assert.deepEqual(rest, first.body, 'every other number is the cached healthy payload, unchanged');
  // with no cached copy at all, a rejected read is the honest 503
  const db2 = makeD1();
  db2.state.rejectSnapshots = true;
  const r = await get('/api/premium?fresh=1', { DB: db2 });
  assert.equal(r.status, 503);
  assert.equal(r.body.unavailable, true);
  assert.ok(/no snapshot/i.test(r.body.error));
  assert.ok(!JSON.stringify(r.body).includes('db-internal'), 'no raw upstream text in the body');
  assert.ok(!JSON.stringify(r.body).includes('token'), 'no raw upstream text in the body');
});

await test('worker: GET /api/premium with a HANGING snapshots read answers inside ~4s with HTTP 200 { ok:false, unavailable:true, error:"timeout", read_at:null } — never a hang, never a 500', async () => {
  const db = makeD1({ hangSnapshots: true });
  const r = await get('/api/premium?fresh=1', { DB: db });
  assert.ok(r.ms < 5500, `answered inside the ~4s read bound + the budget (took ${r.ms}ms)`);
  assert.ok(r.ms >= 3800, `it really waited out the ~4s bound (took ${r.ms}ms)`);
  assert.equal(r.status, 200, 'HTTP 200, never 500/503 for a hung read');
  assert.equal(r.cc, 'no-store');
  assert.equal(r.body.ok, false);
  assert.equal(r.body.unavailable, true);
  assert.equal(r.body.error, 'timeout');
  assert.equal(r.body.read_at, null, 'nothing was read, so read_at is null');
  assert.equal(r.body.source, GUARD_SOURCE);
  assert.equal(r.body.venue, 'venice');
  assert.equal(r.body.rows, undefined, 'never a payload of zeros');
});

await test('worker: GET /premium renders the mobile-first page from the stored snapshots (overflow-x:auto table, /m/<slug> links, method note, /api/premium + /api-docs + / links), ?venue= works, and a bad venue still renders the honest unavailable state', async () => {
  const db = makeD1();
  const r = await get('/premium', { DB: db });
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('text/html'));
  for (const s of [
    'name="viewport"', 'id="premium-summary"', 'id="premium-oneline"', 'id="premium-table"', 'id="premium-method"',
    'style="overflow-x:auto"', 'href="/m/gemini-3-8-flash"', 'href="/api/premium', 'href="/api-docs"', 'href="/"',
    '0.75 x input + 0.25 x output', 'Surplus live spot asks', 'AntSeed seller asks',
    'Venice is above the cheapest posted list on 5 of 7 models', 'longest current streak: gemini-3-8-flash',
  ]) assert.ok(r.text.includes(s), `the page has ${s}`);
  assert.equal(/\bfetch\s*\(/.test(r.text), false, 'no fetch');
  assert.equal(/<script/.test(r.text), false, 'no script');
  const or = await get('/premium?venue=openrouter', { DB: db });
  assert.equal(or.status, 200);
  assert.ok(or.text.includes('OpenRouter is above the cheapest posted list'));
  const bad = await get('/premium?venue=antseed', { DB: db });
  assert.equal(bad.status, 200);
  assert.ok(bad.text.includes('The premium streak is unavailable right now'));
  const empty = await get('/premium?fresh=1', { DB: makeD1({ snaps: [] }) });
  assert.equal(empty.status, 200);
  assert.ok(empty.text.includes('The premium streak is unavailable right now'));
});

// ── 6. MCP ──
await test('MCP: tools/list lists premium_streak (13 tools) with venue enum, days default 14 and n default 50; tools/call answers the v52 payload; a bad venue is a tool error', async () => {
  assert.equal(MCP_TOOL_NAMES.length, 13);
  assert.equal(MCP_TOOLS.length, 13);
  const tool = MCP_TOOLS.find((t) => t.name === 'premium_streak');
  assert.ok(tool, 'premium_streak is listed');
  assert.deepEqual(tool.inputSchema.properties.venue.enum, ['venice', 'openrouter', 'deepinfra', 'surplus']);
  assert.equal(tool.inputSchema.properties.venue.default, 'venice');
  assert.equal(tool.inputSchema.properties.days.default, 14);
  assert.equal(tool.inputSchema.properties.days.minimum, 2);
  assert.equal(tool.inputSchema.properties.days.maximum, 90);
  assert.equal(tool.inputSchema.properties.n.default, 50);
  assert.equal(tool.inputSchema.properties.n.minimum, 1);
  assert.equal(tool.inputSchema.properties.n.maximum, 200);
  assert.ok(/premium streak/i.test(tool.description) && /0\.75/.test(tool.description) && /never 0/.test(tool.description));
  assert.ok(MCP_TOOL_NAMES.includes('price_history') && MCP_TOOL_NAMES.includes('venue_spread') && MCP_TOOL_NAMES.includes('cleared_volume'), 'the older tools were not renamed');

  const db = fakeD1();
  for (const s of SNAPS) db.rows.set(s.day, { day: s.day, json: JSON.stringify(s), created_at: s.fetched_at });
  const env = { DB: db };
  const mcpPost = async (body) => {
    const res = await worker.fetch(new Request(ORIGIN + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), env, ctx);
    return { status: res.status, json: await res.json() };
  };
  const list = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(list.json.result.tools.length, 13);
  const names = list.json.result.tools.map((t) => t.name);
  assert.ok(names.includes('premium_streak'));

  const call = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'premium_streak', arguments: { venue: 'venice', n: 3 } } });
  const payload = JSON.parse(call.json.result.content[0].text);
  assert.equal(payload.version, '59.0.0');
  assert.equal(payload.venue, 'venice');
  assert.equal(payload.rows.length, 3);
  assert.equal(payload.rows_total, 7);
  assert.equal(payload.rows[0].slug, 'gemini-3-8-flash');
  assert.equal(payload.rows[0].streak_days, 5);
  assert.equal(payload.summary.longest_streak.slug, 'gemini-3-8-flash');
  assert.equal(payload.window.to_day, '2027-01-02');
  assert.equal(call.json.result.isError === true, false);

  const or = await mcpPost({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'premium_streak', arguments: { venue: 'openrouter', days: 3 } } });
  const pOr = JSON.parse(or.json.result.content[0].text);
  assert.equal(pOr.venue, 'openrouter');
  assert.equal(pOr.days, 3);
  assert.equal(pOr.window.from_day, '2026-12-31');

  const bad = await mcpPost({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'premium_streak', arguments: { venue: 'antseed' } } });
  assert.equal(bad.json.result.isError, true, 'AntSeed is refused as a venue');
  const badText = bad.json.result.content.map((c) => c.text).join(' ');
  assert.ok(/venue must be one of/.test(badText), badText);
  assert.ok(!badText.includes('streak_days'), 'never a payload on an error');
});

// ── 7. docs wiring ──
await test('docs wiring: version 59.0.0 in package.json / BOARD_VERSION / the registry manifest / the server card; llms.txt, /api-docs and the endpoint list name /api/premium and /premium', () => {
  assert.equal(PKG.version, '59.0.0');
  assert.equal(BOARD_VERSION, '59.0.0');
  assert.equal(PREMIUM_VERSION, '59.0.0');
  assert.equal(REGISTRY_SERVER_JSON.version, '59.0.0');
  assert.equal(mcpServerCardV1('https://app-runway.automato.workers.dev').version, '59.0.0');
  const llms = llmsTxt({ origin: 'https://app-runway.automato.workers.dev', fetchedAt: '2027-01-02T06:00:00.000Z' });
  assert.ok(llms.includes('/api/premium'), 'llms.txt names /api/premium');
  assert.ok(llms.includes('/premium'), 'llms.txt names /premium');
  assert.ok(llms.includes('premium_streak'), 'llms.txt names the MCP tool premium_streak');
  assert.ok(llms.includes('v52'), 'llms.txt carries the v52 bullet');
  assert.ok(llms.includes('0.75 x input + 0.25 x output'), 'llms.txt states the blend');
  assert.ok(SITE_PAGES_SRC.includes('GET /api/premium'), '/api-docs lists GET /api/premium');
  assert.ok(SITE_PAGES_SRC.includes('GET /premium'), '/api-docs lists GET /premium');
  assert.ok(SITE_PAGES_SRC.includes('premium_streak'), '/api-docs names the MCP tool');
  assert.ok(SITE_PAGES_SRC.includes('with 13 tools'), '/api-docs says 13 tools');
  assert.ok(WORKER_SRC.includes("if (p === '/api/premium' || p === '/api/premium/')"), 'the /api/premium route is wired');
  assert.ok(WORKER_SRC.includes("if (p === '/premium' || p === '/premium/')"), 'the /premium page route is wired');
  assert.ok(WORKER_SRC.includes("'/api/premium?venue=&days=&n=', '/premium'"), 'the endpoint list names /api/premium and /premium');
  assert.ok(WORKER_SRC.includes('premium_streak: mcpToolPremiumStreak'), 'the MCP runner is wired');
});

console.log(`\nv52: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
