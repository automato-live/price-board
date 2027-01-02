// v51 (task t208): the both-days intersection size printed beside every change count, and
// sole-source exposure in /api/finding coverage. Additive only: every existing field and shape is
// unchanged.
//
// What v51 adds:
//   (1) findingCoverage: coverage.rows_compared = coverage.models.rows_both_days (the both-days
//       priced-model intersection; null with no earlier stored day), coverage.models.rows_compared
//       (alias), and per venue coverage.venues[<venue>].rows_compared / rows_changed (both-day rows
//       on that venue whose input or output USD differs) / rows_changed_pow10 (those that are exact
//       power-of-ten moves on both sides) / rows_changed_wording ("N changed of M compared");
//   (2) findingCoverage: coverage.sole_source — EXPOSURE, not a price change: for each venue, the
//       count and list ({slug, key}) of models priced ONLY on that venue today (exactly one of the
//       five venues carries a finite positive input AND output price), with venue labels,
//       venues_with_sole_source, labels_with_sole_source, total_models, models_today, wording and a
//       note; computed from today's stored snapshot only (no earlier day needed);
//   (3) dailyFinding: top-level rows_compared + rows_compared_note, change_counts {...} always
//       present, change.rows_compared / moves_count / moved_venues_count / venues_added_count /
//       venues_removed_count / counts_wording on a picked day, power_of_10_guard.rows_compared /
//       candidates_compared / skipped_wording, runners[].rows_compared beside moves_count;
//   (4) /finding prints id="rows-compared", the changed-of-compared column and id="sole-source"
//       (plus id="change-rows-compared" on a picked day);
//   (5) version / docs / llms.txt / MCP note move to 57.0.0; npm test runs this file.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FINDING_ROWS_COMPARED_NOTE, findingCoverage, dailyFinding, findingPageHtml,
} from '../worker/finding.js';
import { MCP_TOOLS, BOARD_VERSION, mcpServerCardV1, mcpDescription } from '../worker/mcp.js';
import { llmsTxt } from '../worker/lib.js';
import { fakeD1 } from './verify-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const REGISTRY_SERVER_JSON = JSON.parse(fs.readFileSync(path.join(root, 'registry/server.json'), 'utf8'));
const FINDING_SRC = fs.readFileSync(path.join(root, 'worker/finding.js'), 'utf8');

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
const counts = () => ({ venice_text_priced: 4, openrouter_priced: 4, deepinfra_priced: 3, antseed_models: 4, surplus_markets: 10 });
const meta = () => ({
  counts: counts(), antseed: { sellers: 5, settled_24h_usd: 10 }, surplus: { spot_ok: true, markets: 10 },
});
const readEntry = (day) => ({ read_at: `${day}T05:00:00.000Z`, read_date: day, stale: false, carried: false, carried_from_day: null, last_fresh_day: day });
const readsFor = (day) => Object.fromEntries(VENUES.map((v) => [v, readEntry(day)]));

// Three basket models on all five venues, plus rows that exercise sole-source exposure:
//   solo-venice    priced ONLY on Venice
//   solo-antseed   priced ONLY on AntSeed (a seller ask, still the only venue pricing it)
//   two-venues     priced on Venice and OpenRouter -> NOT sole-sourced
//   free-only      a free row (f: 1): not priced on any venue, not counted
const BASE_ROWS = [
  row('deepseek-v4-flash-0731', [0.14, 0.28], [0.14, 0.28], [0.12, 0.24], [0.098, 0.39], [0.11, 0.48]),
  row('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.1, 0.4], [0.2, 0.8], [0.13, 0.52]),
  row('gemini-4-carbon', [1.25, 5], [1.25, 5], [1.1, 4.4], [0.98, 3.9], [0.98, 4.8]),
  row('solo-venice', [0.5, 1.5], null, null, null, null),
  row('solo-antseed', null, null, [0.3, 0.9], null, null),
  row('two-venues', [0.7, 2.1], [0.7, 2.1], null, null, null),
  row('free-only', [0, 0], null, null, null, null, 1),
];
const PREV = snap('2026-12-31', BASE_ROWS, { ...meta(), venue_reads: readsFor('2026-12-31') });
// 2027-01-01: a genuine both-day move — Venice cuts deepseek 0.14 -> 0.09 on input (output same).
const CUR_ROWS = BASE_ROWS.map((r) => (r.s === 'deepseek-v4-flash-0731' ? { ...r, v: [0.09, 0.28] } : r));
const CUR = snap('2027-01-01', CUR_ROWS, { ...meta(), venue_reads: readsFor('2027-01-01') });
// a quiet day: every price identical, so nothing is picked
const CUR_QUIET = snap('2027-01-01', BASE_ROWS, { ...meta(), venue_reads: readsFor('2027-01-01') });
// a power-of-ten day: Venice's deepseek row moves 10x on BOTH sides (suspect, skipped by the guard)
const CUR_POW10 = snap('2027-01-01', BASE_ROWS.map((r) => (r.s === 'deepseek-v4-flash-0731' ? { ...r, v: [1.4, 2.8] } : r)), {
  ...meta(), venue_reads: readsFor('2027-01-01'),
});

// ── 1. findingCoverage: rows_compared beside every change count ──
await test('findingCoverage (v51): rows_compared is the both-days priced-model intersection (= models.rows_both_days), and every venue carries rows_compared / rows_changed / rows_changed_wording ("N changed of M compared")', () => {
  const cov = findingCoverage(PREV.rows, CUR.rows, PREV.day, CUR.day, { prevSnap: PREV, curSnap: CUR });
  // 7 rows in both stored snapshots (the free row is a stored row on both days too)
  assert.equal(cov.models.rows_both_days, 7);
  assert.equal(cov.models.rows_compared, 7, 'models.rows_compared aliases rows_both_days');
  assert.equal(cov.rows_compared, 7, 'coverage.rows_compared is the intersection size');
  assert.equal(cov.rows_compared, cov.models.rows_both_days);
  assert.equal(cov.rows_compared_note, FINDING_ROWS_COMPARED_NOTE);
  assert.ok(/both-days priced-model intersection/.test(cov.rows_compared_note));
  assert.ok(/NOT power_of_10_scan.rows_compared/.test(cov.rows_compared_note), 'the note separates models from model x venue pairs');
  // Venice: 5 both-day priced rows (the 3 basket models, solo-venice, two-venues), 1 changed (deepseek)
  const ven = cov.venues.venice;
  assert.equal(ven.rows_both_days, 5);
  assert.equal(ven.rows_compared, 5);
  assert.equal(ven.rows_changed, 1, 'only deepseek-v4-flash-0731 changed on Venice');
  assert.equal(ven.rows_changed_pow10, 0);
  assert.equal(ven.rows_changed_wording, '1 changed of 5 compared');
  // OpenRouter: 4 both-day priced rows, none changed
  assert.equal(cov.venues.openrouter.rows_both_days, 4);
  assert.equal(cov.venues.openrouter.rows_compared, 4);
  assert.equal(cov.venues.openrouter.rows_changed, 0);
  assert.equal(cov.venues.openrouter.rows_changed_wording, '0 changed of 4 compared');
  // AntSeed: 4 both-day priced rows (3 basket + solo-antseed), none changed
  assert.equal(cov.venues.antseed.rows_both_days, 4);
  assert.equal(cov.venues.antseed.rows_changed, 0);
  // DeepInfra / Surplus: 3 both-day priced rows (the basket models only), none changed
  for (const v of ['deepinfra', 'surplus']) {
    assert.equal(cov.venues[v].rows_both_days, 3);
    assert.equal(cov.venues[v].rows_changed, 0);
    assert.equal(cov.venues[v].rows_changed_wording, '0 changed of 3 compared');
  }
  // backward compatibility: every pre-v51 field is still there
  assert.equal(cov.venues.venice.rows_prev_day, 5);
  assert.equal(cov.venues.venice.rows_today, 5);
  assert.equal(cov.venues.venice.appeared_today, false);
  assert.equal(cov.venues.venice.lost_today, false);
  assert.equal(cov.venues.venice.priced_but_stale, false);
  assert.equal(cov.venues.venice.state, 'priced');
  assert.equal(cov.venues_lost.count, 0);
  assert.equal(cov.venues_stale.count, 0);
  assert.deepEqual(Object.keys(cov.per_venue).sort(), [...VENUES].sort());
});

await test('findingCoverage (v51): rows_changed_pow10 counts the changed rows that are exact power-of-ten moves on both sides (the picker\'s suspects), and they still count as changed', () => {
  const cov = findingCoverage(PREV.rows, CUR_POW10.rows, PREV.day, CUR_POW10.day, { prevSnap: PREV, curSnap: CUR_POW10 });
  assert.equal(cov.rows_compared, 7);
  assert.equal(cov.venues.venice.rows_changed, 1);
  assert.equal(cov.venues.venice.rows_changed_pow10, 1, '0.14 -> 1.4 and 0.28 -> 2.8 is a 10^1 move on both sides');
  assert.equal(cov.venues.venice.rows_changed_wording, '1 changed of 5 compared');
  assert.equal(cov.venues.openrouter.rows_changed, 0);
});

await test('findingCoverage (v51): with no earlier stored day rows_compared / rows_changed are null (never 0), and the wording is null', () => {
  const cov = findingCoverage(null, CUR.rows, null, CUR.day, { prevSnap: null, curSnap: CUR });
  assert.equal(cov.rows_compared, null);
  assert.equal(cov.models.rows_both_days, null);
  assert.equal(cov.models.rows_compared, null);
  for (const v of VENUES) {
    assert.equal(cov.venues[v].rows_compared, null);
    assert.equal(cov.venues[v].rows_changed, null);
    assert.equal(cov.venues[v].rows_changed_pow10, null);
    assert.equal(cov.venues[v].rows_changed_wording, null);
  }
});

// ── 2. coverage.sole_source ──
await test('findingCoverage (v51): coverage.sole_source counts, per venue, the models priced ONLY on that venue today, with their slugs, venue labels and an exposure wording', () => {
  const cov = findingCoverage(PREV.rows, CUR.rows, PREV.day, CUR.day, { prevSnap: PREV, curSnap: CUR });
  const ss = cov.sole_source;
  assert.equal(ss.state, 'exposure');
  assert.equal(ss.label, 'sole-source exposure');
  assert.equal(ss.exposure, true);
  assert.equal(ss.basis, 'today');
  assert.equal(ss.day, '2027-01-01');
  assert.equal(ss.total_models, 2, 'solo-venice and solo-antseed only: two-venues has 2, the basket models have 5, the free row has none');
  assert.equal(ss.models_today, 6, '6 models are priced on at least one venue today (the free row is not priced)');
  // all five venues are reported, even at zero
  assert.deepEqual(Object.keys(ss.venues).sort(), [...VENUES].sort());
  assert.equal(ss.venues.venice.count, 1);
  assert.equal(ss.venues.venice.label, 'Venice');
  assert.deepEqual(ss.venues.venice.models.map((m) => m.slug), ['solo-venice']);
  assert.equal(ss.venues.venice.exposure, true);
  assert.equal(ss.venues.venice.exposure_if_unavailable, 'if Venice went unavailable, the board would have no price for 1 model (solo-venice)');
  assert.equal(ss.venues.antseed.count, 1);
  assert.equal(ss.venues.antseed.label, 'AntSeed');
  assert.deepEqual(ss.venues.antseed.models.map((m) => m.slug), ['solo-antseed']);
  for (const v of ['openrouter', 'deepinfra', 'surplus']) {
    assert.equal(ss.venues[v].count, 0, `${v} has no sole-source model`);
    assert.deepEqual(ss.venues[v].models, []);
  }
  assert.deepEqual(ss.venues_with_sole_source, ['venice', 'antseed']);
  assert.deepEqual(ss.labels_with_sole_source, ['Venice', 'AntSeed']);
  assert.deepEqual(ss.models.map((m) => `${m.slug}@${m.venue}`).sort(), ['solo-antseed@antseed', 'solo-venice@venice']);
  assert.equal(ss.models.find((m) => m.slug === 'solo-venice').venue_label, 'Venice');
  assert.ok(/exposure/i.test(ss.wording) && ss.wording.includes('solo-source') === false, 'wording names sole-source exposure');
  assert.ok(/exactly ONE venue/.test(ss.wording), 'wording says the models are priced on exactly one venue');
  assert.ok(ss.wording.includes('2 of 6 models'), `wording counts of priced models: ${ss.wording}`);
  assert.ok(/if that venue went unavailable, the board would have no price/.test(ss.wording), 'wording labels the exposure');
  assert.ok(/EXPOSURE, not a price change/.test(ss.note));
  assert.ok(/went unavailable/.test(ss.note));
});

await test('findingCoverage (v51): sole_source is computed from today\'s snapshot only — it needs no earlier stored day, and no model priced on 2+ venues is ever counted', () => {
  const cov = findingCoverage(null, CUR.rows, null, CUR.day, { prevSnap: null, curSnap: CUR });
  assert.equal(cov.sole_source.total_models, 2);
  assert.equal(cov.sole_source.venues.venice.count, 1);
  assert.equal(cov.sole_source.venues.antseed.count, 1);
  assert.equal(cov.sole_source.models.some((m) => m.slug === 'two-venues'), false, 'a model on 2 venues is not sole-sourced');
  assert.equal(cov.sole_source.models.some((m) => m.slug === 'free-only'), false, 'a free row carries no price, so it is not sole-sourced');
  // every model on every venue: no sole-source exposure at all
  const allVenues = [
    row('a-model', [1, 2], [1, 2], [1, 2], [1, 2], [1, 2]),
    row('b-model', [1, 2], [1, 2], [1, 2], [1, 2], [1, 2]),
  ];
  const none = findingCoverage(null, allVenues, null, '2027-01-01');
  assert.equal(none.sole_source.total_models, 0);
  assert.deepEqual(none.sole_source.venues_with_sole_source, []);
  assert.ok(/No sole-source exposure today/.test(none.sole_source.wording));
});

// ── 3. dailyFinding: rows_compared beside every change count ──
await test('dailyFinding (v51): top-level rows_compared, change.rows_compared + counts, change_counts, power_of_10_guard.rows_compared and runners[].rows_compared all carry the intersection size', () => {
  const f = dailyFinding([PREV, CUR], { origin: 'https://x.example', generatedAt: '2027-01-02T00:00:00.000Z' });
  assert.equal(f.pick?.slug, 'deepseek-v4-flash-0731');
  assert.equal(f.rows_compared, 7);
  assert.equal(f.rows_compared, f.coverage.models.rows_both_days);
  assert.equal(f.rows_compared, f.coverage.rows_compared);
  assert.equal(f.rows_compared_note, FINDING_ROWS_COMPARED_NOTE);
  // the picked model's change object: rows_compared beside each change count
  const ch = f.change;
  assert.equal(ch.rows_compared, 7);
  assert.equal(ch.moved_venue?.venue, 'venice');
  assert.equal(ch.moves_count, ch.moves.length);
  assert.equal(ch.moves_count, 1);
  assert.equal(ch.moved_venues_count, ch.moved_venues.length);
  assert.equal(ch.moved_venues_count, 1);
  assert.equal(ch.venues_added_count, 0);
  assert.equal(ch.venues_removed_count, 0);
  assert.equal(ch.counts_wording, '1 venue row(s) of this model changed of 7 models compared');
  // backward compatibility: the v36/v39 change fields are unchanged
  assert.equal(ch.cheapest_posted_list_change_kind, 'moved');
  assert.equal(ch.cheapest_venue_change_kind, 'moved');
  assert.ok(Array.isArray(ch.both_day_venues) && ch.both_day_venues.length === 5);
  assert.equal(ch.moved_venue_rule.includes('was never cheapest'), true);
  // the always-present change_counts block
  const cc = f.change_counts;
  assert.equal(cc.rows_compared, 7);
  assert.equal(cc.rows_compared_source, 'coverage.models.rows_both_days');
  assert.equal(cc.basket_models, 3);
  assert.equal(cc.basket_models_compared, 3, 'all 3 basket models are in both stored days');
  assert.equal(cc.basket_models_with_posted_list_move, 1, 'deepseek-v4-flash-0731 is the only posted-list move');
  assert.equal(cc.picked_model_venues_changed, 1);
  assert.equal(cc.venues_added, 0);
  assert.equal(cc.venues_removed, 0);
  assert.equal(cc.skipped_by_power_of_10_guard, 0);
  assert.equal(cc.power_of_10_scan_rows_changed, 0);
  assert.ok(Number.isInteger(cc.power_of_10_scan_rows_compared), 'the scan pair count is kept apart');
  assert.equal(cc.wording, '1 basket model(s) changed of 7 models compared between 2026-12-31 and 2027-01-01');
  // the guard block carries the intersection beside the skipped count
  assert.equal(f.power_of_10_guard.rows_compared, 7);
  assert.equal(f.power_of_10_guard.candidates_compared, 3);
  assert.equal(f.power_of_10_guard.skipped_entries, 0);
  assert.equal(f.power_of_10_guard.skipped_wording, '0 candidate move(s) skipped by the power-of-10 guard of 7 models compared');
  // every runner carries rows_compared beside moves_count
  assert.ok(f.runners.length >= 1);
  for (const r of f.runners) {
    assert.equal(r.rows_compared, 7);
    assert.ok(Number.isInteger(r.moves_count));
  }
  // coverage.sole_source rides along
  assert.equal(f.coverage.sole_source.total_models, 2);
});

await test('dailyFinding (v51): on a quiet day (no change pick) change_counts and power_of_10_guard still print rows_compared, change is null, and sole_source is present', () => {
  const f = dailyFinding([PREV, CUR_QUIET], { origin: 'https://x.example' });
  // v56: no change pick — the quiet-day fallback names the widest both-day posted-list gap
  // (gemini-4-carbon, DeepInfra/Surplus $0.98 in vs Venice/OpenRouter $1.25 in, 27.6%), change stays null
  assert.equal(f.pick_kind, 'quiet_day_spread');
  assert.equal(f.pick.slug, 'gemini-4-carbon');
  assert.equal(f.change, null);
  assert.ok(f.reasons.includes('quiet_day_fallback'), JSON.stringify(f.reasons));
  assert.equal(f.rows_compared, 7);
  assert.equal(f.change_counts.rows_compared, 7);
  assert.equal(f.change_counts.basket_models_with_posted_list_move, 0);
  assert.equal(f.change_counts.picked_model_venues_changed, null);
  assert.equal(f.change_counts.wording, '0 basket model(s) changed of 7 models compared between 2026-12-31 and 2027-01-01');
  assert.equal(f.power_of_10_guard.rows_compared, 7);
  assert.equal(f.coverage.sole_source.venues.venice.count, 1);
  // and when the only move is a power-of-ten suspect: it is skipped, counted, and out of rows_compared
  // (v56: the suspect candidate is not named by the quiet-day fallback either)
  const p = dailyFinding([PREV, CUR_POW10], { origin: 'https://x.example' });
  assert.equal(p.pick_kind, 'quiet_day_spread');
  assert.notEqual(p.pick.slug, 'deepseek-v4-flash-0731', 'the guard-skipped candidate is never the quiet-day pick');
  assert.equal(p.change, null);
  assert.equal(p.rows_compared, 7);
  assert.equal(p.power_of_10_guard.skipped_entries, 1);
  assert.equal(p.power_of_10_guard.rows_compared, 7);
  assert.equal(p.power_of_10_guard.skipped_wording, '1 candidate move(s) skipped by the power-of-10 guard of 7 models compared');
  assert.equal(p.change_counts.skipped_by_power_of_10_guard, 1);
  assert.equal(p.change_counts.power_of_10_scan_rows_changed, 1);
});

await test('dailyFinding (v51): with a single stored day rows_compared is null (never 0) and change_counts says there is nothing to compare', () => {
  const f = dailyFinding([CUR], { origin: 'https://x.example' });
  assert.equal(f.pick, null);
  assert.equal(f.rows_compared, null);
  assert.equal(f.coverage.rows_compared, null);
  assert.equal(f.coverage.venues.venice.rows_changed, null);
  assert.equal(f.change_counts.rows_compared, null);
  assert.equal(f.change_counts.wording, 'no earlier stored day: no rows compared');
  assert.equal(f.power_of_10_guard.rows_compared, null);
  assert.equal(f.power_of_10_guard.skipped_wording, '0 candidate move(s) skipped by the power-of-10 guard (no earlier stored day to compare)');
  assert.equal(f.coverage.sole_source.total_models, 2, 'sole-source exposure needs no earlier day');
});

// ── 4. the /finding HTML page ──
await test('findingPageHtml (v51): the picked page prints id="rows-compared", the changed-of-compared column, id="change-rows-compared" and the sole-source block with the model slugs and venue labels', () => {
  const f = dailyFinding([PREV, CUR], { origin: 'https://x.example', generatedAt: '2027-01-02T00:00:00.000Z' });
  const html = findingPageHtml({ f, origin: 'https://x.example' });
  assert.ok(html.includes('id="rows-compared"'), 'the rows-compared line');
  assert.ok(html.includes('Rows compared (the both-days priced-model intersection)'), 'the line is labelled');
  assert.ok(html.includes('N changed of 7 compared') || html.includes('N changed of <b>7</b> compared'), 'the line says N changed of M compared');
  assert.ok(html.includes('changed of compared'), 'the table column header');
  assert.ok(html.includes('1 of 5'), 'Venice: 1 changed of 5 compared in the coverage table');
  assert.ok(html.includes('id="change-rows-compared"'), 'the change panel line');
  assert.ok(html.includes('1 venue row(s) of this model changed of 7 models compared'), 'the picked model change count beside the intersection');
  assert.ok(html.includes('id="sole-source"'), 'the sole-source block');
  assert.ok(html.includes('Sole-source exposure'), 'labelled sole-source exposure');
  assert.ok(html.includes('solo-venice') && html.includes('solo-antseed'), 'the models priced only on one venue are listed');
  assert.ok(html.includes('exposure: if Venice went unavailable the board would have no price for 1 model'), 'Venice exposure wording');
  assert.ok(html.includes('exposure: if AntSeed went unavailable the board would have no price for 1 model'), 'AntSeed exposure wording');
  assert.ok(html.includes('Exposure, not a price change'), 'clearly labelled as exposure, not a change');
  assert.ok(html.includes('id="scan-rows-compared"'), 'the power-of-10 scan line also names the models compared');
});

await test('findingPageHtml (v51): the quiet-day page (no change pick) also prints id="rows-compared" and the sole-source block, and no picked-model change line', () => {
  const f = dailyFinding([PREV, CUR_QUIET], { origin: 'https://x.example' });
  assert.equal(f.pick_kind, 'quiet_day_spread');
  assert.equal(f.change, null);
  const html = findingPageHtml({ f, origin: 'https://x.example' });
  assert.ok(html.includes('id="rows-compared"'));
  assert.ok(html.includes('id="sole-source"'));
  assert.ok(html.includes('solo-venice') && html.includes('solo-antseed'));
  assert.equal(html.includes('id="change-rows-compared"'), false, 'no picked model, so no change line');
});

// ── 5. the worker routes: /api/finding and /finding ──
const ORIGIN = 'https://app-price-board.example';
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const worker = (await import('../worker/index.js?t=v51')).default;
const seedDb = (snaps) => {
  const db = fakeD1();
  for (const s of snaps) db.rows.set(s.day, { day: s.day, json: JSON.stringify(s), created_at: s.fetched_at });
  return db;
};
const get = async (p, e) => {
  const res = await worker.fetch(new Request(ORIGIN + p), e, ctx);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, ct: res.headers.get('content-type') ?? '', text, body };
};
const mcpPost = async (body, e) => {
  const res = await worker.fetch(new Request(ORIGIN + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), e, ctx);
  return { status: res.status, json: await res.json() };
};
const envPicked = { DB: seedDb([PREV, CUR]) };
const envQuiet = { DB: seedDb([PREV, CUR_QUIET]) };
const envOneDay = { DB: seedDb([CUR]) };

await test('worker: GET /api/finding carries rows_compared, change_counts, change.rows_compared / counts, guard.rows_compared, runners[].rows_compared and coverage.sole_source — additive to the v50 payload', async () => {
  const r = await get('/api/finding', envPicked);
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'));
  assert.equal(r.body.ok, undefined, 'healthy body has no ok flag');
  assert.equal(r.body.rows_compared, 7);
  assert.equal(r.body.rows_compared, r.body.coverage.models.rows_both_days);
  assert.equal(r.body.change.rows_compared, 7);
  assert.equal(r.body.change.moves_count, 1);
  assert.equal(r.body.change.counts_wording, '1 venue row(s) of this model changed of 7 models compared');
  assert.equal(r.body.change_counts.rows_compared, 7);
  assert.equal(r.body.change_counts.wording, '1 basket model(s) changed of 7 models compared between 2026-12-31 and 2027-01-01');
  assert.equal(r.body.power_of_10_guard.rows_compared, 7);
  assert.equal(r.body.power_of_10_guard.candidates_compared, 3);
  assert.equal(r.body.runners[0].rows_compared, 7);
  assert.equal(r.body.coverage.rows_compared, 7);
  assert.equal(r.body.coverage.venues.venice.rows_changed, 1);
  assert.equal(r.body.coverage.venues.venice.rows_compared, 5);
  assert.equal(r.body.coverage.venues.venice.rows_changed_wording, '1 changed of 5 compared');
  assert.equal(r.body.coverage.sole_source.total_models, 2);
  assert.equal(r.body.coverage.sole_source.venues.venice.count, 1);
  assert.equal(r.body.coverage.sole_source.venues.antseed.count, 1);
  // unchanged pre-v51 shape
  assert.equal(r.body.pick.slug, 'deepseek-v4-flash-0731');
  assert.equal(r.body.change.moved_venue.venue, 'venice');
  assert.equal(r.body.coverage.venues.venice.rows_both_days, 5);
  // single stored day: nulls, never 0
  const one = await get('/api/finding', envOneDay);
  assert.equal(one.status, 200);
  assert.equal(one.body.rows_compared, null);
  assert.equal(one.body.coverage.sole_source.total_models, 2);
  // quiet day: change null, change_counts still prints rows_compared (v56 names the widest gap)
  const q = await get('/api/finding', envQuiet);
  assert.equal(q.status, 200);
  assert.equal(q.body.pick_kind, 'quiet_day_spread');
  assert.equal(q.body.change, null);
  assert.equal(q.body.rows_compared, 7);
  assert.equal(q.body.change_counts.rows_compared, 7);
});

await test('worker: GET /finding prints id="rows-compared", the changed-of-compared column and id="sole-source" on the picked page and the no-pick page', async () => {
  const p = await get('/finding', envPicked);
  assert.equal(p.status, 200);
  assert.ok(p.ct.includes('text/html'));
  assert.ok(p.text.includes('id="rows-compared"'));
  assert.ok(p.text.includes('id="change-rows-compared"'));
  assert.ok(p.text.includes('id="sole-source"'));
  assert.ok(p.text.includes('1 of 5'));
  assert.ok(p.text.includes('solo-venice') && p.text.includes('solo-antseed'));
  const n = await get('/finding', envQuiet);
  assert.equal(n.status, 200);
  assert.ok(n.text.includes('id="rows-compared"'));
  assert.ok(n.text.includes('id="sole-source"'));
  assert.equal(n.text.includes('id="change-rows-compared"'), false);
});

await test('MCP: daily_finding returns the same rows_compared and coverage.sole_source as /api/finding, and its description names the v51 fields', async () => {
  const tool = MCP_TOOLS.find((t) => t.name === 'daily_finding');
  for (const needle of ['v51', 'rows_compared', 'sole_source', 'rows_changed', 'rows_changed_pow10', 'change_counts', 'exposure', 'went unavailable']) {
    assert.ok(tool.description.includes(needle), `the daily_finding description names ${needle}`);
  }
  const call = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'daily_finding', arguments: { day: '2027-01-01' } } }, envPicked);
  assert.equal(call.json.result.isError, undefined, JSON.stringify(call.json).slice(0, 300));
  const p = JSON.parse(call.json.result.content[0].text);
  const api = await get('/api/finding?day=2027-01-01', envPicked);
  assert.equal(p.rows_compared, api.body.rows_compared);
  assert.deepEqual(p.change_counts, api.body.change_counts);
  assert.deepEqual(p.coverage.sole_source, api.body.coverage.sole_source);
  assert.equal(p.coverage.venues.venice.rows_changed, api.body.coverage.venues.venice.rows_changed);
});

// ── 6. version / docs / llms.txt wiring ──
await test('wiring (v51): version 57.0.0 in package.json / BOARD_VERSION / the server card / registry manifest; llms.txt, /api-docs and the MCP description name rows_compared, sole_source and exposure; npm test runs this file', async () => {
  assert.equal(BOARD_VERSION, '57.0.0');
  assert.equal(PKG.version, '57.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '57.0.0');
  assert.equal(REGISTRY_SERVER_JSON.version, '57.0.0');
  assert.ok(PKG.description.startsWith('v57'), 'package.json describes v56');
  assert.ok(PKG.description.includes('sole_source') && PKG.description.includes('rows_compared'));
  assert.ok(PKG.scripts.test.includes('test/v51.test.mjs'), 'npm test runs this file');
  const llms = llmsTxt({ origin: ORIGIN, fetchedAt: '2027-01-02T00:00:00.000Z', counts: { matched: 3, venice_text_priced: 3 } });
  for (const s of ['v51', 'rows_compared', 'sole_source', 'rows_changed', 'rows_changed_pow10', 'EXPOSURE', 'id="rows-compared"', 'id="sole-source"']) {
    assert.ok(String(llms).includes(s), `llms.txt names ${s}`);
  }
  const desc = JSON.stringify(mcpDescription(ORIGIN));
  for (const s of ['v51', 'rows_compared', 'sole_source', 'exposure']) assert.ok(desc.includes(s), `the MCP description note names ${s}`);
  const docs = await get('/api-docs', envPicked);
  assert.equal(docs.status, 200);
  for (const s of ['v51', 'rows_compared', 'sole_source', 'rows_changed', 'rows_changed_pow10', 'exposure', 'id="rows-compared"', 'id="sole-source"']) {
    assert.ok(docs.text.includes(s), `/api-docs names ${s}`);
  }
  // the deploy scanner rejects long hex literals: finding.js carries none
  const hex = FINDING_SRC.match(/[0-9a-fA-F]{40,}/g) ?? [];
  assert.equal(hex.length, 0, `worker/finding.js carries no long hex literal: ${hex.map((h) => h.slice(0, 12)).join(', ')}`);
});

console.log(failed ? `\n${passed} passed, ${failed} failed` : `\n${passed} passed`);
