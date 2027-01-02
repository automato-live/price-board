// v49: never present a cheapest-venue claim that rests on a stale (carried) venue price without
// saying so (task t207, on top of v48's coverage.venues_stale).
//
// What v49 adds (all additive — the v39 both-days rule, v45 venues_lost and v48 read metadata are
// untouched):
//   (1) /api/finding: pick_venue_stale (boolean) and pick_stale {venue, label, read_date, age_days}
//       when the pick's cheapest venue (cheapest / cheapest_including_asks, tied venues and the
//       posted-list claim included) is in coverage.venues_stale, plus the reason code
//       pick_venue_price_carried in reasons_detail. A fresh pick venue has pick_venue_stale false
//       and pick_stale null;
//   (2) the /finding page prints one line id="pick-stale" naming the venue and the date its price
//       was read (or that the pick's cheapest venue was read fresh / there was no pick);
//   (3) /api/daily-brief: the auto-post caption (post.text) appends " (Venue price as of <date>)"
//       ONLY when the pick venue is stale; otherwise the caption text is unchanged. post also
//       carries pick_venue_stale and pick_stale;
//   (4) version / docs / llms.txt / MCP wiring move to 50.0.0. No new endpoints, no new pages.

import assert from 'node:assert/strict';
import {
  FINDING_REASONS, FINDING_PICK_STALE_REASON, dailyFinding, findingPageHtml,
} from '../worker/finding.js';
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

// Same basket as v48: deepseek-v4-flash-0731 has DeepInfra as its cheapest posted list (0.098).
const BASE_ROWS = [
  row('deepseek-v4-flash-0731', [0.14, 0.28], [0.14, 0.28], [0.12, 0.24], [0.098, 0.39], [0.11, 0.48]),
  row('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.1, 0.4], [0.2, 0.8], [0.13, 0.52]),
  row('gemini-4-carbon', [1.25, 5], [1.25, 5], [1.1, 4.4], [0.98, 3.9], [0.98, 4.8]),
];
const meta = () => ({ counts: counts(), antseed: { sellers: 5, settled_24h_usd: 10 }, surplus: { spot_ok: true, markets: 10 } });

const prevFresh = () => snap('2026-12-31', BASE_ROWS, { ...meta(), venue_reads: readsFor('2026-12-31') });

// A genuine both-day move on FRESH venues: Venice cuts deepseek to 0.09, so Venice becomes the
// cheapest venue for the pick — and its read is fresh for 01-01.
const curFreshMoved = () => snap('2027-01-01', BASE_ROWS.map((r) => (r.s === 'deepseek-v4-flash-0731' ? { ...r, v: [0.09, 0.28] } : r)), {
  ...meta(), venue_reads: readsFor('2027-01-01'),
});
// A genuine both-day move on a STALE venue: DeepInfra (carried from its 12-31 read) cuts deepseek
// from 0.098 to 0.05, so the pick's cheapest venue is DeepInfra — whose price was read on 12-31.
const curStaleMoved = () => snap('2027-01-01', BASE_ROWS.map((r) => (r.s === 'deepseek-v4-flash-0731' ? { ...r, d: [0.05, 0.39] } : r)), {
  ...meta(),
  venue_reads: readsFor('2027-01-01', {
    deepinfra: readEntry('2026-12-31', { carried: true, carried_from_day: '2026-12-31', last_fresh_day: '2026-12-31' }),
  }),
});

const ORIGIN = 'https://app-price-board.example';
const calls = stubFetch();
const worker = (await import('../worker/index.js?t=v49')).default;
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
const envFresh = { DB: seedDb([prevFresh(), curFreshMoved()]) };
const envStale = { DB: seedDb([prevFresh(), curStaleMoved()]) };

// ── 1. fresh pick venue: flag false, no reason code, caption unchanged, /finding line says fresh ──
await test('dailyFinding (v49): a fresh pick venue has pick_venue_stale false, pick_stale null, empty reasons_detail; the /finding line id="pick-stale" says the cheapest venue was read fresh', () => {
  const prev = prevFresh();
  const cur = curFreshMoved();
  const f = dailyFinding([prev, cur], { origin: 'https://x.example' });
  assert.equal(f.pick?.slug, 'deepseek-v4-flash-0731', 'a genuine both-day move on Venice is picked');
  assert.equal(f.cheapest?.venue, 'venice');
  assert.equal(f.change?.moved_venue?.venue, 'venice');
  assert.equal(f.coverage.venues_stale.count, 0);
  assert.equal(f.pick_venue_stale, false);
  assert.equal(f.pick_stale, null);
  assert.deepEqual(f.reasons_detail, []);
  assert.equal(FINDING_PICK_STALE_REASON, 'pick_venue_price_carried');
  assert.ok(typeof FINDING_REASONS.pick_venue_price_carried === 'string' && FINDING_REASONS.pick_venue_price_carried.includes('priced_but_stale'));
  const html = findingPageHtml({ f, origin: 'https://x.example' });
  assert.ok(html.includes('id="pick-stale"'), 'the line is on the page');
  assert.ok(html.includes('was read fresh for 2027-01-01'), 'it says the pick venue was read fresh');
  assert.ok(!html.includes('pick venue price carried'), 'no carried warning on a fresh pick venue');
});

// ── 2. stale pick venue: flag + block + reason code + /finding line naming venue and read date ──
await test('dailyFinding (v49): when the pick\'s cheapest venue is priced_but_stale, pick_venue_stale is true, pick_stale names the venue with the date its price was read, reasons_detail carries pick_venue_price_carried, and /finding prints id="pick-stale" naming both', () => {
  const prev = prevFresh();
  const cur = curStaleMoved();
  const f = dailyFinding([prev, cur], { origin: 'https://x.example' });
  assert.equal(f.pick?.slug, 'deepseek-v4-flash-0731');
  assert.equal(f.cheapest?.venue, 'deepinfra');
  assert.equal(f.cheapest_including_asks?.venue, 'deepinfra');
  assert.equal(f.coverage.venues_stale.count, 1);
  assert.deepEqual(f.coverage.venues_stale.venues, ['deepinfra']);
  assert.equal(f.pick_venue_stale, true);
  assert.deepEqual(f.pick_stale, { venue: 'deepinfra', label: 'DeepInfra', read_date: '2026-12-31', age_days: 1 });
  assert.deepEqual(f.reasons_detail, [{ code: 'pick_venue_price_carried', meaning: FINDING_REASONS.pick_venue_price_carried }]);
  const html = findingPageHtml({ f, origin: 'https://x.example' });
  assert.ok(html.includes('id="pick-stale"'));
  const line = html.slice(html.indexOf('id="pick-stale"') - 40, html.indexOf('id="pick-stale"') + 700);
  assert.ok(line.includes('DeepInfra'), 'names the venue');
  assert.ok(line.includes('2026-12-31'), 'names the date its price was read');
  assert.ok(line.includes('pick_venue_price_carried'), 'names the reason code');
  assert.ok(html.includes('id="venues-stale"'), 'the v48 venues-stale line is still there');
});

await test('dailyFinding (v49): a stale venue that is NOT the pick\'s cheapest venue (or tied at the cheapest) does not flag the pick; a pick tied at the cheapest with a stale venue IS flagged', () => {
  // DeepInfra is stale but a fresh Venice cut to 0.09 is cheaper: the pick's cheapest venue is fresh
  const prev = prevFresh();
  const curStaleNotCheapest = snap('2027-01-01', BASE_ROWS.map((r) => (r.s === 'deepseek-v4-flash-0731' ? { ...r, v: [0.09, 0.28] } : r)), {
    ...meta(),
    venue_reads: readsFor('2027-01-01', {
      deepinfra: readEntry('2026-12-31', { carried: true, carried_from_day: '2026-12-31', last_fresh_day: '2026-12-31' }),
    }),
  });
  const f = dailyFinding([prev, curStaleNotCheapest], { origin: 'https://x.example' });
  assert.equal(f.pick?.slug, 'deepseek-v4-flash-0731');
  assert.equal(f.cheapest?.venue, 'venice', 'Venice at 0.09 is cheaper than the stale DeepInfra at 0.098');
  assert.equal(f.coverage.venues_stale.count, 1);
  assert.equal(f.pick_venue_stale, false);
  assert.equal(f.pick_stale, null);
  assert.deepEqual(f.reasons_detail, []);
  // now a TIE at the cheapest: fresh Venice cuts to 0.05 and ties the stale DeepInfra at 0.05 (the
  // cheapest posted-list price moved 0.098 -> 0.05, so the model is picked and Venice is named
  // first in board order) — the cheapest claim still includes the stale tied venue
  const curTie = snap('2027-01-01', BASE_ROWS.map((r) => (r.s === 'deepseek-v4-flash-0731' ? { ...r, v: [0.05, 0.28], d: [0.05, 0.39] } : r)), {
    ...meta(),
    venue_reads: readsFor('2027-01-01', {
      deepinfra: readEntry('2026-12-31', { carried: true, carried_from_day: '2026-12-31', last_fresh_day: '2026-12-31' }),
    }),
  });
  const ft = dailyFinding([prev, curTie], { origin: 'https://x.example' });
  assert.equal(ft.pick?.slug, 'deepseek-v4-flash-0731');
  assert.equal(ft.cheapest?.venue, 'venice', 'Venice first in board order');
  assert.equal(ft.cheapest?.tied, true);
  assert.ok(ft.cheapest.tied_with.includes('deepinfra'));
  assert.equal(ft.pick_venue_stale, true, 'the tied stale venue is part of the cheapest-venue claim');
  assert.equal(ft.pick_stale?.venue, 'deepinfra');
  assert.equal(ft.pick_stale?.read_date, '2026-12-31');
  assert.equal(ft.reasons_detail[0]?.code, 'pick_venue_price_carried');
});

await test('findingPageHtml (v49): with no pick the id="pick-stale" line says no cheapest-venue claim rests on a carried price (never a warning)', () => {
  const prev = prevFresh();
  const curNoMove = snap('2027-01-01', BASE_ROWS, {
    ...meta(),
    venue_reads: readsFor('2027-01-01', {
      deepinfra: readEntry('2026-12-31', { carried: true, carried_from_day: '2026-12-31', last_fresh_day: '2026-12-31' }),
    }),
  });
  const f = dailyFinding([prev, curNoMove], { origin: 'https://x.example' });
  // v56: with no change pick the quiet-day fallback names the widest both-day posted-list gap —
  // and it prefers a FRESH read: gemini-4-carbon's gap is wider (27.6%) but its cheapest venue is
  // the carried DeepInfra, so the fresh gpt-4o-mini gap (15.4%, cheapest Surplus) is named instead
  // and pick_venue_stale stays false (no carried-price claim)
  assert.equal(f.pick_kind, 'quiet_day_spread');
  assert.equal(f.change, null);
  assert.equal(f.pick.slug, 'gpt-4o-mini');
  assert.equal(f.cheapest_posted_list.venue, 'surplus');
  assert.equal(f.quiet_day.fresh, true);
  assert.equal(f.pick_venue_stale, false);
  assert.equal(f.pick_stale, null);
  assert.ok(!f.reasons_detail.some((r) => r.code === 'pick_venue_price_carried'), 'a fresh quiet-day cheapest venue carries no pick_venue_price_carried code');
  assert.ok(f.reasons_detail.some((r) => r.code === 'stale_venue_carried_rows'));
  assert.ok(f.reasons.includes('quiet_day_fallback'), JSON.stringify(f.reasons));
  const html = findingPageHtml({ f, origin: 'https://x.example' });
  assert.ok(html.includes('id="pick-stale"'));
  assert.ok(!html.includes('pick venue price carried'), 'the page says no cheapest-venue claim rests on a carried price');
  assert.equal(html.includes('No pick on'), false, 'a quiet day is not a no-pick page');
});

// ── 3. worker routes: /api/finding and /api/daily-brief ──
await test('worker (v49): GET /api/finding carries pick_venue_stale + pick_stale + the reason code when the pick venue is stale; /finding shows id="pick-stale" naming the venue and read date — no upstream call', async () => {
  const before = calls.length;
  const r = await get('/api/finding', {}, envStale);
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'));
  assert.equal(calls.length, before, 'no upstream source call');
  assert.equal(r.body.pick?.slug, 'deepseek-v4-flash-0731');
  assert.equal(r.body.pick_venue_stale, true);
  assert.deepEqual(r.body.pick_stale, { venue: 'deepinfra', label: 'DeepInfra', read_date: '2026-12-31', age_days: 1 });
  assert.deepEqual(r.body.reasons_detail.map((x) => x.code), ['pick_venue_price_carried']);
  assert.equal(r.body.coverage.venues_stale.count, 1);
  const page = await get('/finding', {}, envStale);
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('id="pick-stale"'));
  assert.ok(page.text.includes('DeepInfra'));
  assert.ok(page.text.includes('2026-12-31'));
  // fresh pick venue
  const fresh = await get('/api/finding', {}, envFresh);
  assert.equal(fresh.body.pick_venue_stale, false);
  assert.equal(fresh.body.pick_stale, null);
  assert.deepEqual(fresh.body.reasons_detail, []);
  const pageFresh = await get('/finding', {}, envFresh);
  assert.ok(pageFresh.text.includes('was read fresh for 2027-01-01'));
});

await test('worker (v49) /api/daily-brief: with a fresh pick venue the auto-post caption is the brief text unchanged; with a stale pick venue the caption ends with " (Venue price as of <date>)" and post carries pick_venue_stale + pick_stale; checked stays true', async () => {
  const fresh = await get('/api/daily-brief?fresh=1', {}, envFresh);
  assert.equal(fresh.status, 200);
  assert.ok(fresh.body.post && typeof fresh.body.post.text === 'string');
  assert.equal(fresh.body.post.text, fresh.body.text, 'caption text unchanged when the pick venue is fresh');
  assert.ok(!fresh.body.post.text.includes('(Venue price as of'));
  assert.equal(fresh.body.post.pick_venue_stale, false);
  assert.equal(fresh.body.post.pick_stale, null);
  assert.equal(fresh.body.post.checked, true);
  assert.equal(fresh.body.post.text_chars, fresh.body.post.text.length);

  const stale = await get('/api/daily-brief?fresh=1', {}, envStale);
  assert.equal(stale.status, 200);
  const caption = stale.body.post.text;
  assert.equal(caption, `${stale.body.text} (Venue price as of 2026-12-31)`, 'caption gets the as-of parenthetical only when stale');
  assert.ok(caption.endsWith('(Venue price as of 2026-12-31)'));
  assert.equal(stale.body.post.pick_venue_stale, true);
  assert.deepEqual(stale.body.post.pick_stale, { venue: 'deepinfra', label: 'DeepInfra', read_date: '2026-12-31', age_days: 1 });
  assert.equal(stale.body.post.checked, true, 'checkTextAgainstBrief still passes on the appended caption');
  assert.equal(stale.body.post.text_chars, caption.length);
  // the brief's own text field stays the plain brief text
  assert.equal(stale.body.text, stale.body.post.text.slice(0, stale.body.text.length));
  assert.ok(!stale.body.text.includes('(Venue price as of'));
});

// ── 4. docs / version wiring ──
await test('docs wiring (v49): version 57.0.0 in package.json / BOARD_VERSION / the server card / registry manifest; /api-docs, /llms.txt and the MCP daily_finding description name pick_venue_stale, pick_stale, pick_venue_price_carried and the pick-stale line; npm test runs this file', async () => {
  assert.equal(PKG.version, '57.0.0');
  assert.equal(BOARD_VERSION, '57.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '57.0.0');
  assert.ok(PKG.description.startsWith('v57'), 'package.json describes v56');
  assert.ok(PKG.scripts.test.includes('test/v49.test.mjs'), 'npm test runs test/v49.test.mjs');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'registry/server.json'), 'utf8'));
  assert.equal(manifest.version, '57.0.0');
  const tool = MCP_TOOLS.find((t) => t.name === 'daily_finding');
  for (const needle of ['pick_venue_stale', 'pick_stale', 'pick_venue_price_carried', 'read_date']) {
    assert.ok(tool.description.includes(needle), `the daily_finding description names ${needle}`);
  }
  const docs = await get('/api-docs', {}, envFresh);
  assert.equal(docs.status, 200);
  for (const s of ['pick_venue_stale', 'pick_stale', 'pick_venue_price_carried', 'pick-stale', 'Venue price as of']) {
    assert.ok(docs.text.includes(s), `/api-docs names ${s}`);
  }
  const llms = await get('/llms.txt', {}, envFresh);
  for (const s of ['PICK VENUE PRICE CARRIED (v49)', 'pick_venue_stale', 'pick_stale', 'pick_venue_price_carried', 'pick-stale', 'Venue price as of']) {
    assert.ok(llms.text.includes(s), `/llms.txt names ${s}`);
  }
});

console.log(failed ? `\n${passed} passed, ${failed} failed` : `\n${passed} passed`);
