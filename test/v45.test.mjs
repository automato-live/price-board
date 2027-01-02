// v45: the counted COVERAGE-LOSS line on /api/finding (task t203).
//
// What v45 adds (additive — the v39 both-days rule is untouched):
//   (1) coverage.venues_lost: the venues that had rows on the baseline day (rows_prev_day > 0) and
//       have NONE today (rows_today 0) — count, venues (keys), labels, split into
//         unavailable: the stored snapshot's own metadata records that the source did not answer
//                      today (counts.deepinfra_priced === null, a null antseed / surplus block);
//         empty:       the source answered but the snapshot holds 0 rows for it;
//       plus affects_cheapest_set / affects_including_asks, affected_models and a reason in words;
//   (2) each coverage.venues[<venue>] gains source_today ('ok' | 'unavailable' | 'unknown'),
//       unavailable_today, lost_today, lost_reason ('source_unavailable' | 'no_rows_today'), rows_lost;
//   (3) when nothing was picked and a lost venue was in the baseline day's cheapest set for a
//       basket model, reasons[] carries lost_venue_affects_cheapest_set;
//   (4) the /finding page shows the counted line (id="venues-lost"); docs, MCP description and the
//       version wiring move to 50.0.0.
// A lost venue is NOT a both-day venue: it is never compared and never a price change.
//
// Fixtures: a DeepInfra read that failed today (counts.deepinfra_priced null) after listing rows on
// the baseline day; an AntSeed read that failed (null block) vs a DeepInfra read that answered with
// 0 rows (empty); a normal day with no loss; a lost venue that was NOT cheapest; a lost AntSeed ask
// that was cheapest including asks; a genuine both-day move picked while another venue is lost.

import assert from 'node:assert/strict';
import {
  FINDING_VENUE_SOURCE_STATUS, venueSourceStatus, lostVenueCheapestImpact, findingCoverage,
  dailyFinding, findingPageHtml, FINDING_BASIS, FINDING_REASONS, findingChange, findingPrices,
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

// A stored snapshot row: k, s, v (venice), o (openrouter), a (antseed ask), d (deepinfra),
// p (surplus posted list), x (surplus live spot ask — never used), f (free listing flag).
const row = (slug, v = null, o = null, a = null, d = null, p = null, x = null, f = 0) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x, f,
});
const snap = (day, rows, extra = {}) => ({ day, fetched_at: `${day}T05:00:00.000Z`, rows, ...extra });
// a stored snapshot's source metadata, as makeSnapshot writes it
const counts = (o = {}) => ({ venice_text_priced: 3, openrouter_priced: 3, deepinfra_priced: 3, antseed_models: 3, surplus_markets: 10, ...o });

// The three basket models used below (all in POPULAR_BASKET, listed on 5 venues on the baseline day):
//   deepseek-v4-flash-0731  DeepInfra was the cheapest posted list (0.098 < 0.11 < 0.14)
//   gpt-4o-mini             Surplus was the cheapest posted list (0.13 < 0.15 < 0.20): DeepInfra NOT cheapest
//   gemini-4-carbon         DeepInfra TIED Surplus at 0.98 (both cheapest posted list)
const BASE_ROWS = [
  row('deepseek-v4-flash-0731', [0.14, 0.28], [0.14, 0.28], [0.12, 0.24], [0.098, 0.39], [0.11, 0.48]),
  row('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.1, 0.4], [0.2, 0.8], [0.13, 0.52]),
  row('gemini-4-carbon', [1.25, 5], [1.25, 5], [1.1, 4.4], [0.98, 3.9], [0.98, 4.8]),
];

// Baseline 12-31: every venue recorded (DeepInfra, AntSeed, Surplus included).
const prevFull = () => snap('2026-12-31', BASE_ROWS, {
  counts: counts(), antseed: { sellers: 5, settled_24h_usd: 10 }, surplus: { spot_ok: true, markets: 10 },
});

// 01-01: DeepInfra's read FAILED (counts.deepinfra_priced === null) — 0 rows today, source unavailable.
const curDeepInfraUnavailable = () => snap('2027-01-01', BASE_ROWS.map((r) => ({ ...r, d: null })), {
  counts: counts({ deepinfra_priced: null }), antseed: { sellers: 5, settled_24h_usd: 10 }, surplus: { spot_ok: true, markets: 10 },
});

// ── 1. the source status from the snapshot's own metadata ──
await test('venueSourceStatus: ok / unavailable / unknown per venue from the stored snapshot metadata (null count or null block = unavailable; missing metadata = unknown, never assumed)', () => {
  assert.deepEqual(FINDING_VENUE_SOURCE_STATUS, ['ok', 'unavailable', 'unknown']);
  const ok = venueSourceStatus(prevFull());
  assert.deepEqual(ok, { venice: 'ok', openrouter: 'ok', antseed: 'ok', deepinfra: 'ok', surplus: 'ok' });
  const failed = venueSourceStatus(curDeepInfraUnavailable());
  assert.equal(failed.deepinfra, 'unavailable');
  assert.equal(failed.venice, 'ok');
  assert.equal(failed.surplus, 'ok');
  // a null antseed block and a null surplus block are failed reads too
  const blocksNull = venueSourceStatus(snap('2027-01-01', [], { counts: counts(), antseed: null, surplus: null }));
  assert.equal(blocksNull.antseed, 'unavailable');
  assert.equal(blocksNull.surplus, 'unavailable');
  assert.equal(blocksNull.deepinfra, 'ok');
  // a source that answered with 0 rows is 'ok' (empty), never unavailable
  const empty = venueSourceStatus(snap('2027-01-01', [], { counts: counts({ deepinfra_priced: 0 }), antseed: { sellers: 0 }, surplus: { spot_ok: false } }));
  assert.equal(empty.deepinfra, 'ok');
  assert.equal(empty.antseed, 'ok');
  assert.equal(empty.surplus, 'ok');
  // an older snapshot with no metadata blocks: unknown, never assumed
  const old = venueSourceStatus(snap('2026-12-30', BASE_ROWS));
  for (const v of ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus']) assert.equal(old[v], 'unknown', v);
  assert.equal(venueSourceStatus(null).deepinfra, 'unknown');
});

// ── 2. a venue disappearing: rows on the baseline day, 0 today, source unavailable ──
await test('findingCoverage (v45): a venue that had rows on the baseline day and none today is LOST — counted, named, split unavailable vs empty, and its per-venue fields say why', () => {
  const prev = prevFull();
  const cur = curDeepInfraUnavailable();
  const cov = findingCoverage(prev.rows, cur.rows, prev.day, cur.day, { prevSnap: prev, curSnap: cur });
  const lost = cov.venues_lost;
  assert.equal(lost.count, 1);
  assert.deepEqual(lost.venues, ['deepinfra']);
  assert.deepEqual(lost.labels, ['DeepInfra']);
  assert.deepEqual(lost.unavailable, ['deepinfra'], 'the snapshot records the source did not answer');
  assert.deepEqual(lost.empty, []);
  // the per-venue entry
  const d = cov.venues.deepinfra;
  assert.equal(d.rows_prev_day, 3);
  assert.equal(d.rows_today, 0);
  assert.equal(d.rows_both_days, 0);
  assert.equal(d.disappeared_today, true);
  assert.equal(d.source_today, 'unavailable');
  assert.equal(d.unavailable_today, true);
  assert.equal(d.lost_today, true);
  assert.equal(d.lost_reason, 'source_unavailable');
  assert.equal(d.rows_lost, 3);
  // a venue that kept its rows is not lost
  for (const v of ['venice', 'openrouter', 'antseed', 'surplus']) {
    assert.equal(cov.venues[v].lost_today, false, v);
    assert.equal(cov.venues[v].lost_reason, null, v);
    assert.equal(cov.venues[v].source_today, 'ok', v);
    assert.equal(cov.venues[v].unavailable_today, false, v);
    assert.equal(cov.venues[v].rows_lost, 0, v);
  }
  assert.ok(/venues_lost/.test(cov.note));
  assert.ok(/LOST today/.test(lost.note));
});

// ── 3. unavailable (failed source) vs empty (source answered, 0 rows) ──
await test('findingCoverage (v45): a failed source is unavailable, a source that answered with 0 rows is empty — two different lost_reasons, both counted', () => {
  const prev = prevFull();
  // AntSeed's read failed (null block, no `a` rows today); DeepInfra answered with 0 rows (count 0)
  const cur = snap('2027-01-01', BASE_ROWS.map((r) => ({ ...r, a: null, d: null })), {
    counts: counts({ deepinfra_priced: 0, antseed_models: 0 }), antseed: null, surplus: { spot_ok: true, markets: 10 },
  });
  const cov = findingCoverage(prev.rows, cur.rows, prev.day, cur.day, { prevSnap: prev, curSnap: cur });
  const lost = cov.venues_lost;
  assert.equal(lost.count, 2);
  assert.deepEqual(lost.venues, ['antseed', 'deepinfra'], 'board order');
  assert.deepEqual(lost.labels, ['AntSeed', 'DeepInfra']);
  assert.deepEqual(lost.unavailable, ['antseed'], 'AntSeed: the snapshot records the source did not answer');
  assert.deepEqual(lost.empty, ['deepinfra'], 'DeepInfra: the source answered with 0 rows');
  assert.equal(cov.venues.antseed.lost_reason, 'source_unavailable');
  assert.equal(cov.venues.antseed.source_today, 'unavailable');
  assert.equal(cov.venues.antseed.unavailable_today, true);
  assert.equal(cov.venues.deepinfra.lost_reason, 'no_rows_today');
  assert.equal(cov.venues.deepinfra.source_today, 'ok');
  assert.equal(cov.venues.deepinfra.unavailable_today, false);
  assert.equal(cov.venues.deepinfra.lost_today, true);
  // the metadata unknown (an older snapshot) still counts the loss, as no_rows_today, never a claimed failure
  const oldCur = snap('2027-01-01', BASE_ROWS.map((r) => ({ ...r, d: null })));
  const covOld = findingCoverage(prev.rows, oldCur.rows, prev.day, oldCur.day);
  assert.equal(covOld.venues_lost.count, 1);
  assert.deepEqual(covOld.venues_lost.venues, ['deepinfra']);
  assert.deepEqual(covOld.venues_lost.empty, ['deepinfra']);
  assert.deepEqual(covOld.venues_lost.unavailable, []);
  assert.equal(covOld.venues.deepinfra.source_today, 'unknown');
  assert.equal(covOld.venues.deepinfra.unavailable_today, null);
  assert.equal(covOld.venues.deepinfra.lost_reason, 'no_rows_today');
});

// ── 4. no loss on a normal day ──
await test('findingCoverage (v45): a normal day loses nothing — venues_lost count 0, no names, no affected models, no reason; a day with no earlier stored day claims nothing either', () => {
  const prev = prevFull();
  const cur = snap('2027-01-01', BASE_ROWS, {
    counts: counts(), antseed: { sellers: 5, settled_24h_usd: 10 }, surplus: { spot_ok: true, markets: 10 },
  });
  const cov = findingCoverage(prev.rows, cur.rows, prev.day, cur.day, { prevSnap: prev, curSnap: cur });
  const lost = cov.venues_lost;
  assert.equal(lost.count, 0);
  assert.deepEqual(lost.venues, []);
  assert.deepEqual(lost.labels, []);
  assert.deepEqual(lost.unavailable, []);
  assert.deepEqual(lost.empty, []);
  assert.equal(lost.affects_cheapest_set, false);
  assert.equal(lost.affects_including_asks, false);
  assert.deepEqual(lost.affected_models, []);
  assert.equal(lost.reason, null);
  for (const v of ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus']) {
    assert.equal(cov.venues[v].lost_today, false, v);
    assert.equal(cov.venues[v].rows_lost, 0, v);
  }
  // a venue that GREW (appeared today) is not a loss
  const appeared = snap('2026-12-30', BASE_ROWS.map((r) => ({ ...r, d: null, p: null })));
  const grown = findingCoverage(appeared.rows, cur.rows, appeared.day, cur.day);
  assert.equal(grown.venues_lost.count, 0);
  assert.equal(grown.venues.deepinfra.appeared_today, true);
  // no earlier stored day: nothing is claimed (null, never a fabricated loss)
  const alone = findingCoverage(null, cur.rows, null, cur.day, { curSnap: cur });
  assert.equal(alone.venues_lost.count, 0);
  assert.deepEqual(alone.venues_lost.venues, []);
  assert.equal(alone.venues_lost.affects_cheapest_set, false);
  assert.equal(alone.venues_lost.reason, null);
  for (const v of ['venice', 'deepinfra']) {
    assert.equal(alone.venues[v].lost_today, null, v);
    assert.equal(alone.venues[v].lost_reason, null, v);
    assert.equal(alone.venues[v].rows_lost, null, v);
  }
});

// ── 5. a lost venue that was in the baseline day's cheapest set ──
await test('findingCoverage (v45): a lost venue that was in the baseline day\'s cheapest posted-list set is counted as affecting it — affected_models names each basket model, with its baseline price, and reason says it in words', () => {
  const prev = prevFull();
  const cur = curDeepInfraUnavailable();
  const cov = findingCoverage(prev.rows, cur.rows, prev.day, cur.day, { prevSnap: prev, curSnap: cur });
  const lost = cov.venues_lost;
  assert.equal(lost.affects_cheapest_set, true);
  // DeepInfra was cheapest posted-list for deepseek-v4-flash-0731 (alone) and gemini-4-carbon (tied
  // with Surplus); it was NOT cheapest for gpt-4o-mini (Surplus 0.13 < DeepInfra 0.20)
  assert.deepEqual(lost.affected_models.map((m) => m.slug), ['gemini-4-carbon', 'deepseek-v4-flash-0731'], 'basket order');
  const ds = lost.affected_models.find((m) => m.slug === 'deepseek-v4-flash-0731');
  assert.equal(ds.venue, 'deepinfra');
  assert.equal(ds.venue_label, 'DeepInfra');
  assert.equal(ds.in_posted_list_cheapest_set, true);
  assert.equal(ds.in_including_asks_cheapest_set, true);
  assert.equal(ds.baseline_input_usd, 0.098);
  assert.equal(ds.baseline_output_usd, 0.39);
  assert.ok(typeof lost.reason === 'string');
  for (const s of ['DeepInfra (deepinfra)', 'cheapest posted-list set', '2026-12-31', 'deepseek-v4-flash-0731', 'gemini-4-carbon', 'did not answer today', 'not a both-day venue']) {
    assert.ok(lost.reason.includes(s), `reason names "${s}": ${lost.reason}`);
  }
  assert.ok(!lost.reason.includes('gpt-4o-mini'), 'a model it was not cheapest for is not named');
  // a lost venue that was NOT cheapest anywhere affects nothing (still counted as lost)
  const expensivePrev = snap('2026-12-31', BASE_ROWS.map((r) => ({ ...r, d: [5, 10] })), {
    counts: counts(), antseed: { sellers: 5 }, surplus: { spot_ok: true, markets: 10 },
  });
  const covNo = findingCoverage(expensivePrev.rows, cur.rows, expensivePrev.day, cur.day, { prevSnap: expensivePrev, curSnap: cur });
  assert.equal(covNo.venues_lost.count, 1);
  assert.deepEqual(covNo.venues_lost.venues, ['deepinfra']);
  assert.equal(covNo.venues_lost.affects_cheapest_set, false);
  assert.deepEqual(covNo.venues_lost.affected_models, []);
  assert.equal(covNo.venues_lost.reason, null);
});

// ── 6. a lost AntSeed ask that was the cheapest price including asks ──
await test('lostVenueCheapestImpact: a lost AntSeed ask that was the lowest price across all five venues affects cheapest_including_asks, never the posted-list set', () => {
  const prev = snap('2026-12-31', [
    row('deepseek-v4-flash-0731', [0.14, 0.28], [0.14, 0.28], [0.05, 0.1], [0.098, 0.39], [0.11, 0.48]),
    row('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.3, 0.9], [0.2, 0.8], [0.13, 0.52]),
  ], { counts: counts(), antseed: { sellers: 5 }, surplus: { spot_ok: true, markets: 10 } });
  const cur = snap('2027-01-01', [
    row('deepseek-v4-flash-0731', [0.14, 0.28], [0.14, 0.28], null, [0.098, 0.39], [0.11, 0.48]),
    row('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], null, [0.2, 0.8], [0.13, 0.52]),
  ], { counts: counts({ antseed_models: 0 }), antseed: null, surplus: { spot_ok: true, markets: 10 } });
  const cov = findingCoverage(prev.rows, cur.rows, prev.day, cur.day, { prevSnap: prev, curSnap: cur });
  const lost = cov.venues_lost;
  assert.equal(lost.count, 1);
  assert.deepEqual(lost.venues, ['antseed']);
  assert.deepEqual(lost.unavailable, ['antseed']);
  assert.equal(lost.affects_cheapest_set, false, 'AntSeed is never in the posted-list cheapest set');
  assert.equal(lost.affects_including_asks, true);
  assert.deepEqual(lost.affected_models.map((m) => m.slug), ['deepseek-v4-flash-0731']);
  assert.equal(lost.affected_models[0].in_posted_list_cheapest_set, false);
  assert.equal(lost.affected_models[0].in_including_asks_cheapest_set, true);
  assert.ok(lost.reason.includes('including AntSeed'), lost.reason);
  // the helper directly, with no baseline day or no lost venue: nothing claimed
  assert.deepEqual(lostVenueCheapestImpact(prev.rows, cur.rows, ['antseed'], { prevDay: null }), { affects_cheapest_set: false, affects_including_asks: false, affected_models: [], reason: null });
  assert.deepEqual(lostVenueCheapestImpact(prev.rows, cur.rows, [], { prevDay: '2026-12-31' }), { affects_cheapest_set: false, affects_including_asks: false, affected_models: [], reason: null });
  assert.deepEqual(lostVenueCheapestImpact(prev.rows, cur.rows, ['nonsense'], { prevDay: '2026-12-31' }).affected_models, []);
});

// ── 7. dailyFinding: the both-days rule stays intact, the lost venue is counted and reasoned ──
await test('dailyFinding (v45): a lost venue is never a both-day venue and never a price change — nothing is picked, reasons[] carries lost_venue_affects_cheapest_set, and the coverage block carries venues_lost', () => {
  const out = dailyFinding([prevFull(), curDeepInfraUnavailable()], { origin: 'https://x.example', generatedAt: 't' });
  // v56: still no change pick (a lost venue is never a both-day venue) — the quiet-day fallback
  // names the widest both-day posted-list spread instead, and its venues leave the lost venue out
  assert.equal(out.pick_kind, 'quiet_day_spread');
  assert.equal(out.change, null);
  assert.ok(typeof out.model.slug === 'string' && out.model.slug.length > 0);
  assert.ok(typeof out.headline === 'string' && out.headline.startsWith('No posted-list price moved'), out.headline);
  assert.ok(!out.venues.some((v) => v.venue === 'deepinfra'), 'the lost venue is not a both-day venue, so it is not in the quiet-day venues');
  assert.ok(out.reasons.includes('no_both_day_venue_cheapest_move'), JSON.stringify(out.reasons));
  assert.ok(out.reasons.includes('lost_venue_affects_cheapest_set'), JSON.stringify(out.reasons));
  assert.ok(out.reasons.includes('quiet_day_fallback'), JSON.stringify(out.reasons));
  assert.ok(out.reasons_detail.some((r) => r.code === 'lost_venue_affects_cheapest_set' && typeof r.meaning === 'string'));
  assert.ok(FINDING_REASONS.lost_venue_affects_cheapest_set.includes('baseline day'));
  const lost = out.coverage.venues_lost;
  assert.equal(lost.count, 1);
  assert.deepEqual(lost.venues, ['deepinfra']);
  assert.deepEqual(lost.unavailable, ['deepinfra']);
  assert.equal(lost.affects_cheapest_set, true);
  assert.deepEqual(lost.affected_models.map((m) => m.slug), ['gemini-4-carbon', 'deepseek-v4-flash-0731'], 'basket order');
  // the both-days rule: DeepInfra is NOT a both-day venue for the model it was cheapest on
  const prevRow = prevFull().rows[0];
  const curRow = curDeepInfraUnavailable().rows[0];
  const ch = findingChange(findingPrices(curRow), prevRow, '2026-12-31');
  assert.ok(!ch.both_day_venues.includes('deepinfra'), JSON.stringify(ch.both_day_venues));
  assert.deepEqual(ch.both_day_venues, ['venice', 'openrouter', 'antseed', 'surplus']);
  assert.equal(ch.cheapest_posted_list_change_kind, 'unchanged');
  assert.equal(out.coverage.venues.deepinfra.rows_both_days, 0);
  assert.ok(out.basis.coverage_lost.includes('venues_lost'));
  assert.ok(FINDING_BASIS.coverage_lost.includes('never a price change'));
  assert.ok(out.note.includes('venues_lost'));
});

await test('dailyFinding (v45): a genuine both-day move is still picked while another venue is lost (the both-days rule is untouched) — and the lost venue is reported alongside the pick', () => {
  const prev = prevFull();
  const curRows = BASE_ROWS.map((r) => ({ ...r, d: null }));
  // Venice cuts deepseek-v4-flash-0731 from $0.14 to $0.09 in (a real both-day move on a venue stored both days)
  curRows[0] = row('deepseek-v4-flash-0731', [0.09, 0.28], [0.14, 0.28], [0.12, 0.24], null, [0.11, 0.48]);
  const cur = snap('2027-01-01', curRows, { counts: counts({ deepinfra_priced: null }), antseed: { sellers: 5 }, surplus: { spot_ok: true, markets: 10 } });
  const out = dailyFinding([prev, cur], { origin: 'https://x.example', generatedAt: 't' });
  assert.equal(out.pick.slug, 'deepseek-v4-flash-0731');
  assert.equal(out.change.cheapest_posted_list_change_kind, 'moved');
  assert.equal(out.change.moved_venue.venue, 'venice');
  assert.ok(!out.change.both_day_venues.includes('deepinfra'), 'a lost venue is not compared');
  assert.deepEqual(out.reasons, [], 'a real pick carries no reasons');
  assert.equal(out.coverage.venues_lost.count, 1);
  assert.deepEqual(out.coverage.venues_lost.venues, ['deepinfra']);
  assert.equal(out.coverage.venues_lost.affects_cheapest_set, true);
  assert.ok(/Venice cut deepseek-v4-flash-0731/.test(out.headline ?? ''), out.headline);
  // a normal day with no loss: the same pick, no lost venues, no lost reason code
  const normal = snap('2027-01-01', curRows.map((r) => ({ ...r, d: r.s === 'deepseek-v4-flash-0731' ? [0.098, 0.39] : r.d })), {
    counts: counts(), antseed: { sellers: 5 }, surplus: { spot_ok: true, markets: 10 },
  });
  const outN = dailyFinding([prev, normal], { origin: 'https://x.example', generatedAt: 't' });
  assert.equal(outN.pick.slug, 'deepseek-v4-flash-0731');
  assert.equal(outN.coverage.venues_lost.count, 0);
  assert.equal(outN.coverage.venues_lost.affects_cheapest_set, false);
  assert.ok(!outN.reasons.includes('lost_venue_affects_cheapest_set'));
});

// ── 8. the page ──
await test('findingPageHtml (v45): the /finding page shows the counted coverage-loss line (id="venues-lost") with the names and the reason, and says "No venue lost today" on a normal day', () => {
  const lostOut = dailyFinding([prevFull(), curDeepInfraUnavailable()], { origin: 'https://x.example', generatedAt: 't' });
  const html = findingPageHtml({ f: lostOut, origin: 'https://x.example' });
  for (const s of ['id="venues-lost"', 'venues lost today: 1', 'DeepInfra', 'source unavailable: DeepInfra', 'LOST today', 'deepseek-v4-flash-0731', 'not a both-day venue', 'lost_venue_affects_cheapest_set']) {
    assert.ok(html.includes(s), `the lost-venue page has ${s}`);
  }
  assert.ok(!/undefined|NaN/.test(html));
  // a normal day: no lost venues, the neutral line, no lost reason code
  const okOut = dailyFinding([prevFull(), snap('2027-01-01', BASE_ROWS, { counts: counts(), antseed: { sellers: 5 }, surplus: { spot_ok: true, markets: 10 } })], { origin: 'https://x.example', generatedAt: 't' });
  const htmlOk = findingPageHtml({ f: okOut, origin: 'https://x.example' });
  assert.ok(htmlOk.includes('id="venues-lost"'));
  assert.ok(htmlOk.includes('No venue lost today'));
  assert.ok(!htmlOk.includes('venues lost today:'));
  assert.ok(!htmlOk.includes('lost_venue_affects_cheapest_set'));
  // the empty (0 rows, source answered) case is labelled differently from the unavailable one
  const prev = prevFull();
  const cur = snap('2027-01-01', BASE_ROWS.map((r) => ({ ...r, d: null })), { counts: counts({ deepinfra_priced: 0 }), antseed: { sellers: 5 }, surplus: { spot_ok: true, markets: 10 } });
  const emptyOut = dailyFinding([prev, cur], { origin: 'https://x.example', generatedAt: 't' });
  const htmlEmpty = findingPageHtml({ f: emptyOut, origin: 'https://x.example' });
  assert.ok(htmlEmpty.includes('source answered, 0 rows stored: DeepInfra'), 'the empty case is named as an empty read');
  assert.ok(htmlEmpty.includes('0 rows stored today'), 'the table note says 0 rows stored today');
});

// ── 9. the worker routes, MCP and the docs wiring ──
const ORIGIN = 'https://app-price-board.example';
const calls = stubFetch();
const worker = (await import('../worker/index.js?t=v45')).default;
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
const envLost = { DB: seedDb([prevFull(), curDeepInfraUnavailable()]) };
const envNormal = { DB: seedDb([prevFull(), snap('2027-01-01', BASE_ROWS, { counts: counts(), antseed: { sellers: 5 }, surplus: { spot_ok: true, markets: 10 } })]) };

await test('worker: GET /api/finding carries coverage.venues_lost (count, names, unavailable vs empty, affected models, reason) and makes NO upstream call', async () => {
  const before = calls.length;
  const r = await get('/api/finding', {}, envLost);
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'));
  assert.equal(calls.length, before, 'no upstream source call');
  const lost = r.body.coverage.venues_lost;
  assert.equal(lost.count, 1);
  assert.deepEqual(lost.venues, ['deepinfra']);
  assert.deepEqual(lost.labels, ['DeepInfra']);
  assert.deepEqual(lost.unavailable, ['deepinfra']);
  assert.deepEqual(lost.empty, []);
  assert.equal(lost.affects_cheapest_set, true);
  assert.deepEqual(lost.affected_models.map((m) => m.slug), ['gemini-4-carbon', 'deepseek-v4-flash-0731'], 'basket order');
  assert.ok(/cheapest posted-list set/.test(lost.reason));
  assert.equal(r.body.coverage.venues.deepinfra.source_today, 'unavailable');
  assert.equal(r.body.coverage.venues.deepinfra.lost_reason, 'source_unavailable');
  assert.equal(r.body.pick_kind, 'quiet_day_spread');
  assert.equal(r.body.change, null);
  assert.ok(r.body.reasons.includes('lost_venue_affects_cheapest_set'));
  assert.ok(r.body.reasons.includes('quiet_day_fallback'));
  // a normal day: count 0, no names, no reason
  const n = await get('/api/finding', {}, envNormal);
  assert.equal(n.status, 200);
  assert.equal(n.body.coverage.venues_lost.count, 0);
  assert.deepEqual(n.body.coverage.venues_lost.venues, []);
  assert.equal(n.body.coverage.venues_lost.reason, null);
  assert.ok(!n.body.reasons.includes('lost_venue_affects_cheapest_set'));
  // the page shows the counted line
  const page = await get('/finding', {}, envLost);
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('id="venues-lost"') && page.text.includes('venues lost today: 1'));
  const pageN = await get('/finding', {}, envNormal);
  assert.ok(pageN.text.includes('No venue lost today'));
});

await test('MCP: daily_finding returns the same coverage.venues_lost as /api/finding, and its description names venues_lost and lost_venue_affects_cheapest_set', async () => {
  const tool = MCP_TOOLS.find((t) => t.name === 'daily_finding');
  for (const needle of ['venues_lost', 'lost_today', 'lost_reason', 'source_unavailable', 'no_rows_today', 'affected_models', 'lost_venue_affects_cheapest_set']) {
    assert.ok(tool.description.includes(needle), `the daily_finding description names ${needle}`);
  }
  const call = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'daily_finding', arguments: { day: '2027-01-01' } } }, envLost);
  assert.equal(call.json.result.isError, undefined, JSON.stringify(call.json).slice(0, 300));
  const p = JSON.parse(call.json.result.content[0].text);
  const api = await get('/api/finding?day=2027-01-01', {}, envLost);
  assert.deepEqual(p.coverage.venues_lost, api.body.coverage.venues_lost);
  assert.equal(p.coverage.venues_lost.count, 1);
  assert.deepEqual(p.coverage.venues_lost.venues, ['deepinfra']);
});

await test('docs wiring: version 57.0.0 in package.json / BOARD_VERSION / the server card / registry manifest; /api-docs and /llms.txt name venues_lost; npm test runs this file', async () => {
  assert.equal(PKG.version, '57.0.0');
  assert.equal(BOARD_VERSION, '57.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '57.0.0');
  assert.ok(PKG.description.startsWith('v57'), 'package.json describes v56 (v45 wiring kept: venues_lost still named below)');
  assert.ok(PKG.scripts.test.includes('test/v45.test.mjs'), 'npm test runs test/v45.test.mjs');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'registry/server.json'), 'utf8'));
  assert.equal(manifest.version, '57.0.0');
  const docs = await get('/api-docs', {}, envNormal);
  assert.equal(docs.status, 200);
  for (const s of ['venues_lost', 'v45 coverage loss', 'lost_reason', 'source_unavailable', 'no_rows_today', 'affected_models', 'lost_venue_affects_cheapest_set', 'source_today']) {
    assert.ok(docs.text.includes(s), `/api-docs names ${s}`);
  }
  const llms = await get('/llms.txt', {}, envNormal);
  for (const s of ['venues_lost', 'COVERAGE LOSS (v45)', 'lost_reason', 'affected_models', 'lost_venue_affects_cheapest_set']) {
    assert.ok(llms.text.includes(s), `/llms.txt names ${s}`);
  }
});

console.log(failed ? `\n${passed} passed, ${failed} failed` : `\n${passed} passed`);
