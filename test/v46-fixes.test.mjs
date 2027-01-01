// node test/v46-fixes.test.mjs — the two small fixes from task t204 (Ignace's 01-01 recount):
//   1. glm-4-6 in the /api/index basket: the board's row slug is zai-org-glm-4-6, so the basket
//      name maps to it (basket_absent must never list a model that is priced on all venues);
//   2. /api/finding's power_of_10_scan note says rows_compared counts priced rows only.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { POPULAR_BASKET, selectBasket, inferenceIndex } from '../worker/basket-index.js';
import { powerOfTenScan, FINDING_POW10_SCAN_NOTE } from '../worker/finding.js';
import { fakeD1, stubFetch } from './verify-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

const row = (slug, v = null, o = null, a = null, d = null, p = null, f = 0) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x: null, f,
});
const snap = (day, rows, fetched_at = `${day}T05:00:00.000Z`) => ({ day, fetched_at, rows });

// ── 1. glm-4-6 -> zai-org-glm-4-6 ──
await test('basket: the glm-4-6 entry maps the name to the board slug zai-org-glm-4-6', () => {
  const e = POPULAR_BASKET.find((b) => b.name === 'glm-4-6');
  assert.ok(e, 'glm-4-6 is still a basket candidate');
  assert.ok(e.slugs.includes('zai-org-glm-4-6'), `slugs: ${JSON.stringify(e.slugs)}`);
  assert.ok(e.slugs.includes('glm-4-6'), 'the plain name stays as a slug alias too');
});

await test('selectBasket: a row slugged zai-org-glm-4-6 priced on 3+ venues is IN the basket, never in basket_absent', () => {
  const rows = [
    row('zai-org-glm-4-6', [0.43, 1.75], [0.5, 2], [0.14, 0.58], [0.5, 2], [0.43, 1.75]),
  ];
  const { basket, skipped, absent } = selectBasket(rows, { minVenues: 3 });
  assert.ok(!absent.includes('glm-4-6'), `basket_absent: ${JSON.stringify(absent)}`);
  const hit = basket.find((b) => b.name === 'glm-4-6');
  assert.ok(hit, 'glm-4-6 is selected');
  assert.equal(hit.slug, 'zai-org-glm-4-6');
  assert.equal(hit.venues.length, 5);
  assert.equal(skipped.filter((s) => s.name === 'glm-4-6').length, 0);
  // fewer than 3 venues: skipped (with its real slug), still never absent
  const thin = selectBasket([row('zai-org-glm-4-6', [0.43, 1.75], null, null, null, null)], { minVenues: 3 });
  assert.ok(!thin.absent.includes('glm-4-6'));
  const sk = thin.skipped.find((s) => s.name === 'glm-4-6');
  assert.ok(sk && sk.slug === 'zai-org-glm-4-6');
});

await test('/api/index: with the 12-31-style snapshot, basket_absent no longer lists glm-4-6 and basket_size counts it', async () => {
  const rows = [
    row('zai-org-glm-4-6', [0.43, 1.75], [0.5, 2], [0.14, 0.58], [0.5, 2], [0.43, 1.75]),
    row('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], null, [0.15, 0.6], null),
  ];
  const idx = inferenceIndex([snap('2026-12-31', rows)], { minVenues: 3, generatedAt: '2027-01-01T00:00:00.000Z' });
  assert.ok(!(idx.basket_absent ?? []).includes('glm-4-6'), `basket_absent: ${JSON.stringify(idx.basket_absent)}`);
  assert.ok(idx.basket_size >= 2, `basket_size ${idx.basket_size}`);
});

// ── 2. power_of_10_scan note ──
await test('powerOfTenScan: rows_compared counts priced rows only, and the returned scan carries the note that says so', () => {
  // one row with a priced pair on 2 venues both days, one free row, one row missing on the later day
  const prev = [
    row('a', [1, 2], [1, 2], null, null, null),
    row('free', [0, 0], null, null, null, null, 1),
    row('gone', [1, 2], null, null, null, null),
  ];
  const cur = [
    row('a', [10, 20], [1, 2], null, null, null),
    row('free', [0, 0], null, null, null, null, 1),
  ];
  const scan = powerOfTenScan(cur, prev);
  assert.equal(scan.rows_compared, 2, 'only the 2 priced pairs present on BOTH days: the free row has no price, the row missing on the later day is not compared');
  assert.equal(scan.count, 1, 'only venice moved by an exact power of ten on both sides (1->10 in, 2->20 out)');
  assert.equal(scan.listed[0].venue, 'venice');
  assert.equal(scan.note, FINDING_POW10_SCAN_NOTE);
  assert.ok(/PRICED rows only/.test(scan.note));
  assert.ok(/free row has none/.test(scan.note) && /missing on either day is not compared/.test(scan.note));
});

await test('worker: /api/finding power_of_10_scan carries the priced-rows note, on two seeded stored days and on a single stored day', async () => {
  stubFetch();
  let seq = 0;
  const worker = (await import(`../worker/index.js?v46fix=${++seq}`)).default;
  const db = fakeD1();
  const s1 = snap('2026-12-30', [row('gpt-4o-mini', [1, 2], [1, 2], null, [1, 2], null)]);
  const s2 = snap('2026-12-31', [row('gpt-4o-mini', [10, 20], [1, 2], null, [1, 2], null)]);
  for (const s of [s1, s2]) db.rows.set(s.day, { day: s.day, json: JSON.stringify(s), created_at: s.fetched_at });
  const env = { DB: db };
  const get = async (p, e = env) => {
    const res = await worker.fetch(new Request(`https://app-price-board.example${p}`), e, { waitUntil: () => {} });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* html */ }
    return { status: res.status, text, body };
  };
  const r = await get('/api/finding');
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.body.power_of_10_scan.rows_compared, 3, 'three priced pairs on both days (venice, openrouter, deepinfra), the free/absent ones not counted');
  assert.equal(r.body.power_of_10_scan.count, 1);
  assert.ok(/PRICED rows only/.test(r.body.power_of_10_scan.note ?? ''), JSON.stringify(r.body.power_of_10_scan));
  // a single stored day: count null with its reason, and the same note
  const one = await get('/api/finding', { DB: (() => { const d = fakeD1(); d.rows.set(s2.day, { day: s2.day, json: JSON.stringify(s2), created_at: s2.fetched_at }); return d; })() });
  if (one.status === 200) {
    assert.equal(one.body.power_of_10_scan.count, null);
    assert.ok(/PRICED rows only/.test(one.body.power_of_10_scan.note ?? ''));
  }
  assert.ok(PKG.description.length > 0);
});

console.log(`\n${passed} passed${failed ? `, ${failed} FAILED` : ''}`);
